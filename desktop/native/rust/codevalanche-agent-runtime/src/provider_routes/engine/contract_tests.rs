use super::{endpoint_trusted, read_state, StatusRead, ENGINE_NAME, PROBE_TIMEOUT_MS, STATUS_TIMEOUT_MS, TOKEN_HEADER};
use codevalanche_ai_connections::{HttpRequest, HttpResponse, HttpTransport, TransportError};
use codevalanche_loopback_http::proof;
use serde_json::json;

const KEY: &str = "synthetic-engine-identity-for-status-test";
struct Engine;

impl HttpTransport for Engine {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        assert_eq!(request.method, "GET");
        assert!(request.body.is_empty());
        assert_eq!(request.max_bytes, 8 * 1024 * 1024);
        assert_eq!(request.purpose, "loopback_runtime");
        if let Some(challenge) = request.headers.get(proof::CHALLENGE_HEADER) {
            assert_eq!(request.timeout_ms, PROBE_TIMEOUT_MS);
            assert!(!request.headers.contains_key(TOKEN_HEADER));
            return Ok(HttpResponse {
                status: 401,
                headers: [(proof::PROOF_HEADER.into(), proof::proof(KEY, challenge))].into(),
                body: "\u{feff}{\"error\":\"engine_unauthorized\"}".as_bytes().to_vec(),
            });
        }
        assert_eq!(request.headers[TOKEN_HEADER], "synthetic");
        if request.url.ends_with("/api/runtime/status") {
            assert_eq!(request.timeout_ms, STATUS_TIMEOUT_MS);
            return Err(TransportError::Timeout);
        }
        assert!(request.url.ends_with("/api/health"));
        Ok(HttpResponse {
            status: 200, headers: Default::default(),
            body: json!({"ok":true,"engineName":ENGINE_NAME,"pid":1,"generation":2,
                "processStartedAtMs":3,"executable":"test","executableIdentity":"fixture"}).to_string().into_bytes(),
        })
    }
}

#[test]
fn status_timeout_and_mismatched_health_are_distinct_after_proof() {
    let dir = tempfile::tempdir().unwrap();
    let base = "http://127.0.0.1:31637/";
    proof::register_key(31637, KEY);
    for generation in [2, 4] {
        let lock = json!({"port":31637,"pid":1,"generation":generation,"token":"synthetic",
            "engineName":ENGINE_NAME,"processStartedAtMs":3,"executable":"test",
            "executableIdentity":"fixture","startedAt":"test","script":"test"});
        std::fs::write(dir.path().join("engine.lock"), lock.to_string()).unwrap();
        assert_eq!(endpoint_trusted(&Engine, base, dir.path()), generation == 2);
    }
    assert_eq!(read_state(&Engine, base, dir.path()).status_read, StatusRead::TimedOut);
    proof::forget_key(31637);
    assert_eq!(read_state(&Engine, base, dir.path()).status_read, StatusRead::Unavailable);
}

const ANSWERING_PORT: u16 = 31638;

/// An engine that answers: its status is good, and it says yes or no to Recover.
struct Answering {
    refuses: bool,
    asked: std::sync::Mutex<Vec<String>>,
}

impl HttpTransport for Answering {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let reply = |status: u16, body: serde_json::Value| Ok(HttpResponse { status, headers: Default::default(), body: body.to_string().into_bytes() });
        if let Some(challenge) = request.headers.get(proof::CHALLENGE_HEADER) {
            return Ok(HttpResponse { status: 401, headers: [(proof::PROOF_HEADER.into(), proof::proof(KEY, challenge))].into(), body: br#"{"error":"engine_unauthorized"}"#.to_vec() });
        }
        if request.method == "GET" {
            return if request.url.ends_with("/api/runtime/status") {
                reply(200, json!({"ok":true,"runtime":{"status":"busy","engineReachable":true,"activeRequests":2}}))
            } else {
                reply(200, json!({"ok":true,"engineName":ENGINE_NAME,"pid":1,"generation":2,
                    "processStartedAtMs":3,"executable":"test","executableIdentity":"fixture"}))
            };
        }
        self.asked.lock().unwrap().push(request.url.clone());
        if self.refuses {
            return reply(409, json!({"ok":false,"code":"engine_runtime_busy","error":"A load is already in flight."}));
        }
        reply(200, json!({"ok":true,"runtime":{"status":"installed_stopped"}}))
    }
}

struct NoCustody;
impl codevalanche_ai_connections::SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unavailable".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("unavailable".into())
    }
}

/// Recover on an engine that answers is that engine's own work. Its refusal is what the person
/// is told; no other engine is started beside it.
#[test]
fn recover_on_an_engine_that_answers_is_its_own_and_its_refusal_is_told() {
    use codevalanche_ai_connections::local_ai::engine::EngineOwner;
    use std::sync::Arc;
    for refuses in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let env = std::collections::BTreeMap::from([
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), dir.path().to_string_lossy().into_owned()),
            ("CODEVALANCHE_MANAGED_ENGINE_PORT".to_owned(), ANSWERING_PORT.to_string()),
        ]);
        let root = super::engine_root(&env).unwrap();
        std::fs::create_dir_all(&root).unwrap();
        let lock = json!({"port":ANSWERING_PORT,"pid":1,"generation":2,"token":"synthetic",
            "engineName":ENGINE_NAME,"processStartedAtMs":3,"executable":"test",
            "executableIdentity":"fixture","startedAt":"test","script":"test"}).to_string();
        std::fs::write(root.join("engine.lock"), &lock).unwrap();
        let transport = Arc::new(Answering { refuses, asked: Default::default() });
        let control = Arc::new(super::control::EngineControl::new(super::control::ControlConfig::new(
            env.clone(), dir.path().to_path_buf(), Arc::clone(&transport) as Arc<dyn HttpTransport>,
        )));
        let ctx = codevalanche_ai_connections::Context::new(
            dir.path().to_path_buf(), env.clone(), 0, Arc::clone(&transport) as Arc<dyn HttpTransport>, Arc::new(NoCustody),
        ).unwrap();
        proof::register_key(ANSWERING_PORT, KEY);
        let settings = super::one_engine::OneEngine::new(Arc::clone(&control), env, ctx);
        let done = settings.recover();
        if refuses {
            let error = done.expect_err("the engine said no");
            assert_eq!((error.status, error.code.as_str(), error.message.as_str()), (409, "engine_runtime_busy", "A load is already in flight."));
        } else {
            done.unwrap();
        }
        let asked = transport.asked.lock().unwrap();
        assert_eq!(asked.len(), 1);
        assert!(asked[0].contains("recover"), "{asked:?}");
        assert_eq!(control.owned_pid(), None);
        assert_eq!(std::fs::read_to_string(root.join("engine.lock")).unwrap(), lock);
    }
    proof::forget_key(ANSWERING_PORT);
}
