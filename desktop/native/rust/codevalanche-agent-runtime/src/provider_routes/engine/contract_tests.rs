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
