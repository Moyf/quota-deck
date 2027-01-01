use super::{providers, Failure, Source};
use providers::Cached;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Mutex,
};

#[derive(PartialEq)]
struct Scope {
    profile: PathBuf,
    identity: [u8; 32],
}

#[derive(Default)]
pub(super) struct History {
    last: Mutex<HashMap<String, Option<Cached<Scope>>>>,
}

impl History {
    pub(super) fn forget(&self, id: &str) {
        self.last
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
    }

    pub(super) fn resolve(
        &self,
        profile: &Path,
        source: &Source<'_>,
        credential: &[u8],
        minutes: u64,
        reply: Result<Value, Failure>,
    ) -> Result<Value, &'static str> {
        #[cfg(not(any(windows, target_os = "macos")))]
        let _ = minutes;
        let identity = |revision: String| -> [u8; 32] {
            Sha256::new()
                .chain_update(revision.as_bytes())
                .chain_update(credential)
                .finalize()
                .into()
        };
        let scope = Scope {
            profile: profile.to_owned(),
            identity: identity(source.history_revision()),
        };
        // Serialize the scan and append across concurrent supplier completions.
        let mut last = self.last.lock().unwrap_or_else(|e| e.into_inner());
        let cache = last.entry(source.id.to_owned()).or_default();
        let (mut result, error) = match reply {
            Err(Failure::Stop(message)) => {
                *cache = None;
                return Err(message);
            }
            Err(e) => (json!({"source":source.meta()}), Some(e.message())),
            Ok(result) => (result, None),
        };
        let provider = &result["provider"];
        let success = provider["data"].is_object()
            && provider["error"].is_null()
            && provider["stale"] != true;
        #[cfg(any(windows, target_os = "macos"))]
        let rows = {
            let sample;
            let fresh: &[Value] = if !success {
                &[]
            } else if let Some(samples) = result["samples"].as_array() {
                samples
            } else {
                sample = json!({"timestampMs":provider["dataAt"],"data":provider["data"]});
                std::slice::from_ref(&sample)
            };
            crate::history::supplier_rows(
                profile,
                &scope.identity,
                &identity(source.legacy_history_revision()),
                &result["source"],
                fresh,
                minutes.clamp(1, 60) * 60_000,
                || super::current(profile, source.id, &source.revision),
            )
            .inspect_err(|_| {
                if success {
                    crate::diagnostics::log(crate::diagnostics::Source::Extra, crate::diagnostics::Event::HistoryError, 0);
                }
            })
            .unwrap_or_default()
        };
        #[cfg(not(any(windows, target_os = "macos")))]
        let rows = Vec::<Value>::new();
        if success {
            *cache = Some(Cached {
                scope,
                provider: provider.clone(),
            });
        } else if let Some(message) = error {
            let previous = providers::stale(cache, Some(&scope), message).or_else(|| {
                let row = rows.last()?;
                let previous = json!({"data":row["data"],"dataAt":row["timestampMs"]});
                Some(providers::mark_stale(previous, message))
            });
            result["provider"] = previous.ok_or(message)?;
        }
        if !rows.is_empty() && (success || result["samples"].is_null()) {
            result["samples"] = Value::Array(rows);
        }
        // An offline reading can predate a manual total edit. Rebase only
        // its display value; the saved history retains the original total.
        let spec = &result["source"]["prepaid"];
        if spec["mode"] == "manual" {
            if let (Some(total), Some(used)) = (
                spec["total"].as_f64(),
                result["provider"]["data"]["windows"][0]["used"].as_f64(),
            ) {
                let meter = &mut result["provider"]["data"]["windows"][0];
                meter["total"] = json!(total);
                meter["balance"] = json!((total - used).max(0.));
            }
        }
        Ok(result)
    }
}

#[cfg(all(test, any(windows, target_os = "macos")))]
#[test]
fn prepaid_history_retains_old_totals_after_edit_and_rebases_offline_balance() {
    use std::fs;
    let _guard = crate::isolate_test_file_locks();
    let now = providers::clock();
    let dir = std::env::temp_dir().join(format!("qd-prepaid-{}-{now}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let mut cfg = json!({"id":"example","name":"Fixture",
        "auth":{"env":"TEST_KEY","header":"X-API-Key"},
        "request":{"url":"https://example.org/usage"},
        "slots":[{"id":"primary","label":"Quota","used":{"path":["used"],"unit":"count"},
            "prepaid":{"mode":"manual","unit":"credits","total":200}}]});
    let collect = |entry: &Value, at, used, credential: &[u8]| {
        fs::write(dir.join("extra-providers.json"), json!([entry]).to_string()).unwrap();
        let source = crate::custom_source::parse(entry).unwrap();
        let reply = if at == 0 {
            Err(Failure::Stale("offline"))
        } else {
            let data = source.map(&json!({"used":used}), at).unwrap();
            Ok(json!({"source":source.meta(),"provider":{"dataAt":at,"data":data}}))
        };
        History::default().resolve(&dir, &source, credential, 5, reply)
    };
    let key = b"synthetic";
    // Seed the exact pre-upgrade identity. Even a duplicate first poll must
    // carry that sample forward for a subsequent rename and offline restart.
    let legacy = crate::custom_source::parse(&cfg).unwrap();
    let old_identity = Sha256::new()
        .chain_update(legacy.legacy_history_revision().as_bytes())
        .chain_update(key)
        .finalize()
        .into();
    let sample = json!({"timestampMs":now-300_000,
        "data":legacy.map(&json!({"used":112}), now-300_000).unwrap()});
    crate::history::supplier_rows(&dir, &old_identity, &[0;32], &legacy.meta(),
        &[sample], 300_000, || true).unwrap();
    assert_eq!(collect(&cfg, 0, 0, key).unwrap()["samples"][0]["data"]["windows"][0]["used"], 112.);
    collect(&cfg, now - 300_000, 112, key).unwrap();
    cfg["name"] = json!("Renamed");
    cfg["slots"][0]["prepaid"]["total"] = json!(250);
    let offline = collect(&cfg, 0, 0, key).unwrap();
    assert_eq!(offline["provider"]["data"]["windows"][0]["balance"], 138.);
    assert_eq!(offline["samples"][0]["data"]["windows"][0]["balance"], 88.);
    assert!(collect(&cfg, 0, 0, b"different").is_err());
    let next = collect(&cfg, now, 114, key).unwrap();
    assert_eq!(next["samples"].as_array().unwrap().len(), 2);
    assert_eq!(next["samples"][1]["data"]["windows"][0]["balance"], 136.);
    let saved = fs::read_to_string(dir.join("quota-history.jsonl")).unwrap();
    assert_eq!(saved.lines().count(), 3);
    assert!(!saved.contains("synthetic") && !saved.contains("example.org"));
    fs::remove_dir_all(dir).unwrap();
}

#[cfg(all(test, windows))]
#[tokio::test]
async fn offline_history_is_scoped_read_only_and_survives_restart() {
    use crate::extra_service::{target, ExtraService};
    use std::fs;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    struct Fixture(String, PathBuf);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = crate::credentials::clear(&self.0);
            let _ = fs::remove_dir_all(&self.1);
        }
    }
    let _guard = crate::isolate_test_file_locks();
    let id = format!("qd-offline-{}-{}", std::process::id(), providers::clock());
    let dir = std::env::temp_dir().join(&id);
    fs::create_dir(&dir).unwrap();
    let _cleanup = Fixture(target(&id).unwrap(), dir.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cfg = json!({"id":id,"name":"Fixture","auth":{"env":"TEST_KEY","header":"X-API-Key"},
        "request":{"allowLocal":true,"url":format!("http://{}/test", listener.local_addr().unwrap())},
        "slots":[{"id":"primary","label":"Quota","used":{"path":["used"],"unit":"percent"},
        "reset":{"path":["reset"],"unit":"in-seconds"}},
        {"id":"weekly","label":"Week","optional":true,"used":{"path":["weekly"],"unit":"percent"}}]});
    fs::write(dir.join("extra-providers.json"), json!([cfg]).to_string()).unwrap();
    let service = ExtraService::default();
    let review = service.inspect(&dir, &id).await.unwrap();
    let rev = review["source"]["revision"].as_str().unwrap();
    let binding = review["binding"].as_str().unwrap();
    service
        .authorize(&dir, &id, rev, binding, "synthetic-key".into())
        .await
        .unwrap();
    let at = providers::clock() - 600_000;
    let server = tokio::spawn(async move {
        for (i, status) in [200, 200, 503, 503, 401, 200, 503].into_iter().enumerate() {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0; 4096];
            let _ = stream.read(&mut buf).await.unwrap();
            let time = if i == 5 { at + 300_000 } else { at };
            let body = json!({"sampledAtMs":time,"used":18,"reset":3600,"periodMs":86_400_000,
                "sampleIntervalMs":300_000,"usageHistory":[[at-300_000,14]],"note":"not-for-disk"})
            .to_string();
            let response = format!("HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
            stream.write_all(response.as_bytes()).await.unwrap();
        }
    });
    let file = dir.join("quota-history.jsonl");
    service.refresh(&dir, &id, rev).await.unwrap();
    assert!(!file.exists(), "connection tests must not record samples");
    let live = service.collect(&dir, &id, rev, 5, false).await.unwrap();
    let saved = fs::read_to_string(&file).unwrap();
    assert_eq!(saved.lines().count(), 2);
    for secret in [
        id.as_str(),
        "synthetic-key",
        "not-for-disk",
        "127.0.0.1",
        "Quota",
    ] {
        assert!(!saved.contains(secret));
    }
    let restarted = ExtraService::default();
    for client in [&service, &restarted] {
        let old = client.collect(&dir, &id, rev, 5, true).await.unwrap();
        assert_eq!(old["provider"]["stale"], true);
        assert_eq!(old["provider"]["dataAt"], at);
        assert_eq!(old["provider"]["data"], live["provider"]["data"]);
        assert_eq!(old["samples"], live["samples"]);
        assert_eq!(fs::read_to_string(&file).unwrap(), saved);
    }
    assert_eq!(
        restarted
            .collect(&dir, &id, rev, 5, false)
            .await
            .unwrap_err(),
        "认证失败（HTTP 401）"
    );
    let restored = restarted.collect(&dir, &id, rev, 5, false).await.unwrap();
    assert_eq!(restored["samples"].as_array().unwrap().len(), 3);
    assert_eq!(restored["provider"]["error"], Value::Null);
    assert_eq!(fs::read_to_string(&file).unwrap().lines().count(), 3);
    restarted
        .authorize(&dir, &id, rev, binding, "synthetic-other".into())
        .await
        .unwrap();
    assert_eq!(
        restarted
            .collect(&dir, &id, rev, 5, false)
            .await
            .unwrap_err(),
        "服务暂时不可用"
    );
    server.await.unwrap();
    assert!(
        crate::history::read_only(&dir, "fixture", "member", providers::clock())
            .unwrap()
            .is_empty()
    );
}
