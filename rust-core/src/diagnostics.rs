//! Local diagnostic events. No variable text is accepted by the writer.
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::Path,
    sync::{
        mpsc::{self, SyncSender},
        OnceLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
#[derive(Debug, Clone, Copy)]
pub enum Source {
    App,
    Web,
    Codex,
    Glm,
    Extra,
}
#[derive(Debug, Clone, Copy)]
pub enum Event {
    Start,
    PreviousIncomplete,
    ExitRequested,
    ExitComplete,
    TrayQuit,
    WidgetQuit,
    ExternalQuit,
    WindowClose,
    Panic,
    Heartbeat,
    Scheduled,
    Fired,
    Manual,
    Automatic,
    Busy,
    Offline,
    Finished,
    Failed,
    Waiting,
    LockError,
    Owner,
    Follow,
    TakeoverWait,
    SampleOk,
    NetworkOrTimeout,
    AuthOrConfig,
    InvalidOrService,
    Stale,
    HistoryError,
    Synced,
    Duplicate,
    NoScope,
    Cooldown,
    CollectStart,
    CollectEnd,
}
use Event::*;
const LIMIT: u64 = 256 * 1024;
const BEAT: Duration = Duration::from_secs(60);
struct Row {
    at: u64,
    source: Source,
    event: Event,
    ms: u64,
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
impl Row {
    fn new(source: Source, event: Event, ms: u64) -> Self {
        Self {
            at: now(),
            source,
            event,
            ms,
        }
    }
    fn write(&self, dir: &Path, run: u64) -> io::Result<()> {
        let line = format!(
            "{{\"at\":{},\"run\":{},\"source\":\"{:?}\",\"event\":\"{:?}\",\"ms\":{}}}\n",
            self.at, run, self.source, self.event, self.ms
        );
        let path = dir.join("runtime.jsonl");
        if fs::metadata(&path).is_ok_and(|m| m.len() + line.len() as u64 > LIMIT) {
            let old = dir.join("runtime.1.jsonl");
            if old.exists() {
                fs::rename(&old, dir.join("runtime.2.jsonl"))?;
            }
            fs::rename(&path, old)?;
        }
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)?
            .write_all(line.as_bytes())
    }
}
type Message = (Row, Option<SyncSender<()>>);
static TX: OnceLock<SyncSender<Message>> = OnceLock::new();
pub fn log(source: Source, event: Event, ms: u64) {
    if let Some(tx) = TX.get() {
        let _ = tx.try_send((Row::new(source, event, ms), None));
    }
}
pub fn app(event: Event) {
    log(Source::App, event, 0)
}
fn barrier(event: Event, ms: u64) {
    if let Some(tx) = TX.get() {
        let (done, rx) = mpsc::sync_channel(1);
        if tx
            .try_send((Row::new(Source::App, event, ms), Some(done)))
            .is_ok()
        {
            let _ = rx.recv_timeout(Duration::from_millis(150));
        }
    }
}
pub fn finish() {
    barrier(ExitComplete, 0)
}
pub fn start(profile: &Path) {
    let dir = profile.join("diagnostics");
    let (tx, rx) = mpsc::sync_channel::<Message>(128);
    if TX.set(tx).is_err() {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("diagnostics".into())
        .spawn(move || {
            let _ = writer(&dir, rx, BEAT);
        });
    // Never format the payload, path, thread name or backtrace.
    std::panic::set_hook(Box::new(|info| {
        barrier(Panic, info.location().map_or(0, |l| u64::from(l.line())))
    }));
}
fn writer(dir: &Path, rx: mpsc::Receiver<Message>, beat: Duration) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let mut marker = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join("active"))?;
    if marker.try_lock().is_err() {
        return Ok(());
    }
    let run = now();
    let previous = marker.metadata()?.len() != 0;
    marker.write_all(b"1")?;
    let _ = Row::new(Source::App, Start, 0).write(dir, run);
    if previous {
        let _ = Row::new(Source::App, PreviousIncomplete, 0).write(dir, run);
    }
    let mut next = Instant::now() + beat;
    loop {
        if Instant::now() >= next {
            let _ = Row::new(Source::App, Heartbeat, 0).write(dir, run);
            next = Instant::now() + beat;
        }
        match rx.recv_timeout(next.saturating_duration_since(Instant::now())) {
            Ok((row, ack)) => {
                let _ = row.write(dir, run);
                let exiting = matches!(row.event, ExitComplete);
                if exiting {
                    let _ = marker.set_len(0);
                }
                if let Some(done) = ack {
                    let _ = done.try_send(());
                }
                if exiting {
                    return Ok(());
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(_) => return Ok(()),
        }
    }
}
pub fn failure(error: &str) -> Event {
    if error.contains("网络") || error.contains("超时") {
        NetworkOrTimeout
    } else if ["登录", "密钥", "凭据", "授权", "配置", "Key"]
        .iter()
        .any(|s| error.contains(s))
    {
        AuthOrConfig
    } else {
        InvalidOrService
    }
}
pub fn web(event: &str, ms: u64) {
    let kind = match event {
        "beat" => Heartbeat,
        "waiting" => Waiting,
        "scheduled" => Scheduled,
        "fired" => Fired,
        "manual" => Manual,
        "auto" => Automatic,
        "busy" => Busy,
        "offline" => Offline,
        "finished" => Finished,
        "failed" => Failed,
        _ => return,
    };
    log(Source::Web, kind, ms.min(86_400_000));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    fn fixture(name: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!(
            "quota-diag-{name}-{}-{}",
            std::process::id(),
            now()
        ));
        fs::create_dir(&path).unwrap();
        path
    }

    #[test]
    fn restart_and_privacy() {
        const CHILD: &str = "QD_DIAGNOSTIC_TEST_CHILD";
        if let Some(root) = std::env::var_os(CHILD) {
            start(Path::new(&root));
            #[cfg(any(windows, target_os = "macos"))]
            {
                let at = now();
                let sample = serde_json::json!({"dataAt":at,"error":null,"data":{
                    "level":"pro","tokenWindow":{"usedPercent":40,"resetAt":at+60_000},"others":[]
                }});
                let record =
                    |valid| crate::history::record_glm(Path::new(&root), &sample, 60_000, || valid);
                assert!(record(false).is_err());
                record(true).unwrap();
                #[cfg(windows)]
                {
                    let profile = fixture("scoped");
                    let data = serde_json::json!({"windows":[{
                        "id":"primary_window","periodMs":18_000_000,
                        "usedPercent":42,"resetAt":at+60_000
                    }]});
                    for _ in 0..2 {
                        let rows = crate::history::record(
                            &profile,
                            "fixture",
                            "fake-token",
                            &data,
                            at,
                            60_000,
                            || true,
                        )
                        .unwrap();
                        assert_eq!(rows.len(), 1);
                    }
                    assert_eq!(
                        fs::read_to_string(profile.join("quota-history.jsonl"))
                            .unwrap()
                            .lines()
                            .count(),
                        1
                    );
                    fs::remove_dir_all(profile).unwrap();
                }
            }
            web("fake-token@example.invalid", 1);
            web("waiting", 60001);
            log(
                Source::Codex,
                failure("fake-token@example.invalid 网络超时"),
                30,
            );
            finish();
            return;
        }
        #[cfg(feature = "providers")]
        let _gate = crate::isolate_test_file_locks();
        let root = fixture("restart");
        let dir = root.join("diagnostics");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("active"), b"1").unwrap();
        let run = || {
            let status = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "diagnostics::tests::restart_and_privacy"])
                .env(CHILD, &root)
                .output()
                .unwrap()
                .status;
            assert!(status.success());
        };
        run();
        run();
        let text = fs::read_to_string(dir.join("runtime.jsonl")).unwrap();
        assert!(!text.contains("fake-token"));
        #[cfg(any(windows, target_os = "macos"))]
        {
            assert_eq!(
                text.matches(r#""source":"Glm","event":"Synced""#).count(),
                2
            );
            #[cfg(windows)]
            {
                assert_eq!(
                    text.matches(r#""source":"Codex","event":"Synced""#).count(),
                    2
                );
                assert_eq!(text.matches("Duplicate").count(), 2);
            }
            assert_eq!(
                fs::read_to_string(root.join("quota-history.jsonl"))
                    .unwrap()
                    .lines()
                    .count(),
                2
            );
        }
        for line in text.lines() {
            let row: serde_json::Value = serde_json::from_str(line).unwrap();
            assert!(row
                .as_object()
                .unwrap()
                .keys()
                .all(|k| matches!(k.as_str(), "at" | "run" | "source" | "event" | "ms")));
        }
        for (event, n) in [
            ("PreviousIncomplete", 1),
            ("ExitComplete", 2),
            ("Waiting", 2),
            ("NetworkOrTimeout", 2),
        ] {
            assert_eq!(text.matches(event).count(), n, "{event}");
        }
        assert_eq!(fs::metadata(dir.join("active")).unwrap().len(), 0);
        // An unwritable log path must not prevent normal completion.
        fs::rename(dir.join("runtime.jsonl"), dir.join("saved")).unwrap();
        fs::create_dir(dir.join("runtime.jsonl")).unwrap();
        run();
        assert_eq!(fs::metadata(dir.join("active")).unwrap().len(), 0);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn heartbeat_without_webview() {
        let root = fixture("beat");
        let (tx, rx) = mpsc::sync_channel(1);
        let dir = root.clone();
        let thread = std::thread::spawn(move || writer(&dir, rx, Duration::from_millis(15)));
        let path = root.join("runtime.jsonl");
        let deadline = Instant::now() + Duration::from_secs(3);
        while !fs::read_to_string(&path)
            .unwrap_or_default()
            .contains("Heartbeat")
        {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
        tx.send((Row::new(Source::App, ExitComplete, 0), None))
            .unwrap();
        thread.join().unwrap().unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn bounded_rotation() {
        let root = fixture("rotate");
        for i in 0..5 {
            let active = root.join("runtime.jsonl");
            fs::write(&active, vec![i; LIMIT as usize]).unwrap();
            Row::new(Source::App, Heartbeat, 0).write(&root, 1).unwrap();
            assert!(fs::metadata(active).unwrap().len() < LIMIT);
        }
        assert_eq!(fs::read_dir(&root).unwrap().count(), 3);
        for (n, expected) in [(1, 4), (2, 3)] {
            let bytes = fs::read(root.join(format!("runtime.{n}.jsonl"))).unwrap();
            assert_eq!(bytes.len(), LIMIT as usize);
            assert_eq!(bytes[0], expected);
        }
        fs::remove_dir_all(root).unwrap();
    }
}
