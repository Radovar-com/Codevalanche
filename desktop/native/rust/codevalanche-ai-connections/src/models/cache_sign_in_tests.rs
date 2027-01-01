//! A list whose own reading verified the Claude sign-in starts the next message.
use super::*;
use crate::accounts::{claude, profiles::Provider};
use crate::models::{RunChoice, Selection};
use crate::{HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};

struct Offline;
impl HttpTransport for Offline {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        Ok(HttpResponse { status: 200, headers: BTreeMap::new(), body: b"{}".to_vec() })
    }
}
impl SecretCustody for Offline {
    fn available(&self) -> bool { false }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("unused".into()) }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("unused".into()) }
}

fn login(home: &std::path::Path, token: &str) {
    std::fs::create_dir_all(home).unwrap();
    std::fs::write(home.join(".credentials.json"), json!({"claudeAiOauth":{"accessToken":token}}).to_string()).unwrap();
}

/// A list is read while `meanwhile` happens; whether a message a minute later starts from it.
fn starts_the_next_message(kind: &str, meanwhile: impl FnOnce(&Context, &std::path::Path)) -> bool {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().display().to_string();
    let env = BTreeMap::from([("HOME".into(), root.clone()), ("USERPROFILE".into(), root), ("PATH".into(), String::new())]);
    let mut ctx = Context::new(dir.path().to_owned(), env, 1_800_000_000_000, Arc::new(Offline), Arc::new(Offline)).unwrap();
    let home = Provider::Claude.home(&ctx).unwrap();
    assert!(home.starts_with(dir.path()), "only the fixture's own home");
    login(&home, "just-renewed");

    let service = ModelsService::new();
    let before = accounts(&ctx);
    meanwhile(&ctx, &home);
    let read = Arc::new(json!({
        "connections":[{"driverId":"anthropic-cli","connectionId":"mine","status":{"kind":kind}}],
        "models":[{"id":"anthropic-cli:one","provider":"anthropic-cli",
            "modelChoice":{"driverId":"anthropic-cli","harnessId":"claude-code","connectionId":"mine","modelId":"one"},
            "harnessAvailability":[{"harnessId":"claude-code","executable":true}]}]
    }));
    service.cache.finish(&service, &ctx, evidence::generation(&ctx), 0, Some((read.clone(), None)), 0, &before);

    ctx.now_ms += 60_000;
    let run = RunChoice { driver: "anthropic-cli", harness: "claude-code", connection: "mine", model: "one" };
    let selection = Selection { driver: "anthropic-cli", local_claude: None, run: Some(run) };
    let request = Request::new("GET", crate::models::MODELS_PATH, Value::Null);
    let answer = service.cache.resolve(&service, &ctx, &request, false, Some(selection));
    answer.is_ok_and(|answer| Arc::ptr_eq(&answer.payload, &read))
}
fn check(ctx: &Context, home: &std::path::Path, state: &str) {
    assert!(claude::record(ctx, &claude::detect(ctx, home), state, None));
}

#[test]
fn a_list_that_verified_the_renewed_login_itself_starts_the_next_message() {
    assert!(starts_the_next_message("runnable", |ctx, home| check(ctx, home, "verified")));
}
#[test]
fn a_list_that_does_not_speak_for_the_sign_in_is_read_again() {
    // The check was another reader's: this list still says the sign-in is not ready.
    assert!(!starts_the_next_message("checking", |ctx, home| check(ctx, home, "verified")));
    // The provider refused the sign-in meanwhile.
    assert!(!starts_the_next_message("runnable", |ctx, home| check(ctx, home, "invalid")));
    // Another login came while the list was read.
    assert!(!starts_the_next_message("runnable", |ctx, home| {
        login(home, "another-account's-longer-token");
        check(ctx, home, "verified");
    }));
}
