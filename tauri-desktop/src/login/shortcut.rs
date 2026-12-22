use super::*;
use std::{
    ffi::OsString,
    fs,
    os::windows::ffi::OsStringExt,
    path::{Path, PathBuf},
};
use windows::{
    core::{Interface, Result, HSTRING},
    Win32::{Storage::FileSystem::MoveFileW, System::Com::*, UI::Shell::*},
};

const NAME: &str = "Quota Deck Login.lnk";
const MARK: &str = "io.github.moyf.quota-deck-rust/login";

// Balance COM initialization on the same thread, including error paths.
fn apartment<T>(work: impl FnOnce() -> Result<T>) -> Result<T> {
    unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()? };
    let result = work();
    unsafe { CoUninitialize() };
    result
}

pub(super) fn run(exe: &Path, expected: Option<Value>) -> Result<Value> {
    apartment(|| unsafe {
        let ptr = SHGetKnownFolderPath(&FOLDERID_Startup, KF_FLAG_DEFAULT, None)?;
        let folder = PathBuf::from(OsString::from_wide(ptr.as_wide()));
        CoTaskMemFree(Some(ptr.0.cast()));
        change(&folder, exe, expected)
    })
}

fn link() -> Result<IShellLinkW> {
    unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER) }
}

fn inspect(path: &Path, exe: &Path) -> Result<Value> {
    let mut status = json!({"state":"off","exe":exe});
    let meta = match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(status),
        result => result?,
    };
    status["state"] = json!("conflict");
    if !meta.is_file() {
        return Ok(status);
    }
    let item = link()?;
    let file: IPersistFile = item.cast()?;
    let mut buf = vec![0u16; 32768];
    unsafe {
        if file.Load(&HSTRING::from(path), STGM_READ).is_err() {
            return Ok(status);
        }
        item.GetDescription(&mut buf)?;
        if !MARK
            .encode_utf16()
            .chain([0])
            .eq(buf.iter().copied().take(MARK.len() + 1))
        {
            return Ok(status);
        }
        buf.fill(0);
        item.GetArguments(&mut buf)?;
        if buf[0] != 0 {
            return Ok(status);
        }
        item.GetPath(&mut buf, std::ptr::null_mut(), SLGP_RAWPATH.0 as u32)?;
    }
    let target = PathBuf::from(OsString::from_wide(buf.split(|c| *c == 0).next().unwrap()));
    if !target.is_absolute() {
        return Ok(status);
    }
    status["target"] = json!(target);
    status["state"] = json!(if target == exe
        || target
            .canonicalize()
            .is_ok_and(|p| exe.canonicalize().is_ok_and(|q| p == q))
    {
        "on"
    } else if target.try_exists()? {
        "other"
    } else {
        "missing"
    });
    Ok(status)
}

fn create(folder: &Path, exe: &Path, path: &Path) -> Result<()> {
    let item = link()?;
    let file: IPersistFile = item.cast()?;
    // Stage outside the list of startup files and publish without replacing a concurrent addition.
    let dir = folder.join(format!(".qd-{}", windows::core::GUID::new()?.to_u128()));
    fs::create_dir(&dir)?;
    let tmp = dir.join(NAME);
    let result = (|| unsafe {
        item.SetPath(&HSTRING::from(exe))?;
        item.SetDescription(&HSTRING::from(MARK))?;
        file.Save(&HSTRING::from(tmp.as_path()), true)?;
        if inspect(&tmp, exe)?["state"] != "on" {
            return Err(windows::core::Error::new(
                windows::Win32::Foundation::E_FAIL,
                "快捷方式目标校验失败",
            ));
        }
        MoveFileW(&HSTRING::from(tmp.as_path()), &HSTRING::from(path))
    })();
    let _ = fs::remove_file(tmp);
    let _ = fs::remove_dir(dir);
    result
}

fn change(folder: &Path, exe: &Path, expected: Option<Value>) -> Result<Value> {
    let path = folder.join(NAME);
    let current = inspect(&path, exe)?;
    let Some(before) = expected else {
        return Ok(current);
    };
    if before != current {
        return Err(windows::core::Error::new(
            windows::Win32::Foundation::E_FAIL,
            "启动项已变化，请重新确认",
        ));
    }
    match current["state"].as_str() {
        Some("off") => create(folder, exe, &path)?,
        Some("on" | "missing") => fs::remove_file(&path)?,
        _ => {
            return Err(windows::core::Error::new(
                windows::Win32::Foundation::E_FAIL,
                "请先检查现有启动项",
            ))
        }
    }
    inspect(&path, exe)
}

#[test]
fn isolated_login_links() {
    apartment(|| {
        let folder =
            std::env::temp_dir().join(format!("配额 Deck {:?}", windows::core::GUID::new()?));
        fs::create_dir(&folder)?;
        let a = folder.join("版本 1.exe");
        let b = folder.join("版本 2.exe");
        fs::write(&a, [])?;
        fs::write(&b, [])?;
        let read = |exe: &Path| change(&folder, exe, None);
        let off = read(&a)?;
        let on = change(&folder, &a, Some(off.clone()))?;
        assert_eq!(on["state"], "on");
        assert_eq!(read(&b)?["state"], "other");
        assert!(change(&folder, &b, Some(read(&b)?)).is_err());
        fs::remove_file(&a)?;
        let missing = read(&b)?;
        assert_eq!(missing["state"], "missing");
        change(&folder, &b, Some(missing))?;
        change(&folder, &b, Some(read(&b)?))?;
        change(&folder, &b, Some(read(&b)?))?;
        let path = folder.join(NAME);
        fs::write(&path, b"foreign")?;
        assert!(change(&folder, &a, Some(off)).is_err());
        assert_eq!(read(&a)?["state"], "conflict");
        assert_eq!(fs::read(&path)?, b"foreign");
        fs::remove_file(path)?;
        fs::remove_file(b)?;
        fs::remove_dir(folder)?;
        Ok(())
    })
    .unwrap();
}
