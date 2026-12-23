use super::*;

extern "C" {
    fn qd_login(action: i32) -> i32;
}

fn status(action: i32) -> Result<Value, String> {
    let state = match unsafe { qd_login(action) } {
        0 => "off",
        1 => "on",
        2 => "approval",
        3 => "manual",
        4 => "legacy",
        _ => return Err("系统未接受更改，请在系统设置的登录项中检查".into()),
    };
    Ok(json!({"state":state}))
}

pub(super) fn run(expected: Option<Value>, manage: bool) -> Result<Value, String> {
    let current = status(-1)?;
    if manage {
        if current["state"] == "legacy" {
            crate::settings::open_macos(std::ffi::OsStr::new(
                "x-apple.systempreferences:com.apple.preference.users",
            ))?;
        } else {
            status(2)?;
        }
    } else if let Some(before) = expected {
        if before != current {
            return Err("登录项已变化，请重新确认".into());
        }
        return match current["state"].as_str() {
            Some("off") => status(1),
            Some("on" | "approval") => status(0),
            _ => Err("请在系统设置中管理登录项".into()),
        };
    }
    Ok(current)
}
