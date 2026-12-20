use super::*;
use crate::{HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use std::collections::VecDeque;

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
