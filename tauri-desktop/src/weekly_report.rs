//! Account-scoped history only. Send chart points and aggregates, never the source records.
use chrono::{DateTime, Datelike, Days, Local, TimeZone};
use quota_app::Dataset;
use quota_deck_forecast::WeightedOptions;
use quota_model::{
    calendar::report_day_segments_with,
    history::{Span, WEEK},
    rate,
    report::{Cycle, CycleEnd},
    Meter,
};
use serde_json::{json, Value};

fn local(time: u64) -> Option<DateTime<Local>> {
    Some(DateTime::from_timestamp_millis(time.try_into().ok()?)?.with_timezone(&Local))
}

fn report_span(meter: &Meter, now: u64, range: &str) -> Option<Span> {
    if range == "cycles" {
        return Some(Span {
            start: now.saturating_sub(8 * WEEK),
            end: now,
            previous: false,
        });
    }
    if let Some(value) = range.strip_prefix("week") {
        let week = match value.as_bytes() {
            [digit @ b'1'..=b'8'] => u64::from(*digit - b'0'),
            _ => return None,
        };
        let end = meter
            .reset_at?
            .checked_sub(meter.period_ms?)?
            .min(now)
            .checked_sub((week - 1) * WEEK)?;
        return Some(Span {
            start: end.checked_sub(WEEK)?,
            end,
            previous: true,
        });
    }
    if range != "month" {
        return None;
    }
    // Calendar dates, including today. The first local midnight may be
    // ambiguous or missing in regions with a daylight-saving transition.
    let day = local(now)?.date_naive().checked_sub_days(Days::new(29))?;
    let lower = (0..24)
        .find_map(|h| {
            Local
                .from_local_datetime(&day.and_hms_opt(h, 0, 0)?)
                .earliest()
        })?
        .timestamp_millis()
        .try_into()
        .ok()?;
    (lower < now).then_some(Span {
        start: lower,
        end: now,
        previous: false,
    })
}

fn cycle_row(c: &Cycle) -> Value {
    let (kind, end) = match c.window_end {
        CycleEnd::Scheduled(t) => ("scheduled", Some(t)),
        CycleEnd::Early(t) => ("early", Some(t)),
        CycleEnd::Expected(t) => ("expected", Some(t)),
        CycleEnd::Between { by, .. } => ("uncertain", Some(by)),
        CycleEnd::OutsidePage => ("outside", None),
    };
    json!({"start":c.start,"end":c.end,"used":c.used,"complete":c.complete,
           "windowStart":c.window_start,"windowEnd":end,"endKind":kind,"reset":c.reset})
}

fn sections(
    dataset: &Dataset,
    now: u64,
    range: &str,
    smooth_minutes: u16,
    weighted: WeightedOptions,
) -> Vec<Value> {
    dataset
        .report_meters()
        .into_iter()
        .filter_map(|meter| {
            let span = report_span(&meter, now, range)?;
            let data = dataset.usage_report(&meter, span, weighted.gap_factor);
            if data.runs.is_empty() {
                return None;
            }
            let calendar = report_day_segments_with(span.end, span.duration(), now, |t| {
                let d = local(t)?;
                Some((d.year().try_into().ok()?, d.month() as u16, d.day() as u16))
            })?;
            let daily = rate::daily_usage(&data.runs, span, &calendar);
            let days: Vec<_> = calendar
                .into_iter()
                .map(|day| {
                    let sample = daily.iter().find(|d| d.start_ms == day.start_ms);
                    json!({
                        "date": day.label, "start": day.start_ms, "end": day.end_ms,
                        "used": sample.map(|d| d.used), "rate": sample.map(|d| d.rate)
                    })
                })
                .collect();
            let title = match meter.period_ms {
                Some(ms) if ms % 3_600_000 == 0 => {
                    format!("{} · {} 小时窗口", meter.label, ms / 3_600_000)
                }
                _ => meter.label,
            };
            let interval = format!(
                "{} 至 {}",
                local(span.start)?.format("%Y-%m-%d %H:%M"),
                local(span.end)?.format("%Y-%m-%d %H:%M")
            );
            let balance: Vec<Vec<_>> = data
                .runs
                .iter()
                .map(|r| r.iter().map(|p| (p.time, p.remaining)).collect())
                .collect();
            let rates =
                rate::measured_rates_tuned(&data.runs, smooth_minutes, weighted.rate_radius);
            let cycles: Vec<_> = data.cycles.iter().map(cycle_row).collect();
            Some(json!({
                "title": title, "range": interval, "start": span.start, "end": span.end,
                "days": days, "balance": balance, "rate": rates, "cycles": cycles,
                "averageCycleUsage": data.average_cycle_usage()
            }))
        })
        .collect()
}

#[cfg(feature = "desktop")]
use tauri::{Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn open_weekly_report(
    window: WebviewWindow,
    smooth_minutes: u16,
    weighted: WeightedOptions,
    light: bool,
    week: u8,
) -> Result<(), &'static str> {
    if window.label() != "main" {
        return Err("请从主窗口打开用量历史");
    }
    let prefs = json!({"week":week.clamp(1,8),"light":light,"smoothMinutes":smooth_minutes.min(240),"weighted":weighted});
    let pinned = window.is_always_on_top().unwrap_or(false);
    if let Some(report) = window.get_webview_window("report") {
        let _ = report.set_always_on_top(pinned);
        let _ = report.unminimize();
        report
            .eval(format!("window.loadReport({prefs})"))
            .map_err(|_| "无法更新用量历史")?;
        return report.set_focus().map_err(|_| "无法显示用量历史");
    }
    WebviewWindowBuilder::new(
        window.app_handle(),
        "report",
        WebviewUrl::App("report.html".into()),
    )
    .initialization_script(format!("window.reportPreferences={prefs};"))
    .title("Quota Deck · Codex 用量历史")
    .inner_size(720., 740.)
    .min_inner_size(410., 300.)
    .always_on_top(pinned)
    .center()
    .build()
    .map_err(|_| "无法打开用量历史")?;
    Ok(())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn weekly_report_data(
    window: WebviewWindow,
    state: tauri::State<'_, crate::desktop::AppState>,
    range: String,
    smooth_minutes: u16,
    weighted: WeightedOptions,
) -> Result<Vec<Value>, &'static str> {
    use std::sync::Arc;
    if window.label() != "report" {
        return Err("请从用量历史窗口查看");
    }
    let snapshot = state
        .snapshot
        .lock()
        .map_err(|_| "用量历史不可用")?
        .clone()
        .ok_or("暂无额度快照，请在主窗口刷新后重新打开用量历史。")?;
    let expected = Arc::downgrade(&snapshot);
    let data = tauri::async_runtime::spawn_blocking(move || {
        sections(
            &snapshot,
            quota_deck_rust::providers::clock(),
            &range,
            smooth_minutes,
            weighted,
        )
    })
    .await
    .map_err(|_| "无法计算用量历史")?;
    if !state
        .snapshot
        .lock()
        .map_err(|_| "用量历史不可用")?
        .as_ref()
        .is_some_and(|s| expected.ptr_eq(&Arc::downgrade(s)))
    {
        return Err("额度数据已更新，请重新打开用量历史。");
    }
    Ok(data)
}

#[derive(Clone, Copy)]
enum Format {
    Png,
    Csv,
}

impl Format {
    fn extension(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Csv => "csv",
        }
    }
    fn accepts(self, bytes: &[u8]) -> bool {
        const HEADER: &str = "\u{feff}窗口,记录,起始时间,结束时间,用量(%),每小时均耗(%),余额(%),消耗速率(%/h),分段,备注\r\n";
        match self {
            Self::Png => {
                bytes.len() <= 16 * 1024 * 1024
                    && bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
                    && bytes.ends_with(b"\0\0\0\0IEND\xaeB`\x82")
            }
            Self::Csv => {
                bytes.len() <= 32 * 1024 * 1024
                    && std::str::from_utf8(bytes).is_ok_and(|s| {
                        s.starts_with(HEADER) && !s.contains('\0') && s.len() > HEADER.len()
                    })
            }
        }
    }
}

#[cfg(any(test, all(feature = "desktop", any(windows, target_os = "macos"))))]
fn write_report(path: &std::path::Path, bytes: &[u8], format: Format) -> Result<(), &'static str> {
    use std::{
        fs::File,
        io::{ErrorKind, Write},
    };
    if !path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case(format.extension()))
    {
        return Err("文件扩展名与所选格式不符");
    }
    let mut file = File::create_new(path).map_err(|e| match e.kind() {
        ErrorKind::AlreadyExists => "文件已存在，请换一个文件名",
        _ => "无法创建导出文件",
    })?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|_| "文件写入失败，内容可能不完整")
}

#[cfg(all(feature = "desktop", windows))]
fn save_dialog(window: WebviewWindow, bytes: &[u8], format: Format) -> Result<bool, &'static str> {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt, path::PathBuf};
    use windows_sys::{core::w, Win32::UI::Controls::Dialogs::*};
    let mut name = vec![0u16; 32768];
    for (out, c) in name
        .iter_mut()
        .zip(format!("Codex-用量历史.{}", format.extension()).encode_utf16())
    {
        *out = c;
    }
    // Keep the filename buffer alive and writable until the modal dialog returns.
    let mut dialog = OPENFILENAMEW {
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: window.hwnd().map_err(|_| "用量历史窗口已关闭")?.0,
        lpstrFilter: match format {
            Format::Png => w!("PNG 图片\0*.png\0"),
            Format::Csv => w!("CSV 表格\0*.csv\0"),
        },
        nFilterIndex: 1,
        lpstrDefExt: match format {
            Format::Png => w!("png"),
            Format::Csv => w!("csv"),
        },
        lpstrFile: name.as_mut_ptr(),
        nMaxFile: name.len() as u32,
        Flags: OFN_EXPLORER | OFN_NOCHANGEDIR | OFN_PATHMUSTEXIST,
        ..Default::default()
    };
    if unsafe { GetSaveFileNameW(&mut dialog) } == 0 {
        return if unsafe { CommDlgExtendedError() } == 0 {
            Ok(false)
        } else {
            Err("无法打开保存对话框")
        };
    }
    let end = name.iter().position(|c| *c == 0).ok_or("文件名过长")?;
    write_report(
        &PathBuf::from(OsString::from_wide(&name[..end])),
        bytes,
        format,
    )?;
    Ok(true)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn save_weekly_png(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<bool, &'static str> {
    save_report(window, request, Format::Png).await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn save_weekly_csv(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<bool, &'static str> {
    save_report(window, request, Format::Csv).await
}

#[cfg(feature = "desktop")]
async fn save_report(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
    format: Format,
) -> Result<bool, &'static str> {
    if window.label() != "report" {
        return Err("请从用量历史窗口保存");
    }
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("没有收到导出内容");
    };
    if !format.accepts(bytes) {
        return Err("导出内容无效或过大");
    }
    #[cfg(windows)]
    {
        let bytes = bytes.clone();
        tauri::async_runtime::spawn_blocking(move || save_dialog(window, &bytes, format))
            .await
            .map_err(|_| "无法保存文件")?
    }
    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;
        let dir = window
            .app_handle()
            .path()
            .download_dir()
            .map_err(|_| "找不到下载目录")?;
        let bytes = bytes.clone();
        tauri::async_runtime::spawn_blocking(move || {
            // Only an explicit export from this report can create a new file.
            // The renderer cannot supply a path or overwrite another export.
            let path = dir.join(format!(
                "Codex-用量历史-{}.{}",
                quota_deck_rust::providers::clock(),
                format.extension()
            ));
            write_report(&path, &bytes, format)?;
            let _ = std::process::Command::new("/usr/bin/open")
                .arg("-R")
                .arg(path)
                .status();
            Ok(true)
        })
        .await
        .map_err(|_| "无法保存文件")?
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    Err("此平台暂不支持导出")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn weekly_report_keeps_gaps_separate_from_usage() {
        let end = 1_800_000_000_000u64;
        let window = |reset: u64, used: u32| {
            json!({"windows":[{"id":"weekly","label":"合成额度","periodMs":WEEK,
                "resetAt":reset,"usedPercent":used}]})
        };
        let at = end - 3_600_000;
        let data = Dataset::codex(&json!({
            "providers":{"codex":{"data":window(end+WEEK,3)}},
            "history":[
                {"provider":"codex","timestampMs":at,"data":window(end,10)},
                {"provider":"codex","timestampMs":at+300_000,"data":window(end,16)},
                {"provider":"codex","timestampMs":end+1,"data":window(end+WEEK,3)}
            ]
        }));
        let report = sections(&data, end + 1, "week1", 20, Default::default());
        let days = report[0]["days"].as_array().unwrap();
        assert!(days
            .iter()
            .any(|d| d["used"].is_null() && d["rate"].is_null()));
        assert_eq!(
            days.iter().filter_map(|d| d["used"].as_f64()).sum::<f64>(),
            6.
        );
        assert!(days.iter().any(|d| d["rate"] == 72.));
    }

    #[test]
    fn cycle_readings_and_time_attributed_consumption_are_distinct() {
        let reset = 1_800_000_000_000u64;
        let row = |at: u64, deadline: u64, used: u32| {
            json!({"provider":"codex","timestampMs":at,"sampleIntervalMs":300_000,
                "data":{"windows":[{"id":"weekly","periodMs":WEEK,
                    "resetAt":deadline,"usedPercent":used}]}})
        };
        let last = row(reset + 900_000, reset + WEEK, 70);
        let data = Dataset::codex(&json!({
            "providers":{"codex":{"data":last["data"]}},
            "history":[row(reset-600_000,reset,80), row(reset+600_000,reset+WEEK,4), last]
        }));
        let report = sections(&data, reset + 900_000, "cycles", 20, Default::default());
        let section = &report[0];
        assert_eq!(section["cycles"][0]["used"], 80.);
        assert_eq!(section["cycles"][0]["end"], reset - 600_000);
        assert_eq!(section["cycles"][1]["used"], 70.);
        assert_eq!(section["cycles"][1]["reset"], true);
        assert_eq!(section["cycles"][1]["windowStart"], reset);
        assert_eq!(section["cycles"][1]["start"], reset + 600_000);
        assert_eq!(section["cycles"][1]["endKind"], "expected");
        assert_eq!(section["cycles"][1]["windowEnd"], reset + WEEK);
        assert!(section["averageCycleUsage"].is_null());
        assert_eq!(section["cycles"][0]["complete"], false);
        let days = section["days"].as_array().unwrap();
        assert_eq!(
            days.iter().filter_map(|d| d["used"].as_f64()).sum::<f64>(),
            66.
        );
        assert_eq!(section["balance"][1][0][1], 96.);
    }

    #[test]
    fn range_is_bounded_and_month_uses_local_dates() {
        let now = 1_800_000_000_000;
        let meter = Meter {
            id: Some("weekly".into()),
            label: "每周".into(),
            period_ms: Some(WEEK),
            reset_at: Some(now + WEEK - 3_600_000),
            remaining: 50.,
        };
        let span = |r: &str| report_span(&meter, now, r).unwrap();
        assert_eq!(span("week1").start, span("week2").end);
        assert_eq!(span("week4").start, now - 3_600_000 - 4 * WEEK);
        assert_eq!(span("cycles").duration(), 8 * WEEK);
        assert_eq!(span("week8").start, now - 3_600_000 - 8 * WEEK);
        for i in 1..8 {
            assert_eq!(
                span(&format!("week{i}")).start,
                span(&format!("week{}", i + 1)).end
            );
        }
        assert_eq!(
            (local(now).unwrap().date_naive() - local(span("month").start).unwrap().date_naive())
                .num_days(),
            29
        );
        for r in ["week0", "week9", "week01", "week"] {
            assert!(report_span(&meter, now, r).is_none());
        }
    }

    #[test]
    fn export_types_are_not_interchangeable() {
        let csv="\u{feff}窗口,记录,起始时间,结束时间,用量(%),每小时均耗(%),余额(%),消耗速率(%/h),分段,备注\r\n某窗口,每日,,,,,,,,\r\n";
        assert!(Format::Csv.accepts(csv.as_bytes()));
        assert!(!Format::Png.accepts(csv.as_bytes()));
        assert!(!Format::Csv.accepts(b"not a report"));
    }

    #[test]
    fn weekly_report_refuses_to_overwrite() {
        let path = std::env::temp_dir().join(format!(
            "report-{}-{}.png",
            std::process::id(),
            Local::now().timestamp_micros()
        ));
        assert!(write_report(&path, b"wrong", Format::Csv).is_err());
        write_report(&path, b"keep", Format::Png).unwrap();
        assert!(write_report(&path, b"replace", Format::Png).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"keep");
        std::fs::remove_file(path).unwrap();
    }
}
