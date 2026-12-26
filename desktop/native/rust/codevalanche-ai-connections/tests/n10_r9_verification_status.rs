//! 1.1.70 Astra #10: a provider error (500) is not a refused key; 401 is.
use codevalanche_ai_connections::{
    configured::{authentication::Observer, observation::Catalog, verification::Verifier},
    Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError,
};
use std::sync::Arc;
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));

struct Offline;
impl SecretCustody for Offline {
    fn available(&self) -> bool { false }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("offline".into()) }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("offline".into()) }
}
struct Status(u16);
impl HttpTransport for Status {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        Ok(HttpResponse { status: self.0, headers: Default::default(), body: br#"{"error":"x"}"#.to_vec() })
    }
}

fn receipt_state(status: u16) -> String {
    const INCARNATION: &str = "9d1f4c52-7d3e-4c1a-9a55-0c2b6a1f7e10";
    let fixture: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/fixtures/fn7-l7c/connections-verification-node.json"
    )))
    .unwrap();
    let case = fixture["cases"].as_array().unwrap().iter().find(|case| case["id"] == "openai-compatible").unwrap();
    let authority = Arc::new(codevalanche_ai_connections::connections_runtime::RuntimeAuthority::with_incarnation(INCARNATION));
    for step in case["steps"].as_array().unwrap().iter().take_while(|step| step["op"] == "apply") {
        assert_eq!(authority.publish_bytes(step["body"].to_string().replace("$INC", INCARNATION).as_bytes()).status, 200);
    }
    let request = case["steps"].as_array().unwrap().iter().find(|step| step["op"] == "verify").unwrap()["body"].as_str().unwrap().as_bytes().to_vec();
    let root = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("owned test root")).unwrap();
    let ctx = Context::new(app_folder(root.path()), Default::default(), 1_700_000_000_000, Arc::new(Status(status)), Arc::new(Offline)).unwrap();
    let observer = Observer::new(Catalog::new(60_000, 3_000, Arc::new(|| 1_700_000_000_000)));
    let reply = Verifier::new(observer, authority).serve(&ctx, &request);
    let value: serde_json::Value = serde_json::from_str(&reply.body).unwrap();
    value["verification"]["receipt"]["state"].as_str().unwrap_or_default().to_owned()
}

#[test]
fn n10_r9_10_only_401_or_403_fails_the_key() {
    assert_eq!(receipt_state(500), "inconclusive", "a provider outage is not a refused key");
    assert_eq!(receipt_state(429), "inconclusive");
    assert_eq!(receipt_state(401), "failed");
    assert_eq!(receipt_state(403), "failed");
}
