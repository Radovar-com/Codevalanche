use super::*;
use codevalanche_ai_connections as fn2;
use quota_owner::{Fn2ReadinessFacts, NativeQuotaOwner};
use codevalanche_ai_connections::{accounts::profiles, configured::identity::{ensure_account, Env}};
use std::path::Path;

const ACCOUNT: &str = "acct-a";
pub(super) const BEFORE: &str = "2026-10-29T13:00:00.000Z";
pub(super) struct FixedClock(pub &'static str);
impl codevalanche_agent_runtime::RuntimeClock for FixedClock {
    fn now(&self) -> String { self.0.to_owned() }
    fn unix_ms(&self) -> u64 {
        chrono::DateTime::parse_from_rfc3339(self.0).unwrap().timestamp_millis() as u64
    }
}

struct Offline;
impl fn2::HttpTransport for Offline {
    fn execute(&self, _: fn2::HttpRequest) -> Result<fn2::HttpResponse, fn2::TransportError> {
        panic!("no external requests")
    }
}
impl fn2::SecretCustody for Offline {
    fn available(&self) -> bool { false }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { panic!("no custody") }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> { panic!("no custody") }
}

fn synthetic_home(root: &Path, fixture: &str) {
    let rows: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/fixtures/fn3-agent-runtime/codex-home-node.json"
    )).unwrap();
    let home = root.join("codex-account-profiles").join(PROFILE);
    std::fs::create_dir_all(&home).unwrap();
    let file = home.join("auth.json");
    std::fs::write(&file, rows["auth"][fixture].as_str().unwrap()).unwrap();
    #[cfg(unix)] {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
}

struct ProfileOwner(CodexQuotaRoots, NativeQuotaOwner);
impl quota::QuotaNativeOwner for ProfileOwner {
    fn roots(&self, ctx: &AgentContext, scope: &RunScope, id: &str) -> AgentResult<quota::QuotaRoots> {
        self.0.roots(ctx, scope, id)
    }
    fn watermark(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<Box<dyn quota::QuotaEffectMark>> {
        self.0.watermark(ctx, scope)
    }
    fn readiness(&self, ctx: &AgentContext, scope: &RunScope, checkpoint: &Value) -> AgentResult<Value> {
        assert!(checkpoint["codexBinding"].is_object());
        self.1.readiness(ctx, scope, checkpoint)
    }
}

fn native_quota(root: &Path) -> Arc<quota::QuotaService> {
    let env = ["HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "CODEVALANCHE_DESKTOP_USER_DATA_DIR"]
        .into_iter().map(|key| (key.into(), root.to_str().unwrap().to_owned())).collect();
    let context = fn2::Context::new(root.into(), env, 0, Arc::new(Offline), Arc::new(Offline)).unwrap();
    let owner = Arc::new(fn2::domain::AiConnections::new(&context));
    let facts = Arc::new(Fn2ReadinessFacts { owner, context });
    Arc::new(quota::QuotaService::new(Arc::new(ProfileOwner(
        CodexQuotaRoots(root.into()), NativeQuotaOwner { user_data: Some(root.into()), facts },
    ))))
}

fn profile(root: &Path, account: &str, profile: &str) -> Arc<dyn NativeAiPort> {
    let row = json!({
        "profileId":profile, "signedIn":true, "accountRef":account,
        "connectionId":profiles::connection_id("codex", account)
    });
    Arc::new(ProfileAi(root.into(), row))
}

pub(super) fn explicit(connection: &str) -> Value {
    json!({"prompt":"Fix the bug","displayPrompt":"Fix the bug","selectedModelId":"codex:gpt-fixture",
        "modelChoice":{"connectionId":connection,"driverId":"codex","harnessId":"codex","modelId":"gpt-fixture"}})
}

fn named_account(root: &Path) -> (Value, Arc<dyn NativeAiPort>) {
    let env = Env::new(root.to_str());
    synthetic_home(root, "ready-a");
    let configured = ensure_account(&env, "codex", PROFILE).unwrap();
    (explicit(&configured), profile(root, ACCOUNT, PROFILE))
}

fn retry(case: &str, account: &str, name: &str, cancel: bool, expected: &[Value]) {
    let (root, runtime, ctx, id, status) = parked_codex_with(case, BEFORE, named_account);
    assert_eq!(status.quota_pause.as_ref().map(|p| &p["status"]), Some(&json!("paused_quota")));
    let snapshot = stored_provider_request(root.path()).unwrap();
    let proof = snapshot["quotaAccountProof"].as_str().unwrap();
    let public = json!([status.quota_pause,runtime.store.read_run(&id).unwrap()]).to_string();
    for private in [ACCOUNT, PROFILE, &profiles::connection_id("codex", ACCOUNT), proof] {
        assert!(!public.contains(private));
    }
    drop(runtime);
    let sent = Arc::new(Mutex::new(Vec::new()));
    if cancel {
        let opened = restart_quota(root.path(), "other", sent.clone());
        assert!(opened.cancel_with_outcome(&ctx, &id, "user").unwrap().queue_pause.paused);
    }
    for _ in 0..2 {
        let mut opened = restart_quota(root.path(), "other", sent.clone());
        let services = &mut Arc::get_mut(&mut opened).unwrap().services;
        services.ai = profile(root.path(), account, name);
        services.quota = native_quota(root.path());
        for _ in 0..2 {
            opened.sweep_resumable_runs(&ctx);
            wait_settled(&opened, &ctx, &id);
        }
        let state = opened.state(&ctx, &id).unwrap().try_value().unwrap();
        if cancel {
            assert_eq!(state["status"], "cancelled");
        } else if expected.is_empty() {
            assert_eq!(state["failedReason"], "native_account_credentials_stale");
        } else {
            assert_eq!(state["status"], "finished");
        }
    }
    println!("{case}: {} turn/start", sent.lock().unwrap().len());
    assert_eq!(sent.lock().unwrap().as_slice(), expected);
}

#[test]
fn same_named_account_after_two_restarts() {
    retry("named_ready", ACCOUNT, PROFILE, false, &[json!("Fix the bug")]);
}

#[test]
fn legacy_and_automatic_profile_choices_use_their_own_windows() {
    for automatic in [false, true] {
        let binding = |root: &Path| {
            let (mut input, owner) = named_account(root);
            let physical = profiles::connection_id("codex", ACCOUNT);
            if !automatic {
                return (explicit(&physical), owner);
            }
            input.as_object_mut().unwrap().remove("selectedModelId");
            let choice = &mut input["modelChoice"];
            choice.as_object_mut().unwrap().remove("modelId");
            choice["kind"] = json!("agent_default");
            let row = json!({"connectionId":choice["connectionId"],"driverId":"codex",
                "signedIn":true,"usageConnectionId":physical});
            (input, Arc::new(ProfileAi(root.into(), row)) as Arc<dyn NativeAiPort>)
        };
        let case = if automatic { "named_auto" } else { "named_legacy" };
        let (root, runtime, ctx, id, status) = parked_codex_with(case, BEFORE, binding);
        assert!(status.quota_pause.is_some());
        drop(runtime);
        let sent = Arc::new(Mutex::new(Vec::new()));
        let mut opened = restart_quota(root.path(), "other", sent.clone());
        let services = &mut Arc::get_mut(&mut opened).unwrap().services;
        services.ai = binding(root.path()).1;
        services.quota = native_quota(root.path());
        opened.sweep_resumable_runs(&ctx);
        wait_settled(&opened, &ctx, &id);
        assert_eq!(sent.lock().unwrap().as_slice(), &[json!("Fix the bug")], "{case}");
    }
}

#[test]
fn cancellation_and_replacements_never_send() {
    retry("named_cancel", ACCOUNT, PROFILE, true, &[]);
    retry("named_cancel_changed", "new", PROFILE, true, &[]);
    retry("named_account_changed", "new", PROFILE, false, &[]);
    retry("named_profile_changed", ACCOUNT, "acct_fedc1234", false, &[]);
}

#[test]
fn fresh_exhaustion_or_another_sign_in_keeps_the_pause_cancellable() {
    for (case, fixture) in [("named_full", "ready-a"), ("named_swapped", "ready-b"), ("named_missing", "corrupt")] {
        let (root, runtime, ctx, id, status) = parked_codex_with(case, BEFORE, named_account);
        assert!(status.quota_pause.is_some());
        drop(runtime);
        synthetic_home(root.path(), fixture);
        if case == "named_full" {
            let home = root.path().join("codex-account-profiles").join(PROFILE);
            let raw = fn2::usage::codex_credential_fingerprint(&home).unwrap();
            let physical = profiles::connection_id("codex", ACCOUNT);
            let usage = json!({format!("codex@{physical}"): {
                "connectionId":physical, "credentialFingerprint":fn2::usage::credential_fingerprint(&raw),
                "rateLimitWindows":[{"observedAt":1793280000000_u64,"usedPercent":100}]
            }});
            std::fs::write(root.path().join("usage.json"), usage.to_string()).unwrap();
        }
        let sent = Arc::new(Mutex::new(Vec::new()));
        let mut opened = restart_quota(root.path(), "other", sent.clone());
        let services = &mut Arc::get_mut(&mut opened).unwrap().services;
        services.ai = profile(root.path(), ACCOUNT, PROFILE);
        services.quota = native_quota(root.path());
        opened.sweep_resumable_runs(&ctx);
        let status = wait_settled(&opened, &ctx, &id);
        assert!(sent.lock().unwrap().is_empty(), "{case}");
        assert!(status.quota_pause.is_some(), "{case}: {status:?}");
        let expected = if case == "named_full" {
            "workspace_subscription_quota_readiness_reset_not_reached"
        } else {
            "workspace_subscription_quota_readiness_subscription_unavailable"
        };
        assert_eq!(status.quota_pause_error.as_deref(), Some(expected), "{case}");
        println!("{case}: 0 turn/start, {expected}");
        assert!(opened.cancel_with_outcome(&ctx, &id, "user").unwrap().queue_pause.paused);
    }
}

#[test]
fn incomplete_or_inconsistent_profile_cannot_park() {
    for (case, row) in [
        ("named_signed_out", json!({"profileId":PROFILE,"signedIn":false})),
        ("named_no_identity", json!({"profileId":PROFILE,"signedIn":true})),
        ("named_mismatch", json!({"profileId":PROFILE,"signedIn":true,"accountRef":ACCOUNT,
            "connectionId":profiles::connection_id("codex", "other")})),
    ] {
        let (root, _, _, _, status) = parked_codex_with(case, BEFORE, |root| {
            let (input, _) = named_account(root);
            (input, Arc::new(ProfileAi(root.into(), row)))
        });
        assert!(status.quota_pause.is_none(), "{case}");
        assert!(stored_provider_request(root.path()).is_none());
    }
}

#[test]
fn clock_changes_and_restarts_keep_the_original_deadline_and_one_dispatch() {
    const DUE: &str = "2026-10-29T13:20:00.000Z";
    const LATER: &str = "2026-10-29T14:00:00.000Z";
    for (case, observed, cancel) in [
        ("clock_valid", BEFORE, false), ("clock_cancel", BEFORE, true),
        ("clock_stale", LATER, false), ("clock_equal", DUE, false),
    ] {
        let (root, runtime, ctx, id, status) = parked_codex_with(case, observed, named_account);
        assert_eq!(status.quota_pause.unwrap()["resetAt"], DUE);
        drop(runtime);
        let sent = Arc::new(Mutex::new(Vec::new()));
        for (step, now) in ["2026-10-29T13:19:59.999Z", BEFORE, DUE, BEFORE, LATER].into_iter().enumerate() {
            let mut opened = restart_quota(root.path(), "other", sent.clone());
            let instance = Arc::get_mut(&mut opened).unwrap();
            instance.clock = Arc::new(FixedClock(now));
            instance.services.ai = profile(root.path(), ACCOUNT, PROFILE);
            instance.services.quota = native_quota(root.path());
            for _ in 0..2 {
                opened.sweep_resumable_runs(&ctx);
                wait_settled(&opened, &ctx, &id);
            }
            if cancel && step == 1 || observed != BEFORE && step == 4 {
                assert!(opened.cancel_with_outcome(&ctx, &id, "user").unwrap().queue_pause.paused);
            }
            let expected = usize::from(observed == BEFORE && !cancel && step >= 2);
            assert_eq!(sent.lock().unwrap().len(), expected, "{case} at {now}");
        }
        println!("{case}: {} turn/start", sent.lock().unwrap().len());
    }
}
