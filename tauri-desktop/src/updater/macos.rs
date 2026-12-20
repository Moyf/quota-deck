//! Tauri replaces the bundle containing the running binary. Check the same
//! startup path before downloading and again before handing it to the plugin.
use super::Outcome;
use std::path::Path;

const LOCATION: &str = "请将完整的 Quota Deck.app 复制到应用程序目录，从那里启动后再更新";
const READ_ONLY: &str = "应用位于只读卷，请将它复制到应用程序目录并重新启动后再更新";

fn check(exe: &Path, read_only: impl FnOnce(&Path) -> std::io::Result<bool>) -> Outcome<()> {
    let bin = exe.parent().ok_or(LOCATION)?;
    let bundle = bin.parent().and_then(Path::parent).ok_or(LOCATION)?;
    if !exe.is_absolute()
        || !bin.ends_with("Contents/MacOS")
        || bundle.extension().is_none_or(|ext| ext != "app")
        || !exe.is_file()
        || !bundle.join("Contents/Info.plist").is_file()
    {
        return Err(LOCATION);
    }
    match read_only(bundle) {
        Ok(false) => Ok(()),
        Ok(true) => Err(READ_ONLY),
        Err(_) => Err("无法确认应用所在卷的状态，请重新启动后再试"),
    }
}

#[cfg(target_os = "macos")]
fn read_only(bundle: &Path) -> std::io::Result<bool> {
    use std::{fs::File, mem::MaybeUninit, os::fd::AsRawFd};

    // Check the mount flag, not the folder name or Unix mode bits. A writable
    // external volume is valid. Leave normal permission handling to Tauri.
    let dir = File::open(bundle)?;
    let mut info = MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: dir stays open and fstatvfs initializes info on success.
    if unsafe { libc::fstatvfs(dir.as_raw_fd(), info.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: the call above succeeded.
    Ok(unsafe { info.assume_init() }.f_flag & libc::ST_RDONLY != 0)
}

#[cfg(target_os = "macos")]
pub(super) fn preflight() -> Outcome<()> {
    let exe = tauri::utils::platform::current_exe().map_err(|_| LOCATION)?;
    check(&exe, read_only)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::updater::{target, validate, Version, RELEASES};
    use serde_json::json;
    use std::fs;

    #[test]
    fn only_a_complete_bundle_on_a_writable_volume_can_update() {
        let root = tempfile::tempdir().unwrap();
        let app = root.path().join("Volumes/测试盘/Renamed.app");
        let exe = app.join("Contents/MacOS/quota-deck-tauri");
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, b"synthetic").unwrap();
        assert_eq!(check(&exe, |_| Ok(false)), Err(LOCATION));
        fs::write(app.join("Contents/Info.plist"), b"fixture").unwrap();
        assert_eq!(
            check(&exe, |path| {
                assert_eq!(path, app);
                Ok(false)
            }),
            Ok(())
        );
        assert_eq!(check(&exe, |_| Ok(true)), Err(READ_ONLY));
        assert!(check(&exe, |_| Err(std::io::ErrorKind::NotFound.into())).is_err());
        #[cfg(target_os = "macos")]
        check(&exe, read_only).unwrap();

        let loose = root.path().join("quota-deck-tauri");
        fs::write(&loose, b"synthetic").unwrap();
        assert_eq!(check(&loose, |_| Ok(false)), Err(LOCATION));
        fs::rename(&app, app.with_extension("old")).unwrap();
        assert_eq!(check(&exe, |_| Ok(false)), Err(LOCATION));
        assert_eq!(
            check(
                &app.with_extension("old")
                    .join("Contents/MacOS/quota-deck-tauri"),
                |_| Ok(false)
            ),
            Err(LOCATION)
        );
    }

    #[test]
    fn each_mac_build_requires_its_own_archive_even_when_both_are_listed() {
        let current = Version::new(1, 0, 0);
        let mut release = json!({"version":"1.0.1","platforms":{}});
        let builds = [
            ("aarch64", "darwin-aarch64", "arm64"),
            ("x86_64", "darwin-x86_64", "x64"),
        ];
        for (_, key, suffix) in builds {
            release["platforms"][key] = json!({
                "url": format!("{RELEASES}/download/v1.0.1/Quota-Deck-1.0.1-macos-{suffix}.app.tar.gz"),
                "signature": "fixture"
            });
        }
        for (arch, key, suffix) in builds {
            let spec = target("macos", arch).unwrap();
            assert_eq!(spec.0, key);
            assert_eq!(
                validate(&release, &current, spec).unwrap().unwrap(),
                format!("Quota-Deck-1.0.1-macos-{suffix}.app.tar.gz")
            );
            let mut wrong = release.clone();
            wrong["platforms"].as_object_mut().unwrap().remove(key);
            assert!(validate(&wrong, &current, spec).is_err());
            let other = builds.iter().find(|b| b.0 != arch).unwrap().1;
            wrong["platforms"][key] = release["platforms"][other].clone();
            assert!(validate(&wrong, &current, spec).is_err());
            wrong["platforms"][key]["url"] = json!(format!(
                "{RELEASES}/download/v1.0.1/Quota-Deck-1.0.1-macos-{suffix}.dmg"
            ));
            assert!(validate(&wrong, &current, spec).is_err());
        }
    }
}
