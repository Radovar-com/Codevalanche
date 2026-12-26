use crate::{
    Context, HttpRequest, HttpResponse, HttpTransport, Request, SecretCustody, TransportError,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};
struct NoExternal;
impl HttpTransport for NoExternal {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("credential reload must stay in process")
    }
}
impl SecretCustody for NoExternal {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("absent".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("absent".into())
    }
}
fn context() -> (tempfile::TempDir, Context) {
    let root = tempfile::tempdir().unwrap();
    let ctx = Context::new(
        root.path().to_owned(),
        BTreeMap::from([
            (
                "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN".into(),
                "launch-factor".into(),
            ),
            (
                "CODEVALANCHE_DESKTOP_ADMISSION_SECRET".into(),
                "admission-factor".into(),
            ),
        ]),
        0,
        Arc::new(NoExternal),
        Arc::new(NoExternal),
    )
    .unwrap();
    (root, ctx)
}
fn reload(body: Value) -> Request {
    let mut request = Request::new("POST", "/api/codevalanche-desktop/secrets/reload", body);
    request.headers = BTreeMap::from([
        (
            "x-codevalanche-desktop-launch-token".into(),
            "launch-factor".into(),
        ),
        (
            "x-codevalanche-desktop-admission".into(),
            "admission-factor".into(),
        ),
    ]);
    request
}
#[test]
fn native_reload_retires_exactly_one_generation_and_never_serializes_the_key() {
    let (_root, ctx) = context();
    let invalidations = Arc::new(AtomicUsize::new(0));
    let count = invalidations.clone();
    let runtime = super::SecretRuntime::with_invalidator(
        ctx.env.clone(),
        Arc::new(move || {
            count.fetch_add(1, Ordering::SeqCst);
        }),
    );
    let before = runtime.snapshot(&ctx);
    let response = runtime
        .handle(
            &ctx,
            &reload(json!({"providerId":"openai","value":"  synthetic-reload-key  "})),
        )
        .unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&response.body).unwrap(),
        json!({"ok":true,"providerId":"openai","state":"set"})
    );
    assert!(!String::from_utf8_lossy(&response.body).contains("synthetic-reload-key"));
    assert!(!before.is_current());
    let after = runtime.snapshot(&ctx);
    assert!(after.is_current());
    assert_eq!(
        after.context.env("OPENAI_API_KEY"),
        Some("synthetic-reload-key")
    );
    runtime
        .handle(&ctx, &reload(json!({"providerId":"openai","value":""})))
        .unwrap();
    assert!(runtime
        .snapshot(&ctx)
        .context
        .env("OPENAI_API_KEY")
        .is_none());
    assert_eq!(invalidations.load(Ordering::SeqCst), 2);
}
#[test]
fn native_reload_requires_both_private_factors_and_a_closed_provider_catalog() {
    let (_root, ctx) = context();
    let runtime = super::SecretRuntime::new(ctx.env.clone());
    let mut request = reload(json!({"providerId":"openai","value":"key"}));
    request.headers.remove("x-codevalanche-desktop-admission");
    assert_eq!(runtime.handle(&ctx, &request).unwrap().status, 403);
    assert_eq!(
        runtime
            .handle(&ctx, &reload(json!({"providerId":"PATH","value":"evil"})))
            .unwrap()
            .status,
        400
    );
    assert_eq!(
        runtime
            .handle(&ctx, &reload(json!({"providerId":"openai","value":1})))
            .unwrap()
            .status,
        400
    );
    assert!(runtime
        .snapshot(&ctx)
        .context
        .env("OPENAI_API_KEY")
        .is_none());
}
#[test]
fn empty_and_whitespace_secret_epoch_declarations_keep_the_legacy_contract() {
    let (_root, mut ctx) = context();
    ctx.env.insert(
        "CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH".into(),
        " ".into(),
    );
    ctx.env.insert(
        "CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH".into(),
        " ".into(),
    );
    assert!(ctx.secret_authority_current());
}
#[test]
fn credential_snapshots_preserve_the_callers_current_launch_authority() {
    let (_root, ctx) = context();
    let runtime = super::SecretRuntime::new(ctx.env.clone());
    let mut current = ctx.clone();
    current.env.insert(
        "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN".into(),
        "new-launch".into(),
    );
    assert_eq!(
        runtime
            .snapshot(&current)
            .context
            .env("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN"),
        Some("new-launch")
    );
}
/// A key saved while the app runs is the app's, exactly like one loaded at
/// start: the launch withholds only the names this marker lists.
#[test]
fn a_key_saved_while_running_is_marked_as_the_apps_own() {
    const DELTA: &str = "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA";
    let (_root, mut ctx) = context();
    ctx.env.insert(DELTA.into(), json!({"v":1,"added":["PORT"],"original":{"NODE_ENV":"test"}}).to_string());
    let runtime = super::SecretRuntime::new(ctx.env.clone());
    let marker = || serde_json::from_str::<Value>(runtime.snapshot(&ctx).context.env(DELTA).unwrap()).unwrap();
    assert_eq!(marker()["added"], json!(["PORT"]));
    for _ in 0..2 {
        runtime.apply("anthropic", "synthetic").unwrap();
        assert_eq!(marker(), json!({"v":1,"added":["PORT","ANTHROPIC_API_KEY"],"original":{"NODE_ENV":"test"}}));
    }
}
