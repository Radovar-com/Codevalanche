//! A saved key's model list is read on its own, without anyone opening "Your AIs".
use super::*;
use crate::{configured::observation::Catalog, HttpResponse, HttpTransport, SecretCustody, TransportError};
use std::sync::Mutex;

struct Nothing;
impl SecretCustody for Nothing {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unused".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("unused".into())
    }
}
struct Provider9(Mutex<Vec<String>>);
impl HttpTransport for Provider9 {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        self.0.lock().unwrap().push(request.url.clone());
        let (status, body) = if request.url.contains("api.anthropic.com") { (200, r#"{"data":[{"id":"claude-opus-9"}]}"#) } else { (500, "{}") };
        Ok(HttpResponse { status, headers: Default::default(), body: body.into() })
    }
}

#[test]
fn every_saved_key_has_its_list_read_in_the_background_and_again_when_due() {
    const INCARNATION: &str = "9d1f4c52-7d3e-4c1a-9a55-0c2b6a1f7e10";
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn7-l7c/connections-verification-node.json"))).unwrap();
    let case = fixture["cases"].as_array().unwrap().iter().find(|case| case["id"] == "anthropic-paging").unwrap();
    let authority = Arc::new(crate::connections_runtime::RuntimeAuthority::with_incarnation(INCARNATION));
    for step in case["steps"].as_array().unwrap().iter().take_while(|step| step["op"] == "apply") {
        assert_eq!(authority.publish_bytes(step["body"].to_string().replace("$INC", INCARNATION).as_bytes()).status, 200);
    }
    let root = tempfile::tempdir().unwrap();
    let transport = Arc::new(Provider9(Mutex::default()));
    let mut ctx = Context::new(root.path().canonicalize().unwrap(), Default::default(), 1_700_000_000_000, transport.clone(), Arc::new(Nothing)).unwrap();
    let verifier = Verifier { observer: Observer::new(Catalog::new(60_000, 3_000, Arc::new(|| 1_700_000_000_000))), authority };
    let lists: &'static ListsByProfile = Box::leak(Box::default());
    let settle = |ctx: &Context| {
        let (read, reader) = verifier.refresh_lists_in(ctx, lists);
        if let Some(reader) = reader {
            reader.join().unwrap();
        }
        read
    };
    let anthropic = |urls: &[String]| urls.iter().filter(|url| url.contains("api.anthropic.com")).count();

    assert!(settle(&ctx));
    let first = transport.0.lock().unwrap().clone();
    assert_eq!(anthropic(&first), 1, "{first:?}");
    assert!(first.len() > 1, "every saved key is read: {first:?}");
    let known = verifier.observer.catalog().snapshot();
    assert!(known.iter().any(|entry| entry.value.as_ref().is_some_and(|models| models.iter().any(|model| model.id == "claude-opus-9"))));

    // Nothing is due: no read, nothing to wait for.
    ctx.now_ms += LIST_NOT_READY_MS - 1;
    assert!(!settle(&ctx));
    assert_eq!(transport.0.lock().unwrap().len(), first.len());
    // The providers that did not answer are asked again first, then everyone.
    ctx.now_ms += LIST_RETRY_MS;
    assert!(settle(&ctx));
    assert_eq!(anthropic(&transport.0.lock().unwrap()), 1);
    ctx.now_ms += LIST_REFRESH_MS;
    assert!(settle(&ctx));
    assert_eq!(anthropic(&transport.0.lock().unwrap()), 2);
}
