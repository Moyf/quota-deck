//! Native capabilities behind the upstream settings page and tray.
use crate::{desktop::profile_dir, shell};
use quota_deck_rust::extra_service::{AuthHeader, ExtraService, SlotDraft, SupplierDraft};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};

#[cfg(windows)]
pub(crate) struct StartupWebview(pub Option<String>);

// Only send known descriptions, version numbers and numeric errors to the widget.
// Raw platform messages may contain local profile paths or URLs.
fn settings_error(stage: &str, err: tauri::Error) -> Value {
    use tauri::Error::{self, Runtime};
    use tauri_runtime::Error as Native;
    let retry = "请重试，若仍失败请重启 Quota Deck";
    let detail = match err {
        Error::WindowLabelAlreadyExists(_) | Error::WebviewLabelAlreadyExists(_) => {
            "设置窗口正在打开或关闭，请稍后重试".to_string()
        }
        Error::AssetNotFound(_) => "缺少设置页面文件，请重新安装 Quota Deck".to_string(),
        Runtime(Native::WebviewRuntimeNotInstalled) if cfg!(windows) => {
            "找不到 WebView2，请安装或修复 WebView2 运行时".to_string()
        }
        Runtime(Native::CreateWebview(inner)) => {
            let engine = if cfg!(windows) { "WebView2" } else { "WebView" };
            let mut reason = format!("{engine} 初始化失败");
            if let Some(code) = inner
                .to_string()
                .split(|c: char| !c.is_ascii_alphanumeric())
                .find(|s| {
                    s.len() == 10
                        && s.starts_with("0x")
                        && s[2..].bytes().all(|b| b.is_ascii_hexdigit())
                })
            {
                reason.push_str(&format!("（{code}）"));
            }
            format!("{reason}，请重启 Quota Deck 后重试")
        }
        Runtime(Native::CreateWindow) => format!("系统未能创建窗口，{retry}"),
        Runtime(Native::WindowNotFound) => format!("窗口已关闭，{retry}"),
        Runtime(
            Native::FailedToSendMessage | Native::FailedToReceiveMessage | Native::EventLoopClosed,
        ) => "窗口通信失败，请重启 Quota Deck".to_string(),
        Error::Io(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            "系统拒绝访问，请检查应用权限".to_string()
        }
        Error::Io(e) => e.raw_os_error().map_or_else(
            || retry.to_string(),
            |code| format!("系统错误 {code}，{retry}"),
        ),
        _ => retry.to_string(),
    };
    json!({"settingsError": format!("{stage}：{detail}")})
}

#[cfg(any(windows, test))]
fn version_change(start: Option<&str>, now: Option<&str>) -> Option<String> {
    let valid = |s: &&str| {
        s.len() <= 32
            && s.split('.').count() == 4
            && s.split('.')
                .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    };
    let (a, b) = (start.filter(valid)?, now.filter(valid)?);
    (a != b).then(|| format!("WebView2 版本已变化（{a} → {b}）"))
}

fn create_error(_app: &AppHandle, err: tauri::Error) -> Value {
    #[cfg(windows)]
    if matches!(
        &err,
        tauri::Error::Runtime(
            tauri_runtime::Error::CreateWebview(_) | tauri_runtime::Error::CreateWindow
        )
    ) {
        let startup = _app.state::<StartupWebview>();
        if let Some(change) = version_change(
            startup.0.as_deref(),
            tauri::webview_version().ok().as_deref(),
        ) {
            return settings_error(&format!("设置窗口创建失败，{change}"), err);
        }
    }
    settings_error("设置窗口创建失败", err)
}

fn show_settings(w: &tauri::WebviewWindow) -> Result<(), Value> {
    w.show()
        .map_err(|e| settings_error("设置窗口显示失败", e))?;
    w.set_focus()
        .map_err(|e| settings_error("设置窗口已显示，但无法置前", e))
}

#[tauri::command]
pub async fn open_settings(app: AppHandle) -> Result<(), Value> {
    if let Some(w) = app.get_webview_window("settings") {
        w.unminimize()
            .map_err(|e| settings_error("设置窗口还原失败", e))?;
        return show_settings(&w);
    }
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| json!({"settingsError": "无法打开设置：找不到主窗口，请重启 Quota Deck"}))?;
    crate::dock::expand(&main);
    let popup =
        WebviewWindowBuilder::new(&app, "settings", WebviewUrl::App("settings.html".into()))
            .title("Quota Deck 设置")
            .inner_size(512., 640.)
            .min_inner_size(360., 320.)
            .visible(false)
            .resizable(true)
            .decorations(false)
            .maximizable(false)
            .skip_taskbar(true)
            .parent(&main)
            .map_err(|e| settings_error("设置窗口绑定主窗口失败", e))?
            .build()
            .map_err(|e| create_error(&app, e))?;
    if let (Ok(Some(m)), Ok(p), Ok(s)) = (
        main.current_monitor(),
        main.outer_position(),
        main.outer_size(),
    ) {
        let a = m.work_area();
        let scale = m.scale_factor();
        let width = ((512. * scale) as u32).min(a.size.width);
        let height = ((640. * scale) as u32).min(a.size.height);
        let right = a.position.x + (a.size.width - width) as i32;
        let bottom = a.position.y + (a.size.height - height) as i32;
        let gap = (8. * scale) as i32;
        let left = p.x - width as i32 - gap;
        let x = if left >= a.position.x {
            left
        } else {
            (p.x + s.width as i32 + gap).min(right)
        };
        let y = (p.y + s.height as i32 - height as i32).clamp(a.position.y, bottom);
        let _ = popup.set_size(PhysicalSize::new(width, height));
        let _ = popup.set_position(PhysicalPosition::new(x.clamp(a.position.x, right), y));
    }
    shell::restore(&popup);
    let handle = popup.clone();
    popup.on_window_event(move |e| {
        if matches!(e, tauri::WindowEvent::CloseRequested { .. }) {
            let _ = shell::save(&handle);
        }
    });
    show_settings(&popup)
}

fn provider_label(id: &str) -> Option<String> {
    (id.len() <= 40
        && id.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && id != "constructor")
        .then(|| format!("provider-{id}"))
}

#[tauri::command]
pub async fn open_provider_settings(window: tauri::WebviewWindow, id: String) -> Result<(), Value> {
    let app = window.app_handle();
    let label = provider_label(&id)
        .filter(|_| window.label() == "settings")
        .ok_or_else(|| json!({"settingsError":"无效的供应商设置请求"}))?;
    if let Some(w) = app.get_webview_window(&label) {
        w.unminimize().map_err(|e| settings_error("窗口还原失败", e))?;
        return show_settings(&w);
    }
    let height = match id.as_str() {
        "codex" => 340.,
        "glm" => 300.,
        _ => 650.,
    };
    let popup = WebviewWindowBuilder::new(app, label, WebviewUrl::App("settings.html".into()))
        .title("Quota Deck · 供应商设置")
        .inner_size(472., height)
        .min_inner_size(360., 260.)
        .decorations(false)
        .visible(false)
        .build()
        .map_err(|e| create_error(app, e))?;
    if let (Ok(Some(m)), Ok(p), Ok(s)) = (
        window.current_monitor(),
        window.outer_position(),
        window.outer_size(),
    ) {
        let a = m.work_area();
        let scale = m.scale_factor();
        let width = ((472. * scale) as u32).min(a.size.width);
        let height = ((height * scale) as u32).min(a.size.height);
        let right = a.position.x + (a.size.width - width) as i32;
        let bottom = a.position.y + (a.size.height - height) as i32;
        let gap = (10. * scale) as i32;
        let x = p.x + s.width as i32 + gap;
        let left = p.x - width as i32 - gap;
        let x = if x > right && left >= a.position.x { left } else { x };
        let _ = popup.set_size(PhysicalSize::new(width, height));
        let _ = popup.set_position(PhysicalPosition::new(
            x.clamp(a.position.x, right),
            p.y.clamp(a.position.y, bottom),
        ));
    }
    show_settings(&popup)
}

// The editor exchanges only the fields supported by the shared lossless draft.
// Missing fields must not silently disable a previously configured window.
fn parse_draft(draft: &Value) -> Result<SupplierDraft, &'static str> {
    fn field(row: &Value, key: &str) -> Result<String, &'static str> {
        row[key]
            .as_str()
            .filter(|value| value.len() <= 2048)
            .map(str::to_owned)
            .ok_or("供应商字段缺失或过长")
    }
    fn slot(row: &Value) -> Result<SlotDraft, &'static str> {
        Ok(SlotDraft {
            used: field(row, "used")?,
            limit: field(row, "limit")?,
            reset: field(row, "reset")?,
            hours: field(row, "hours")?,
        })
    }
    let optional = |key: &str| match draft.get(key) {
        Some(Value::Null) => Ok(None),
        Some(row) => slot(row).map(Some),
        None => Err("供应商窗口配置不完整"),
    };
    let header = match field(draft, "header")?.as_str() {
        "bearer" => AuthHeader::Bearer,
        "raw" => AuthHeader::Authorization,
        "api" => AuthHeader::ApiKey,
        _ => return Err("认证方式无效"),
    };
    Ok(SupplierDraft {
        name: field(draft, "name")?,
        url: field(draft, "url")?,
        allow_local: draft["allowLocal"] == true,
        header,
        primary: slot(&draft["primary"])?,
        prepaid: draft.get("prepaid").cloned(),
        weekly: optional("weekly")?,
        monthly: optional("monthly")?,
    })
}

fn editor_fields(draft: &SupplierDraft) -> Value {
    let slot =
        |s: &SlotDraft| json!({"used":s.used, "limit":s.limit, "reset":s.reset, "hours":s.hours});
    let header = match draft.header {
        AuthHeader::Bearer => "bearer",
        AuthHeader::Authorization => "raw",
        AuthHeader::ApiKey => "api",
    };
    let mut fields = json!({
        "name":draft.name, "url":draft.url, "header":header,
        "primary":slot(&draft.primary),
        "weekly":draft.weekly.as_ref().map(slot),
        "monthly":draft.monthly.as_ref().map(slot)
    });
    if draft.allow_local {
        fields["allowLocal"] = json!(true);
    }
    if let Some(spec) = &draft.prepaid {
        fields["prepaid"] = spec.clone();
    }
    fields
}

#[tauri::command]
pub fn add_source(
    app: AppHandle,
    service: tauri::State<'_, ExtraService>,
    draft: Value,
) -> Result<Value, &'static str> {
    service.add_source(&profile_dir(&app)?, &parse_draft(&draft)?)
}

#[tauri::command]
pub fn source_draft(
    app: AppHandle,
    service: tauri::State<'_, ExtraService>,
    id: String,
    revision: String,
) -> Result<Value, &'static str> {
    let draft = service.source_draft(&profile_dir(&app)?, &id, &revision)?;
    Ok(editor_fields(&draft))
}

#[tauri::command]
pub fn edit_source(
    app: AppHandle,
    service: tauri::State<'_, ExtraService>,
    id: String,
    revision: String,
    draft: Value,
) -> Result<(), &'static str> {
    service.edit_source(&profile_dir(&app)?, &id, &revision, &parse_draft(&draft)?)?;
    crate::desktop::invalidate_source(&app, &id);
    Ok(())
}

#[tauri::command]
pub fn delete_source(
    app: AppHandle,
    service: tauri::State<'_, ExtraService>,
    id: String,
    revision: String,
) -> Result<(), &'static str> {
    service.delete_source(&profile_dir(&app)?, &id, &revision)?;
    crate::desktop::invalidate_source(&app, &id);
    Ok(())
}

#[cfg(target_os = "macos")]
pub(crate) fn open_macos(target: &std::ffi::OsStr) -> Result<(), &'static str> {
    // Only called with native paths or URLs already validated by the core.
    if std::process::Command::new("/usr/bin/open")
        .arg("--")
        .arg(target)
        .status()
        .is_ok_and(|s| s.success())
    {
        Ok(())
    } else {
        Err("无法打开目标")
    }
}

#[tauri::command]
pub async fn widget_action(app: AppHandle, action: String) -> Result<(), &'static str> {
    let main = app.get_webview_window("main").ok_or("主窗口不可用")?;
    match action.as_str() {
        "reset" => {
            crate::dock::detach(&main)?;
            let _ = main.set_size(tauri::LogicalSize::new(440., 390.));
            let _ = main.center();
            #[cfg(any(windows, target_os = "macos"))]
            shell::show(&app);
            #[cfg(not(any(windows, target_os = "macos")))]
            let _ = main.show();
            shell::save(&main).map_err(|_| "窗口布局保存失败")?;
        }
        #[cfg(any(windows, target_os = "macos"))]
        "show" => shell::show(&app),
        "hide" => {
            let _ = main.close();
        }
        "quit" => shell::quit(&app, quota_deck_rust::diagnostics::Event::WidgetQuit),
        #[cfg(any(windows, target_os = "macos"))]
        "app" | "data" | "config" | "github" | "glm" | "tibo" => {
            #[cfg(windows)]
            use windows_sys::Win32::UI::{
                Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL,
            };
            let target = match action.as_str() {
                "glm" => std::path::PathBuf::from("https://www.bigmodel.cn/"),
                "github" => std::path::PathBuf::from("https://github.com/Moyf/quota-deck"),
                "tibo" => std::path::PathBuf::from("https://x.com/thsottiaux"),
                "app" => std::env::current_exe()
                    .ok()
                    .and_then(|p| p.parent().map(|p| p.to_owned()))
                    .ok_or("程序目录不可用")?,
                "config" => {
                    let root = profile_dir(&app)?;
                    std::fs::create_dir_all(&root).map_err(|_| "无法创建数据目录")?;
                    let path = root.join("extra-providers.json");
                    match std::fs::File::create_new(&path) {
                        Ok(mut f) => {
                            use std::io::Write;
                            f.write_all(br#"{"providers":[]}"#)
                                .map_err(|_| "无法初始化配置")?;
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                        Err(_) => return Err("无法打开配置"),
                    }
                    path
                }
                _ => profile_dir(&app)?,
            };
            #[cfg(target_os = "macos")]
            open_macos(target.as_os_str())?;
            #[cfg(windows)]
            {
                use std::os::windows::ffi::OsStrExt;
                let path: Vec<u16> = target.as_os_str().encode_wide().chain([0]).collect();
                let verb: Vec<u16> = "open".encode_utf16().chain([0]).collect();
                // SAFETY: fixed destinations only, never a URL or command supplied by the webview.
                let result = unsafe {
                    ShellExecuteW(
                        std::ptr::null_mut(),
                        verb.as_ptr(),
                        path.as_ptr(),
                        std::ptr::null(),
                        std::ptr::null(),
                        SW_SHOWNORMAL,
                    )
                };
                if result as isize <= 32 {
                    return Err("无法打开目标");
                }
            }
        }
        _ => return Err("不支持的操作"),
    }
    Ok(())
}

#[cfg(any(windows, target_os = "macos"))]
fn append_item(
    app: &AppHandle,
    item: &Value,
    depth: usize,
    append: &dyn Fn(&dyn tauri::menu::IsMenuItem<tauri::Wry>) -> tauri::Result<()>,
) -> tauri::Result<()> {
    use tauri::menu::{CheckMenuItem, MenuItem, Submenu};
    let label = item["label"]
        .as_str()
        .unwrap_or_default()
        .replace('&', "&&");
    let enabled = item["enabled"] == true;
    if let Some(children) = item["children"].as_array().filter(|_| depth < 3) {
        let menu = Submenu::new(app, label, enabled)?;
        for child in children.iter().take(128) {
            append_item(app, child, depth + 1, &|v| menu.append(v))?;
        }
        return append(&menu);
    }
    let Some(key) = item["key"].as_str() else {
        return append(&MenuItem::new(app, label, false, None::<&str>)?);
    };
    let id = format!("action:{key}");
    if let Some(checked) = item["checked"].as_bool() {
        append(&CheckMenuItem::with_id(
            app,
            id,
            label,
            enabled,
            checked,
            None::<&str>,
        )?)
    } else {
        append(&MenuItem::with_id(app, id, label, enabled, None::<&str>)?)
    }
}

#[cfg(any(windows, target_os = "macos"))]
pub(crate) fn append_actions(
    app: &AppHandle,
    menu: &tauri::menu::Menu<tauri::Wry>,
    items: &[Value],
) -> tauri::Result<()> {
    use tauri::menu::PredefinedMenuItem;
    for item in items.iter().take(32) {
        if matches!(
            item["id"].as_str(),
            Some("visible" | "appearance" | "settings")
        ) {
            menu.append(&PredefinedMenuItem::separator(app)?)?;
        }
        append_item(app, item, 0, &|v| menu.append(v))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn sync_tray(app: AppHandle, items: Vec<Value>, summary: String) -> Result<(), String> {
    #[cfg(any(windows, target_os = "macos"))]
    if let Some(tray) = app.tray_by_id("widget") {
        use tauri::menu::{Menu, MenuItem};
        let error = |_: tauri::Error| "托盘菜单不可用".to_string();
        let menu = Menu::new(&app).map_err(error)?;
        let show =
            MenuItem::with_id(&app, "show", "显示面板", true, None::<&str>).map_err(error)?;
        menu.append(&show).map_err(error)?;
        append_actions(&app, &menu, &items).map_err(error)?;
        tray.set_menu(Some(menu)).map_err(error)?;
        tray.set_tooltip(Some(summary)).map_err(error)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supplier_windows_are_keyed_by_provider_id_only() {
        for id in ["codex", "glm", "custom-123"] {
            assert_eq!(provider_label(id), Some(format!("provider-{id}")));
        }
        for id in ["", "constructor", "../settings", "bad?id", "1", &"a".repeat(41)] {
            assert_eq!(provider_label(id), None);
        }
    }

    #[test]
    fn settings_errors_only_expose_safe_details() {
        let inner = std::io::Error::other("WebView2 error: private-profile (0x8007139F)");
        let err = tauri::Error::Runtime(tauri_runtime::Error::CreateWebview(Box::new(inner)));
        let msg = settings_error("设置窗口创建失败", err);
        let text = msg["settingsError"].as_str().unwrap();
        assert!(text.contains("创建失败") && text.contains("0x8007139F") && text.contains("重启"));
        assert!(!text.contains("private-profile"));
        let e = tauri::Error::WindowLabelAlreadyExists("secret".into());
        let msg = settings_error("设置窗口创建失败", e);
        assert!(msg["settingsError"].as_str().unwrap().contains("稍后重试"));
        assert!(!msg.to_string().contains("secret"));
    }

    #[test]
    fn version_change_requires_two_distinct_known_versions() {
        let old = Some("158.0.1.0");
        assert!(version_change(old, Some("159.0.2.0"))
            .unwrap()
            .contains("158.0.1.0 → 159.0.2.0"));
        assert!(version_change(old, old).is_none());
        assert!(version_change(None, old).is_none());
        assert!(version_change(old, Some("invalid")).is_none());
    }

    #[test]
    fn editor_round_trip_requires_explicit_window_removal() {
        let mut fields = json!({
            "name":"Example", "url":"https://example.org/usage", "header":"api",
            "primary":{"used":"data.0.used","limit":"data.0.limit","reset":"reset","hours":"5"},
            "weekly":{"used":"weekly","limit":"","reset":"week_reset","hours":"168"},
            "monthly":{"used":"monthly","limit":"","reset":"month_reset","hours":"720"}
        });
        let draft = parse_draft(&fields).unwrap();
        assert!(draft.preview().is_ok());
        assert_eq!(editor_fields(&draft), fields);
        fields["allowLocal"] = json!(true);
        fields["url"] = json!("http://localhost:18080/quota");
        let local = parse_draft(&fields).unwrap();
        assert!(local.preview().is_ok());
        assert_eq!(editor_fields(&local), fields);
        fields.as_object_mut().unwrap().remove("weekly");
        assert!(parse_draft(&fields).is_err());
        fields["weekly"] = Value::Null;
        assert_eq!(editor_fields(&parse_draft(&fields).unwrap()), fields);
        fields["prepaid"] = json!({"mode":"manual","total":200,"unit":"核时"});
        fields["primary"] = json!({"used":"data.used","limit":"","reset":"","hours":""});
        let wallet = parse_draft(&fields).unwrap();
        assert_eq!(editor_fields(&wallet), fields);
        assert_eq!(wallet.preview().unwrap()["prepaid"], fields["prepaid"]);
    }
}
