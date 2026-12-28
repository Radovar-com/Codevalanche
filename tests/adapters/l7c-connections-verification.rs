// Replays tests/fixtures/fn7-l7c/connections-verification-node.json, which
// the retired connections-verification oracle wrote by running Node's real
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
        verification::Verifier,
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

include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));

/// What the two sides can be compared on. An observation is numbered from a counter that Node
/// kept for the whole process, so only its order counts here: whether it follows the last one.
/// `cache` and `redirect` were options of Node's `fetch`; the native transport has no such choice.
fn comparable(mut answer: Value, last: &mut u64) -> Value {
    for asked in answer["fetches"].as_array_mut().into_iter().flatten() {
        let asked = asked.as_object_mut().unwrap();
        asked.remove("cache");
        asked.remove("redirect");
    }
    if let Some((before, after)) = answer["body"].as_str().and_then(|body| {
        let (before, rest) = body.split_once("\"observationGeneration\":")?;
        let digits = rest.find(|c: char| !c.is_ascii_digit())?;
        let number: u64 = rest[..digits].parse().ok()?;
        let order = if number > std::mem::replace(last, number) { "later" } else { "not later" };
        Some((before.to_owned(), format!("{order}{}", &rest[digits..])))
    }) {
        answer["body"] = format!("{before}\"observationGeneration\":{after}").into();
    }
    answer
}

#[test]
fn every_frozen_verification_asks_and_answers_the_same() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let (mut steps, mut wrong) = (0, Vec::new());
    for case in fixture["cases"].as_array().unwrap() {
        let root = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("owned test root")).unwrap();
        let authority = Arc::new(RuntimeAuthority::with_incarnation(INCARNATION));
        let script = Arc::new(Script { authority: authority.clone(), answers: Mutex::default(), asked: Mutex::default() });
        let ctx = Context::new(app_folder(root.path()), Default::default(), NOW, script.clone(), Arc::new(Offline)).unwrap();
        let verifier = Verifier::new(Observer::new(Catalog::new(60_000, 3_000, Arc::new(|| NOW))), authority.clone());
        let mut last = (0, 0);
        for (at, (step, result)) in case["steps"].as_array().unwrap().iter().zip(case["results"].as_array().unwrap()).enumerate() {
            steps += 1;
            let native = if step["op"] == "apply" {
                let reply = authority.publish_bytes(step["body"].to_string().replace("$INC", INCARNATION).as_bytes());
                serde_json::json!({"answer": serde_json::from_str::<Value>(&reply.body).unwrap()})
            } else {
                *script.answers.lock().unwrap() = step["fetches"].as_array().cloned().unwrap_or_default().into();
                let reply = verifier.serve(&ctx, step["body"].as_str().unwrap().as_bytes());
                let asked = std::mem::take(&mut *script.asked.lock().unwrap());
                let unused = script.answers.lock().unwrap().len();
                serde_json::json!({"status": reply.status, "body": reply.body, "fetches": asked, "unused": unused})
            };
            let frozen: Value = serde_json::from_str(&result.to_string().replace("$INC", INCARNATION)).unwrap();
            let (native, mut frozen) = (comparable(native, &mut last.0), comparable(frozen, &mut last.1));
            frozen.as_object_mut().unwrap().remove("changed");
            if native != frozen {
                wrong.push(format!("{} step {at}\n  frozen {frozen}\n  native {native}", case["id"]));
            }
        }
    }
    assert!(steps > 0);
    assert!(wrong.is_empty(), "{} of {steps} steps differ:\n{}", wrong.len(), wrong.join("\n"));
}
