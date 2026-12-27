//! Google Antigravity desktop quota: local language server discovery and
//! normalization of its quota summary. Read-only and loopback only.
//!
//! The Antigravity desktop client runs a local language server that publishes
//! a hub registry file under `~/.gemini/antigravity*/daemon/hub_<port>.json`.
//! Discovery is opt-in. Use only the plain HTTP port on an authenticated
//! local socket, never a proxy, redirect or unverified TLS fallback.
mod peer;

use chrono::Datelike;
use hyper::{client::conn::http1, Request};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{net::Ipv4Addr, time::Duration};
use std::{
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::net::TcpStream;
use zeroize::Zeroizing;

const MAX_HUB_FILE: u64 = 16 * 1024;
const MAX_RECORDS: usize = 8;
const MAX_ENDPOINTS: usize = 4;
const RPC_PATH: &str = "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";
const FIVE_H: u64 = 5 * 3_600_000;
const WEEK: u64 = 168 * 3_600_000;

/// Installation roots under `~/.gemini`, most common first.
const ROOTS: [&str; 3] = ["antigravity", "antigravity-ide", "antigravity-cli"];

/// Bucket id → (window id, local label, period). Labels stay local and fixed;
/// never forward server-provided display strings to the UI.
const BUCKETS: [(&str, &str, &str, u64); 4] = [
    ("gemini-5h", "gemini_5h", "Gemini · 5h 窗口", FIVE_H),
    ("gemini-weekly", "gemini_weekly", "Gemini · 周窗口", WEEK),
    ("3p-5h", "claude_gpt_5h", "Claude / GPT · 5h 窗口", FIVE_H),
    (
        "3p-weekly",
        "claude_gpt_weekly",
        "Claude / GPT · 周窗口",
        WEEK,
    ),
];

struct Endpoint {
    pid: u32,
    port: u16,
    /// Loopback CSRF token. Never log, display or persist this value.
    token: Zeroizing<String>,
}

enum Probe {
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

fn safe(path: &Path, directory: bool) -> bool {
    let Ok(meta) = path.symlink_metadata() else {
        return false;
    };
    if (directory && !meta.is_dir()) || (!directory && !meta.is_file()) || meta.is_symlink() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.uid() != unsafe { libc::geteuid() }
            || meta.mode() & 0o022 != 0
            || (!directory && meta.nlink() != 1)
        {
            return false;
        }
    }
    true
}

fn probe() -> Probe {
    match std::env::home_dir() {
        Some(home) if home.is_absolute() && safe(&home, true) => probe_in(&home.join(".gemini")),
        _ => Probe::NotInstalled,
    }
}

fn read_registry(path: &Path) -> Option<Zeroizing<Vec<u8>>> {
    use std::io::Read;
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_HUB_FILE {
        return None;
    }
    #[cfg(windows)]
    if !peer::valid_file(&file, path) {
        return None;
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::MetadataExt;
        let check = path.symlink_metadata().ok()?;
        if meta.uid() != unsafe { libc::geteuid() }
            || meta.mode() & 0o022 != 0
            || meta.nlink() != 1
            || meta.dev() != check.dev()
            || meta.ino() != check.ino()
            || !path
                .ancestors()
                .take(4)
                .enumerate()
                .all(|(i, p)| safe(p, i != 0))
        {
            return None;
        }
    }
    let mut bytes = Zeroizing::new(Vec::new());
    file.take(MAX_HUB_FILE + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= MAX_HUB_FILE as usize).then_some(bytes)
}

fn probe_in(gemini: &Path) -> Probe {
    if !safe(gemini, true) || !ROOTS.iter().any(|root| safe(&gemini.join(root), true)) {
        return Probe::NotInstalled;
    }
    let mut records: Vec<(SystemTime, PathBuf)> = Vec::new();
    for root in ROOTS {
        let dir = gemini.join(root);
        if !safe(&dir, true) || !safe(&dir.join("daemon"), true) {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(dir.join("daemon")) else {
            continue;
        };
        for entry in entries.take(256).flatten() {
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
            if meta.len() > MAX_HUB_FILE || !safe(&entry.path(), false) {
                continue;
            }
            records.push((meta.modified().unwrap_or(UNIX_EPOCH), entry.path()));
        }
    }
    records.sort_by(|a, b| b.0.cmp(&a.0));
    let mut endpoints: Vec<Endpoint> = Vec::new();
    for (_, path) in records.into_iter().take(MAX_RECORDS) {
        // Recheck ancestors after collecting and sorting the entries.
        if !path
            .ancestors()
            .take(4)
            .enumerate()
            .all(|(i, p)| safe(p, i != 0))
        {
            continue;
        }
        let Some(bytes) = read_registry(&path) else {
            continue;
        };
        let Ok(mut record) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        let Some(pid) = record["pid"]
            .as_u64()
            .and_then(|v| u32::try_from(v).ok())
            .filter(|v| *v > 0)
        else {
            continue;
        };
        let Some(port) = record["httpPort"]
            .as_u64()
            .and_then(|v| u16::try_from(v).ok())
            .filter(|v| *v > 0)
        else {
            continue;
        };
        let Value::String(raw) = record["csrfToken"].take() else {
            continue;
        };
        let token = Zeroizing::new(raw);
        if token.is_empty() || token.len() > 256 || !token.bytes().all(|b| b.is_ascii_graphic()) {
            continue;
        }
        if !endpoints.iter().any(|e| e.pid == pid && e.port == port) {
            endpoints.push(Endpoint { pid, port, token });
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
    (date.year() > 1971).then(|| date.timestamp_millis().max(0) as u64)
}

/// Only known buckets are safe to relay to the renderer and chart.
/// A future bucket must never be able to impersonate an existing series.
pub fn parse_summary(body: &Value) -> Result<Value, &'static str> {
    let summary = body
        .get("response")
        .or_else(|| body.get("summary"))
        .unwrap_or(body);
    let groups = summary["groups"]
        .as_array()
        .ok_or("未获取到 Antigravity 额度数据")?;
    let mut best: Vec<Option<Value>> = (0..BUCKETS.len()).map(|_| None).collect();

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
                if best[index].is_some() {
                    return Err("Antigravity 返回重复的额度窗口");
                }
                best[index] = Some(json!({"id":window,"label":label,"periodMs":period,
                          "usedPercent":used,"resetAt":reset}));
            }
        }
    }
    let windows: Vec<Value> = best.into_iter().flatten().collect();
    if windows.is_empty() {
        return Err("未获取到 Antigravity 额度数据");
    }
    Ok(json!({"windows":windows}))
}

const UNAVAILABLE: &str = "未检测到可验证的 Antigravity 本地服务，请确认客户端已启动";
const FAILED: &str = "Antigravity 本地额度查询失败";

/// Keep the session identity entirely native, including if this observation
/// is discarded. Never serialize it as a source revision or put it on disk.
pub struct Observation {
    pub data: Value,
    pub scope: Option<[u8; 32]>,
}

/// A daemon can survive account changes. Server PID, local credential and
/// socket never establish the billing identity by themselves. Accept only
/// explicit stable IDs, never email, labels, plan, group or workspace alone.
fn scope(endpoint: &Endpoint, body: &Value) -> Option<[u8; 32]> {
    let summary = body
        .get("response")
        .or_else(|| body.get("summary"))
        .unwrap_or(body);
    let mut hash = Sha256::new();
    hash.update(endpoint.pid.to_le_bytes());
    hash.update(endpoint.port.to_le_bytes());
    hash.update(endpoint.token.as_bytes());
    let mut identified = false;
    for (field, obj) in [
        ("userId", "user"),
        ("accountId", "account"),
        ("workspaceId", "workspace"),
        ("organizationId", "organization"),
    ] {
        let mut found = None;
        for source in [body, summary] {
            for value in [source.get(field), source.get(obj).and_then(|v| v.get("id"))]
                .into_iter()
                .flatten()
            {
                let id = value.as_str()?;
                if id.is_empty()
                    || id.len() > 256
                    || !id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
                    || matches!(
                        id.to_ascii_lowercase().as_str(),
                        "0" | "unknown" | "anonymous" | "default" | "null" | "none" | "undefined"
                    )
                    || found.is_some_and(|v| v != id)
                {
                    return None;
                }
                found = Some(id);
            }
        }
        if let Some(id) = found {
            identified |= matches!(field, "userId" | "accountId");
            hash.update([0]);
            hash.update(field.as_bytes());
            hash.update([0]);
            hash.update(id.as_bytes());
        }
    }
    identified.then(|| hash.finalize().into())
}

async fn fetch(endpoint: &Endpoint) -> Result<Observation, &'static str> {
    let socket = TcpStream::connect((Ipv4Addr::LOCALHOST, endpoint.port))
        .await
        .map_err(|_| UNAVAILABLE)?;
    let client = socket.local_addr().map_err(|_| UNAVAILABLE)?.port();
    let (pid, port) = (endpoint.pid, endpoint.port);
    if !tokio::task::spawn_blocking(move || peer::verified(pid, port, client))
        .await
        .unwrap_or(false)
    {
        return Err(UNAVAILABLE);
    }
    // Single HTTP/1 request over this very socket. There is no URL resolver,
    // connection pool, redirect handler, automatic retry or proxy in this path.
    let (mut sender, connection) = http1::handshake(TokioIo::new(socket))
        .await
        .map_err(|_| FAILED)?;
    let mut header = reqwest::header::HeaderValue::from_str(&endpoint.token).map_err(|_| FAILED)?;
    header.set_sensitive(true);
    let request = Request::post(RPC_PATH)
        .header("Host", format!("127.0.0.1:{port}"))
        .header("Content-Type", "application/json")
        .header("Accept-Encoding", "identity")
        .header("Connect-Protocol-Version", "1")
        .header("X-Codeium-Csrf-Token", header)
        .body(reqwest::Body::from(r#"{"forceRefresh":false}"#))
        .map_err(|_| FAILED)?;
    let response = async {
        let response = sender.send_request(request).await.map_err(|_| FAILED)?;
        // Shared bounded reader requires 200, identity encoding, <=256 KiB
        // cumulatively while streaming (also for chunked responses).
        crate::providers::tunnel_json(response.map(reqwest::Body::wrap).into()).await
    };
    tokio::pin!(response);
    let body = tokio::select! { result=&mut response=>result, _=connection=>response.await }?;
    Ok(Observation {
        data: parse_summary(&body)?,
        scope: scope(endpoint, &body),
    })
}

pub async fn read_quota() -> Result<Observation, &'static str> {
    if !cfg!(any(windows, target_os = "macos")) {
        return Err(UNAVAILABLE);
    }
    tokio::time::timeout(Duration::from_secs(3), async {
        let Probe::Endpoints(endpoints) = tokio::task::spawn_blocking(probe)
            .await
            .map_err(|_| FAILED)?
        else {
            return Err(UNAVAILABLE);
        };
        let mut error = UNAVAILABLE;
        for endpoint in endpoints {
            match fetch(&endpoint).await {
                Ok(sample) => return Ok(sample),
                Err(e) => error = e,
            }
        }
        Err(error)
    })
    .await
    .map_err(|_| "Antigravity 本地服务响应超时")?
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
    fn native_scope_is_bound_to_login_and_session_not_quota_values() {
        let mut endpoint = Endpoint {
            pid: 1,
            port: 45001,
            token: Zeroizing::new("synthetic".into()),
        };
        let a = scope(
            &endpoint,
            &json!({"response":{"accountId":"first","groups":[]}}),
        );
        let b = scope(
            &endpoint,
            &json!({"response":{"accountId":"first","groups":[{}]}}),
        );
        assert!(a.is_some());
        assert_eq!(a, b);
        assert_ne!(
            a,
            scope(&endpoint, &json!({"response":{"accountId":"second"}}))
        );
        endpoint.pid = 2;
        assert_ne!(
            a,
            scope(&endpoint, &json!({"response":{"accountId":"first"}}))
        );
    }

    #[test]
    fn absent_ambiguous_and_display_only_identities_never_grant_history() {
        let endpoint = Endpoint {
            pid: 123,
            port: 45001,
            token: Zeroizing::new("synthetic".into()),
        };
        for body in [
            fixture(),
            json!({"workspaceId":"team"}),
            json!({"email":"fixture@example.invalid"}),
            json!({"userId":"unknown"}),
            json!({"accountId":""}),
            json!({"userId":"alice","response":{"userId":"bob"}}),
            json!({"user":{"id":"alice"},"userId":"bob"}),
            json!({"accountId":true}),
            json!({"user":{"displayName":"Alice"}}),
        ] {
            assert!(scope(&endpoint, &body).is_none());
        }
        assert!(scope(&endpoint, &json!({"response":{"user":{"id":"abc-123"}}})).is_some());
        assert_eq!(
            parse_summary(&fixture()).unwrap()["windows"]
                .as_array()
                .unwrap()
                .len(),
            4
        );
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
    fn duplicate_buckets_are_not_combined() {
        let body = json!({"groups":[
            {"buckets":[{"bucketId":"gemini-5h","remainingFraction":0.9}]},
            {"buckets":[{"bucketId":"gemini-5h","remainingFraction":0.2}]}]});
        assert!(parse_summary(&body).is_err());
    }

    #[test]
    fn sentinel_and_malformed_reset_times_are_dropped() {
        for reset in [
            "1970-01-01T00:00:00Z",
            "1971-06-01T00:00:00Z",
            "not-a-date",
            "",
        ] {
            let body = json!({"groups":[{"buckets":[
                {"bucketId":"gemini-5h","remainingFraction":0.5,"resetTime":reset}]}]});
            let v = parse_summary(&body).unwrap();
            assert!(v["windows"][0]["resetAt"].is_null(), "{reset}");
        }
    }

    #[test]
    fn unknown_buckets_cannot_impersonate_supported_ids() {
        let body = json!({"groups":[{"buckets":[
          {"bucketId":"gemini_5h","remainingFraction":0.1},
          {"bucketId":"gemini-5h","remainingFraction":0.5}]}]});
        let windows = parse_summary(&body).unwrap()["windows"].clone();
        assert_eq!(windows.as_array().unwrap().len(), 1);
        assert_eq!(windows[0]["usedPercent"], 50.);
    }

    #[test]
    fn empty_or_broken_replies_are_errors() {
        assert!(parse_summary(&json!({})).is_err());
        assert!(parse_summary(&json!({"response":{"groups":[]}})).is_err());
        assert!(parse_summary(&json!({"response":{"groups":[{"buckets":[]}]}})).is_err());
    }

    #[test]
    fn discovery_only_accepts_http_with_an_explicit_process_id() {
        // A Windows runner may supply an 8.3 TEMP alias. Use the resolved path so
        // the fixture matches the final path verified on the open file handle.
        let root = std::env::temp_dir().canonicalize().unwrap().join(format!(
            "qd-antigravity-test-{}-{}",
            std::process::id(),
            crate::providers::clock()
        ));
        let daemon = root.join("antigravity").join("daemon");
        std::fs::create_dir_all(&daemon).unwrap();
        let write = |name: &str, value: Value| {
            #[cfg(windows)]
            peer::create_fixture(&daemon.join(name));
            std::fs::write(daemon.join(name), value.to_string()).unwrap();
        };
        // No installation at all.
        assert!(matches!(
            probe_in(&root.join("nothing")),
            Probe::NotInstalled
        ));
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
        )
        .unwrap();
        match probe_in(&root) {
            Probe::Endpoints(endpoints) => {
                assert_eq!(endpoints[0].port, 57000);
                assert_eq!(endpoints[0].pid, 2);
                assert_eq!(endpoints.len(), 1);
                assert!(endpoints.len() <= MAX_ENDPOINTS);
            }
            other => panic!("expected endpoints, got {other:?}"),
        }
        // Invalid registries are skipped, not fatal.
        write("hub_bad.json", json!({"pid":"x","csrfToken":""}));
        write("hub_bad2.json", Value::Bool(true));
        write(
            "hub_nopid.json",
            json!({"httpPort":59000,"csrfToken":"unused"}),
        );
        write(
            "hub_ssl.json",
            json!({"pid":3,"httpsPort":59001,"csrfToken":"unused"}),
        );
        let root2 = root.join("antigravity-ide");
        std::fs::create_dir_all(root2.join("daemon")).unwrap();
        #[cfg(windows)]
        peer::create_fixture(&root2.join("daemon").join("hub_58000.json"));
        std::fs::write(
            root2.join("daemon").join("hub_58000.json"),
            json!({"pid":3,"httpPort":58000,"csrfToken":"tok-c"}).to_string(),
        )
        .unwrap();
        match probe_in(&root) {
            Probe::Endpoints(endpoints) => {
                assert_eq!(endpoints.len(), 2);
                assert!(endpoints.iter().any(|e| e.port == 58000));
                assert!(endpoints.iter().any(|e| e.port == 57000));
            }
            other => panic!("expected endpoints, got {other:?}"),
        }
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn discovery_without_daemon_dir_is_no_endpoint() {
        // A Windows runner may supply an 8.3 TEMP alias. Use the resolved path so
        // the fixture matches the final path verified on the open file handle.
        let root = std::env::temp_dir().canonicalize().unwrap().join(format!(
            "qd-antigravity-empty-{}-{}",
            std::process::id(),
            crate::providers::clock()
        ));
        std::fs::create_dir_all(root.join("antigravity")).unwrap();
        assert!(matches!(probe_in(&root), Probe::NoEndpoint));
        std::fs::remove_dir_all(&root).ok();
    }
}
