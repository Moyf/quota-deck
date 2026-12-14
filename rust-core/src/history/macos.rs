//! Fresh Tauri history only. The sidecar holds a random Keychain lookup ID,
//! never a signing key. Missing or unreadable keys cannot re-scope old rows.
use super::format;
use crate::credentials;
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::Value;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};
use zeroize::Zeroizing;

const ID: &str = "history-scope.keychain";
const HISTORY: &str = "quota-history.jsonl";

fn open(path: &Path, append: bool) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .append(append)
        .create(append)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.nlink() != 1 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(file)
}

fn key_name(id: &[u8]) -> String {
    format!("history/v1/{}", format::hex(id))
}

fn key(profile: &Path, writable: Option<&mut File>) -> io::Result<Zeroizing<[u8; 32]>> {
    // Never modify an Electron profile supplied via an explicit override.
    if profile.join("history-scope.enc").try_exists()? {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut id = [0u8; 32];
    let mut secret = Zeroizing::new([0u8; 32]);
    match open(&profile.join(ID), false) {
        Ok(mut marker) => {
            if marker.metadata()?.len() != 32 {
                return Err(io::ErrorKind::InvalidData.into());
            }
            marker.read_exact(&mut id)?;
            let bytes = credentials::raw_get(&key_name(&id))?.ok_or(io::ErrorKind::NotFound)?;
            if bytes.len() != 32 {
                return Err(io::ErrorKind::InvalidData.into());
            }
            secret.copy_from_slice(&bytes);
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            // The exclusive history lock spans this check, initialization and append.
            let history = writable.ok_or(io::ErrorKind::NotFound)?;
            if !format::only_unscoped_glm(history)? {
                return Err(io::ErrorKind::InvalidData.into());
            }
            let rng = SystemRandom::new();
            rng.fill(&mut id).map_err(|_| io::ErrorKind::Other)?;
            rng.fill(&mut *secret).map_err(|_| io::ErrorKind::Other)?;
            let name = key_name(&id);
            credentials::raw_set(&name, &*secret)?;
            let result = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(profile.join(ID))
                .and_then(|mut out| {
                    out.write_all(&id)?;
                    out.sync_all()
                });
            if let Err(e) = result {
                let _ = credentials::clear(&name);
                return Err(e);
            }
        }
        Err(e) => return Err(e),
    }
    Ok(secret)
}

fn writer(profile: &Path) -> io::Result<File> {
    fs::create_dir_all(profile)?;
    if profile.join("history-scope.enc").try_exists()? {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let file = open(&profile.join(HISTORY), true)?;
    file.try_lock().map_err(|_| io::ErrorKind::WouldBlock)?;
    Ok(file)
}

pub fn read_only(
    profile: &Path,
    workspace: &str,
    member: &str,
    now: u64,
) -> io::Result<Vec<Value>> {
    let mut file = open(&profile.join(HISTORY), false)?;
    file.try_lock_shared()
        .map_err(|_| io::ErrorKind::WouldBlock)?;
    let scope = format::scope(&*key(profile, None)?, workspace, member);
    format::read_only(&mut file, &scope, now)
}

pub fn record(
    profile: &Path,
    workspace: &str,
    member: &str,
    data: &Value,
    now: u64,
    interval: u64,
    same_account: impl FnOnce() -> bool,
) -> io::Result<Vec<Value>> {
    let mut file = writer(profile)?;
    let scope = format::scope(&*key(profile, Some(&mut file))?, workspace, member);
    format::append(&mut file, &scope, data, now, interval, same_account)
}

pub fn record_glm(
    profile: &Path,
    provider: &Value,
    interval: u64,
    still_current: impl Fn() -> bool,
) -> io::Result<()> {
    let Some(record) = format::glm_record(provider, interval) else {
        return Ok(());
    };
    if !still_current() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let mut file = writer(profile)?;
    // Do not append even a GLM sample to an unknown scoped timeline.
    key(profile, Some(&mut file))?;
    format::append_glm(&mut file, &record, still_current)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn reopen_isolated_history_and_never_rekey_or_overwrite() {
        let mut unique = [0u8; 16];
        SystemRandom::new().fill(&mut unique).unwrap();
        let dir = std::env::temp_dir().join(format!("qd-mac-{}", format::hex(&unique)));
        fs::create_dir(&dir).unwrap();
        let path = dir.join(HISTORY);
        let now = 1_800_000_000_000u64;
        let data = json!({"windows":[{"id":"secondary_window","periodMs":604800000,
            "resetAt":now+60000,"usedPercent":21.0}]});
        let write = || record(&dir, "workspace", "member", &data, now, 300000, || true);
        assert!(read_only(&dir, "workspace", "member", now).is_err());
        assert!(!path.exists());
        fs::write(dir.join("history-scope.enc"), b"legacy").unwrap();
        assert!(write().is_err());
        assert!(!path.exists());
        fs::remove_file(dir.join("history-scope.enc")).unwrap();
        assert_eq!(write().unwrap().len(), 1);
        let id = fs::read(dir.join(ID)).unwrap();
        let before = fs::read(&path).unwrap();
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o077, 0);
        assert_eq!(
            read_only(&dir, "workspace", "member", now).unwrap().len(),
            1
        );
        for (w, m) in [("workspace", "other"), ("other", "member")] {
            assert!(read_only(&dir, w, m, now).unwrap().is_empty());
        }
        assert!(record(
            &dir,
            "workspace",
            "member",
            &data,
            now + 50000,
            300000,
            || false
        )
        .is_err());
        let guard = writer(&dir).unwrap();
        assert!(write().is_err());
        drop(guard);
        credentials::clear(&key_name(&id)).unwrap();
        assert!(write().is_err());
        fs::remove_file(dir.join(ID)).unwrap();
        assert!(write().is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
