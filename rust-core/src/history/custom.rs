//! Custom readings use the same locked JSONL, protected scope key and bounded
//! scan as Codex. Never serialize the source, response, labels or credentials.
use super::{format, scoped::scoped_file};
use serde_json::{json, Value};
use std::{io, path::Path};

const LIMIT: usize = 2016;

fn observation(row: &Value, slots: &[Value], now: u64, interval: u64) -> Option<Value> {
    let (at, interval) = format::timing(row, now, interval)?;
    if at == 0 {
        return None;
    }
    let windows = row["data"]["windows"].as_array()?;
    if windows.is_empty() || windows.len() > slots.len() {
        return None;
    }
    let mut clean = Vec::with_capacity(windows.len());
    // Optional slots may be absent. Match the same ordered subset as Source::map.
    let mut slots = slots.iter();
    for w in windows {
        let slot = slots.find(|slot| slot["id"] == w["id"])?;
        if w.get("balance").is_some() {
            clean.push(crate::custom_source::prepaid_reading(w)?);
            continue;
        }
        let used = w["usedPercent"]
            .as_f64()
            .filter(|v| (0.0..=100.0).contains(v))?;
        let optional = |v: &Value, max| {
            if v.is_null() {
                Some(None)
            } else {
                v.as_f64().filter(|t| *t > 0.0 && *t <= max).map(Some)
            }
        };
        clean.push(json!({"id":slot["id"],"usedPercent":used,
            "resetAt":optional(&w["resetAt"],8.64e15)?,
            "periodMs":optional(&w["periodMs"],366.0 * 86_400_000.0)?}));
    }
    Some(json!({"timestampMs":at,"sampleIntervalMs":interval,"data":{"windows":clean}}))
}

// Old imports used the desktop poll interval. Only repair a cycle-aligned
// sequence on read, never rewrite JSONL or widen an individual missed poll.
fn restore_grid(rows: &mut [Value], declared: Option<u64>) {
    let Some(first) = rows.first() else { return };
    let window = &first["data"]["windows"][0];
    let (Some(start), Some(end), Some(period)) = (
        first["timestampMs"].as_u64(),
        window["resetAt"].as_f64(),
        window["periodMs"].as_f64(),
    ) else {
        return;
    };
    if start as f64 != end - period || rows.len() < 5 {
        return;
    }
    let Some(step) = crate::extra_service::history_step(&rows[..5]) else {
        return;
    };
    if declared.is_some_and(|v| v != step) {
        return;
    }
    for (i, row) in rows.iter_mut().enumerate() {
        if row["timestampMs"] != start + i as u64 * step
            || row["data"]["windows"][0]["resetAt"].as_f64() != Some(end)
            || row["imported"] == true
        {
            break;
        }
        row["sampleIntervalMs"] = json!(step);
    }
}

pub(crate) fn supplier_rows(
    profile: &Path,
    identity: &[u8; 32],
    legacy_identity: &[u8; 32],
    meta: &Value,
    fresh: &[Value],
    interval: u64,
    current: impl FnOnce() -> bool,
) -> io::Result<Vec<Value>> {
    let (mut file, key) = scoped_file(profile, !fresh.is_empty())?;
    let scope = format::scope(&key, "extra-v1", &format::hex(identity));
    let now = crate::providers::clock();
    let slots = meta["viewSlots"]
        .as_array()
        .ok_or(io::ErrorKind::InvalidData)?;
    // Prepaid views can span multiple months. Match the shared eight-week cutoff
    // at one-minute polling without increasing the old cycle view limit.
    let limit = if meta["prepaid"].is_object() {
        56 * 1440 + 1
    } else {
        LIMIT
    };
    let scan = |file: &mut std::fs::File, expected: &str| format::scan(file, limit, |row| {
        if row["provider"] != "extra" || row["historyScope"] != expected {
            return None;
        }
        let mut sample = observation(row, slots, now, 0)?;
        if row["imported"] == true {
            sample["imported"] = Value::Bool(true);
        }
        Some(sample)
    });
    let (mut rows, mut newest, partial) = scan(&mut file, &scope)?;
    // A legacy scope can only be recovered for this exact declaration and
    // credential. Copy its validated samples once, without rewriting old rows.
    let mut batch = Vec::new();
    if rows.is_empty() {
        let legacy = format::scope(&key, "extra-v1", &format::hex(legacy_identity));
        (rows, newest, _) = scan(&mut file, &legacy)?;
        if !fresh.is_empty() {
            for row in &rows {
                let mut record = row.clone();
                record["provider"] = json!("extra");
                record["historyScope"] = json!(scope);
                batch.push(record);
            }
        }
    }
    let mut rows: Vec<_> = rows.into();
    rows.sort_by_key(|row| row["timestampMs"].as_u64());
    let imported = fresh.len() > 1 && fresh[0]["sampleIntervalMs"].is_u64();
    if meta["loopback"] == true && rows.first().is_some_and(|r| r["imported"] != true) {
        let declared = if imported {
            fresh[0]["sampleIntervalMs"].as_u64()
        } else {
            rows.iter()
                .find(|r| r["imported"] == true)
                .and_then(|r| r["sampleIntervalMs"].as_u64())
        };
        restore_grid(&mut rows, declared);
    }
    for row in &mut rows {
        if let Some(fields) = row.as_object_mut() {
            fields.remove("imported");
        }
    }
    // A local endpoint may resend its entire series on every poll.
    for sample in fresh {
        if sample["timestampMs"].as_u64() <= newest {
            continue;
        }
        if let Some(row) = observation(sample, slots, now, interval) {
            newest = row["timestampMs"].as_u64();
            let mut record = row.clone();
            record["provider"] = json!("extra");
            record["historyScope"] = json!(scope);
            if imported {
                record["imported"] = Value::Bool(true);
            }
            batch.push(record);
            rows.push(row);
        }
    }
    if !batch.is_empty() {
        format::append_records(&mut file, partial, &batch, current, crate::diagnostics::Source::Extra)?;
    } else if !fresh.is_empty() {
        crate::diagnostics::log(crate::diagnostics::Source::Extra, crate::diagnostics::Event::Duplicate, 0);
    }
    // Reapply the limit after appending the current batch.
    rows.drain(..rows.len().saturating_sub(limit));
    if let Some(windows) = rows
        .last_mut()
        .and_then(|r| r["data"]["windows"].as_array_mut())
    {
        for window in windows {
            if let Some(slot) = slots.iter().find(|slot| slot["id"] == window["id"]) {
                window["label"] = slot["label"].clone();
            }
        }
    }
    Ok(rows)
}

#[cfg(test)]
#[test]
fn restores_only_the_old_regular_prefix_without_changing_the_live_poll() {
    let start = 1_800_000_000_000u64;
    let step = 1_800_000;
    let period = 31 * 86_400_000u64;
    let row = |at: u64| {
        json!({"timestampMs":at,"sampleIntervalMs":300_000,
        "data":{"windows":[{"id":"primary","resetAt":start+period,"periodMs":period}]}})
    };
    let points = 12;
    let mut rows: Vec<_> = (0..points).map(|i| row(start + i * step)).collect();
    rows.push(row(start + (points - 1) * step + 60_000));
    let original = rows.clone();
    restore_grid(&mut rows, Some(300_000));
    assert_eq!(rows, original);
    restore_grid(&mut rows, None);
    assert!(rows[..rows.len() - 1].iter().all(|r| r["sampleIntervalMs"] == step));
    assert_eq!(rows.last(), original.last());
}
