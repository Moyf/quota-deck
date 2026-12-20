//! NSIS recovery is opt-in. Never execute an UninstallString, a cached
//! installer, or a path supplied by the registry.
use super::{stable, Version};
use std::path::Path;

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
}
