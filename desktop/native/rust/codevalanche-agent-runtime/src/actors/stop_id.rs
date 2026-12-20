//! P27: pair the first Stop receipt with the operation actually performed by the actor.
//! Only Claude (request_id) and ACP (_meta) carry a press on the wire. All ten
//! adapters report a local transport outcome, never the contents of a frame.
use serde_json::{json, Value};

#[derive(Clone)]
pub(crate) struct Trace {
    run: std::sync::Arc<str>,
    pub(super) press: std::sync::Arc<str>,
}

impl Trace {
    pub(super) fn new((run, press): (&str, &str)) -> Self {
        Self { run: run.into(), press: press.into() }
    }

    pub(crate) fn written(&self, provider: &'static str, operation: &'static str, ok: bool) {
        self.provider(provider, operation, if ok { "written" } else { "write_failed" });
    }

    pub(super) fn provider(&self, provider: &'static str, operation: &'static str, outcome: &'static str) {
        self.record("turn_stop.provider", provider, operation, outcome);
    }

    pub(crate) fn reply(&self, provider: &'static str, operation: &'static str, outcome: &'static str) {
        self.record("turn_stop.reply", provider, operation, outcome);
    }

    fn record(&self, step: &'static str, provider: &'static str, operation: &'static str, outcome: &'static str) {
        crate::runtime::run_trace::trace(&self.run, step, json!({
            "traceId": &*self.press, "provider": provider, "operation": operation, "outcome": outcome
        }));
    }
}

pub(super) fn acp_session_cancel(session_id: impl serde::Serialize, trace: Option<&Trace>) -> Value {
    let mut params = json!({"sessionId":session_id});
    if let Some(trace) = trace {
        params["_meta"] = json!({"codevalanche/stopId":&*trace.press});
    }
    json!({"jsonrpc":"2.0","method":"session/cancel","params":params})
}


// A retained Claude CLI can reply after the run has changed. Match the actual
// control request id (including Claude's collision fallback), never the newest
// inbox. Bound the diagnostic history and emit at most one duplicate per id.
#[derive(Default)]
pub(super) struct Interrupts(std::collections::VecDeque<(String, Trace, Phase)>);

enum Phase { Pending, Expired, Answered, Replayed }

impl Interrupts {
    pub(super) fn sent(&mut self, id: &str, trace: Trace) {
        if self.0.len() == 8 {
            self.0.pop_front();
        }
        self.0.push_back((id.to_owned(), trace, Phase::Pending));
    }

    pub(super) fn expired(&mut self, id: &str) {
        if let Some((_, trace, phase)) = self.0.iter_mut().find(|row| row.0 == id) {
            if matches!(phase, Phase::Pending) {
                *phase = Phase::Expired;
                trace.reply("claude", "interrupt", "expired");
            }
        }
    }

    pub(super) fn received(&mut self, id: &str, accepted: bool) {
        let Some((_, trace, phase)) = self.0.iter_mut().find(|row| row.0 == id) else { return };
        let outcome = match phase {
            Phase::Pending if accepted => "accepted",
            Phase::Pending => "refused",
            Phase::Expired => "late",
            Phase::Answered => "duplicate",
            Phase::Replayed => return,
        };
        *phase = if matches!(phase, Phase::Answered) { Phase::Replayed } else { Phase::Answered };
        trace.reply("claude", "interrupt", outcome);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    // Pair each launched actor with its process witness. Keep the guard independent
    // of whitespace in the match arms; assertions on real frames live in those tests.
    #[test]
    fn the_inventory_names_every_provider_the_engine_can_start() {
        let launched: BTreeSet<_> = include_str!("../runtime/owners.rs")
            .split("NativeActorPlan::")
            .skip(1)
            .filter_map(|s| s.split_once('(').map(|p| p.0.trim()))
            .collect();
        let inventory = [
            ("Claude", "interrupt", "run_native_process"),
            ("Codex", "turn/interrupt", "run_native_process"),
            ("Acp", "session/cancel", "actors_process"),
            ("AcpConnection", "session/cancel", "acp_connection_actor"),
            ("Deepseek", "session/cancel", "native_plans_deepseek"),
            ("Gemini", "end_cli", "gemini_process"),
            ("ZCode", "session/stop", "zcode_actor"),
            ("Pi", "abort", "other_owned_idle"),
            ("Muse", "turn/cancel", "other_owned_idle"),
            ("OpenCode", "POST /session/{id}/abort", "other_owned_idle"),
        ];
        assert_eq!(launched, inventory.map(|entry| entry.0).into_iter().collect());
    }

    #[test]
    fn acp_only_adds_its_extension_for_a_traced_stop() {
        let trace = Trace::new(("run_1", "req_0123456789ab"));
        let mut frame = acp_session_cancel("s", Some(&trace));
        assert_eq!(frame["params"].as_object_mut().unwrap().remove("_meta"),
            Some(json!({"codevalanche/stopId":"req_0123456789ab"})));
        assert_eq!(frame, acp_session_cancel("s", None));
        assert_eq!(frame, json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"s"}}));
    }


    #[test]
    fn p27_retries_handoff_and_engine_stops_do_not_borrow_a_press() {
        let (handle, inbox) = crate::actors::controls::control_channel(1);
        let old = handle.bound_now();
        old.stop_with_trace(Some(("run_a", "req_010203040506")));
        old.stop_with_trace(Some(("run_a", "req_060504030201")));
        let first = inbox.stop_trace().unwrap();
        assert_eq!(&*first.press, "req_010203040506");
        assert_eq!(&*first.run, "run_a");
        handle.hand_over();
        inbox.adopted();
        old.stop_with_trace(Some(("run_a", "req_111111111111")));
        assert!(inbox.stop_trace().is_none());
        assert!(!inbox.stop_requested());
        handle.stop();
        handle.stop_with_trace(Some(("run_b", "req_222222222222")));
        assert!(inbox.stop_requested());
        assert!(inbox.stop_trace().is_none());
    }

    #[test]
    fn p27_a_retained_cli_does_not_assign_a_late_reply_to_the_next_press() {
        let mut history = Interrupts::default();
        for n in 0..12 {
            history.sent(&format!("wire-{n}"), Trace::new((&format!("run_{n}"), &format!("req_{n:012x}"))));
        }
        assert_eq!(history.0.len(), 8);
        history.expired("wire-10");
        history.received("wire-10", true);
        history.received("wire-10", false);
        history.received("unknown", true);
        history.received("wire-0", true);
        assert!(matches!(history.0[6].2, Phase::Replayed));
        assert!(matches!(history.0[7].2, Phase::Pending));
        assert_eq!(&*history.0[7].1.run, "run_11");
        history.received("wire-11", false);
        assert!(matches!(history.0[7].2, Phase::Answered));
    }

    #[test]
    fn p27_loopback_distinguishes_unwritten_refused_and_unknown() {
        use crate::opencode::{client::Method, http::{self, Call, Sockets}};
        use std::{io::{Read, Write}, net::TcpListener, sync::{Arc, Mutex}, time::Duration};

        // The trace sink belongs to the whole process. Isolate it without
        // excluding this test from the normal suite.
        const CHILD: &str = "CV_TEST_OPENCODE_STOP_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let result = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "actors::stop_id::tests::p27_loopback_distinguishes_unwritten_refused_and_unknown", "--nocapture"])
                .env(CHILD, "1")
                .output()
                .unwrap();
            let report = String::from_utf8_lossy(&result.stderr);
            assert!(result.status.success() && report.contains("checked OpenCode stop outcomes"), "{report}");
            return;
        }
        let events = Arc::new(Mutex::new(Vec::new()));
        let rows = events.clone();
        crate::runtime::run_trace::install(Arc::new(move |line| {
            let row = serde_json::from_str::<Value>(line).unwrap();
            if row["runId"] == "run_private_probe" {
                assert!(!line.contains("FIXTURE_SECRET"));
                assert_eq!(row["traceId"], "req_010203040506");
                assert_eq!(row["operation"], "POST /session/{id}/abort");
                rows.lock().unwrap().push(row["outcome"].as_str().unwrap().to_owned());
            }
        }));
        for (status, body, expected) in [
            (0, "", vec!["write_failed"]),
            (204, "", vec!["written"]),
            (200, "true", vec!["written", "accepted"]),
            (200, "false", vec!["written", "refused"]),
            (200, "FIXTURE_SECRET", vec!["written"]),
            (503, "true", vec!["written"]),
            (408, "true", vec!["written"]),
            (403, "true", vec!["written", "refused"]),
            (401, "", vec!["written", "refused"]),
        ] {
            let endpoint = if status == 0 {
                // A zero destination port cannot have a listening service.
                "127.0.0.1:0".parse().unwrap()
            } else {
                let listener = TcpListener::bind("127.0.0.1:0").unwrap();
                let addr = listener.local_addr().unwrap();
                std::thread::spawn(move || {
                    let (mut socket, _) = listener.accept().unwrap();
                    socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                    let mut buf = [0; 1024];
                    let mut used = 0;
                    while !buf[..used].ends_with(b"\r\n\r\n") {
                        let n = socket.read(&mut buf[used..]).unwrap();
                        assert_ne!(n, 0, "missing request headers");
                        used += n;
                    }
                    write!(socket, "HTTP/1.1 {status} Fixture\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                });
                addr
            };
            let (tx, rx) = http::reply_channel();
            let call = Call {
                req: 1, method: Method::Post, path: "/session/FIXTURE_SECRET/abort".into(),
                body: None, stream: false, timeout: Duration::from_secs(2),
                headers: vec![("Authorization".into(), "FIXTURE_SECRET".into())],
            };
            let trace = Trace::new(("run_private_probe", "req_010203040506"));
            http::spawn_traced(endpoint, call, &Sockets::default(), tx, Some(trace));
            let wait = Duration::from_secs(5);
            assert!(matches!(rx.recv_timeout(wait), Ok(http::Msg::Reply(1, _))));
            assert!(matches!(rx.recv_timeout(wait), Err(std::sync::mpsc::RecvTimeoutError::Disconnected)));
            let observed = std::mem::take(&mut *events.lock().unwrap());
            assert_eq!(observed, expected, "HTTP {status}");
        }
        eprintln!("checked OpenCode stop outcomes");
    }

    #[test]
    #[ignore = "local timing of masked run_trace lines; run with --ignored --nocapture"]
    fn p27_trace_cost() {
        use std::{hint::black_box, sync::{Arc, atomic::{AtomicUsize, Ordering}}, time::Instant};
        use crate::actors::controls::control_channel;
        const SAMPLES: usize = 2_000;
        let (handle, inbox) = control_channel(1);
        handle.stop_with_trace(Some(("run_0123456789ab", "req_0123456789ab")));
        let bytes = Arc::new(AtomicUsize::new(0));
        let sink = bytes.clone();
        crate::runtime::run_trace::install(Arc::new(move |line| {
            sink.fetch_add(black_box(line).len(), Ordering::Relaxed);
        }));
        let record = || inbox.stop_trace().unwrap().written("codex", "turn/interrupt", true);
        for _ in 0..20 { record(); }
        bytes.store(0, Ordering::Relaxed);
        let mut nanos = Vec::with_capacity(SAMPLES);
        for _ in 0..SAMPLES {
            let at = Instant::now();
            record();
            nanos.push(at.elapsed().as_nanos());
        }
        nanos.sort_unstable();
        let size = bytes.load(Ordering::Relaxed) / SAMPLES;
        assert!(size > 0 && size < 256);
        println!("masked line + snapshot: {SAMPLES} samples, p50 {} ns, p95 {} ns, p99 {} ns, {size} bytes/line, excluding file I/O",
            nanos[SAMPLES / 2], nanos[SAMPLES * 95 / 100], nanos[SAMPLES * 99 / 100]);
        let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
        let log = crate::run_trace::log_path(dir.path()).unwrap();
        crate::run_trace::install_test_writer(log.clone());
        const WRITES: usize = 200;
        let mut elapsed = Vec::with_capacity(WRITES);
        for _ in 0..WRITES {
            let at = Instant::now();
            record();
            elapsed.push(at.elapsed().as_nanos());
        }
        crate::runtime::run_trace::install(Arc::new(|_| {}));
        elapsed.sort_unstable();
        let text = std::fs::read_to_string(log).unwrap();
        assert_eq!(text.len(), WRITES * size);
        assert!(text.lines().all(|line| serde_json::from_str::<Value>(line).unwrap()["traceId"] == "req_0123456789ab"));
        println!("including local append: {WRITES} samples, p50 {} ns, p95 {} ns, p99 {} ns",
            elapsed[WRITES / 2], elapsed[WRITES * 95 / 100], elapsed[WRITES * 99 / 100]);
    }
}
