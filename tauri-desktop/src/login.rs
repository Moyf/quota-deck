use serde_json::{json, Value};

#[cfg(target_os = "macos")]
mod apple;
#[cfg(windows)]
mod shortcut;

// The CLI enables tauri/custom-protocol directly, without our forwarding feature.
pub(super) fn preview(temporary: bool, smoke: bool) -> bool {
    cfg!(any(debug_assertions, test)) || tauri::is_dev() || temporary || smoke
}

// Only accept a snapshot for comparison. The renderer never supplies a path to write.
#[tauri::command]
pub fn login_item(
    window: tauri::WebviewWindow,
    expected: Option<Value>,
    manage: Option<bool>,
) -> Result<Value, String> {
    if window.label() != "settings" {
        return Err("仅可从设置窗口操作".into());
    }
    let exe = std::env::current_exe().map_err(|_| "无法定位程序")?;
    if preview(
        exe.canonicalize()
            .ok()
            .zip(std::env::temp_dir().canonicalize().ok())
            .is_none_or(|(p, tmp)| p.starts_with(tmp)),
        std::env::args_os().any(|a| a == "--smoke-test"),
    ) {
        return Ok(json!({"state":"preview"}));
    }
    #[cfg(windows)]
    let _ = manage;
    #[cfg(windows)]
    return shortcut::run(&exe, expected).map_err(|e| e.to_string());
    #[cfg(target_os = "macos")]
    return apple::run(expected, manage == Some(true));
    #[cfg(not(any(windows, target_os = "macos")))]
    Ok(json!({"state":"preview"}))
}
