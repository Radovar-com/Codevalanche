use codevalanche_browser_cdp::{Browser, Cancellation, LaunchOptions};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Read, Write},
    net::TcpListener,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
struct Server {
    origin: String,
    counts: Arc<Mutex<HashMap<String, usize>>>,
    stop: Arc<AtomicBool>,
    join: Option<thread::JoinHandle<()>>,
}
impl Server {
    fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let counts = Arc::new(Mutex::new(HashMap::new()));
        let count = counts.clone();
        let stop = Arc::new(AtomicBool::new(false));
        let done = stop.clone();
        let join = thread::spawn(move || {
            while !done.load(Ordering::Acquire) {
                if let Ok((mut socket, _)) = listener.accept() {
                    socket.set_nonblocking(false).unwrap();
                    let count = count.clone();
                    thread::spawn(move || {
                        socket
                            .set_read_timeout(Some(Duration::from_secs(10)))
                            .unwrap();
                        let mut buf = Vec::new();
                        loop {
                            let mut chunk = [0; 4096];
                            let n = socket.read(&mut chunk).unwrap_or(0);
                            if n == 0 {
                                return;
                            }
                            buf.extend_from_slice(&chunk[..n]);
                            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                                break;
                            }
                            if buf.len() > 16384 {
                                return;
                            }
                        }
                        let request = String::from_utf8_lossy(&buf);
                        let path = request
                            .split_whitespace()
                            .nth(1)
                            .unwrap_or("/")
                            .split('?')
                            .next()
                            .unwrap_or("/")
                            .to_owned();
                        *count.lock().unwrap().entry(path.clone()).or_default() += 1;
                        if path == "/failed" {
                            return;
                        }
                        if path == "/font-pending" {
                            // Deliberately keep FontFaceSet.ready pending until
                            // the screenshot cancellation has unwound cleanup.
                            thread::sleep(Duration::from_secs(2));
                            return;
                        }
                        if path == "/font-delay" {
                            thread::sleep(Duration::from_secs(16));
                            return;
                        }
                        if path == "/slow-download" {
                            let _=write!(socket,"HTTP/1.1 200 OK\r\nContent-Disposition: attachment; filename=slow.txt\r\nContent-Type: text/plain\r\nContent-Length: 10000000\r\nConnection: close\r\n\r\n");
                            for _ in 0..30 {
                                if socket.write_all(&[b'x'; 1024]).is_err() {
                                    break;
                                }
                                thread::sleep(Duration::from_millis(100));
                            }
                            return;
                        }
                        let (headers, body) = if path == "/cookie" {
                            (
                                "Content-Type: text/html; charset=utf-8\r\n",
                                format!(
                                    "<!doctype html><body>{}</body>",
                                    request
                                        .lines()
                                        .find(|line| line
                                            .to_ascii_lowercase()
                                            .starts_with("cookie:"))
                                        .unwrap_or("no cookie")
                                ),
                            )
                        } else if path == "/infinite-dialogs" {
                            (
                                "Content-Type: text/html; charset=utf-8\r\n",
                                r#"<!doctype html><title>Infinite dialogs</title><button id="storm" onclick="for(;;)alert('loop')">Storm</button>"#.to_owned(),
                            )
                        } else if path == "/initial-dialogs" {
                            (
                                "Content-Type: text/html; charset=utf-8\r\n",
                                r#"<!doctype html><title>Dialogs</title><button id="send">Send</button><script>for(var i=0;i<30;i++)alert("loop "+i)</script>"#.to_owned(),
                            )
                        } else if path == "/selectors" {
                            (
                                "Content-Type: text/html; charset=utf-8\r\n",
                                include_str!("selector-fixture.html").to_owned(),
                            )
                        } else if path == "/download" {
                            ("Content-Type: text/plain\r\nContent-Disposition: attachment; filename=policy.txt\r\n","policy bytes\n".to_owned())
                        } else {
                            ("Content-Type: text/html; charset=utf-8\r\n",r#"<!doctype html><html><body><input id="name" value="seed"><input id="pw" type="password"><input id="shown" autocomplete="current-password"><input id="ro" readonly><button id="covered" onclick="window.hit=true">Covered</button><div style="position:absolute;left:0;top:0;width:500px;height:200px;background:white" id="cover"></div><button id="storm" onclick="for(let i=0;i<40;i++)alert('TOKEN=private https://user:pass@x.test/a?foo=secret#fragment')">storm</button><a id="download" href="/download">Download</a><script>window.trusted=[];document.querySelector('#name').addEventListener('keydown',e=>trusted.push(e.isTrusted));setTimeout(()=>{let e=document.createElement('div');e.id='later';e.textContent='Condition arrived';document.body.append(e)},150);</script></body></html>"#.to_owned())
                        };
                        let _=write!(socket,"HTTP/1.1 200 OK\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
                    });
                } else {
                    thread::sleep(Duration::from_millis(2))
                }
            }
        });
        Self {
            origin,
            counts,
            stop,
            join: Some(join),
        }
    }
    fn count(&self, path: &str) -> usize {
        *self.counts.lock().unwrap().get(path).unwrap_or(&0)
    }
}
impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(h) = self.join.take() {
            h.join().unwrap();
        }
    }
}
fn launch(dir: &std::path::Path, origin: &str, downloads: bool) -> Browser {
    Browser::launch(LaunchOptions {
        executable: std::env::var_os("FN5_CHROMIUM")
            .expect("FN5_CHROMIUM")
            .into(),
        profile_dir: dir.join("profile"),
        headless: true,
        width: 800,
        height: 600,
        allowed_origin: Some(origin.into()),
        download_dir: downloads.then(|| dir.join("downloads")),
    })
    .unwrap()
}
#[test]
fn captures_redacted_bounded_diagnostics_and_resets_only_command_ledger() {
    let server = Server::new();
    let profile = tempfile::tempdir().unwrap();
    let mut b = launch(profile.path(), &server.origin, true);
    let c = Cancellation::default();
    b.navigate(&server.origin, &c).unwrap();
    b.evaluate("for(let i=0;i<25;i++)console.error('error'+i+' TOKEN=private https://user:pass@x.test/a?anything=secret#fragment');console.log('not an error');fetch('/failed?secret=private').catch(()=>{});true",&c).unwrap();
    b.pump_events(Duration::from_millis(300), &c).unwrap();
    let (console, network) = b.diagnostics();
    assert_eq!(console.len(), 20);
    assert!(console.iter().any(|s| s.starts_with("error24 ")));
    assert!(!network.is_empty());
    for line in console.iter().chain(&network) {
        assert!(
            !line.contains("private") && !line.contains("secret#") && !line.contains("user:pass"),
            "unredacted {line}"
        );
    }
    b.begin_command();
    assert_eq!(b.diagnostics(), (console, network));
    assert!(b.dialogs().is_empty());
    assert!(b.policy_decisions().is_empty());
}
#[test]
fn waits_typing_visibility_selector_errors_and_cancellation_use_real_chromium() {
    let server = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &server.origin, false);
    let c = Cancellation::default();
    b.navigate(&server.origin, &c).unwrap();
    b.set_viewport(1000, 700, &c).unwrap();
    assert_eq!(
        b.evaluate("[innerWidth,innerHeight]", &c).unwrap(),
        json!([1000, 700])
    );
    b.wait_for_selector("#later", Duration::from_secs(2), &c)
        .unwrap();
    b.wait_for_text("Condition arrived", Duration::from_secs(2), &c)
        .unwrap();
    assert_eq!(
        b.wait_for_selector("[", Duration::from_millis(120), &c)
            .unwrap_err()
            .code,
        "BrowserUnknownFailure"
    );
    assert_eq!(
        b.wait_for_selector("#never", Duration::from_millis(120), &c)
            .unwrap_err()
            .code,
        "BrowserActionTimeout"
    );
    b.evaluate("document.querySelector('#cover').remove();true", &c)
        .unwrap();
    b.type_text("#name", " plus", false, false, &c).unwrap();
    assert_eq!(
        b.evaluate("document.querySelector('#name').value", &c)
            .unwrap(),
        json!("seed plus")
    );
    assert!(
        b.evaluate("trusted.length>0&&trusted.every(Boolean)", &c)
            .unwrap()
            == true
    );
    b.type_text("#name", "replacement", true, false, &c)
        .unwrap();
    assert_eq!(
        b.evaluate("document.querySelector('#name').value", &c)
            .unwrap(),
        json!("replacement")
    );
    for selector in ["#pw", "#shown"] {
        b.type_text(selector, "synthetic-preview-value", true, false, &c)
            .unwrap();
        assert_eq!(
            b.evaluate(&format!("document.querySelector('{selector}').value"), &c)
                .unwrap(),
            json!("synthetic-preview-value")
        );
    }
    let cancel = Cancellation::default();
    let signal = cancel.clone();
    let worker = thread::spawn(move || {
        thread::sleep(Duration::from_millis(120));
        signal.cancel();
    });
    let start = Instant::now();
    assert_eq!(
        b.wait_for_selector("#never", Duration::from_secs(5), &cancel)
            .unwrap_err()
            .code,
        "BrowserActionCancelled"
    );
    assert!(start.elapsed() < Duration::from_secs(2));
    worker.join().unwrap();
}
#[test]
fn popup_and_download_policies_act_before_network_and_keep_provenance() {
    let server = Server::new();
    let external = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &server.origin, true);
    let c = Cancellation::default();
    b.navigate(&server.origin, &c).unwrap();
    b.begin_command();
    b.set_command_policy(&Value::Null, None);
    b.evaluate("window.open('/denied?anything=secret');true", &c)
        .unwrap();
    b.pump_events(Duration::from_millis(200), &c).unwrap();
    assert_eq!(
        server.count("/denied"),
        0,
        "denied popup must not touch network"
    );
    assert!(b
        .policy_decisions()
        .iter()
        .any(|d| d["kind"] == "popup" && d["decision"] == "denied"));
    b.begin_command();
    b.set_command_policy(
        &json!({"mode":"allow_same_origin","decidedBy":"fixture"}),
        None,
    );
    b.evaluate("window.open('/allowed?anything=secret');true", &c)
        .unwrap();
    b.pump_events(Duration::from_millis(250), &c).unwrap();
    assert_eq!(server.count("/allowed"), 1);
    assert!(b
        .policy_decisions()
        .iter()
        .any(|d| d["kind"] == "popup" && d["decision"] == "allowed"));
    b.evaluate(
        &format!(
            "window.open({});true",
            json!(format!("{}/forbidden?x=secret", external.origin))
        ),
        &c,
    )
    .unwrap();
    b.pump_events(Duration::from_millis(200), &c).unwrap();
    assert_eq!(external.count("/forbidden"), 0);
    b.evaluate("document.querySelector(\"#cover\").remove();true", &c)
        .unwrap();
    b.begin_command();
    b.set_command_policy(&Value::Null, None);
    b.click("#download", &c).unwrap();
    b.pump_events(Duration::from_millis(200), &c).unwrap();
    assert_eq!(
        std::fs::read_dir(p.path().join("downloads"))
            .unwrap()
            .count(),
        0
    );
    assert!(b
        .policy_decisions()
        .iter()
        .any(|d| d["kind"] == "download" && d["decision"] == "denied"));
    b.begin_command();
    b.set_command_policy(
        &Value::Null,
        Some(&json!({"granted":true,"grantedBy":"fixture","reason":"consent"})),
    );
    b.click("#download", &c).unwrap();
    b.wait_for_download(Duration::from_secs(5), &c).unwrap();
    let completed = b
        .downloads()
        .iter()
        .find(|d| d["state"] == "completed")
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(completed["filePath"].as_str().unwrap()).unwrap(),
        "policy bytes\n"
    );
    assert!(b.downloads().iter().any(|d| d["state"] == "completed"
        && d["suggestedFilename"] == "policy.txt"
        && d["filePath"].is_string()));
}
#[test]
fn initial_load_dialogs_are_dismissed_before_command_budget_applies_to_reload() {
    let server = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &server.origin, false);
    let c = Cancellation::default();
    b.navigate(&format!("{}/initial-dialogs", server.origin), &c)
        .expect("Source first load dismisses all 30 alerts before command guard attachment");
    let first: Value = serde_json::from_str(&b.observation_raw(&c).unwrap()).unwrap();
    assert_eq!(first["title"], "Dialogs");
    assert!(
        b.dialogs().is_empty(),
        "first load has no command dialog ledger"
    );
    assert!(b.dialogs_raw().is_empty());

    b.begin_command();
    let started = Instant::now();
    assert_eq!(
        b.history("reload", &c).unwrap_err().code,
        "BrowserDialogLimitExceeded"
    );
    assert!(started.elapsed() < Duration::from_secs(3));
    assert_eq!(
        b.dialogs().len(),
        20,
        "explicit command limit stays unchanged"
    );
    b.begin_command();
    let next: Value = serde_json::from_str(&b.observation_raw(&c).unwrap()).unwrap();
    assert_eq!(next["title"], "Dialogs");
    assert!(next["interactiveElements"]
        .as_array()
        .is_some_and(|elements| !elements.is_empty()));
    assert!(
        b.dialogs().is_empty(),
        "next command cannot inherit unsettled alerts"
    );
    b.begin_command();
    b.evaluate("alert('later command');true", &c).unwrap();
    assert_eq!(b.dialogs().len(), 1);
    assert_eq!(b.dialogs()[0]["message"], "later command");
}

#[test]
fn finite_dialog_storms_finish_before_budget_refusal_without_a_blocked_renderer() {
    let server = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &server.origin, false);
    let c = Cancellation::default();
    b.navigate(&server.origin, &c).unwrap();
    b.begin_command();
    let start = Instant::now();
    let error = b
        .evaluate(
            "window.dialogCount=0;for(;dialogCount<40;dialogCount++)alert('TOKEN=private https://x.test/?q=secret');window.dialogFinished=true;true",
            &c,
        )
        .unwrap_err();
    assert_eq!(error.code, "BrowserDialogLimitExceeded");
    assert!(start.elapsed() < Duration::from_secs(3));
    assert_eq!(b.dialogs().len(), 20);
    assert!(b
        .dialogs()
        .iter()
        .all(|d| !d["message"].as_str().unwrap().contains("private")));
    assert_eq!(
        b.evaluate("[dialogCount,dialogFinished]", &c).unwrap(),
        json!([40, true]),
        "Source settles the complete finite action before reporting its budget"
    );
    assert_eq!(
        b.evaluate("1+1", &Cancellation::default()).unwrap(),
        json!(2)
    );
}

#[test]
fn infinite_dialog_actions_keep_the_source_caller_timeout_boundary() {
    let server = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &server.origin, false);
    let c = Cancellation::default();
    b.navigate(&format!("{}/infinite-dialogs", server.origin), &c)
        .unwrap();
    b.set_action_timeout(Duration::from_secs(1));
    b.begin_command();
    let start = Instant::now();
    assert_eq!(
        b.click("#storm", &c).unwrap_err().code,
        "BrowserActionTimeout"
    );
    assert!(start.elapsed() >= Duration::from_millis(900));
    assert!(start.elapsed() < Duration::from_secs(3));
    eprintln!(
        "Native infinite click: BrowserActionTimeout after {:?}",
        start.elapsed()
    );
    b.begin_command();
    assert_eq!(
        b.evaluate("2+2", &Cancellation::default()).unwrap(),
        json!(4)
    );
    assert!(
        b.dialogs().is_empty(),
        "timed-out execution must be settled before the next command"
    );
}

#[test]
fn a_context_created_without_download_capability_cannot_enable_it_later() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("document.querySelector('#cover').remove();true", &c)
        .unwrap();
    b.begin_command();
    b.set_command_policy(
        &Value::Null,
        Some(&json!({"granted":true,"grantedBy":"later","reason":"consent"})),
    );
    b.click("#download", &c).unwrap();
    b.pump_events(Duration::from_millis(150), &c).unwrap();
    assert!(b
        .policy_decisions()
        .iter()
        .any(|d| d["kind"] == "download" && d["decision"] == "denied"));
}
#[test]
fn cancellation_during_drag_releases_the_pressed_pointer() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("document.querySelector('#cover').remove();window.held=false;addEventListener('mousedown',()=>held=true);addEventListener('mouseup',()=>held=false);addEventListener('mousemove',e=>{if(e.buttons){let end=performance.now()+80;while(performance.now()<end){}}});true",&c).unwrap();
    let cancel = Cancellation::default();
    let signal = cancel.clone();
    let worker = thread::spawn(move || {
        thread::sleep(Duration::from_millis(130));
        signal.cancel();
    });
    let error = b.drag("#covered", "#name", &cancel).unwrap_err();
    assert_eq!(error.code, "BrowserActionCancelled");
    worker.join().unwrap();
    assert_eq!(b.evaluate("window.held", &c).unwrap(), json!(false));
}
#[test]
#[cfg(windows)]
fn the_job_contains_the_real_browser_children_and_drop_reaps_every_member() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    let pids = b.owned_process_ids();
    assert!(
        pids.len() > 1,
        "JobObject census must include renderer/GPU/utility children"
    );
    assert!(pids.contains(&b.process_id()));
    assert!(pids
        .iter()
        .all(|pid| codevalanche_browser_cdp::process_is_alive(*pid)));
    drop(b);
    let deadline = Instant::now() + Duration::from_secs(3);
    while pids
        .iter()
        .any(|pid| codevalanche_browser_cdp::process_is_alive(*pid))
        && Instant::now() < deadline
    {
        thread::sleep(Duration::from_millis(20));
    }
    assert!(pids
        .iter()
        .all(|pid| !codevalanche_browser_cdp::process_is_alive(*pid)));
}

#[test]
fn hidden_text_does_not_satisfy_a_visibility_wait_and_dom_prototypes_cannot_replace_internal_actions(
) {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("document.querySelector('#cover').remove();let hidden=document.createElement('span');hidden.style.display='none';hidden.textContent='Invisible condition';document.body.append(hidden);true",&c).unwrap();
    assert_eq!(
        b.wait_for_text("Invisible condition", Duration::from_millis(120), &c)
            .unwrap_err()
            .code,
        "BrowserActionTimeout"
    );
    b.evaluate(
        "Document.prototype.querySelectorAll=()=>{throw Error('page replaced DOM methods')};true",
        &c,
    )
    .unwrap();
    b.type_text("#name", "safe", true, false, &c).unwrap();
    assert_eq!(
        b.evaluate("document.getElementById('name').value", &c)
            .unwrap(),
        json!("safe")
    );
}

#[test]
fn cancelling_a_download_wait_cancels_the_download_and_settles_its_event() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, true);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("document.querySelector('#cover').remove();document.querySelector('#download').href='/slow-download';true",&c).unwrap();
    b.begin_command();
    b.set_command_policy(
        &Value::Null,
        Some(&json!({"granted":true,"grantedBy":"fixture","reason":"consent"})),
    );
    b.click("#download", &c).unwrap();
    assert_eq!(b.downloads().len(), 1);
    assert_eq!(b.downloads()[0]["allowed"], true);
    assert_eq!(b.downloads()[0]["grantedBy"], "fixture");
    b.begin_command();
    b.set_command_policy(&Value::Null, None);
    assert_eq!(b.downloads()[0]["allowed"], true);
    assert_eq!(b.downloads()[0]["state"], "inProgress");
    assert_eq!(
        b.downloads().len(),
        1,
        "a command boundary must retain metadata for an active download"
    );
    let cancel = Cancellation::default();
    let signal = cancel.clone();
    let worker = thread::spawn(move || {
        thread::sleep(Duration::from_millis(120));
        signal.cancel();
    });
    let start = Instant::now();
    assert_eq!(
        b.wait_for_download(Duration::from_secs(5), &cancel)
            .unwrap_err()
            .code,
        "BrowserActionCancelled"
    );
    assert!(start.elapsed() < Duration::from_secs(2));
    worker.join().unwrap();
    b.pump_events(Duration::from_millis(150), &c).unwrap();
    assert!(b.downloads().iter().any(|d| d["state"] == "canceled"));
    assert!(!p.path().join("downloads/slow.txt").exists());
}
#[test]
fn pressing_a_key_in_a_preview_password_field_is_allowed_as_in_the_source() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("document.querySelector('#cover').remove();const el=document.querySelector('#shown');el.autocomplete='section-signup new-password';el.focus();window.keys=0;el.addEventListener('keydown',()=>keys++);true",&c).unwrap();
    b.press("Enter", &c).unwrap();
    assert_eq!(b.evaluate("keys", &c).unwrap(), json!(1));
}
#[test]
fn raw_console_diagnostics_preserve_an_emoji_cut_in_the_middle_of_a_utf16_pair() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("console.error('a'+'😀'.repeat(300));true", &c)
        .unwrap();
    let raw = b.diagnostics_raw();
    let baseline: Value =
        serde_json::from_str(include_str!("diagnostics-policy-baseline.json")).unwrap();
    assert_eq!(
        serde_json::to_string(&raw.0).unwrap(),
        baseline["rawBoundaryJson"].as_str().unwrap()
    );
}
#[test]
fn chromium_console_argument_previews_match_the_captured_playwright_text() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    let baseline: Value =
        serde_json::from_str(include_str!("diagnostics-policy-baseline.json")).unwrap();
    for expression in baseline["consoleCases"]["expressions"].as_array().unwrap() {
        b.evaluate(expression.as_str().unwrap(), &c).unwrap();
    }
    assert_eq!(
        json!(b.diagnostics().0),
        baseline["consoleCases"]["expected"]
    );
}

#[test]
fn headed_trusted_primitives_preserve_no_scroll_full_bounds_and_real_focus() {
    let server = Server::new();
    let p = tempfile::tempdir().unwrap();
    let executable = std::env::var_os("FN5_CHROMIUM_HEADED")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            std::path::PathBuf::from(std::env::var_os("FN5_CHROMIUM").unwrap())
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .join("chromium-1248/chrome-win64/chrome.exe")
        });
    assert!(executable.is_file());
    let mut b = Browser::launch(LaunchOptions {
        executable,
        profile_dir: p.path().join("headed"),
        headless: false,
        width: 800,
        height: 600,
        allowed_origin: Some(server.origin.clone()),
        download_dir: None,
    })
    .unwrap();
    let c = Cancellation::default();
    eprintln!("headed launched");
    b.navigate(&server.origin, &c).unwrap();
    eprintln!("headed navigated");
    b.wait_for_load_state("load", Duration::from_secs(3), &c)
        .unwrap();
    eprintln!("headed load");
    let focus_deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match b.focus_visible(&c) {
            Ok(()) => break,
            Err(e) if Instant::now() < focus_deadline => {
                eprintln!("waiting for headed focus: {}", e.code);
                thread::sleep(Duration::from_millis(50));
            }
            Err(e) => panic!("{}", e.code),
        }
    }
    eprintln!("headed focus");
    b.set_viewport(1600, 900, &c).unwrap();
    assert_eq!(
        b.evaluate("outerWidth>=innerWidth&&outerHeight>=innerHeight", &c)
            .unwrap(),
        json!(true),
        "headed viewport must fit in the actual browser window"
    );
    b.set_viewport(800, 600, &c).unwrap();
    assert_eq!(
        b.evaluate("[screen.width,screen.height]", &c).unwrap(),
        json!([800, 600])
    );
    b.evaluate("document.querySelector('#cover').remove();const far=document.createElement('button');far.id='far';far.style='position:absolute;top:1400px';far.textContent='Far';document.body.append(far);const partial=document.createElement('button');partial.id='partial';partial.style='position:absolute;left:-10px;top:250px;width:30px';document.body.append(partial);const frame=document.createElement('iframe');frame.id='frame';frame.style='position:absolute;left:100px;top:350px;width:300px;height:150px';frame.srcdoc='<button id=inside>Inside</button>';document.body.append(frame);true",&c).unwrap();
    eprintln!("headed dom");
    let before = b.evaluate("scrollY", &c).unwrap();
    assert!(b
        .resolve_visible_target_point("#far", &c)
        .unwrap_err()
        .code
        .starts_with("trusted_visible_browser_input_refused"));
    assert_eq!(b.evaluate("scrollY", &c).unwrap(), before);
    assert!(b.resolve_visible_target_point("#partial", &c).is_err());
    b.wait_for_selector("#frame >>> #inside", Duration::from_secs(2), &c)
        .unwrap();
    let framed = b
        .resolve_visible_target_point("#frame >>> #inside", &c)
        .unwrap();
    assert!(framed.0 > 100.0 && framed.1 > 350.0 && framed.0 < 400.0 && framed.1 < 500.0);
    eprintln!("headed iframe");
    let point = b.resolve_visible_target_point("#name", &c).unwrap();
    b.move_at(point.0, point.1, &c).unwrap();
    b.click_at(point.0, point.1, &c).unwrap();
    eprintln!("headed click");
    b.type_focused(" trusted", false, false, &c).unwrap();
    assert_eq!(
        b.evaluate("document.querySelector('#name').value", &c)
            .unwrap(),
        json!("seed trusted")
    );
    eprintln!("headed type");
    b.drag_points(point, (point.0 + 30.0, point.1), &c).unwrap();
    eprintln!("headed drag");
    b.scroll_at(600.0, 300.0, 0.0, 150.0, &c).unwrap();
    assert!(b.evaluate("scrollY>0", &c).unwrap() == true);
    eprintln!("headed close");
    b.close().unwrap();
    eprintln!("headed closed");
}
#[test]
fn load_state_waits_use_navigation_timeout_and_are_cancellable() {
    let server = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &server.origin, false);
    let c = Cancellation::default();
    b.navigate(&server.origin, &c).unwrap();
    b.wait_for_load_state("domcontentloaded", Duration::from_secs(1), &c)
        .unwrap();
    b.wait_for_load_state("load", Duration::from_secs(1), &c)
        .unwrap();
    let cancelled = Cancellation::default();
    cancelled.cancel();
    assert_eq!(
        b.wait_for_load_state("load", Duration::from_secs(1), &cancelled)
            .unwrap_err()
            .code,
        "BrowserActionCancelled"
    );
}

#[test]
fn observation_raw_keeps_the_existing_json_when_an_interactive_label_is_cut_mid_emoji() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("const button=document.createElement('button');button.id='unicode-label';button.textContent='a'.repeat(119)+'😀';document.body.append(button);true",&c).unwrap();
    let raw = b.observation_raw(&c).unwrap();
    assert!(
        raw.contains(&format!("{}\\ud83d", "a".repeat(119))),
        "raw inner JSON must keep the lone UTF16 unit"
    );
    assert!(raw.contains("\"selector\":\"#unicode-label\""));
}
#[test]
fn observed_selector_json_with_a_lone_utf16_unit_remains_dispatchable() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("document.querySelector('#cover').remove();const button=document.createElement('button');button.setAttribute('data-testid','x'+String.fromCharCode(0xd800));button.textContent='Raw target';button.onclick=()=>window.rawHit=true;document.body.append(button);true",&c).unwrap();
    let selector_json = r#""[data-testid=\"x\ud800\"]""#;
    let point = b
        .resolve_target_json_point(selector_json, true, &c)
        .unwrap();
    b.click_at(point.0, point.1, &c).unwrap();
    assert_eq!(b.evaluate("window.rawHit", &c).unwrap(), json!(true));
    assert!(b
        .resolve_target_json_point(selector_json, false, &c)
        .is_ok());
    assert_eq!(
        b.resolve_target_json_point(r#""x\u0000""#, true, &c)
            .unwrap_err()
            .code,
        "BrowserInvalidSelector"
    );
    assert!(b.resolve_target_json_point("[1]", true, &c).is_err());
}

#[test]
fn the_full_locator_selector_dsl_matches_real_node_click_outcomes() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&format!("{}/selectors", s.origin), &c).unwrap();
    let cases: Value = serde_json::from_str(include_str!("selector-baseline.json")).unwrap();
    for case in cases.as_array().unwrap() {
        b.evaluate("window.hit=null;true", &c).unwrap();
        let result = b.resolve_target_point(case["selector"].as_str().unwrap(), &c);
        if case["expected"]["ok"] == true {
            let point = result.unwrap_or_else(|e| panic!("{}: {}", case["selector"], e.code));
            b.click_at(point.0, point.1, &c).unwrap();
            assert_eq!(
                b.evaluate("window.hit", &c).unwrap(),
                case["expected"]["hit"],
                "{}",
                case["selector"]
            );
        } else {
            assert_eq!(
                result.unwrap_err().code,
                case["expected"]["code"].as_str().unwrap(),
                "{}",
                case["selector"]
            );
        }
    }
}

#[test]
fn a_raw_title_event_and_console_code_unit_cannot_break_the_cdp_stream() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("document.title='Raw title'+String.fromCharCode(0xd800);console.error(String.fromCharCode(0xd800)+' TOKEN=secret');true",&c).unwrap();
    b.pump_events(Duration::from_millis(80), &c).unwrap();
    let raw = b.observation_raw(&c).unwrap();
    assert!(raw.contains("Raw title\\ud800"));
    let baseline: Value =
        serde_json::from_str(include_str!("diagnostics-policy-baseline.json")).unwrap();
    assert_eq!(
        serde_json::to_string(&b.diagnostics_raw().0).unwrap(),
        baseline["rawProtocolJson"].as_str().unwrap()
    );
    assert_eq!(b.evaluate("1+1", &c).unwrap(), json!(2));
}
#[test]
fn native_context_is_incognito_and_preserves_real_node_default_media_navigator_and_screen() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    assert!(
        !b.browser_context_id().is_empty(),
        "source used a new incognito context, never the profile's default context"
    );
    b.navigate(&s.origin, &c).unwrap();
    let baseline: Value = serde_json::from_str(include_str!("context-baseline.json")).unwrap();
    assert_eq!(
        b.evaluate(baseline["expression"].as_str().unwrap(), &c)
            .unwrap(),
        baseline["expected"]
    );
}
#[test]
fn origin_scoped_http_only_client_cookie_is_available_only_inside_the_allowed_context() {
    let s = Server::new();
    let other = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    assert!(b
        .set_origin_cookies(
            &other.origin,
            &[("__clientcap".into(), "fixture".into())],
            &c
        )
        .is_err());
    b.set_origin_cookies(&s.origin, &[("__clientcap".into(), "fixture".into())], &c)
        .unwrap();
    b.navigate(&format!("{}/cookie", s.origin), &c).unwrap();
    assert!(b
        .evaluate("document.body.textContent", &c)
        .unwrap()
        .as_str()
        .unwrap()
        .contains("__clientcap=fixture"));
    assert_eq!(b.evaluate("document.cookie", &c).unwrap(), json!(""));
    assert!(b
        .set_origin_cookies(&s.origin, &[("bad\r\nname".into(), "bad".into())], &c)
        .is_err());
}

// Pending execution while the user's build/test pause is active.
#[test]
fn issued_reference_selectors_bypass_only_the_raw_model_string_gate() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("document.querySelector('#cover').remove();const b=document.createElement('button');b.id='long';b.setAttribute('data-testid','l'.repeat(1100));b.textContent='Long reference';b.onclick=()=>window.longHit=true;document.body.append(b);true",&c).unwrap();
    let selector = format!("[data-testid=\"{}\"]", "l".repeat(1100));
    let literal = serde_json::to_string(&selector).unwrap();
    assert_eq!(
        b.resolve_target_json_point(&literal, true, &c)
            .unwrap_err()
            .code,
        "BrowserInvalidSelector"
    );
    let point = b.resolve_reference_json_point(&literal, true, &c).unwrap();
    b.click_at(point.0, point.1, &c).unwrap();
    assert_eq!(b.evaluate("window.longHit", &c).unwrap(), json!(true));
}
#[test]
fn raw_json_fill_focuses_without_clicking_and_keeps_unicode_input_semantics() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("const el=document.querySelector('#name');el.setAttribute('data-testid','x'+String.fromCharCode(0xd800));window.inputClicks=0;el.addEventListener('click',()=>inputClicks++);true",&c).unwrap();
    let literal = r#""[data-testid=\"x\ud800\"]""#;
    b.type_json_selector(literal, "Țară 😀", true, false, &c)
        .unwrap();
    assert_eq!(
        b.evaluate("document.getElementById('name').value", &c)
            .unwrap(),
        json!("Țară 😀")
    );
    assert_eq!(b.evaluate("inputClicks", &c).unwrap(), json!(0));
    b.evaluate("document.querySelector('#cover').remove();true", &c)
        .unwrap();
    b.type_json_selector(literal, " Aé😀", false, false, &c)
        .unwrap();
    assert_eq!(
        b.evaluate("document.getElementById('name').value", &c)
            .unwrap(),
        json!("Țară 😀 Aé😀")
    );
    assert_eq!(b.evaluate("inputClicks", &c).unwrap(), json!(1));
}
#[test]
fn json_selector_drag_presses_source_before_scrolling_to_an_offscreen_destination() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("document.body.innerHTML='<div id=from style=\"width:100px;height:100px;background:red\">Source</div><div id=to style=\"position:absolute;top:1600px;width:100px;height:100px;background:blue\">Target</div>';window.dragStart=null;window.dragEnd=null;addEventListener('mousedown',e=>dragStart=e.target.id);addEventListener('mouseup',e=>dragEnd=e.target.id);true",&c).unwrap();
    b.drag_json_selectors(r##""#from""##, r##""#to""##, &c)
        .unwrap();
    assert_eq!(b.evaluate("dragStart", &c).unwrap(), json!("from"));
    assert_eq!(b.evaluate("dragEnd", &c).unwrap(), json!("to"));
}
// Pending source/browser verification: preview supports password controls.
#[test]
fn preview_password_and_autocomplete_controls_keep_the_source_typing_capability() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    for selector in ["#pw", "#shown"] {
        b.type_text(selector, "synthetic-preview-value", true, false, &c)
            .unwrap();
        assert_eq!(
            b.evaluate(&format!("document.querySelector('{}').value", selector), &c)
                .unwrap(),
            json!("synthetic-preview-value")
        );
    }
}
#[test]
fn readonly_and_focusable_controls_still_receive_keyevents_and_submit() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("document.querySelector('#cover').remove();window.keys=[];for(const id of ['ro','covered'])document.getElementById(id).addEventListener('keydown',e=>keys.push([id,e.key]));true",&c).unwrap();
    b.type_text("#ro", "x", false, true, &c).unwrap();
    b.type_text("#covered", "y", false, true, &c).unwrap();
    assert_eq!(
        b.evaluate("keys", &c).unwrap(),
        json!([
            ["ro", "x"],
            ["ro", "Enter"],
            ["covered", "y"],
            ["covered", "Enter"]
        ])
    );
    assert_eq!(
        b.evaluate("document.getElementById('ro').value", &c)
            .unwrap(),
        json!("")
    );
}

// Pending source/cancellation semantics while builds are paused.
#[test]
fn a_disabled_control_can_be_hovered_but_not_clicked_and_visible_actions_do_not_autoscroll() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("document.body.innerHTML='<button id=disabled disabled style=\"position:absolute;top:450px\">Disabled</button><div style=\"height:2000px\"></div>';window.hovered=false;document.getElementById('disabled').addEventListener('mouseover',()=>hovered=true);true",&c).unwrap();
    b.hover("#disabled", &c).unwrap();
    assert_eq!(b.evaluate("hovered", &c).unwrap(), json!(true));
    assert_eq!(b.evaluate("scrollY", &c).unwrap(), json!(0));
    b.set_action_timeout(Duration::from_millis(500));
    assert_eq!(
        b.click("#disabled", &c).unwrap_err().code,
        "BrowserActionTimeout"
    );
}
#[test]
fn source_typing_and_keyevent_traces_are_conserved_for_preview_controls() {
    let baseline: Value = serde_json::from_str(include_str!("typing-baseline.json")).unwrap();
    assert_eq!(
        baseline["captured"], true,
        "Node source capture is pending the user's explicit test resume"
    );
    let s = Server::new();
    for case in baseline["cases"].as_array().unwrap() {
        let p = tempfile::tempdir().unwrap();
        let mut b = launch(p.path(), &s.origin, false);
        let c = Cancellation::default();
        b.navigate(&s.origin, &c).unwrap();
        b.evaluate(
            &format!(
                "document.open();document.write({});document.close();true",
                serde_json::to_string(baseline["html"].as_str().unwrap()).unwrap()
            ),
            &c,
        )
        .unwrap();
        b.evaluate("window.trace=[];for(const kind of ['keydown','keypress','beforeinput','input','keyup','click'])document.addEventListener(kind,event=>{trace.push({type:event.type,key:event.key??null,code:event.code??null,data:event.data??null,trusted:event.isTrusted,target:event.target.id,ctrl:event.ctrlKey??false,meta:event.metaKey??false,shift:event.shiftKey??false})});true",&c).unwrap();
        let input = &case["input"];
        let selector = input["selector"].as_str().unwrap();
        let text =
            codevalanche_browser_cdp::Utf16String::from_json(input["textJson"].as_str().unwrap())
                .unwrap();
        if input["focused"] == true {
            b.click(selector, &c).unwrap();
            b.type_focused_text(&text, input["clear"] == true, input["submit"] == true, &c)
                .unwrap();
        } else {
            b.type_json_selector_text(
                &serde_json::to_string(selector).unwrap(),
                &text,
                input["clear"] == true,
                input["submit"] == true,
                &c,
            )
            .unwrap();
        }
        let actual=b.evaluate(&format!("(()=>{{const el=document.querySelector({});return JSON.stringify({{value:'value'in el?el.value:el.textContent,trace:window.trace}})}})()",json!(selector)),&c).unwrap();
        assert_eq!(actual, case["expectedJson"], "{}", input["name"]);
    }
}
// Pending: startup cancellation is a new lifecycle guarantee, not a build run.
#[test]
fn launch_honors_an_already_cancelled_owner_before_starting_a_browser() {
    let p = tempfile::tempdir().unwrap();
    let cancel = Cancellation::default();
    cancel.cancel();
    let result = Browser::launch_with_cancel(
        LaunchOptions {
            executable: std::env::var_os("FN5_CHROMIUM").unwrap().into(),
            profile_dir: p.path().join("not-created"),
            headless: true,
            width: 800,
            height: 600,
            allowed_origin: None,
            download_dir: None,
        },
        &cancel,
    );
    assert_eq!(result.err().unwrap().code, "BrowserActionCancelled");
    assert!(!p.path().join("not-created").exists());
}

// Real Source input-boundaries-node.test.mjs establishes Chrome's alert
// boundary normalizes lone UTF16 to FFFD; raw labels/titles do not normalize.
#[test]
fn raw_dialogs_and_disclosure_preserve_the_source_chrome_replacement_character() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.begin_command();
    b.evaluate(
        "alert(String.fromCharCode(0xd800)+' TOKEN=secret');true",
        &c,
    )
    .unwrap();
    let raw = serde_json::to_string(b.dialogs_raw()).unwrap();
    assert!(raw.contains("\u{fffd} TOKEN=[REDACTED]"));
    let disclosure =
        codevalanche_browser_cdp::side_effect_disclosure_raw(b.policy_decisions(), b.dialogs_raw());
    assert!(disclosure.get().contains('\u{fffd}'));
    assert!(
        codevalanche_browser_cdp::describe_side_effects_raw(&disclosure)
            .unwrap()
            .json_text()
            .contains('\u{fffd}')
    );
    assert_eq!(b.evaluate("1+1", &c).unwrap(), json!(2));
}
// Pending history parity: network-document response, not an entry alone, means moved.
#[test]
fn same_document_history_reports_no_response_while_reload_waits_for_document_load() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("history.pushState({},'', '#state');true", &c)
        .unwrap();
    assert!(!b.history_with_wait("back", "domcontentloaded", &c).unwrap());
    assert!(b.history_with_wait("reload", "load", &c).unwrap());
    assert_eq!(b.current_url(), format!("{}/", s.origin));
}

// Preserve the raw input until the browser boundary; Source Chrome itself
// replaces lone surrogates for input text, as its real Node probe confirms.
#[test]
fn utf16_text_apis_preserve_the_source_chrome_input_normalization() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    let text = codevalanche_browser_cdp::Utf16String::from_json(r#""x\ud800y""#).unwrap();
    b.type_json_selector_text(r##""#name""##, &text, true, false, &c)
        .unwrap();
    let actual = b
        .evaluate("JSON.stringify(document.getElementById('name').value)", &c)
        .unwrap();
    assert_eq!(actual.as_str().unwrap(), "\"x\u{fffd}y\"");
}
#[test]
fn trusted_reference_geometry_does_not_add_a_hit_test_or_scroll_policy() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    let before = b.evaluate("scrollY", &c).unwrap();
    assert!(
        b.resolve_reference_json_point(r##""#name""##, false, &c)
            .is_ok(),
        "source full-bounds guard accepts a CSS-visible covered target"
    );
    assert_eq!(b.evaluate("scrollY", &c).unwrap(), before);
}

// Written before the caret/full-page implementation; UNRUN during the build pause.
#[test]
fn screenshot_caret_shadow_iframe_and_dom_size_policies_match_real_node_pixels() {
    fn pixels(bytes: &[u8]) -> (u32, u32, Vec<u8>) {
        let decoder = png::Decoder::new(std::io::Cursor::new(bytes));
        let mut reader = decoder.read_info().unwrap();
        let mut output = vec![0; reader.output_buffer_size()];
        let info = reader.next_frame(&mut output).unwrap();
        output.truncate(info.buffer_size());
        (info.width, info.height, output)
    }
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.set_viewport(480, 360, &c).unwrap();
    // Source screenshot generator starts from its new page's about:blank.
    // The general HTTP fixture schedules a DOM mutation after 150ms; keeping
    // that Window across document.write would contaminate later images.
    b.navigate("about:blank", &c).unwrap();
    let directory = std::env::var_os("FN5_SCREENSHOT_BASELINE_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../../audit/FN-5/baseline/screenshots")
        });
    let cases: Value = serde_json::from_str(include_str!("screenshot-cases.json")).unwrap();
    for case in cases.as_array().unwrap() {
        let html = serde_json::to_string(case["html"].as_str().unwrap()).unwrap();
        b.evaluate(
            &format!("document.open();document.write({html});document.close();true"),
            &c,
        )
        .unwrap();
        b.wait_for_load_state("load", Duration::from_secs(5), &c)
            .unwrap();
        if matches!(case["focus"].as_str(), Some("main" | "iframe")) {
            b.wait_for_selector(
                "iframe >> internal:control=enter-frame >> textarea",
                Duration::from_secs(5),
                &c,
            )
            .unwrap();
        }
        let focus = match case["focus"].as_str() {
            Some("main") => "document.querySelector('#main').focus()",
            Some("iframe") => "document.querySelector('iframe').contentDocument.querySelector('textarea').focus()",
            Some("shadow") => "document.querySelector('#shadow').shadowRoot.querySelector('[contenteditable]').focus()",
            _ => "void 0",
        };
        b.evaluate(&format!("{focus};true"), &c).unwrap();
        let inspect = "(()=>{const rows=[];function visit(root){for(const el of root.querySelectorAll('input,textarea,[contenteditable]'))rows.push([el.tagName,el.style.getPropertyValue('caret-color'),el.style.getPropertyPriority('caret-color')]);for(const el of root.querySelectorAll('*')){if(el.shadowRoot)visit(el.shadowRoot);if(el.tagName==='IFRAME'&&el.contentDocument)visit(el.contentDocument)}}visit(document);return {rows,cleanup:typeof window.__pwCleanupScreenshot}})()";
        let before = b.evaluate(inspect, &c).unwrap();
        for full in [false, true] {
            let source = std::fs::read(directory.join(format!(
                "{}-{}.png",
                case["name"].as_str().unwrap(),
                if full { "full" } else { "viewport" }
            )))
            .expect("capture the real Node screenshot baseline after tests resume");
            let native = b.screenshot(full, &c).unwrap();
            let actual = pixels(&native);
            let expected = pixels(&source);
            assert_eq!(
                (actual.0, actual.1),
                (expected.0, expected.1),
                "{} full={full} dimensions",
                case["name"]
            );
            assert_eq!(actual.2.len(), expected.2.len(), "pixel encoding length");
            let total = actual.0 as usize * actual.1 as usize;
            let channels = actual.2.len() / total;
            let differences = actual
                .2
                .chunks_exact(channels)
                .zip(expected.2.chunks_exact(channels))
                .filter(|(a, b)| a != b)
                .count();
            let fraction = differences as f64 / total as f64;
            eprintln!(
                "Screenshot {} full={full}: pixels {differences}/{total}, fraction {fraction:.8}",
                case["name"]
            );
            if differences > 0 {
                eprintln!(
                    "First pixel differences {:?}",
                    actual
                        .2
                        .iter()
                        .zip(&expected.2)
                        .enumerate()
                        .filter(|(_, (a, b))| a != b)
                        .take(16)
                        .map(|(index, (a, b))| (
                            (index / channels) % actual.0 as usize,
                            (index / channels) / actual.0 as usize,
                            index % channels,
                            *a,
                            *b
                        ))
                        .collect::<Vec<_>>()
                );
                let output = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("../../../audit/FN-5/verification/screenshots-native");
                std::fs::create_dir_all(&output).unwrap();
                std::fs::write(
                    output.join(format!(
                        "{}-{}.png",
                        case["name"].as_str().unwrap(),
                        if full { "full" } else { "viewport" }
                    )),
                    &native,
                )
                .unwrap();
                let dom=b.evaluate("({url:location.href,html:document.documentElement.outerHTML,frames:[...document.querySelectorAll('iframe')].map(frame=>({html:frame.contentDocument?.documentElement.outerHTML,url:frame.contentWindow?.location.href}))})",&c).unwrap();
                std::fs::write(
                    output.join(format!("{}-dom.json", case["name"].as_str().unwrap())),
                    serde_json::to_string_pretty(&dom).unwrap(),
                )
                .unwrap();
            }
            // Same USER threshold as browser.rs::assert_pixels and the
            // original capture.json: fraction of differing pixels <= 0.001.
            assert!(fraction<=0.001,"{} full={full}: pixel fraction {fraction}; Native PNG retained in audit/FN-5/verification/screenshots-native",case["name"]);
            assert_eq!(
                b.evaluate(inspect, &c).unwrap(),
                before,
                "all original caret values/priorities restored"
            );
        }
    }
}

#[test]
fn screenshot_cancellation_restores_caret_and_keeps_renderer_usable() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("document.body.innerHTML='<input style=\"caret-color:magenta!important\" value=abc><span style=\"font-family:pending\">pending</span>';let st=document.createElement('style');st.textContent='@font-face{font-family:pending;src:url(/font-pending)}';document.head.append(st);document.querySelector('input').focus();document.fonts.load('20px pending').catch(()=>{});true", &c).unwrap();
    let cancel = Cancellation::default();
    let trigger = cancel.clone();
    let t = thread::spawn(move || {
        thread::sleep(Duration::from_millis(200));
        trigger.cancel()
    });
    assert_eq!(
        b.screenshot(false, &cancel).unwrap_err().code,
        "BrowserActionCancelled"
    );
    t.join().unwrap();
    assert_eq!(b.evaluate("[document.querySelector('input').style.getPropertyValue('caret-color'),document.querySelector('input').style.getPropertyPriority('caret-color')]", &c).unwrap(), json!(["magenta","important"]));
    // The isolated world must also have removed its cleanup slot. A subsequent
    // capture exercises that world again, rather than inspecting page globals.
    b.evaluate("document.querySelector('span').remove();true", &c)
        .unwrap();
    assert!(b.screenshot(false, &c).is_ok());
}

#[test]
fn raw_wait_selector_and_text_keep_lone_utf16_units() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("const el=document.createElement('div');el.setAttribute('data-raw','x'+String.fromCharCode(0xd800));el.textContent='wait '+String.fromCharCode(0xd800);document.body.append(el);true",&c).unwrap();
    let selector =
        codevalanche_browser_cdp::Utf16String::from_json(r#""[data-raw=\"x\ud800\"]""#).unwrap();
    let text = codevalanche_browser_cdp::Utf16String::from_json(r#""wait \ud800""#).unwrap();
    b.wait_for_selector_text(&selector, Duration::from_secs(1), &c)
        .unwrap();
    b.wait_for_text_raw(&text, Duration::from_secs(1), &c)
        .unwrap();
}

#[test]
fn screenshot_default_budget_accepts_fonts_ready_after_fifteen_seconds() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("document.body.innerHTML='<span style=\"font-family:delayed\">delayed</span>';let style=document.createElement('style');style.textContent='@font-face{font-family:delayed;src:url(/font-delay)}';document.head.append(style);document.fonts.load('20px delayed').catch(()=>{});true",&c).unwrap();
    let started = std::time::Instant::now();
    assert!(!b.screenshot(false, &c).unwrap().is_empty());
    assert!(started.elapsed() >= Duration::from_secs(15));
}

#[test]
fn native_raw_policy_and_download_transaction_keep_lone_grantor_and_decider() {
    use serde_json::value::RawValue;
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, true);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    let popup: Box<RawValue> = serde_json::from_str(
        r#"{"mode":"deny","decidedBy":"operator\ud800","reason":"unused\udc00"}"#,
    )
    .unwrap();
    let authorization: Box<RawValue> = serde_json::from_str(
        r#"{"granted":true,"grantedBy":"grantor\ud800","reason":"consent\udc00"}"#,
    )
    .unwrap();
    assert!(codevalanche_browser_cdp::has_download_authorization_json(
        Some(&authorization)
    ));
    b.begin_command();
    b.set_command_policy_json(&popup, Some(&authorization));
    b.evaluate(
        "document.querySelector('#cover').remove();window.open('/raw-popup');true",
        &c,
    )
    .unwrap();
    b.pump_events(Duration::from_millis(200), &c).unwrap();
    assert!(b
        .policy_decisions_raw()
        .iter()
        .any(|row| row.get().contains("operator\\ud800")));
    b.click("#download", &c).unwrap();
    b.wait_for_download(Duration::from_secs(5), &c).unwrap();
    let rows = b.drain_download_events_json();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|row| row.get().contains("grantor\\ud800")));
    assert!(
        b.drain_download_events().is_empty(),
        "raw/scalar adapters consume one logical queue"
    );
    assert!(b
        .policy_decisions_raw()
        .iter()
        .any(|row| row.get().contains("download authorized by grantor\\ud800")));
    let disclosure = codevalanche_browser_cdp::side_effect_disclosure_json(
        b.policy_decisions_raw(),
        b.dialogs_raw(),
    );
    assert!(disclosure.get().contains("operator\\ud800"));
    b.begin_command();
    assert!(b.policy_decisions_raw().is_empty());
}

#[test]
fn visible_main_frame_actions_pass_source_states_and_hidden_frame_owners_stay_hidden() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    b.evaluate("document.body.innerHTML='<button id=visible onclick=\"window.clicked=true\">Visible</button><input id=editable><iframe id=hidden style=\"visibility:hidden\" srcdoc=\"<button id=inside>Inside</button><input id=innerEdit>\"></iframe>';true",&c).unwrap();
    b.click("#visible", &c).unwrap();
    assert_eq!(b.evaluate("window.clicked", &c).unwrap(), json!(true));
    b.fill("#editable", "source-visible", &c).unwrap();
    assert_eq!(
        b.evaluate("document.querySelector('#editable').value", &c)
            .unwrap(),
        json!("source-visible")
    );
    assert_eq!(
        b.wait_for_selector(
            "#hidden >> internal:control=enter-frame >> #inside",
            Duration::from_millis(150),
            &c
        )
        .unwrap_err()
        .code,
        "BrowserActionTimeout"
    );
}

#[test]
fn hash_navigation_returns_only_after_its_cached_url_and_generation_commit() {
    let s = Server::new();
    let p = tempfile::tempdir().unwrap();
    let mut b = launch(p.path(), &s.origin, false);
    let c = Cancellation::default();
    b.navigate(&s.origin, &c).unwrap();
    let mut previous = b.document_generation();
    for index in 0..4 {
        let target = format!("{}/#committed-{index}", s.origin);
        b.navigate(&target, &c).unwrap();
        let returned = b.document_generation();
        assert!(
            returned > previous,
            "goto hash must await its own same-document commit"
        );
        assert_eq!(b.current_url(), target);
        assert!(!b.navigation_in_flight());
        b.pump_events(Duration::from_millis(10), &c).unwrap();
        assert_eq!(
            b.document_generation(),
            returned,
            "capture must not become stale after a queued hash event"
        );
        previous = returned;
    }
}
