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
const LEGACY: &str = "Quota Deck.lnk";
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
        change(&folder, exe, expected, approved)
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
        if path.file_name() != Some(LEGACY.as_ref())
            && !MARK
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

// StartupApproved is keyed by filename. Never write it or bypass a disabled entry.
fn approved(name: &str) -> Result<bool> {
    use windows_sys::{
        core::w,
        Win32::{Foundation::ERROR_FILE_NOT_FOUND, System::Registry::*},
    };
    let name = HSTRING::from(name);
    let mut data = [0u8; 12];
    let mut size = data.len() as u32;
    let code = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            w!(r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder"),
            name.as_ptr(),
            RRF_RT_REG_BINARY,
            std::ptr::null_mut(),
            data.as_mut_ptr().cast(),
            &mut size,
        )
    };
    match code {
        ERROR_FILE_NOT_FOUND => Ok(true),
        0 => approval_state(&data[..size as usize]),
        _ => Err(std::io::Error::from_raw_os_error(code as i32).into()),
    }
}

fn approval_state(data: &[u8]) -> Result<bool> {
    match data {
        [2 | 6, 0, 0, 0, ..] if data.len() == 12 => Ok(true),
        [3 | 7, 0, 0, 0, ..] if data.len() == 12 => Ok(false),
        _ => Err(windows::core::Error::new(
            windows::Win32::Foundation::E_FAIL,
            "无法确认系统启动权限",
        )),
    }
}

#[test]
fn startup_approval() {
    let mut data = [0; 12];
    assert!(approval_state(&data).is_err());
    for state in [2, 3, 6, 7] {
        data[0] = state;
        assert_eq!(approval_state(&data).unwrap(), matches!(state, 2 | 6));
    }
    assert!(approval_state(&data[..4]).is_err());
}

fn snapshot(folder: &Path, exe: &Path, allowed: fn(&str) -> Result<bool>) -> Result<Value> {
    let mut current = inspect(&folder.join(NAME), exe)?;
    let legacy = inspect(&folder.join(LEGACY), exe)?;
    // An unmarked legacy link belongs to us only while it targets this executable.
    if legacy["state"] != "off" && legacy["state"] != "on" {
        return Ok(json!({"state":"conflict","exe":exe}));
    }
    let old = legacy["state"] == "on";
    let managed = current["state"] != "off";
    if old && managed && current["state"] != "on" {
        return Ok(json!({"state":"conflict","exe":exe}));
    }
    if old {
        current["legacy"] = json!(true);
        current["managed"] = json!(managed);
        current["state"] = json!(if managed { "duplicate" } else { "on" });
    }
    let disabled = match current["state"].as_str() {
        Some("on") => !allowed(if old { LEGACY } else { NAME })?,
        Some("duplicate" | "off") => !allowed(NAME)? || !allowed(LEGACY)?,
        _ => false,
    };
    if disabled {
        current["state"] = json!("disabled");
    }
    Ok(current)
}

fn change(
    folder: &Path,
    exe: &Path,
    expected: Option<Value>,
    allowed: fn(&str) -> Result<bool>,
) -> Result<Value> {
    let path = folder.join(NAME);
    let current = snapshot(folder, exe, allowed)?;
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
        Some("on" | "duplicate" | "missing") => {
            if current["legacy"] == true {
                fs::remove_file(folder.join(LEGACY))?;
            }
            if current["managed"] != false {
                fs::remove_file(&path)?;
            }
        }
        _ => {
            return Err(windows::core::Error::new(
                windows::Win32::Foundation::E_FAIL,
                "请先检查现有启动项",
            ))
        }
    }
    snapshot(folder, exe, allowed)
}

#[test]
fn legacy_login_links() {
    apartment(|| {
        let folder =
            std::env::temp_dir().join(format!("旧启动项 {:?}", windows::core::GUID::new()?));
        fs::create_dir(&folder)?;
        let exe = folder.join("Quota Deck.exe");
        fs::write(&exe, [])?;
        let legacy = folder.join(LEGACY);
        let managed = folder.join(NAME);
        let save = |target: &Path, args: &str| unsafe {
            let item = link()?;
            item.SetPath(&HSTRING::from(target))?;
            if !args.is_empty() {
                item.SetArguments(&HSTRING::from(args))?;
            }
            item.cast::<IPersistFile>()?
                .Save(&HSTRING::from(legacy.as_path()), true)
        };
        let apply = |expected| change(&folder, &exe, expected, |_| Ok(true));
        let off = apply(None)?;
        let foreign = folder.join("Other.exe");
        for (target, args) in [(&foreign, ""), (&exe, "--other")] {
            save(target, args)?;
            let conflict = apply(None)?;
            assert_eq!(conflict["state"], "conflict");
            assert!(apply(Some(conflict)).is_err());
            assert!(legacy.exists() && !managed.exists());
        }
        save(&exe, "")?;
        let bytes = fs::read(&legacy)?;
        let on = apply(None)?;
        assert_eq!(on["state"], "on");
        assert!(apply(Some(off)).is_err());
        assert_eq!(
            change(&folder, &exe, None, |name| Ok(name != LEGACY))?["state"],
            "disabled"
        );
        assert!(change(&folder, &exe, Some(on.clone()), |_| Ok(false)).is_err());
        assert_eq!(fs::read(&legacy)?, bytes);
        let off = apply(Some(on))?;
        assert_eq!(off["state"], "off");
        assert_eq!(apply(Some(off))?["state"], "on");
        assert!(managed.exists() && !legacy.exists());
        save(&exe, "")?;
        let both = apply(None)?;
        assert_eq!(both["state"], "duplicate");
        assert_eq!(apply(Some(both))?["state"], "off");
        fs::remove_file(exe)?;
        fs::remove_dir(folder)?;
        Ok(())
    })
    .unwrap();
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
        let change =
            |folder: &Path, exe: &Path, expected| change(folder, exe, expected, |_| Ok(true));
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
