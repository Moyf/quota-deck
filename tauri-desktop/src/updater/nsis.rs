//! NSIS recovery is opt-in. Never execute an UninstallString, a cached
//! installer, or a path supplied by the registry.
use super::{
    matches_file, stable,
    windows_file::{dispose, exclusive, identity, pin},
    Engine, Version, PACKAGE_LIMIT, STANDARD,
};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};

struct Registration {
    version: Version,
    pending: Option<String>,
}

impl Registration {
    fn read(app: &tauri::AppHandle) -> Option<Self> {
        let product = &app.package_info().name;
        // Same publisher fallback as installer-hooks.nsh for io.github.moyf.
        let publisher = app.config().bundle.publisher.as_deref().unwrap_or("github");
        let key = windows_registry::CURRENT_USER
            .open(format!(
                r"Software\Microsoft\Windows\CurrentVersion\Uninstall\{product}"
            ))
            .ok()?;
        let value = |name| key.get_string(name).ok();
        let exe = std::env::current_exe().ok()?;
        let dir = exe.parent()?;
        let binary = concat!(env!("CARGO_PKG_NAME"), ".exe");
        // NSIS restores its destination from a separate product key.
        let destination = windows_registry::CURRENT_USER
            .open(format!(r"Software\{publisher}\{product}"))
            .ok()?
            .get_string("")
            .ok()?;
        if value("DisplayName")? != *product
            || value("Publisher")? != publisher
            || Path::new(&destination) != dir
            || value("MainBinaryName")? != binary
            || !matches_location(&exe, binary, &value("InstallLocation")?)
            || value("UninstallString")? != format!("\"{}\"", dir.join("uninstall.exe").to_str()?)
        {
            return None;
        }
        Some(Self {
            version: stable(&value("DisplayVersion")?)?,
            pending: match key.get_string("QuotaDeckPendingVersion") {
                Ok(v) => Some(v),
                // HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND) is the only clean absence.
                Err(e) if e.code().0 as u32 == 0x80070002 => None,
                Err(_) => return None,
            },
        })
    }

    fn permits(&self, current: &Version, target: &str) -> bool {
        let Some(target) = stable(target) else {
            return false;
        };
        (target > *current && self.version == *current)
            || (target >= *current && self.interrupted(current))
    }

    fn interrupted(&self, current: &Version) -> bool {
        self.version <= *current
            && self.pending.as_deref().and_then(stable).as_ref() == Some(current)
    }
}

fn matches_location(exe: &Path, binary: &str, location: &str) -> bool {
    let Some(dir) = location.strip_prefix('"').and_then(|s| s.strip_suffix('"')) else {
        return false;
    };
    Path::new(dir).is_absolute() && exe == Path::new(dir).join(binary)
}

pub(super) fn repair_needed(app: &tauri::AppHandle) -> bool {
    let package = app.package_info();
    Registration::read(app).is_some_and(|r| r.interrupted(&package.version))
}

// A newer installer also restores its target from the registry. Check it
// again after the download, including a retry following a pre-copy stop.
pub(super) fn permits(app: &tauri::AppHandle, target: &str) -> bool {
    Registration::read(app).is_some_and(|r| r.permits(&app.package_info().version, target))
}

// Tauri 2.14 stages a raw NSIS package in a fresh temp directory, then
// synchronously invokes on_before_exit before ShellExecuteW. It does not
// expose that path. Never claim a pre-existing or ambiguous directory.
const PREFIX: &str = ".qd-nsis-";

fn package_version(leaf: &str, product: &str) -> Option<Version> {
    let (v, tag) = leaf
        .strip_prefix(product)?
        .strip_prefix('-')?
        .split_once("-updater-")?;
    if tag.len() != 6 || !tag.bytes().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    stable(v)
}

fn directories(root: &Path, product: &str) -> Option<Vec<PathBuf>> {
    let _guard = pin(root, false).ok()?;
    let mut dirs = Vec::new();
    for entry in fs::read_dir(root).ok()? {
        let entry = entry.ok()?;
        if entry
            .file_name()
            .to_str()
            .and_then(|s| package_version(s, product))
            .is_some()
        {
            dirs.push(entry.path());
        }
    }
    Some(dirs)
}

// Only the application's own profile contains receipts. Do not accept paths
// or cleanup requests from the system temp directory.
fn receipt_path(profile: &Path, dir: &Path) -> Option<PathBuf> {
    Some(profile.join(format!("{PREFIX}{}", dir.file_name()?.to_str()?)))
}

fn record(profile: &Path, dir: &Path, name: &str, verified: &[u8], signature: &str) -> Option<()> {
    let _profile = pin(profile, false).ok()?;
    let parent = pin(dir, false).ok()?;
    let file = exclusive(&dir.join(name)).ok()?;
    let id = identity(&file)?;
    if file.metadata().ok()?.len() != verified.len() as u64 {
        return None;
    }
    let mut input = &file;
    let mut block = [0; 16384];
    for chunk in verified.chunks(block.len()) {
        input.read_exact(&mut block[..chunk.len()]).ok()?;
        if &block[..chunk.len()] != chunk {
            return None;
        }
    }
    let owner = identity(&parent)?;
    let mut receipt = File::create_new(receipt_path(profile, dir)?).ok()?;
    write!(receipt, "{owner}:{id}:{signature}").ok()?;
    receipt.sync_all().ok()
}

pub(super) fn recorder(
    profile: Option<PathBuf>,
    product: String,
    version: String,
    bytes: std::sync::Arc<Vec<u8>>,
    signature: String,
) -> impl Fn() {
    let root = std::env::temp_dir();
    let before = profile.as_ref().and_then(|_| directories(&root, &product));
    move || {
        let Some(profile) = &profile else { return };
        let (Some(before), Some(after)) = (&before, directories(&root, &product)) else {
            return;
        };
        let mut fresh = after.iter().filter(|path| {
            !before.contains(path)
                && path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .and_then(|s| package_version(s, &product))
                    .is_some_and(|v| v.to_string() == version)
        });
        if let (Some(dir), None) = (fresh.next(), fresh.next()) {
            record(
                profile,
                dir,
                &format!("{product}-{version}-installer.exe"),
                &bytes,
                &signature,
            );
        }
    }
}

fn remove(
    profile: &Path,
    dir: &Path,
    name: &str,
    verified: impl FnOnce(&str, &[u8]) -> bool,
) -> Option<()> {
    let _profile = pin(profile, false).ok()?;
    let mut receipt = exclusive(&receipt_path(profile, dir)?).ok()?;
    identity(&receipt)?;
    let parent = pin(dir, true).ok()?;
    let mut file = exclusive(&dir.join(name)).ok()?;
    let key = format!("{}:{}:", identity(&parent)?, identity(&file)?);
    if receipt.metadata().ok()?.len() > 4096
        || !(1..=PACKAGE_LIMIT as u64).contains(&file.metadata().ok()?.len())
    {
        return None;
    }
    let mut signature = String::new();
    receipt.read_to_string(&mut signature).ok()?;
    let signature = signature.strip_prefix(&key)?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    if !verified(signature, &bytes) || !dispose(&file) {
        return None;
    }
    drop(file);
    dispose(&receipt);
    drop(receipt);
    dispose(&parent);
    Some(())
}

pub(super) fn cleanup(app: &tauri::AppHandle, key: &str) -> Option<()> {
    let pkg = app.package_info();
    let product = &pkg.name;
    let reg = Registration::read(app)?;
    if reg.version != pkg.version
        || reg.pending.is_some()
        || !std::env::current_exe()
            .ok()?
            .with_file_name("uninstall.exe")
            .is_file()
    {
        return None;
    }
    let decoded = STANDARD.decode(key).ok()?;
    let public = minisign_verify::PublicKey::decode(std::str::from_utf8(&decoded).ok()?).ok()?;
    let profile = crate::desktop::profile_dir(app).ok()?;
    let root = std::env::temp_dir();
    let _guard = pin(&root, false).ok()?;
    for entry in fs::read_dir(&profile).ok()?.flatten() {
        let name = entry.file_name();
        let Some(leaf) = name.to_str().and_then(|s| s.strip_prefix(PREFIX)) else {
            continue;
        };
        let Some(v) = package_version(leaf, product) else {
            continue;
        };
        let dir = root.join(leaf);
        if v > pkg.version {
            continue;
        }
        let asset = format!("Quota-Deck-{v}-windows-x64-setup.exe");
        remove(
            &profile,
            &dir,
            &format!("{product}-{v}-installer.exe"),
            |sig, bytes| {
                STANDARD
                    .decode(sig)
                    .ok()
                    .and_then(|s| {
                        minisign_verify::Signature::decode(std::str::from_utf8(&s).ok()?).ok()
                    })
                    .is_some_and(|s| {
                        public.verify(bytes, &s, true).is_ok() && matches_file(sig, &asset).is_ok()
                    })
            },
        );
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repair_requires_this_install_and_the_interrupted_target() {
        let current = Version::new(2, 0, 0);
        let mut r = Registration {
            version: Version::new(1, 0, 0),
            pending: Some("2.0.0".into()),
        };
        assert!(!r.interrupted(&r.version));
        assert!(r.permits(&r.version, "2.0.0"));
        assert!(r.permits(&current, "2.0.0"));
        assert!(r.permits(&current, "2.0.1"));
        assert!(!r.permits(&current, "1.0.0"));
        assert!(r.interrupted(&current));
        r.version = current.clone();
        assert!(r.interrupted(&current));
        r.version = Version::new(3, 0, 0);
        assert!(!r.interrupted(&current));
        r.version = current.clone();
        r.pending = None;
        assert!(!r.interrupted(&current));
        assert!(!r.permits(&current, "2.0.0"));
        assert!(r.permits(&current, "2.0.1"));
        r.version = Version::new(1, 0, 0);
        assert!(!r.permits(&current, "2.0.1"));
        let exe = Path::new(r"C:\test app\widget.exe");
        assert!(matches_location(exe, "widget.exe", r#""C:\test app""#));
        assert!(!matches_location(exe, "widget.exe", r#""C:\other""#));
        assert!(!matches_location(exe, "other.exe", r#""C:\test app""#));
    }

    #[test]
    fn only_record_the_exact_verified_file_and_retry_locked_packages() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("app-1.2.3-updater-abc123");
        fs::create_dir(&dir).unwrap();
        let name = "app-1.2.3-installer.exe";
        let path = dir.join(name);
        fs::write(&path, b"signed").unwrap();
        assert!(record(root.path(), &dir, name, b"forged", "ok").is_none());
        assert!(remove(root.path(), &dir, name, |_, _| true).is_none());
        record(root.path(), &dir, name, b"signed", "ok").unwrap();
        let held = File::open(&path).unwrap();
        assert!(remove(root.path(), &dir, name, |_, _| true).is_none());
        drop(held);
        assert!(remove(root.path(), &dir, name, |_, _| false).is_none());
        assert!(path.exists());
        remove(root.path(), &dir, name, |sig, bytes| {
            sig == "ok" && bytes == b"signed"
        })
        .unwrap();
        assert!(!dir.exists());
    }

    #[test]
    fn moved_package_and_foreign_profile_are_not_owned() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let dir = a.path().join("app-1.2.3-updater-a12345");
        fs::create_dir(&dir).unwrap();
        let name = "app-1.2.3-installer.exe";
        fs::write(dir.join(name), b"data").unwrap();
        record(a.path(), &dir, name, b"data", "sig").unwrap();
        assert!(remove(b.path(), &dir, name, |_, _| true).is_none());
        let moved = a.path().join("other");
        fs::rename(&dir, &moved).unwrap();
        fs::create_dir(&dir).unwrap();
        fs::rename(moved.join(name), dir.join(name)).unwrap();
        assert!(remove(a.path(), &dir, name, |_, _| true).is_none());
        assert!(dir.join(name).exists());
        for bad in [
            "app-1.2.3-updater-../foo",
            "app-1.2.3-updater-abcdef/..",
            "app-1.2.3-updater-aa:123",
        ] {
            assert!(package_version(bad, "app").is_none());
        }
    }

    #[test]
    fn reject_lookalikes_links_and_replacements_and_leave_unrelated_files() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("app-1.2.3-updater-abc123");
        fs::create_dir(&dir).unwrap();
        for other in [
            "other-1.2.3-updater-abc123",
            "app-1.2-updater-abc123",
            "app-1.2.3-updater-abc12!",
        ] {
            fs::create_dir(root.path().join(other)).unwrap();
        }
        assert_eq!(directories(root.path(), "app").unwrap(), [dir.clone()]);
        let name = "app-1.2.3-installer.exe";
        let path = dir.join(name);
        fs::write(&path, b"data").unwrap();
        record(root.path(), &dir, name, b"data", "ok").unwrap();
        let linked = root.path().join("user");
        fs::hard_link(&path, &linked).unwrap();
        assert!(remove(root.path(), &dir, name, |_, _| true).is_none());
        fs::remove_file(linked).unwrap();
        fs::rename(&path, dir.join("original")).unwrap();
        fs::write(&path, b"data").unwrap();
        assert!(remove(root.path(), &dir, name, |_, _| true).is_none());
        assert!(path.exists());
        fs::remove_file(&path).unwrap();
        fs::rename(dir.join("original"), &path).unwrap();
        fs::write(dir.join("extra"), b"user").unwrap();
        remove(root.path(), &dir, name, |_, _| true).unwrap();
        assert_eq!(fs::read(dir.join("extra")).unwrap(), b"user");
    }
}
