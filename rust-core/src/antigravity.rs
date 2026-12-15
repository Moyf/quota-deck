//! Google Antigravity desktop quota: local language server discovery and
//! normalization of its quota summary. Read-only and loopback only.
//!
//! The Antigravity desktop client runs a local language server that publishes
//! a hub registry file under `~/.gemini/antigravity*/daemon/hub_<port>.json`.
//! The registry carries the process id, loopback ports and the CSRF token the
//! client's own UI uses. We only ever connect to 127.0.0.1 and only call the
//! read-only quota summary RPC. Stale registry files are harmless: a dead port
//! fails to connect and a foreign listener rejects the CSRF token.

use crate::providers::read_bounded;
use chrono::Datelike;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use zeroize::Zeroizing;

const MAX_HUB_FILE: u64 = 16 * 1024;
const MAX_RECORDS: usize = 8;
const MAX_ENDPOINTS: usize = 4;
pub const RPC_PATH: &str = "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";
const FIVE_H: u64 = 5 * 3_600_000;
const WEEK: u64 = 168 * 3_600_000;

/// Installation roots under `~/.gemini`, most common first.
const ROOTS: [&str; 3] = ["antigravity", "antigravity-ide", "antigravity-cli"];

/// Bucket id → (window id, local label, period). Labels stay local and fixed;
/// never forward server-provided display strings through the follow relay.
const BUCKETS: [(&str, &str, &str, u64); 4] = [
    ("gemini-5h", "gemini_5h", "Gemini · 5h 窗口", FIVE_H),
    ("gemini-weekly", "gemini_weekly", "Gemini · 周窗口", WEEK),
    ("3p-5h", "claude_gpt_5h", "Claude / GPT · 5h 窗口", FIVE_H),
    ("3p-weekly", "claude_gpt_weekly", "Claude / GPT · 周窗口", WEEK),
];

pub struct Endpoint {
    pub scheme: &'static str,
    pub port: u16,
    /// Loopback CSRF token. Never log, display or persist this value.
    pub token: Zeroizing<String>,
}

pub enum Probe {
    /// No Antigravity installation exists under the home directory.
    NotInstalled,
    /// An installation exists but no usable hub registry was found.
    NoEndpoint,
    Endpoints(Vec<Endpoint>),
}

// Never print the CSRF token, even in test panics.
impl std::fmt::Debug for Probe {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Probe::NotInstalled => f.write_str("NotInstalled"),
            Probe::NoEndpoint => f.write_str("NoEndpoint"),
            Probe::Endpoints(endpoints) => write!(f, "Endpoints({} entries)", endpoints.len()),
        }
    }
}

/// Local label for a normalized window id, used to re-label frames on the
/// read-only follower side. Unknown ids get no label.
pub fn window_label(id: &str) -> Option<&'static str> {
    BUCKETS
        .iter()
        .find(|(_, window, ..)| *window == id)
        .map(|(_, _, label, _)| *label)
}

pub fn probe() -> Probe {
    match std::env::home_dir() {
        Some(home) if home.is_absolute() => probe_in(&home.join(".gemini")),
        _ => Probe::NotInstalled,
    }
}

/// Discover hub registries under a `.gemini` directory. Pure file scan; the
/// caller decides how to reach the endpoints. Newer registries win, and each
/// record contributes its http port before its https port.
pub fn probe_in(gemini: &Path) -> Probe {
    if !ROOTS.iter().any(|root| gemini.join(root).is_dir()) {
        return Probe::NotInstalled;
    }
    let mut records: Vec<(SystemTime, PathBuf)> = Vec::new();
    for root in ROOTS {
        let Ok(entries) = std::fs::read_dir(gemini.join(root).join("daemon")) else {
            continue;
        };
        for entry in entries.flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            // file_type does not follow symlinks: a symlinked registry can
            // point anywhere, so only real files are considered.
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if !file_type.is_file() || !(name.starts_with("hub_") && name.ends_with(".json")) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() > MAX_HUB_FILE {
                continue;
            }
            records.push((meta.modified().unwrap_or(UNIX_EPOCH), entry.path()));
        }
    }
    records.sort_by(|a, b| b.0.cmp(&a.0));
    let mut endpoints: Vec<Endpoint> = Vec::new();
    for (_, path) in records.into_iter().take(MAX_RECORDS) {
        let Ok(bytes) = read_bounded(&path, MAX_HUB_FILE as usize) else {
            continue;
        };
        let Ok(record) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        let Some(token) = record["csrfToken"]
            .as_str()
            .map(str::trim)
            .filter(|s| {
                !s.is_empty() && s.len() <= 256 && s.bytes().all(|b| b.is_ascii_graphic())
            })
        else {
            continue;
        };
        for scheme in ["http", "https"] {
            let key = format!("{scheme}Port");
            let Some(port) = record[key.as_str()]
                .as_u64()
                .filter(|p| (1..=65_535).contains(p))
                .and_then(|p| u16::try_from(p).ok())
            else {
                continue;
            };
            if !endpoints
                .iter()
                .any(|e| e.port == port && e.scheme == scheme)
            {
                endpoints.push(Endpoint {
                    scheme,
                    port,
                    token: Zeroizing::new(token.to_owned()),
                });
            }
        }
        if endpoints.len() >= MAX_ENDPOINTS {
            break;
        }
    }
    if endpoints.is_empty() {
        Probe::NoEndpoint
    } else {
        Probe::Endpoints(endpoints)
    }
}

/// Flat `remainingFraction`, or the protobuf oneof form
/// `remaining: {case: "remainingFraction", value: x}`. Out-of-range values
/// are rejected instead of clamped: a malformed reading must not fake quota.
fn fraction(bucket: &Value) -> Option<f64> {
    let flat = bucket["remainingFraction"]
        .as_f64()
        .filter(|v| v.is_finite() && (0.0..=1.0).contains(v));
    if flat.is_some() {
        return flat;
    }
    let remaining = &bucket["remaining"];
    (remaining["case"].as_str() == Some("remainingFraction"))
        .then(|| remaining["value"].as_f64())
        .flatten()
        .filter(|v| v.is_finite() && (0.0..=1.0).contains(v))
}

/// RFC 3339 reset time. 1970/1971 sentinels and unparseable values become
/// None so the card shows no countdown instead of a bogus one.
fn reset_at(bucket: &Value) -> Option<u64> {
    let text = bucket["resetTime"].as_str()?;
    if text.len() > 40 {
        return None;
    }
    let date = chrono::DateTime::parse_from_rfc3339(text).ok()?;
    (date.year() > 1971)
        .then(|| date.timestamp_millis().max(0) as u64)
}

fn sanitized_id(raw: &str) -> Option<String> {
    let id: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .take(40)
        .collect();
    (!id.is_empty() && id.chars().next().is_some_and(|c| c.is_ascii_alphanumeric()))
        .then_some(id)
}

/// Normalize a RetrieveUserQuotaSummary reply into the built-in provider
/// shape: `{"windows":[{id,label,periodMs,usedPercent,resetAt}]}` in a fixed
/// order. Duplicate bucket ids keep the most conservative reading. Unknown
/// buckets are kept with sanitized ids so new Antigravity pools still show.
pub fn parse_summary(body: &Value) -> Result<Value, &'static str> {
    let summary = body
        .get("response")
        .or_else(|| body.get("summary"))
        .unwrap_or(body);
    let groups = summary["groups"]
        .as_array()
        .ok_or("未获取到 Antigravity 额度数据")?;
    let mut best: Vec<Option<(f64, Value)>> = (0..BUCKETS.len()).map(|_| None).collect();
    let mut unknown: Vec<Value> = Vec::new();
    for group in groups {
        let Some(buckets) = group["buckets"].as_array() else {
            continue;
        };
        for bucket in buckets {
            if bucket["disabled"] == Value::Bool(true) {
                continue;
            }
            let Some(remaining) = fraction(bucket) else {
                continue;
            };
            let Some(bucket_id) = bucket["bucketId"].as_str() else {
                continue;
            };
            let used = (1.0 - remaining) * 100.0;
            let reset = reset_at(bucket);
            if let Some(index) = BUCKETS.iter().position(|(id, ..)| *id == bucket_id) {
                let (_, window, label, period) = BUCKETS[index];
                let dominated =
                    best[index].as_ref().is_some_and(|(previous, _)| *previous >= used);
                if !dominated {
                    best[index] = Some((
                        used,
                        json!({"id":window,"label":label,"periodMs":period,
                            "usedPercent":used,"resetAt":reset}),
                    ));
                }
            } else if unknown.len() < 4 {
                let Some(id) = sanitized_id(bucket_id) else {
                    continue;
                };
                if unknown.iter().any(|w| w["id"] == id.as_str()) {
                    continue;
                }
                let period = match bucket["window"].as_str() {
                    Some("5h") => Some(FIVE_H),
                    Some("weekly") => Some(WEEK),
                    _ => None,
                };
                unknown.push(json!({"id":id,"label":id,"periodMs":period,
                    "usedPercent":used,"resetAt":reset}));
            }
        }
    }
    let mut windows: Vec<Value> = best.into_iter().flatten().map(|(_, win)| win).collect();
    windows.extend(unknown);
    if windows.is_empty() {
        return Err("未获取到 Antigravity 额度数据");
    }
    Ok(json!({"windows":windows}))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Shape captured from the local language server, values invented.
    fn fixture() -> Value {
        json!({"response":{"groups":[
            {"displayName":"Gemini Models","buckets":[
                {"bucketId":"gemini-weekly","displayName":"Weekly Limit Remaining",
                 "window":"weekly","remainingFraction":0.9905164,
                 "resetTime":"2026-12-20T14:41:51Z"},
                {"bucketId":"gemini-5h","displayName":"Five Hour Limit Remaining",
                 "window":"5h","remainingFraction":1,"resetTime":"2026-12-15T10:38:14Z"}]},
            {"displayName":"Claude and GPT models","buckets":[
                {"bucketId":"3p-weekly","window":"weekly","remainingFraction":1},
                {"bucketId":"3p-5h","window":"5h","remainingFraction":1}]}]}})
    }

    #[test]
    fn summary_becomes_fixed_ordered_windows() {
        let v = parse_summary(&fixture()).unwrap();
        let windows = v["windows"].as_array().unwrap();
        assert_eq!(windows.len(), 4);
        assert_eq!(windows[0]["id"], "gemini_5h");
        assert_eq!(windows[0]["usedPercent"], 0.0);
        assert_eq!(windows[1]["id"], "gemini_weekly");
        assert!((windows[1]["usedPercent"].as_f64().unwrap() - 0.94836).abs() < 1e-4);
        assert_eq!(windows[1]["periodMs"], WEEK);
        assert_eq!(windows[2]["id"], "claude_gpt_5h");
        assert_eq!(windows[3]["id"], "claude_gpt_weekly");
        // Buckets without a reset time must not invent one.
        assert!(windows[3]["resetAt"].is_null());
        assert_eq!(windows[1]["resetAt"], 1797777711000u64);
    }

    #[test]
    fn nested_oneof_fraction_and_disabled_buckets() {
        let body = json!({"groups":[{"buckets":[
            {"bucketId":"gemini-5h","disabled":true,"remainingFraction":0},
            {"bucketId":"gemini-5h","remaining":{"case":"remainingFraction","value":0.5}},
            {"bucketId":"gemini-5h","remainingFraction":1.5},
            {"bucketId":"gemini-weekly","remainingFraction":-0.2}]}]});
        let v = parse_summary(&body).unwrap();
        let windows = v["windows"].as_array().unwrap();
        assert_eq!(windows.len(), 1);
        // disabled and out-of-range readings are skipped; 50% remains.
        assert_eq!(windows[0]["id"], "gemini_5h");
        assert_eq!(windows[0]["usedPercent"], 50.0);
    }

    #[test]
    fn duplicate_buckets_keep_the_most_conservative_reading() {
        let body = json!({"groups":[
            {"buckets":[{"bucketId":"gemini-5h","remainingFraction":0.9}]},
            {"buckets":[{"bucketId":"gemini-5h","remainingFraction":0.2}]}]});
        let v = parse_summary(&body).unwrap();
        assert_eq!(v["windows"].as_array().unwrap()[0]["usedPercent"], 80.0);
    }

    #[test]
    fn sentinel_and_malformed_reset_times_are_dropped() {
        for reset in ["1970-01-01T00:00:00Z", "1971-06-01T00:00:00Z", "not-a-date", ""] {
            let body = json!({"groups":[{"buckets":[
                {"bucketId":"gemini-5h","remainingFraction":0.5,"resetTime":reset}]}]});
            let v = parse_summary(&body).unwrap();
            assert!(v["windows"][0]["resetAt"].is_null(), "{reset}");
        }
    }

    #[test]
    fn unknown_buckets_are_sanitized_and_capped() {
        let mut buckets = Vec::new();
        for i in 0..8 {
            buckets.push(json!({"bucketId":format!("argon-{i}"),"window":"5h",
                "remainingFraction":0.5}));
        }
        buckets.push(json!({"bucketId":"  !! ","remainingFraction":0.5}));
        let v = parse_summary(&json!({"summary":{"groups":[{"buckets":buckets}]}})).unwrap();
        let windows = v["windows"].as_array().unwrap();
        assert_eq!(windows.len(), 4);
        assert_eq!(windows[0]["id"], "argon-0");
        assert_eq!(windows[0]["periodMs"], FIVE_H);
    }

    #[test]
    fn empty_or_broken_replies_are_errors() {
        assert!(parse_summary(&json!({})).is_err());
        assert!(parse_summary(&json!({"response":{"groups":[]}})).is_err());
        assert!(parse_summary(&json!({"response":{"groups":[{"buckets":[]}]}})).is_err());
    }

    #[test]
    fn discovery_prefers_newer_registries_and_http_before_https() {
        let root = std::env::temp_dir().join(format!(
            "qd-antigravity-test-{}-{}",
            std::process::id(),
            crate::providers::clock()
        ));
        let daemon = root.join("antigravity").join("daemon");
        std::fs::create_dir_all(&daemon).unwrap();
        let write = |name: &str, value: Value| {
            std::fs::write(daemon.join(name), value.to_string()).unwrap();
        };
        // No installation at all.
        assert!(matches!(probe_in(&root.join("nothing")), Probe::NotInstalled));
        write(
            "hub_56200.json",
            json!({"pid":1,"httpPort":56200,"httpsPort":56199,"csrfToken":"tok-a"}),
        );
        write(
            "hub_57000.json",
            json!({"pid":2,"httpPort":57000,"httpsPort":56999,"csrfToken":"tok-b"}),
        );
        std::fs::write(daemon.join("hub_note.txt"), "ignored").unwrap();
        // Newest mtime wins: touch the 57000 registry last.
        std::fs::write(daemon.join("hub_56200.json"), "stale rewrite").unwrap();
        std::fs::write(
            daemon.join("hub_57000.json"),
            json!({"pid":2,"httpPort":57000,"httpsPort":56999,"csrfToken":"tok-b"}).to_string(),
        ).unwrap();
        match probe_in(&root) {
            Probe::Endpoints(endpoints) => {
                assert_eq!(endpoints[0].port, 57000);
                assert_eq!(endpoints[0].scheme, "http");
                assert_eq!(endpoints[1].scheme, "https");
                assert_eq!(endpoints[1].port, 56999);
                assert!(endpoints.len() <= MAX_ENDPOINTS);
            }
            other => panic!("expected endpoints, got {other:?}"),
        }
        // Invalid registries are skipped, not fatal.
        write("hub_bad.json", json!({"pid":"x","csrfToken":""}));
        write("hub_bad2.json", Value::Bool(true));
        let root2 = root.join("antigravity-ide");
        std::fs::create_dir_all(root2.join("daemon")).unwrap();
        std::fs::write(
            root2.join("daemon").join("hub_58000.json"),
            json!({"pid":3,"httpPort":58000,"csrfToken":"tok-c"}).to_string(),
        )
        .unwrap();
        match probe_in(&root) {
            Probe::Endpoints(endpoints) => {
                assert!(endpoints.iter().any(|e| e.port == 58000));
                assert!(endpoints.iter().any(|e| e.port == 57000));
            }
            other => panic!("expected endpoints, got {other:?}"),
        }
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn discovery_without_daemon_dir_is_no_endpoint() {
        let root = std::env::temp_dir().join(format!(
            "qd-antigravity-empty-{}-{}",
            std::process::id(),
            crate::providers::clock()
        ));
        std::fs::create_dir_all(root.join("antigravity")).unwrap();
        assert!(matches!(probe_in(&root), Probe::NoEndpoint));
        std::fs::remove_dir_all(&root).ok();
    }
}