//! Development-only host for browser conservation tests. No browser, admission
//! or HMAC implementation is reproduced by the fixture.
use codevalanche_browser_consent::{
    CancellationToken, ConsentAnswer, ConsentRequest, ConsentTicket, RequestInput,
};
use codevalanche_browser_runtime::BrowserAuthority;
use fn5_browser_ingress_contracts::{
    host_capability, native_guest_provenance,
    proxy::{
        browser::BrowserIngress,
        cookies::{SessionAuthority, SessionCookieJar},
        AuthenticatedProxy, ProxyConfig,
    },
    register_real_browser_callback_fixture,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{self, BufRead, Read, Write},
    net::TcpListener,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};

fn argument(name: &str) -> Result<PathBuf, String> {
    let arguments = std::env::args().skip(1).collect::<Vec<_>>();
    arguments
        .windows(2)
        .find(|pair| pair[0] == name)
        .map(|pair| PathBuf::from(&pair[1]))
        .ok_or_else(|| format!("missing fixture argument {name}"))
}
fn output(value: impl Serialize) -> Result<(), String> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &value).map_err(|error| error.to_string())?;
    writeln!(stdout)
        .and_then(|_| stdout.flush())
        .map_err(|error| error.to_string())
}
struct FixtureConsent {
    ticket: Arc<ConsentTicket>,
    cancel: Option<CancellationToken>,
    waited: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeReply<T> {
    event: &'static str,
    request_id: String,
    ok: bool,
    result: T,
}
#[derive(Serialize)]
struct CreatedConsent {
    request: ConsentRequest,
}
#[derive(Serialize)]
struct AnsweredConsent {
    answer: ConsentAnswer,
}
fn cancel_fixture_consents(tickets: &HashMap<String, FixtureConsent>) {
    for consent in tickets.values() {
        if let Some(cancel) = &consent.cancel {
            cancel.cancel();
        } else {
            consent.ticket.cancel();
        }
    }
}
fn owned_root(path: &Path) -> Result<PathBuf, String> {
    let base = dunce::canonicalize(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../scratchpad/fn5/temp"),
    )
    .map_err(|error| error.to_string())?;
    let root = dunce::canonicalize(path).map_err(|error| error.to_string())?;
    if root == base || !root.starts_with(&base) || !root.is_dir() {
        return Err("fixture root must be a directory below the worktree browser temp root".into());
    }
    for child in ["profile", "workspaces", "browser-temp", "temp"] {
        let child = dunce::canonicalize(root.join(child)).map_err(|error| error.to_string())?;
        if !child.starts_with(&root) || !child.is_dir() {
            return Err("fixture directories must remain inside the supplied root".into());
        }
    }
    let settings = dunce::canonicalize(root.join("profile/settings.json"))
        .map_err(|error| error.to_string())?;
    if !settings.starts_with(&root) || !settings.is_file() {
        return Err("fixture settings must remain inside the supplied root".into());
    }
    Ok(root)
}
fn run() -> Result<(), String> {
    let root = owned_root(&argument("--root")?)?;
    let browsers =
        dunce::canonicalize(argument("--browsers")?).map_err(|error| error.to_string())?;
    if !browsers.is_dir() {
        return Err("explicit browser directory required".into());
    }
    let secret = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let launch = uuid::Uuid::new_v4().to_string();
    let mut environment = HashMap::from([
        ("NODE_ENV".into(), "test".into()),
        (
            "CODEVALANCHE_IDENTITY_ADAPTER".into(),
            "desktop-cookie".into(),
        ),
        (
            "CODEVALANCHE_ENTITLEMENTS_ADAPTER".into(),
            "local-dev".into(),
        ),
        ("CODEVALANCHE_SESSION_SECRET".into(), secret.clone()),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            root.join("profile").display().to_string(),
        ),
        (
            "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
            root.join("profile/settings.json").display().to_string(),
        ),
        (
            "CODEVALANCHE_WORKSPACE_ROOT".into(),
            root.join("workspaces").display().to_string(),
        ),
        (
            "CODEVALANCHE_DESKTOP_BROWSER_TEMP_DIR".into(),
            root.join("browser-temp").display().to_string(),
        ),
        (
            "CODEVALANCHE_DESKTOP_PLATFORM".into(),
            if cfg!(windows) {
                "win32"
            } else if cfg!(target_os = "macos") {
                "darwin"
            } else {
                "linux"
            }
            .into(),
        ),
        (
            "PLAYWRIGHT_BROWSERS_PATH".into(),
            browsers.display().to_string(),
        ),
    ]);
    if let Ok(executable) = argument("--executable") {
        let executable = dunce::canonicalize(executable).map_err(|error| error.to_string())?;
        if !executable.is_file() {
            return Err("explicit browser executable must be a file".into());
        }
        environment.insert(
            "CODEVALANCHE_DESKTOP_BROWSER_EXECUTABLE".into(),
            executable.display().to_string(),
        );
    }
    let upstream = TcpListener::bind("127.0.0.1:0").map_err(|error| error.to_string())?;
    upstream
        .set_nonblocking(true)
        .map_err(|error| error.to_string())?;
    let upstream_origin = format!(
        "http://{}",
        upstream.local_addr().map_err(|error| error.to_string())?
    );
    let upstream_requests = Arc::new(AtomicUsize::new(0));
    let finished = Arc::new(AtomicBool::new(false));
    let counts = upstream_requests.clone();
    let stop = finished.clone();
    let upstream_thread = thread::spawn(move || {
        while !stop.load(Ordering::Acquire) {
            match upstream.accept() {
                Ok((mut socket, _)) => {
                    counts.fetch_add(1, Ordering::SeqCst);
                    let _ = socket.set_read_timeout(Some(Duration::from_millis(100)));
                    let mut request = [0_u8; 4096];
                    let _ = socket.read(&mut request);
                    let body = r#"{"ok":false,"error":"unexpected_fixture_upstream"}"#;
                    let _ = write!(socket, "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len());
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(5))
                }
                Err(_) => break,
            }
        }
    });
    let authority = BrowserAuthority::from_values(&environment)
        .ok_or("native browser authority not selected")?;
    let ingress = BrowserIngress::new(authority.clone(), &environment);
    let jar = Arc::new(
        SessionCookieJar::new(SessionAuthority::local_owner(secret.clone()))
            .with_verified_mutation_renewals(secret),
    );
    let mut config =
        ProxyConfig::new(upstream_origin.clone(), launch).with_browser(Some(ingress.clone()));
    if let Ok(value) = argument("--max-concurrent-requests") {
        config.max_concurrent_requests = value
            .to_str()
            .and_then(|value| value.parse::<usize>().ok())
            .filter(|value| (1..=256).contains(value))
            .ok_or("invalid fixture native request capacity")?;
    }
    let proxy =
        AuthenticatedProxy::start(config, jar.clone()).map_err(|error| error.to_string())?;
    let callback = register_real_browser_callback_fixture(&proxy);
    let admitted = ingress
        .admit_producer(&jar, proxy.origin())
        .map_err(|answer| format!("native guest admission failed: {}", answer.status))?;
    let subject = admitted.subject();
    output(
        json!({"protocol":"fn5-native-browser-fixture@1","event":"ready","pid":std::process::id(),"root":root,"origin":proxy.origin(),"upstreamOrigin":upstream_origin,"hostCapability":host_capability(proxy.origin()).ok_or("host capability missing")?,"bootstrap":callback.harness.bootstrap,"nativeGuest":native_guest_provenance(&jar),"subject":{"tenantId":subject.tenant_id,"userId":subject.user_id,"roles":subject.roles,"disabledActions":subject.disabled_actions}}),
    )?;
    let consent_store = authority.consent_store();
    let mut tickets: HashMap<String, FixtureConsent> = HashMap::new();
    let active_ticket_waiters = Arc::new(AtomicUsize::new(0));
    for command in io::stdin().lock().lines() {
        let command = command.map_err(|error| error.to_string())?;
        if command.len() > 4096 {
            return Err("fixture command too large".into());
        }
        let value: Value = serde_json::from_str(&command).map_err(|_| "invalid fixture command")?;
        match value["action"].as_str() {
            Some("createConsent") => {
                tickets
                    .retain(|_, consent| !consent.waited || consent.ticket.try_answer().is_none());
                if tickets.len() >= 128 {
                    output(
                        json!({"event":"reply","requestId":value["requestId"],"ok":false,"error":"fixture_ticket_limit"}),
                    )?;
                    continue;
                }
                let data = &value["input"];
                let field = |key: &str| data[key].as_str().unwrap_or("");
                let mut input = RequestInput::new(
                    field("kind"),
                    field("workspaceId"),
                    field("origin"),
                    field("url"),
                );
                input.filename = data["filename"].as_str().map(str::to_owned);
                input.run_key = data["runKey"].as_str().map(str::to_owned);
                input.ask_where_to_save = data["askWhereToSave"] == true;
                input.default_directory = data["defaultDirectory"].as_str().map(str::to_owned);
                input.timeout_ms = data["timeoutMs"].as_u64();
                input.timeout_ms_f64 = data["timeoutMs"].as_f64();
                input.now_ms = data["nowMs"].as_i64();
                let cancel = (data["runBoundLifetime"] == true).then(CancellationToken::new);
                if data["aborted"] == true {
                    if let Some(cancel) = &cancel {
                        cancel.cancel();
                    }
                }
                input.cancel = cancel.clone();
                let ticket = Arc::new(consent_store.request(input));
                let request = ticket.request.clone();
                tickets.insert(
                    request.id.clone(),
                    FixtureConsent {
                        ticket,
                        cancel,
                        waited: false,
                    },
                );
                output(NativeReply {
                    event: "reply",
                    request_id: value["requestId"].as_str().unwrap_or("").into(),
                    ok: true,
                    result: CreatedConsent { request },
                })?;
            }
            Some("waitConsent") => {
                if active_ticket_waiters
                    .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |count| {
                        (count < 128).then_some(count + 1)
                    })
                    .is_err()
                {
                    output(
                        json!({"event":"reply","requestId":value["requestId"],"ok":false,"error":"fixture_waiter_limit"}),
                    )?;
                    continue;
                }
                let id = value["consentId"].as_str().unwrap_or("").to_owned();
                let ticket = tickets.get_mut(&id).map(|consent| {
                    consent.waited = true;
                    consent.ticket.clone()
                });
                let store = consent_store.clone();
                let request_id = value["requestId"].as_str().unwrap_or("").to_owned();
                let active = active_ticket_waiters.clone();
                thread::spawn(move || {
                    let answer = ticket
                        .map(|ticket| ticket.wait())
                        .or_else(|| store.wait(&id));
                    if let Some(answer) = answer {
                        let _ = output(NativeReply {
                            event: "reply",
                            request_id,
                            ok: true,
                            result: AnsweredConsent { answer },
                        });
                    } else {
                        let _ = output(
                            json!({"event":"reply","requestId":request_id,"ok":false,"error":"fixture_consent_unknown"}),
                        );
                    }
                    active.fetch_sub(1, Ordering::SeqCst);
                });
            }
            Some("cancelConsent") => {
                let id = value["consentId"].as_str().unwrap_or("");
                let pending = consent_store
                    .list(None)
                    .iter()
                    .any(|request| request.id == id);
                if let Some(cancel) = tickets.get(id).and_then(|consent| consent.cancel.as_ref()) {
                    cancel.cancel();
                } else {
                    consent_store.cancel(id);
                }
                output(
                    json!({"event":"reply","requestId":value["requestId"],"ok":true,"result":{"cancelled":pending,"lateReason":consent_store.late_reason(id)}}),
                )?;
            }
            Some("census") => {
                let mut statistics = callback.statistics();
                statistics["upstreamRequests"] = json!(upstream_requests.load(Ordering::SeqCst));
                statistics["nativeGuest"] = json!(native_guest_provenance(&jar));
                statistics["nativeConsentWaiters"] =
                    json!(active_ticket_waiters.load(Ordering::SeqCst));
                output(
                    json!({"event":"reply","requestId":value["requestId"],"ok":true,"result":statistics}),
                )?;
            }
            Some("stop") => {
                cancel_fixture_consents(&tickets);
                callback.harness.stop();
                authority.retire_sessions();
                output(json!({"event":"reply","requestId":value["requestId"],"ok":true}))?;
                break;
            }
            _ => output(
                json!({"event":"reply","requestId":value["requestId"],"ok":false,"error":"fixture_command_unknown"}),
            )?,
        }
    }
    cancel_fixture_consents(&tickets);
    callback.harness.stop();
    authority.retire_sessions();
    drop(proxy);
    finished.store(true, Ordering::Release);
    let _ = upstream_thread.join();
    Ok(())
}
fn main() {
    if let Err(error) = run() {
        eprintln!("native browser fixture host: {error}");
        std::process::exit(1);
    }
}
