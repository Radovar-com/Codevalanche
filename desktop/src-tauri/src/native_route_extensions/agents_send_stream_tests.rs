#![allow(dead_code)]
include!("../../../native/rust/codevalanche-agent-runtime/tests/support/run_runtime.rs");

use crate::native_composition::agents::{
    compose_runtime, runtime_tier,
    tests::{complete_owners, Fixture},
};
use crate::proxy::http_ingress::{
    extensions::{ExtensionHandler, ExtensionRequest, ExtensionStream, StreamFrame},
    session::{AdmittedSession, SessionSource},
};
use codevalanche_static_pages::{StudioMessageContract, MESSAGE_CONTRACT_HEADER};
use std::{
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

const RUNS: &str = "/api/codevalanche-desktop/agent/runs";

struct HeldActor {
    starts: AtomicUsize,
    release: Mutex<Option<mpsc::Receiver<()>>>,
}
impl ActorFactory for HeldActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        self.starts.fetch_add(1, Ordering::SeqCst);
        let release = self
            .release
            .lock()
            .unwrap()
            .take()
            .expect("only one delivery");
        let (handle, _inbox) = controls::control_channel(4);
        let (done, completion) = mpsc::channel();
        std::thread::spawn(move || {
            if release.recv_timeout(Duration::from_secs(20)).is_ok() {
                resources.sink.commit(json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","text":"Fixture result"}})).unwrap();
                resources
                    .sink
                    .result(ActorResult {
                        identity: None,
                        answer: "Fixture result".into(),
                        outcome: ActorOutcome::Completed,
                        usage: None,
                        context: None,
                    })
                    .unwrap();
            }
            let _ = done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: false,
                failure: None,
            });
        });
        Ok(RunningActor { handle, completion })
    }
}

fn open(
    ingress: &super::AgentIngress,
    path: &str,
    command: Option<&Value>,
    marker: &str,
) -> (
    crate::proxy::http_ingress::extensions::ExtensionResponse,
    Option<Box<dyn ExtensionStream>>,
) {
    open_as(ingress, path, command, marker, "text/event-stream")
}

fn open_as(
    ingress: &super::AgentIngress,
    path: &str,
    command: Option<&Value>,
    marker: &str,
    accept: &str,
) -> (
    crate::proxy::http_ingress::extensions::ExtensionResponse,
    Option<Box<dyn ExtensionStream>>,
) {
    let method = if command.is_some() {
        http::Method::POST
    } else {
        http::Method::GET
    };
    let uri = path.parse().unwrap();
    let mut headers = http::HeaderMap::new();
    headers.insert("accept", accept.parse().unwrap());
    headers.insert("content-type", "application/json".parse().unwrap());
    headers.insert(MESSAGE_CONTRACT_HEADER, marker.parse().unwrap());
    let body = command
        .map(|v| serde_json::to_vec(v).unwrap())
        .unwrap_or_default();
    let session = AdmittedSession {
        tenant_id: "local-dev".into(),
        user_id: "local-user".into(),
        provider: "local-dev".into(),
        source: SessionSource::LocalDev,
        jti: "fixture-window".into(),
        issued_at_ms: 0,
        expires_at_ms: i64::MAX,
        source_version: None,
    };
    let req = ExtensionRequest {
        method: &method,
        uri: &uri,
        headers: &headers,
        action: "",
        session: &session,
        body: &body,
    };
    ingress
        .serve_stream_live(&req, Some(&|| Arc::new(|| true)))
        .map(|answer| answer.unwrap())
        .unwrap_or_else(|| (ingress.serve(&req).unwrap(), None))
}

fn next(stream: &mut dyn ExtensionStream) -> (String, Value) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match stream.next_frame(Duration::from_millis(50)) {
            StreamFrame::Pending if Instant::now() < deadline => continue,
            StreamFrame::Data(bytes) => {
                let frame = std::str::from_utf8(&bytes).unwrap();
                let mut lines = frame.lines();
                return (
                    lines
                        .next()
                        .unwrap()
                        .strip_prefix("event: ")
                        .unwrap()
                        .into(),
                    serde_json::from_str(lines.next().unwrap().strip_prefix("data: ").unwrap())
                        .unwrap(),
                );
            }
            _ => panic!("expected another frame"),
        }
    }
}

fn bank() -> (
    Fixture,
    super::AgentIngress,
    Value,
    Arc<HeldActor>,
    mpsc::Sender<()>,
) {
    let mut fixture = Fixture::new();
    // FN2 compares the on-disk spelling of its profile and home to realpath,
    // as the desktop launch environment supplies them.
    fixture.profile = dunce::canonicalize(&fixture.profile).unwrap();
    fixture.home = dunce::canonicalize(&fixture.home).unwrap();
    let mut owners = complete_owners(&fixture.root, &fixture.profile.join("journal"));
    let ports = fixture_services(&fixture.root);
    owners.ai = Some(ports.ai);
    owners.effects = Some(ports.effects);
    owners.materials = Some(ports.materials);
    owners.quota = Some(ports.quota);
    owners.host = Some(ports.host);
    owners.queue = Some(ports.queue);
    owners.conversations = Some(Arc::new(
        crate::native_composition::agents_owners::Fn4RunConversations,
    ));
    owners.plans = Some(ports.plans);
    owners.artifacts = Some(ports.artifacts);
    let (release, wait) = mpsc::channel();
    let actor = Arc::new(HeldActor {
        starts: AtomicUsize::new(0),
        release: Mutex::new(Some(wait)),
    });
    owners.actors = Some(actor.clone());
    let runtime = compose_runtime(owners).unwrap();
    let ingress = fixture
        .ingress(runtime_tier(&runtime))
        .with_message_contract(StudioMessageContract::new(2, "fixture", "stale contract"));
    let choice = json!({"connectionId":"fixture","driverId":"codex","modelId":"fixture","harnessId":"codex"});
    let command = json!({
        "id":"fixture-send", "incidentId":"fixture-send", "admissionKey":"fixture-send",
        "workspace":{"id":fixture.workspace,"rootRef":format!("local:{}",fixture.root.display())},
        "acceptedPrompt":"Inspect fixture", "goal":"Inspect fixture",
        "engine":{"selectedModelId":"codex:fixture","source":"manual","modelChoice":choice},
        "send":{"voiceTurn":false,"capabilityId":"external_agent.run","providerId":"external-agent",
                "toolInput":{"modelChoice":choice,"selectedModelId":"codex:fixture","workspaceRoot":fixture.root,"prompt":"Inspect fixture","displayPrompt":"Inspect fixture"}}
    });
    (fixture, ingress, command, actor, release)
}

#[test]
fn studio_send_stream_native_ingress_replays_after_terminal_and_preserves_json_refusal() {
    let (_fixture, ingress, command, _actor, _release) = bank();
    let mut invalid = command.clone();
    invalid["send"]["providerId"] = json!("wrong");
    let (refusal, stream) = open(&ingress, RUNS, Some(&invalid), "2.fixture");
    assert!(stream.is_none());
    assert_eq!(refusal.status, 400);
    assert_eq!(
        serde_json::from_slice::<Value>(&refusal.body).unwrap()["ok"],
        false
    );
    let mut legacy = command;
    legacy.as_object_mut().unwrap().remove("send");
    let (response, initial) = open(&ingress, RUNS, Some(&legacy), "2.fixture");
    assert!(
        initial.is_none(),
        "historical Start stays JSON even with the SSE Accept header"
    );
    let receipt: Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(receipt["ok"], true, "{receipt}");
    let id = receipt["runId"].as_str().unwrap();
    // This test deliberately ends the run through its control route, then
    // attaches a new reader with an old cursor after the terminal event.
    let (finished, _) = open(
        &ingress,
        &format!("{RUNS}/{id}/run"),
        Some(&json!({"action":"finish_run"})),
        "2.fixture",
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&finished.body).unwrap()["ok"],
        true
    );
    let (_, reader) = open(
        &ingress,
        &format!("{RUNS}/{id}/events/stream?afterSeq=0"),
        None,
        "2.fixture",
    );
    let mut reader = reader.unwrap();
    let mut seq = 0;
    loop {
        let (kind, event) = next(reader.as_mut());
        if kind == "observe_end" {
            assert_eq!(event["lastObservedSeq"], seq);
            break;
        }
        assert_eq!(kind, "agent_event");
        seq += 1;
        assert_eq!(event["seq"], seq);
    }
    assert!(
        seq >= 2,
        "settled reattachment must replay the committed journal"
    );
}

#[test]
fn studio_send_stream_native_ingress_receipt_disconnect_and_two_windows() {
    let (_fixture, ingress, command, actor, release) = bank();
    let (denied, refused_stream) = open(&ingress, RUNS, Some(&command), "2.old");
    assert_eq!(denied.status, 409);
    assert!(refused_stream.is_none());
    let (_, unread) = open(&ingress, RUNS, Some(&command), "2.fixture");
    let body =
        crate::proxy::bodies::native_stream_body(unread.expect("Send opens the response pipe"));
    drop(body);
    let deadline = Instant::now() + Duration::from_secs(10);
    while actor.starts.load(Ordering::SeqCst) == 0 {
        assert!(
            Instant::now() < deadline,
            "the owner must deliver before any replay"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    let (response, first) = open(&ingress, RUNS, Some(&command), "2.fixture");
    assert_eq!(
        response.status,
        200,
        "{}",
        String::from_utf8_lossy(&response.body)
    );
    let mut first =
        first.expect("Studio requested SSE; the accepted Send must start with a receipt");
    let (event, receipt) = next(first.as_mut());
    assert_eq!(event, "send_receipt");
    assert_eq!(receipt["receipt"]["received"], true);
    let run = receipt["runId"].as_str().unwrap();
    assert_eq!(receipt["receipt"]["runId"], run);
    let (event, initial) = next(first.as_mut());
    assert_eq!(
        (event.as_str(), initial["seq"].as_u64()),
        ("agent_event", Some(1))
    );
    let (plain, reader) = open_as(
        &ingress,
        RUNS,
        Some(&command),
        "2.fixture",
        "application/json",
    );
    assert!(reader.is_none());
    assert_eq!(plain.status, 200);
    let plain: Value = serde_json::from_slice(&plain.body).unwrap();
    assert_eq!(plain["receipt"]["received"], true);
    assert_eq!(plain["runId"], run);
    let (_, replay) = open(&ingress, RUNS, Some(&command), "2.fixture");
    let mut replay = replay.unwrap();
    let (event, receipt2) = next(replay.as_mut());
    assert_eq!(
        (event.as_str(), receipt2["runId"].as_str()),
        ("send_receipt", Some(run))
    );
    drop(first);
    let (_, attached) = open(
        &ingress,
        &format!("{RUNS}/{run}/events/stream?afterSeq=1"),
        None,
        "2.fixture",
    );
    let mut attached = attached.unwrap();
    release.send(()).unwrap();
    let mut cursor = 0;
    let mut observed = 1;
    loop {
        let (kind, frame) = next(replay.as_mut());
        match kind.as_str() {
            "agent_event" => {
                cursor += 1;
                assert_eq!(frame["seq"], cursor);
            }
            "final_response" => {
                assert_eq!(frame["ok"], true, "{frame}");
                assert_eq!(frame["headSeq"], cursor);
                assert!(frame.get("usageRateLimit").is_none());
                use sha2::{Digest, Sha256};
                let body: Vec<u8> = "Fixture result"
                    .encode_utf16()
                    .flat_map(u16::to_le_bytes)
                    .collect();
                assert_eq!(
                    frame["assistantBodySha256"],
                    format!("{:x}", Sha256::digest(body))
                );
                break;
            }
            "heartbeat" => {}
            // The engine's own decision after the event it follows (P09 P1).
            "run_state" | "run_decisions" => {
                assert_eq!(frame["runId"], run, "{frame}");
                assert_eq!(frame["stateSeq"], cursor, "{kind} follows its event");
            }
            _ => panic!("unexpected {kind} {frame}"),
        }
    }
    loop {
        let (kind, frame) = next(attached.as_mut());
        match kind.as_str() {
            "agent_event" => {
                observed += 1;
                assert_eq!(frame["seq"], observed);
            }
            "observe_end" => break,
            "heartbeat" => {}
            _ => panic!("unexpected {kind} {frame}"),
        }
    }
    assert_eq!(observed, cursor);
    assert_eq!(actor.starts.load(Ordering::SeqCst), 1);
}

#[test]
fn studio_send_stream_native_ingress_http_first_frame() {
    window_socket(true);
}

#[test]
fn studio_send_stream_native_ingress_http_disconnect_after_receipt() {
    window_socket(false);
}

fn window_socket(revoke: bool) {
    use crate::proxy::{
        cookies::{SessionAuthority, SessionCookieJar},
        http_ingress::{extensions::ExtensionRoute, HttpIngress, NativeRoutesConfig},
        AuthenticatedProxy, ProxyConfig,
    };
    use std::{
        collections::BTreeMap,
        io::{BufRead, BufReader},
        net::TcpListener,
    };

    let (fixture, ingress, command, actor, release) = bank();
    let secret = "fixture-send-local-session-signing";
    let values = BTreeMap::from([
        ("NODE_ENV".into(), "production".into()),
        (
            "CODEVALANCHE_IDENTITY_ADAPTER".into(),
            "desktop-cookie".into(),
        ),
        ("CODEVALANCHE_SESSION_SECRET".into(), secret.into()),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            fixture.profile.to_string_lossy().into_owned(),
        ),
        (
            "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".into(),
            fixture
                .root
                .join("kernel-marker")
                .to_string_lossy()
                .into_owned(),
        ),
    ]);
    let mut native =
        NativeRoutesConfig::from_values(Some("1"), &values, Some(&fixture.root)).unwrap();
    assert!(native.session.profile_ok);
    native.extensions.routes.push(ExtensionRoute {
        name: "fixture-agent",
        handler: Arc::new(ingress),
    });
    let ingress = HttpIngress::from_values(Some("1"), &values)
        .unwrap()
        .with_native_routes(Some(native));
    let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
    upstream.set_nonblocking(true).unwrap();
    let proxy = AuthenticatedProxy::start(
        ProxyConfig::new(
            format!("http://{}", upstream.local_addr().unwrap()),
            "a".repeat(64),
        )
        .with_http_ingress(Some(ingress)),
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(secret))),
    )
    .unwrap();
    let origin = proxy.origin();
    let client = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(10))
        .build();
    let boot = client.get(&proxy.bootstrap_url("/studio")).call().unwrap();
    let cookie = boot
        .header("set-cookie")
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    let post = || {
        client
            .post(&format!("{origin}{RUNS}"))
            .timeout(Duration::from_secs(10))
            .set("Origin", origin)
            .set("Sec-Fetch-Site", "same-origin")
            .set("Cookie", cookie)
            .set(MESSAGE_CONTRACT_HEADER, "2.fixture")
            .set("Accept", "text/event-stream")
            .set("Content-Type", "application/json")
            .send_string(&command.to_string())
            .unwrap_or_else(|err| match err {
                ureq::Error::Status(status, response) => panic!(
                    "POST /runs HTTP {status}: {}",
                    response.into_string().unwrap()
                ),
                other => panic!("POST /runs transport: {other}"),
            })
    };
    let response = post();
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.header("Content-Type"),
        Some("text/event-stream; charset=utf-8")
    );
    let mut lines = BufReader::new(response.into_reader()).lines();
    assert_eq!(lines.next().unwrap().unwrap(), "event: send_receipt");
    let line = lines.next().unwrap().unwrap();
    let receipt: Value = serde_json::from_str(line.strip_prefix("data: ").unwrap()).unwrap();
    assert_eq!(receipt["receipt"]["received"], true);
    assert_eq!(receipt["receipt"]["runId"], receipt["runId"]);
    assert_eq!(
        receipt["receipt"].get("stopRequestedSeq"),
        Some(&Value::Null)
    );
    assert_eq!(
        receipt["receipt"].get("stopConfirmedSeq"),
        Some(&Value::Null)
    );
    assert_eq!(
        upstream.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
    if revoke {
        proxy.jar().clear();
        let mut revoked = false;
        for line in lines {
            let line = line.expect("revoked stream must finish within the client deadline");
            assert_ne!(line, "event: final_response");
            if line.contains("codevalanche_agent_run_identity_revoked") {
                revoked = true;
            }
        }
        assert!(
            revoked,
            "a signed-out window must receive the revocation signal"
        );
        return;
    }

    drop(lines);
    let deadline = Instant::now() + Duration::from_secs(10);
    while actor.starts.load(Ordering::SeqCst) == 0 {
        assert!(
            Instant::now() < deadline,
            "delivery must survive loss of the socket"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    let mut lines = BufReader::new(post().into_reader()).lines();
    assert_eq!(lines.next().unwrap().unwrap(), "event: send_receipt");
    let line = lines.next().unwrap().unwrap();
    let replay: Value = serde_json::from_str(line.strip_prefix("data: ").unwrap()).unwrap();
    assert_eq!(replay["runId"], receipt["runId"]);
    release.send(()).unwrap();
    let mut cursor = 0;
    while let Some(line) = lines.next() {
        let line = line.unwrap();
        let Some(kind) = line.strip_prefix("event: ") else {
            continue;
        };
        let data = lines.next().unwrap().unwrap();
        let data: Value = serde_json::from_str(data.strip_prefix("data: ").unwrap()).unwrap();
        match kind {
            "heartbeat" => {}
            "agent_event" => {
                cursor += 1;
                assert_eq!(data["seq"], cursor);
            }
            // The engine's own decision after the event it follows (P09 P1).
            "run_state" | "run_decisions" => {
                assert_eq!(data["runId"], receipt["runId"], "{data}");
                assert_eq!(data["stateSeq"], cursor, "{kind} follows its event");
            }
            "final_response" => {
                assert!(cursor > 0);
                assert_eq!(data["headSeq"], cursor);
                assert_eq!(data["runId"], receipt["runId"]);
                assert_eq!(data["state"]["status"], "finished", "{data}");
                assert_eq!(actor.starts.load(Ordering::SeqCst), 1);
                assert!(data["assistantBodySha256"].as_str().is_some(), "{data}");
                return;
            }
            _ => panic!("unexpected socket frame {kind} {data}"),
        }
    }
    panic!("reconnected socket closed without final_response");
}
