//! The engine the app starts itself does not answer: the list of the others is still read and
//! kept, its own known models stay, and the list fills by itself once the engine is back.
use super::ModelsService;
use crate::{Context, HttpRequest, HttpResponse, HttpTransport, Request, SecretCustody, TransportError};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::Path,
    sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex},
    time::{Duration, Instant},
};

struct Custody;
impl SecretCustody for Custody {
    fn available(&self) -> bool { false }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("unused".into()) }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("unused".into()) }
}
struct Servers {
    own_up: AtomicBool,
    /// Held by a test: the engine is up, but busy.
    own_busy: Mutex<()>,
    external: Mutex<&'static str>,
}
impl HttpTransport for Servers {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let body = if request.url.starts_with("http://127.0.0.1:12345/") {
            let _busy = self.own_busy.lock().unwrap();
            if !self.own_up.load(Ordering::SeqCst) {
                return Err(TransportError::Upstream);
            }
            json!({"models":[{"name":"own-one"},{"name":"own-two"}]})
        } else {
            json!({"data":[{"id":*self.external.lock().unwrap()}]})
        };
        Ok(HttpResponse { status: 200, headers: BTreeMap::new(), body: serde_json::to_vec(&body).unwrap() })
    }
}
fn settings(root: &Path, external: bool, hidden: &[&str]) {
    let document = json!({"schemaVersion":"1.0.0","defaultProviderId":null,"defaultModelId":"creator-local:own-one","providers":[
        {"providerId":"creator-local","enabled":true,"baseUrlOverride":"http://127.0.0.1:12345/v1","hiddenModelIds":hidden},
        {"providerId":"lmstudio","enabled":external},
        {"providerId":"moonshot","enabled":true,"secretRef":{"secretName":"moonshot"}},
        {"providerId":"openai-compatible-local","enabled":false},{"providerId":"ollama","enabled":false}]});
    std::fs::write(root.join("settings.json"), document.to_string()).unwrap();
}
fn profile(external: bool, own_up: bool) -> (tempfile::TempDir, Context, Arc<Servers>) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let home = root.join("isolated-home");
    std::fs::create_dir(&home).unwrap();
    settings(&root, external, &[]);
    let servers = Arc::new(Servers { own_up: AtomicBool::new(own_up), own_busy: Mutex::new(()), external: Mutex::new("first") });
    let env = BTreeMap::from([
        ("HOME".into(), home.display().to_string()),
        ("USERPROFILE".into(), home.display().to_string()),
        ("CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(), root.join("settings.json").display().to_string()),
        ("MOONSHOT_API_KEY".into(), "fixture".into()),
    ]);
    let ctx = Context::new(root, env, 1_800_000_000_000, servers.clone(), Arc::new(Custody)).unwrap();
    (dir, ctx, servers)
}
fn ask(service: &ModelsService, ctx: &Context) -> Value {
    let answer = service.handle(ctx, &Request::new("GET", super::MODELS_PATH, Value::Null)).unwrap();
    assert_eq!(answer.status, 200);
    serde_json::from_slice(&answer.body).unwrap()
}
/// Asks as the screen does, until the list read behind the answers is the one shown.
fn ask_until(service: &ModelsService, ctx: &Context, what: &str, shown: impl Fn(&Value) -> bool) -> Value {
    let limit = Instant::now() + Duration::from_secs(10);
    loop {
        let answer = ask(service, ctx);
        if shown(&answer) {
            return answer;
        }
        assert!(Instant::now() < limit, "{what}: {:?} {}", ids(&answer), answer["servedFrom"]);
        std::thread::yield_now();
    }
}
fn ids(answer: &Value) -> Vec<&str> {
    answer["models"].as_array().unwrap().iter().filter_map(|row| row["id"].as_str()).collect()
}
fn has(answer: &Value, id: &str) -> bool { ids(answer).contains(&id) }
fn saved(ctx: &Context) -> Value {
    serde_json::from_slice(&std::fs::read(ctx.user_data.join("models-route-snapshot.json")).unwrap()).unwrap()
}

#[test]
fn an_empty_saved_list_fills_while_the_own_engine_is_down_and_again_when_it_is_back() {
    let (_dir, mut ctx, servers) = profile(false, false);
    std::fs::write(ctx.user_data.join("models-route-snapshot.json"), json!({
        "schema":"codevalanche.desktop.models-route-snapshot@1","key":"earlier","storedAtMs":ctx.now_ms - 60_000,
        "payload":{"models":[],"catalogModels":[],"connections":[],"providerCatalogs":[]}
    }).to_string()).unwrap();
    let service = ModelsService::new();
    service.mark_studio_interactive();
    let first = ask(&service, &ctx);
    assert_eq!((ids(&first).len(), &first["servedFrom"]), (0, &json!("stale-snapshot")));
    let down = ask_until(&service, &ctx, "the other providers are listed", |answer| {
        ids(answer).iter().any(|id| id.starts_with("moonshot:"))
    });
    assert_eq!(down["revalidating"], true, "the screen keeps asking");
    assert!(super::lacks_own_local_engine(&down), "the engine that failed is still named");
    assert!(ids(&saved(&ctx)["payload"]).iter().any(|id| id.starts_with("moonshot:")), "the next start has them");

    // The server comes up; the same running service, the same moment.
    servers.own_up.store(true, Ordering::SeqCst);
    let back = ask_until(&service, &ctx, "the engine is back", |answer| answer["revalidating"] == false);
    assert!(has(&back, "creator-local:own-one") && has(&back, "creator-local:own-two"));
    assert_eq!(back["defaultModelId"], "creator-local:own-one");
    ctx.now_ms += 1_000;
    assert_eq!(ask(&service, &ctx)["servedFrom"], "memory", "a complete list is rested on again");
}

#[test]
fn a_failed_own_engine_keeps_its_known_models_beside_the_new_list_of_the_others() {
    let (_dir, mut ctx, servers) = profile(true, true);
    let service = ModelsService::new();
    service.mark_studio_interactive();
    let full = ask_until(&service, &ctx, "every engine answers", |answer| answer["revalidating"] == false);
    assert!(has(&full, "creator-local:own-one") && has(&full, "lmstudio:first"));

    servers.own_up.store(false, Ordering::SeqCst);
    *servers.external.lock().unwrap() = "second";
    ctx.now_ms += 61_000;
    let down = ask_until(&service, &ctx, "the other engine's new list is shown", |answer| has(answer, "lmstudio:second"));
    assert!(!has(&down, "lmstudio:first"));
    assert!(has(&down, "creator-local:own-one") && has(&down, "creator-local:own-two"), "{:?} {}", ids(&down), down["servedFrom"]);
    assert_eq!(ids(&down).iter().filter(|id| **id == "creator-local:own-one").count(), 1);
    assert_eq!(down["defaultModelId"], "creator-local:own-one");
    assert_eq!(down["revalidating"], true);
    assert!(has(&saved(&ctx)["payload"], "creator-local:own-one"));

    // The next start with the engine still down, and one of its models hidden meanwhile.
    settings(&ctx.user_data, true, &["creator-local:own-two"]);
    *servers.external.lock().unwrap() = "third";
    let service = ModelsService::new();
    service.mark_studio_interactive();
    let next = ask_until(&service, &ctx, "the next start lists them too", |answer| has(answer, "lmstudio:third"));
    assert!(has(&next, "creator-local:own-one"));
    assert!(!has(&next, "creator-local:own-two"), "a hidden model does not come back");
}

/// The engine is up but answers later than the list waits (it is writing an answer): a list
/// read without its models is a list to read again, never one to rest on.
#[test]
fn a_busy_own_engine_does_not_lose_its_models_from_the_list() {
    let (_dir, mut ctx, servers) = profile(true, true);
    let service = ModelsService::new();
    service.mark_studio_interactive();
    ask_until(&service, &ctx, "every engine answers", |answer| answer["revalidating"] == false);

    *servers.external.lock().unwrap() = "second";
    ctx.now_ms += 61_000;
    let busy = servers.own_busy.lock().unwrap();
    let read = service.compute(&ctx, &Request::new("GET", super::MODELS_PATH, Value::Null)).ok().unwrap();
    assert!(!has(&read, "creator-local:own-one"), "the engine has not answered yet");
    assert_eq!(read["revalidating"], true);
    assert!(has(&ask(&service, &ctx), "creator-local:own-one"), "the screen keeps the last whole list");

    drop(busy);
    let whole = ask_until(&service, &ctx, "both new lists are shown", |answer| {
        answer["revalidating"] == false && has(answer, "lmstudio:second")
    });
    assert!(has(&whole, "creator-local:own-one") && has(&whole, "creator-local:own-two"));
}
