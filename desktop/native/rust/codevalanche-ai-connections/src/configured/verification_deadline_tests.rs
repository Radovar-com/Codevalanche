use codevalanche_ai_connections::{
    configured::{authentication::Observer, observation::Catalog, verification::Verifier},
    Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError,
};
use std::{
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant},
};
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));

struct Offline;
impl SecretCustody for Offline {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("offline".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("offline".into())
    }
}
struct Blocked {
    calls: std::sync::atomic::AtomicUsize,
    entered: mpsc::SyncSender<()>,
    release: Mutex<mpsc::Receiver<()>>,
}
impl HttpTransport for Blocked {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        let call = self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if call == 0 {
            self.entered.send(()).unwrap();
            self.release.lock().unwrap().recv().unwrap();
        }
        let body = if call == 0 {
            br#"{"data":[{"id":"late-fixture-model"}]}"#.to_vec()
        } else {
            br#"{"data":[{"id":"retry-fixture-model"}]}"#.to_vec()
        };
        Ok(HttpResponse {
            status: 200,
            headers: Default::default(),
            body,
        })
    }
}

#[test]
fn verification_deadline_ends_even_when_transport_ignores_its_timeout() {
    const INCARNATION: &str = "9d1f4c52-7d3e-4c1a-9a55-0c2b6a1f7e10";
    let fixture: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/fixtures/fn7-l7c/connections-verification-node.json"
    )))
    .unwrap();
    let case = fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["id"] == "openai-compatible")
        .unwrap();
    let authority = Arc::new(
        codevalanche_ai_connections::connections_runtime::RuntimeAuthority::with_incarnation(
            INCARNATION,
        ),
    );
    for step in case["steps"]
        .as_array()
        .unwrap()
        .iter()
        .take_while(|step| step["op"] == "apply")
    {
        let reply = authority.publish_bytes(
            step["body"]
                .to_string()
                .replace("$INC", INCARNATION)
                .as_bytes(),
        );
        assert_eq!(reply.status, 200, "synthetic authority publication failed");
    }
    let request = case["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|step| step["op"] == "verify")
        .unwrap()["body"]
        .as_str()
        .unwrap()
        .as_bytes()
        .to_vec();
    let (entered, ready) = mpsc::sync_channel(1);
    let (release, blocked) = mpsc::sync_channel(1);
    let transport = Arc::new(Blocked {
        calls: std::sync::atomic::AtomicUsize::new(0),
        entered,
        release: Mutex::new(blocked),
    });
    let root =
        tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("owned test root")).unwrap();
    let ctx = Context::new(
        app_folder(root.path()),
        Default::default(),
        1_700_000_000_000,
        transport.clone(),
        Arc::new(Offline),
    )
    .unwrap();
    let observer = Observer::new(Catalog::new(60_000, 3_000, Arc::new(|| 1_700_000_000_000)));
    let verifier = Verifier::new(observer.clone(), authority.clone());
    let retry_ctx = ctx.clone();
    let retry_request = request.clone();
    let (answer, received) = mpsc::sync_channel(1);
    let start = Instant::now();
    let worker = std::thread::spawn(move || {
        let _ = answer.send(verifier.serve(&ctx, &request));
    });
    ready
        .recv_timeout(Duration::from_secs(2))
        .expect("synthetic verification did not enter transport");
    let reply = received.recv_timeout(Duration::from_millis(16_500));
    // Retry while the old transport is still blocked: the actual route must
    // issue a fresh HTTP read instead of returning its cached failed receipt.
    let retry = reply.as_ref().ok().map(|_| {
        Verifier::new(observer.clone(), authority)
        .serve(&retry_ctx, &retry_request)
    });
    // Always release the test producer before an assertion, including RED.
    release.send(()).unwrap();
    worker.join().unwrap();
    let reply = reply.expect("verification exceeded its whole-operation deadline");
    assert!(start.elapsed() < Duration::from_secs(17));
    let value: serde_json::Value = serde_json::from_str(&reply.body).unwrap();
    assert!(
        matches!(
            value["verification"]["receipt"]["state"].as_str(),
            Some("failed" | "inconclusive")
        ),
        "deadline must leave terminal verification metadata"
    );
    assert!(observer
        .catalog()
        .snapshot()
        .iter()
        .all(|entry| entry.verification.state != "checking"));
    assert_eq!(
        transport.calls.load(std::sync::atomic::Ordering::SeqCst),
        2,
        "retry must send a new provider request"
    );
    let retry: serde_json::Value = serde_json::from_str(&retry.unwrap().body).unwrap();
    assert!(retry["verification"]["receipt"]["state"] == "verified");
    assert!(observer
        .catalog()
        .snapshot()
        .iter()
        .all(|entry| entry.verification.state == "verified"
            && entry.value.as_ref().is_some_and(|models| models
                .iter()
                .any(|model| model.id == "retry-fixture-model"))));
}

impl HttpTransport for Offline {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        Err(TransportError::Upstream)
    }
}
#[test]
fn authentication_deadline_preserves_known_catalog_and_retry_wins_over_late_probe() {
    use codevalanche_ai_connections::configured::authentication::{self, Target};
    use codevalanche_ai_connections::configured::observation::*;
    let root =
        tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("owned test root")).unwrap();
    let home = root.path().join("claude-account-profiles/acct_00000002");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(root.path().join("home")).unwrap();
    let write = |name: &str, value: &[u8]| {
        let file = home.join(name);
        std::fs::write(&file, value).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for dir in [
            root.path().to_path_buf(),
            root.path().join("claude-account-profiles"),
            home.clone(),
        ] {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
    }
    write("codevalanche-connection.json",br#"{"schemaVersion":1,"harnessId":"claude-code","profileId":"acct_00000002","configuredConnectionId":"cvconn_00000002-0000-4000-8000-000000000002"}"#);
    write(".credentials.json", br#"{"synthetic":true}"#);
    write(
        ".claude.json",
        br#"{"oauthAccount":{"emailAddress":"synthetic-subject"}}"#,
    );
    let environment = [
        (
            "HOME".into(),
            root.path().join("home").to_string_lossy().into_owned(),
        ),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            root.path().to_string_lossy().into_owned(),
        ),
    ]
    .into();
    let ctx = Context::new(
        app_folder(root.path()),
        environment,
        1_700_000_000_000,
        Arc::new(Offline),
        Arc::new(Offline),
    )
    .unwrap();
    let target = Target::Managed {
        harness: "claude-code",
        profile_id: "acct_00000002".into(),
        connection_id: "cvconn_00000002-0000-4000-8000-000000000002".into(),
    };
    let source =
        authentication::resolve_source(&ctx, &target).expect("synthetic source must resolve");
    let binding = authentication::describe(&target, Some(&source.source)).unwrap();
    let observer = Observer::new(Catalog::new(60_000, 3_000, Arc::new(|| 1_700_000_000_000)));
    observer.catalog().resolve(
        Resolution {
            binding: binding.clone(),
            ticket: 1,
            budget_ms: Some(1000),
            refresh: true,
            verification: None,
            facet_only: false,
        },
        || {
            Ok(Produced {
                probed: Probed::Complete(vec![CatalogModel {
                    id: "kept-fixture-model".into(),
                    source: None,
                }]),
                outcome: None,
            })
        },
    );
    assert!(observer.evidence(&ctx, &target).is_none(), "a list of models alone is no sign-in");
    let (entered, ready) = mpsc::sync_channel(1);
    let (release, blocked) = mpsc::sync_channel(1);
    let blocked = Mutex::new(blocked);
    let (produce_ctx, produce_target, produce_observer) =
        (ctx.clone(), target.clone(), observer.clone());
    let (answer, received) = mpsc::sync_channel(1);
    let start = Instant::now();
    let worker = std::thread::spawn(move || {
        let value = produce_observer.observe_with(
            &produce_ctx,
            &produce_target,
            None,
            None,
            Arc::new(move |_| {
                entered.send(()).unwrap();
                blocked.lock().unwrap().recv().unwrap();
                true
            }),
        );
        let _ = answer.send(value);
    });
    ready
        .recv_timeout(Duration::from_secs(2))
        .expect("synthetic official probe did not begin");
    let timed = received.recv_timeout(Duration::from_millis(16_500));
    if timed.is_err() {
        release.send(()).unwrap();
        worker.join().unwrap();
        panic!("authentication observation exceeded its whole-operation deadline");
    }
    assert!(!timed.unwrap());
    assert!(start.elapsed() < Duration::from_secs(17));
    worker.join().unwrap();
    let entry = observer.catalog().read(&binding);
    assert_eq!(entry.verification.state, "failed");
    assert_eq!(
        entry.state, "fresh",
        "a timed-out auth facet must not invalidate independently known models"
    );
    assert!(entry
        .value
        .as_ref()
        .is_some_and(|models| models.iter().any(|model| model.id == "kept-fixture-model")));
    let retry = observer.observe_with(&ctx, &target, None, None, Arc::new(|_| true));
    assert!(
        retry,
        "an explicit retry must perform a new official observation"
    );
    release.send(()).unwrap();
    let until = Instant::now() + Duration::from_millis(100);
    while Instant::now() < until {
        assert_eq!(
            observer.catalog().read(&binding).verification.state,
            "verified",
            "late completion cannot replace retry"
        );
        std::thread::yield_now();
    }
}
