use crate::{Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use std::{collections::BTreeMap, path::PathBuf, sync::Arc};
struct NoExternal;
impl HttpTransport for NoExternal {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("startup recovery cannot make HTTP calls")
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
        BTreeMap::new(),
        1_700_000_000_000,
        Arc::new(NoExternal),
        Arc::new(NoExternal),
    )
    .unwrap();
    (root, ctx)
}
fn path(ctx: &Context) -> PathBuf {
    PathBuf::from(format!("{}.lock", super::super::store_path(ctx).display()))
}
#[test]
fn a_missing_usage_lock_is_healthy_without_creating_files() {
    let (_root, ctx) = context();
    assert!(super::prepare(&ctx));
    assert_eq!(std::fs::read_dir(&ctx.user_data).unwrap().count(), 0);
}
#[test]
fn native_startup_preserves_live_and_unconfirmed_owners() {
    let (_root, ctx) = context();
    let path = path(&ctx);
    std::fs::write(&path, format!("{}:0:nonce", std::process::id())).unwrap();
    assert!(!super::prepare(&ctx));
    assert!(path.exists());
    std::fs::write(&path, "unknown-owner").unwrap();
    assert!(!super::prepare(&ctx));
    assert_eq!(std::fs::read_to_string(path).unwrap(), "unknown-owner");
}
#[test]
fn windows_native_liveness_reaps_a_proven_dead_usage_owner() {
    let (_root, ctx) = context();
    let path = path(&ctx);
    std::fs::write(&path, "2147483646:0:nonce").unwrap();
    assert!(super::prepare(&ctx));
    assert!(!path.exists());
}
#[test]
fn a_reused_live_pid_with_a_different_proven_generation_is_stale() {
    let (_root, ctx) = context();
    let path = path(&ctx);
    std::fs::write(
        &path,
        format!("{}:0:nonce:{}", std::process::id(), "0".repeat(64)),
    )
    .unwrap();
    assert!(super::prepare(&ctx));
    assert!(!path.exists());
}
#[test]
fn startup_never_reaps_a_hardlinked_lock_or_changes_its_other_name() {
    let (_root, ctx) = context();
    let original = ctx.user_data.join("original");
    std::fs::write(&original, "4294967294:0:nonce").unwrap();
    let path = path(&ctx);
    std::fs::hard_link(&original, &path).unwrap();
    assert!(!super::prepare(&ctx));
    assert!(path.exists());
    assert!(original.exists());
}
#[test]
fn native_boot_resolves_the_sidecar_store_override_before_handing_off_ownership() {
    let (_root, ctx) = context();
    let app = ctx.user_data.join("app");
    let relative = app.join("relative");
    std::fs::create_dir_all(&relative).unwrap();
    let target = relative.join("usage.json");
    std::fs::write(&target, b"{\"keep\":{\"lastTurnInputTokens\":7}}").unwrap();
    let lock = PathBuf::from(format!("{}.lock", target.display()));
    std::fs::write(&lock, "2147483646:0:nonce").unwrap();
    let mut env = BTreeMap::from([(
        "CODEVALANCHE_DESKTOP_USAGE_STORE_PATH".into(),
        "relative/usage.json".into(),
    )]);
    assert!(super::prepare_environment(
        &ctx.user_data,
        &app,
        &mut env,
        ctx.now_ms
    ));
    assert!(!lock.exists());
    assert_eq!(
        env.get("CODEVALANCHE_DESKTOP_USAGE_STARTUP_NATIVE")
            .map(String::as_str),
        Some("1")
    );
    assert_eq!(
        std::fs::read(target).unwrap(),
        b"{\"keep\":{\"lastTurnInputTokens\":7}}"
    );
}
