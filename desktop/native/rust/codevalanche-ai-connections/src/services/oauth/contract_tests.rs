use super::*;
use crate::{HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use std::collections::VecDeque;

mod at_rest;
mod damaged;
mod recorded;
mod sign_in;

type Reply = Result<(u16, Vec<u8>), TransportError>;

struct Script(Mutex<VecDeque<Reply>>);

impl HttpTransport for Script {
    fn execute(&self, req: HttpRequest) -> Result<HttpResponse, TransportError> {
        assert_eq!(req.max_bytes, 1_048_576);
        assert_eq!(req.purpose, "identity_admin");
        let (status, body) = self
            .0
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected request")?;
        Ok(HttpResponse {
            status,
            body,
            headers: BTreeMap::new(),
        })
    }
}

// Reversible fixture for the storage format. No system credentials.
impl SecretCustody for Script {
    fn available(&self) -> bool {
        true
    }
    fn encrypt(&self, text: &str) -> Result<Vec<u8>, String> {
        Ok(text.bytes().rev().collect())
    }
    fn decrypt(&self, bytes: &[u8]) -> Result<String, String> {
        String::from_utf8(bytes.iter().rev().copied().collect()).map_err(|_| "invalid".into())
    }
}

fn context(root: &Path, replies: Vec<Reply>) -> Context {
    let script = Arc::new(Script(Mutex::new(replies.into())));
    Context::new(
        root.into(),
        BTreeMap::new(),
        1_700_000_000_000,
        script.clone(),
        script,
    )
    .unwrap()
}

fn google_record(id: &str, client: &str) -> Value {
    json!({
        "connectorId":id, "entryId":format!("fixture-{id}"),
        "resourceUrl":"https://fixture.invalid/mcp", "resource":"https://fixture.invalid/mcp",
        "issuer":"https://accounts.google.com", "clientId":client,
        "tokenEndpoint":"https://oauth2.googleapis.com/token",
        "revocationEndpoint":"https://oauth2.googleapis.com/revoke",
        "tokenEndpointAuthMethod":"client_secret_post", "clientSecret":"fixture-only",
        "accessToken":format!("access-{id}"), "refreshToken":format!("refresh-{id}"),
        "expiresAt":"2035-01-01T00:00:00.000Z", "accountLabel":null, "state":"connected"
    })
}

#[test]
fn google_disconnect_reports_shared_consent() {
    for (removed, other) in [("gmail", "google-drive"), ("google-drive", "gmail")] {
        let root = tempfile::tempdir().unwrap();
        let c = context(root.path(), vec![
            Ok((200, vec![])), Ok((200, vec![])),
            Ok((400, br#"{"error":"invalid_grant"}"#.to_vec())),
        ]);
        let services = Services::new();
        for id in [removed, other] {
            services.store_connector(&c, id, google_record(id, "shared.apps.googleusercontent.com")).unwrap();
        }
        assert_eq!(services.disconnect(&c, removed).unwrap(), "yes");
        let status = services.statuses(&c);
        let rows = status["connectors"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["connectorId"], other);
        assert_eq!(rows[0]["state"], "needs_sign_in");
        assert_eq!(services.access_token(&c, other).unwrap_err(), "needs_sign_in");
    }
}

#[test]
fn google_disconnect_keeps_independent_connections() {
    for (client, answer, expected) in [
        ("123-other.apps.googleusercontent.com", None, "access-google-drive"),
        ("123-shared.apps.googleusercontent.com", Some((200, br#"{"access_token":"renewed","expires_in":3600}"#.to_vec())), "renewed"),
        ("123-shared.apps.googleusercontent.com", Some((403, b"proxy unavailable".to_vec())), "access-google-drive"),
        ("123-shared.apps.googleusercontent.com", Some((503, vec![])), "access-google-drive"),
    ] {
        let root = tempfile::tempdir().unwrap();
        let mut replies = vec![Ok((200, vec![])), Ok((200, vec![]))];
        if let Some(reply) = answer {
            replies.push(Ok(reply));
        }
        let c = context(root.path(), replies);
        let services = Services::new();
        services.store_connector(&c, "gmail", google_record("gmail", "123-shared.apps.googleusercontent.com")).unwrap();
        services.store_connector(&c, "google-drive", google_record("google-drive", client)).unwrap();
        assert_eq!(services.disconnect(&c, "gmail").unwrap(), "yes");
        assert_eq!(services.statuses(&c)["connectors"][0]["state"], "connected");
        assert_eq!(services.access_token(&c, "google-drive").unwrap(), expected);
    }
}

#[test]
fn google_interrupted_consent_updates_shared_status() {
    struct Interrupt(Arc<Pending>, Mutex<usize>);
    impl HttpTransport for Interrupt {
        fn execute(&self, req: HttpRequest) -> Result<HttpResponse, TransportError> {
            let mut step = self.1.lock().unwrap();
            *step += 1;
            let (status, reply) = match *step {
                1 => (200, json!({"access_token":"new-access","refresh_token":"new-refresh"})),
                2 => (200, json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}}}})),
                3 => (202, Value::Null),
                4 => {
                    self.0.retire("cancelled", 1_700_000_000_000);
                    (200, json!({"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"list_messages"}]}}))
                }
                5 | 6 => {
                    assert_eq!(req.url, "https://oauth2.googleapis.com/revoke");
                    (200, Value::Null)
                }
                7 => {
                    assert_eq!(req.url, "https://oauth2.googleapis.com/token");
                    assert!(String::from_utf8_lossy(&req.body).contains("refresh_token=refresh-google-drive"));
                    (400, json!({"error":"invalid_grant"}))
                }
                _ => panic!("unexpected request"),
            };
            Ok(HttpResponse { status, headers: BTreeMap::new(), body: serde_json::to_vec(&reply).unwrap() })
        }
    }
    let root = tempfile::tempdir().unwrap();
    let pending = Arc::new(Pending {
        profile: root.path().into(), connector: "gmail".into(), expires: 1_700_000_600_000,
        retired: AtomicBool::new(false), retirement: Mutex::default(), result: Mutex::default(),
        changed: Condvar::new(), waiting: Mutex::default(),
    });
    let transport = Arc::new(Interrupt(pending.clone(), Mutex::new(0)));
    let c = Context::new(root.path().into(), BTreeMap::new(), 1_700_000_000_000,
        transport.clone(), Arc::new(Script(Mutex::default()))).unwrap();
    let services = Services::new();
    let client = "shared.apps.googleusercontent.com";
    services.store_connector(&c, "google-drive", google_record("google-drive", client)).unwrap();
    let definition = ConnectorDefinition {
        id:"gmail".into(), name:"Gmail".into(), resource_url:"https://fixture.invalid/mcp".into(),
        icon_id:"gmail".into(), source_label:"fixture".into(),
    };
    let discovery = Discovery {
        resource: definition.resource_url.clone(), scopes: vec![],
        server: json!({"issuer":"https://accounts.google.com","revocation_endpoint":"https://oauth2.googleapis.com/revoke"}),
    };
    let result = complete(&c, &definition, &discovery, &google_record("gmail", client),
        "http://127.0.0.1/callback", "fixture", &BTreeMap::from([("code".into(), "fixture".into())]), &pending);
    assert_eq!(result.unwrap_err(), "cancelled");
    let status = services.statuses(&c);
    assert_eq!(status["connectors"].as_array().unwrap().len(), 1);
    assert_eq!(status["connectors"][0]["connectorId"], "google-drive");
    assert_eq!(status["connectors"][0]["state"], "needs_sign_in");
    assert_eq!(*transport.1.lock().unwrap(), 7);
}

#[test]
fn response_limits_and_transport_errors_keep_their_public_codes() {
    let root = tempfile::tempdir().unwrap();
    let url = "https://fixture.invalid/mcp";
    for stream in [false, true] {
        let c = context(
            root.path(),
            vec![
                Ok((401, vec![0; 1_048_576])),
                Ok((200, vec![0; 1_048_577])),
                Err(TransportError::TooLarge),
                Err(TransportError::Timeout),
                Err(TransportError::Cancelled),
            ],
        );
        let cancel = Cancellation::new();
        let send = || {
            if stream {
                request_cancellable(
                    &c,
                    "GET",
                    url,
                    BTreeMap::new(),
                    vec![],
                    500,
                    "identity_admin",
                    &cancel,
                )
            } else {
                request(
                    &c,
                    "GET",
                    url,
                    BTreeMap::new(),
                    vec![],
                    500,
                    "identity_admin",
                )
            }
        };
        let response = send().unwrap();
        assert_eq!(response.status, 401);
        assert_eq!(response.body.len(), 1_048_576);
        for expected in [
            "response_too_large",
            "response_too_large",
            "request_failed",
            if stream {
                "request_cancelled"
            } else {
                "request_failed"
            },
        ] {
            assert_eq!(send().err().as_deref(), Some(expected));
        }
        if stream {
            cancel.cancel();
            assert_eq!(send().err().as_deref(), Some("request_cancelled"));
        }
    }
}

fn legacy() -> Value {
    json!({"format":"codevalanche.connector-tokens/1","connectors":{"demo":{
        "connectorId":"demo", "entryId":"fixture", "clientId":"demo",
        "resourceUrl":"https://fixture.invalid/mcp", "resource":"https://fixture.invalid/mcp",
        "issuer":"https://fixture.invalid", "tokenEndpoint":"https://fixture.invalid/token",
        "tokenEndpointAuthMethod":"none", "refreshToken":"synthetic"
    }}})
}

#[test]
fn migration_preserves_refresh_for_retry_but_rejection_requires_sign_in() {
    for rejected in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let c = context(
            root.path(),
            vec![
                Ok((429, vec![])),
                if rejected {
                    Ok((400, br#"{"error":"invalid_grant"}"#.to_vec()))
                } else {
                    Ok((200, br#"{"access_token":"new"}"#.to_vec()))
                },
            ],
        );
        let path = store_path(&c);
        crate::storage::write_json_atomic(&path, &legacy()).unwrap();
        let services = Services::new();
        let cancel = Cancellation::new();
        assert_eq!(
            services.access_token_cancellable(&c, "demo", &cancel),
            Err("unavailable".into())
        );
        let stored = crate::storage::read_json(&path).unwrap().unwrap();
        assert!(stored["connectors"]["demo"]["refreshToken"].is_object());
        assert_eq!(read_store(&c).unwrap()["demo"]["refreshToken"], "synthetic");
        cancel.cancel();
        assert_eq!(
            services.access_token_cancellable(&c, "demo", &cancel),
            Err("request_cancelled".into())
        );
        let result = services.access_token(&c, "demo");
        let records = read_store(&c).unwrap();
        if rejected {
            assert_eq!(result, Err("needs_sign_in".into()));
            assert!(records["demo"]["refreshToken"].is_null());
        } else {
            assert_eq!(result, Ok("new".into()));
            assert_eq!(records["demo"]["refreshToken"], "synthetic");
        }
    }
}

#[test]
fn unreadable_store_is_never_rewritten_during_migration_or_update() {
    let root = tempfile::tempdir().unwrap();
    let c = context(root.path(), vec![]);
    let path = store_path(&c);
    let mut document = legacy();
    document["format"] = "future".into();
    crate::storage::write_json_atomic(&path, &document).unwrap();
    assert_eq!(read_store(&c), Err("unreadable".into()));
    assert_eq!(
        update(&c, |_| panic!("unexpected write")),
        Err("store_unavailable".into())
    );
    assert_eq!(crate::storage::read_json(&path).unwrap(), Some(document));
}

#[test]
fn cancellation_during_body_read_wins_over_a_successful_response() {
    struct CancelAtEof(Cancellation);
    impl Read for CancelAtEof {
        fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
            self.0.cancel();
            Ok(0)
        }
    }
    impl HttpTransport for CancelAtEof {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            unreachable!("stream expected")
        }
        fn stream(&self, _: HttpRequest) -> Result<crate::HttpStreamResponse, TransportError> {
            Ok(crate::HttpStreamResponse {
                status: 200,
                headers: BTreeMap::new(),
                reader: Box::new(Self(self.0.clone())),
            })
        }
    }
    let root = tempfile::tempdir().unwrap();
    let mut c = context(root.path(), vec![]);
    let cancel = Cancellation::new();
    c.transport = Arc::new(CancelAtEof(cancel.clone()));
    let response = request_cancellable(
        &c,
        "GET",
        "https://fixture.invalid/mcp",
        BTreeMap::new(),
        vec![],
        500,
        "identity_admin",
        &cancel,
    );
    assert_eq!(response.err().as_deref(), Some("request_cancelled"));
}

/// A token endpoint that rotates: each refresh token works once, and the
/// person closes the page while the first answer is on its way.
struct Rotating {
    valid: Mutex<String>,
    cancel: Cancellation,
}

impl HttpTransport for Rotating {
    fn execute(&self, req: HttpRequest) -> Result<HttpResponse, TransportError> {
        let form: BTreeMap<String, String> = url::form_urlencoded::parse(&req.body)
            .into_owned()
            .collect();
        let mut valid = self.valid.lock().unwrap();
        let (status, body) = if form["refresh_token"] == *valid {
            let next = format!("{valid}+");
            *valid = next.clone();
            self.cancel.cancel();
            (
                200,
                json!({"access_token":format!("access-for-{next}"),"refresh_token":next,"expires_in":3600}),
            )
        } else {
            (400, json!({"error":"invalid_grant"}))
        };
        Ok(HttpResponse {
            status,
            body: body.to_string().into_bytes(),
            headers: BTreeMap::new(),
        })
    }
}

#[test]
fn a_page_closed_during_a_refresh_does_not_cost_the_sign_in() {
    let root = tempfile::tempdir().unwrap();
    let mut c = context(root.path(), vec![]);
    let cancel = Cancellation::new();
    c.transport = Arc::new(Rotating {
        valid: Mutex::new("synthetic".into()),
        cancel: cancel.clone(),
    });
    crate::storage::write_json_atomic(&store_path(&c), &legacy()).unwrap();
    let services = Services::new();
    let _ = services.access_token_cancellable(&c, "demo", &cancel);
    // The next run, some days later: the first access token has expired too.
    assert_eq!(
        services.access_token(&c, "demo"),
        Ok("access-for-synthetic+".into())
    );
    c.now_ms += 3 * 86_400_000;
    assert_eq!(
        services.access_token(&c, "demo"),
        Ok("access-for-synthetic++".into())
    );
}

#[test]
fn a_store_that_cannot_be_read_is_not_reported_as_signed_out() {
    struct Locked;
    impl SecretCustody for Locked {
        fn available(&self) -> bool {
            true
        }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
            Err("keyring_locked".into())
        }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> {
            Err("keyring_locked".into())
        }
    }
    let root = tempfile::tempdir().unwrap();
    let mut c = context(root.path(), vec![]);
    let services = Services::new();
    let mut record = legacy()["connectors"]["demo"].clone();
    record["accessToken"] = "synthetic-access".into();
    services.store_connector(&c, "demo", record).unwrap();
    let readable = services.statuses(&c);
    assert_eq!(readable["storeAvailable"], true);
    assert_eq!(readable["connectors"][0]["state"], "connected");
    c.custody = Arc::new(Locked);
    let locked = services.statuses(&c);
    assert_eq!(locked["storeAvailable"], false);
    assert_eq!(locked["connectors"], json!([]));
    // The Supabase page has its own line for storage that does not answer.
    let request = crate::Request::new(
        "GET",
        "/api/codevalanche-desktop/connectors/supabase",
        Value::Null,
    );
    let page: Value = serde_json::from_slice(&services.supabase_route(&c, &request).body).unwrap();
    assert_eq!(page["available"], false);
}

#[test]
fn a_renewed_sign_in_survives_a_failed_save() {
    // Every save fails while `0` is set, as on a full disk or a locked keyring.
    struct SaveFails(AtomicBool);
    impl SecretCustody for SaveFails {
        fn available(&self) -> bool {
            true
        }
        fn encrypt(&self, text: &str) -> Result<Vec<u8>, String> {
            if self.0.load(Ordering::Acquire) {
                return Err("save_failed".into());
            }
            Ok(text.as_bytes().to_vec())
        }
        fn decrypt(&self, bytes: &[u8]) -> Result<String, String> {
            String::from_utf8(bytes.to_vec()).map_err(|_| "invalid".into())
        }
    }
    let root = tempfile::tempdir().unwrap();
    let mut c = context(root.path(), vec![]);
    let custody = Arc::new(SaveFails(AtomicBool::new(false)));
    c.custody = custody.clone();
    c.transport = Arc::new(Rotating {
        valid: Mutex::new("synthetic".into()),
        cancel: Cancellation::new(),
    });
    let services = Services::new();
    services
        .store_connector(&c, "demo", legacy()["connectors"]["demo"].clone())
        .unwrap();
    custody.0.store(true, Ordering::Release);
    assert_eq!(services.access_token(&c, "demo"), Err("unavailable".into()));
    assert_eq!(services.access_token(&c, "demo"), Err("unavailable".into()));
    custody.0.store(false, Ordering::Release);
    assert_eq!(
        services.access_token(&c, "demo"),
        Ok("access-for-synthetic+".into())
    );
    assert_eq!(
        read_store(&c).unwrap()["demo"]["refreshToken"],
        "synthetic+"
    );
}
