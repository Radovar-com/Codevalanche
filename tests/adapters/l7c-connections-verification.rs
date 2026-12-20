// Replays tests/fixtures/fn7-l7c/connections-verification-node.json, which
// scripts/fn7/connections-verification-oracle.mts wrote by running Node's real
// verify route and verification against Node's real runtime authority with a
// scripted fetch at the network boundary. Each case starts a fresh authority
// and replays its steps in order: a publication to the authority, or a request.
// A request must answer with the same status and bytes and must have asked the
// network for the same URLs with the same headers, in the same order, and used
// every scripted answer. The key here is synthetic.
use crate::{
    connections_runtime::RuntimeAuthority,
    configured::{
        authentication::Observer,
        observation::Catalog,
        verification::{self, Verifier},
    },
    Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError,
};
use serde_json::Value;
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn7-l7c/connections-verification-node.json"));
const NOW: i64 = 1_700_000_000_000;
const INCARNATION: &str = "9d1f4c52-7d3e-4c1a-9a55-0c2b6a1f7e10";

struct Offline;
impl SecretCustody for Offline {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("encryption_unavailable".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("encryption_unavailable".into())
    }
}

/// The network of one case: answers from a script, records what it was asked, and can change the authority mid-read.
struct Script {
    authority: Arc<RuntimeAuthority>,
    answers: Mutex<VecDeque<Value>>,
    asked: Mutex<Vec<Value>>,
}
impl HttpTransport for Script {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        assert_eq!(request.purpose, "remote_api");
        let headers: serde_json::Map<String, Value> = request.headers.iter().map(|(k, v)| (k.to_lowercase(), Value::String(v.clone()))).collect();
        self.asked.lock().unwrap().push(serde_json::json!({"url": request.url, "method": request.method, "headers": headers}));
        let next = self.answers.lock().unwrap().pop_front();
        let Some(next) = next else { return Err(TransportError::Upstream) };
        if next["throws"].as_bool() == Some(true) {
            return Err(TransportError::Upstream);
        }
        if let Some(publication) = next.get("apply") {
            self.authority.publish_bytes(publication.to_string().replace("$INC", INCARNATION).as_bytes());
        }
        let body = match (next["text"].as_str(), next.get("json")) {
            (Some(text), _) => text.to_owned(),
            (None, Some(json)) => json.to_string(),
            (None, None) => String::new(),
        };
        Ok(HttpResponse { status: next["status"].as_u64().unwrap_or(200) as u16, headers: Default::default(), body: body.into_bytes() })
    }
}
