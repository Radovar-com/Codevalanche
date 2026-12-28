//! Port of desktop/bridge/__tests__/web-remote-authority.test.mjs.
use super::authority::{AccountError, Authority, Dispatched, ExecuteInput, PairingRequest, Pending, IDLE_MS, PAIRING_MS};
use super::codec::{Fail, Result, Signal};
use super::route::{self};
use super::test_support::{authority, identity, FakePolicy, Gate, TestClock, Verifier};
use serde_json::json;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

struct Fixture {
    authority: Arc<Authority>,
    gate: Arc<Gate>,
    clock: Arc<TestClock>,
    verifier: Arc<Verifier>,
}

fn setup() -> Fixture {
    let gate = Gate::new();
    let clock = TestClock::at(1_000_000);
    let verifier = Verifier::ok();
    Fixture { authority: authority(&gate, &verifier, &clock), gate, clock, verifier }
}

fn input(nonce: &str) -> PairingRequest {
    PairingRequest {
        invitation: nonce.into(),
        key_fingerprint: "a".repeat(64),
        browser_key_fingerprint: "b".repeat(64),
        browser: "Chrome".into(),
        os: "Windows".into(),
        code: "482917".into(),
    }
}

fn open(authority: &Authority) -> String {
    authority.open_pairing().map(|i| i.nonce).unwrap_or_default()
}

async fn confirm(authority: &Authority, pending: &Pending) -> Result<()> {
    authority.confirm_pairing(&pending.request_id, "account-token", "account-session", None).await.map(|_| ())
}

async fn pair(f: &Fixture) -> Pending {
    assert!(f.authority.set_enabled(true).is_ok());
    let pending = f.authority.request_pairing(&input(&open(&f.authority))).unwrap_or_else(|e| panic!("{e}"));
    assert!(confirm(&f.authority, &pending).await.is_ok());
    assert!(f.authority.approve(&pending.request_id, &pending.code).is_ok());
    pending
}

fn reply() -> Result<Dispatched> {
    Ok(Dispatched { status: 200, text: "reply".into(), completion: None })
}

fn read_input(pending: &Pending, path: &str) -> ExecuteInput {
    ExecuteInput { session_id: pending.request_id.clone(), token: "account-token".into(), method: "GET".into(), path: path.into(), body: None, signal: None }
}

async fn read(authority: &Arc<Authority>, pending: &Pending) -> Result<String> {
    authority.execute(read_input(pending, "/mirror/runs"), |_| async { reply() }).await.map(|d| d.text)
}

fn code(result: Result<impl Sized>) -> String {
    result.err().map(|e| e.0).unwrap_or_else(|| "ok".into())
}

#[tokio::test]
async fn a_newly_approved_pairing_replaces_the_same_browser_identity_with_one_settings_row() {
    let f = setup();
    let pending = pair(&f).await;
    let next = f.authority.request_pairing(&input(&open(&f.authority))).unwrap_or_else(|e| panic!("{e}"));
    assert!(confirm(&f.authority, &next).await.is_ok());
    assert_eq!(f.authority.snapshot().browsers.len(), 1, "pending cannot withdraw an existing approval");
    assert!(f.authority.approve(&next.request_id, &next.code).is_ok());
    let browsers = f.authority.snapshot().browsers;
    assert_eq!(browsers.len(), 1);
    assert_eq!(browsers[0].request_id, next.request_id);
    assert_eq!(code(read(&f.authority, &pending).await), "web_remote_not_approved");
}

#[tokio::test]
async fn temporary_account_unavailability_refuses_dispatch_while_retaining_pc_approval() {
    let f = setup();
    let pending = pair(&f).await;
    f.verifier.set(|| Err(AccountError::Unavailable));
    let calls = Arc::new(AtomicUsize::new(0));
    let counted = calls.clone();
    let result = f.authority.execute(read_input(&pending, "/mirror/runs"), |_| async move {
        counted.fetch_add(1, Ordering::SeqCst);
        reply()
    });
    assert_eq!(code(result.await), "web_remote_account_unavailable");
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert_eq!(f.authority.snapshot().browsers.len(), 1);
    f.verifier.set(|| Ok(Some(identity())));
    assert!(read(&f.authority, &pending).await.is_ok());
}

#[test]
fn session_activity_checks_web_remote_locally_without_revalidating_the_owner() {
    let f = setup();
    assert!(!f.authority.session_busy());
    f.authority.set_enabled(true).unwrap();
    assert!(f.authority.session_busy());
    f.gate.close();
    assert!(f.authority.session_busy(), "observation does not run the owner gate");
    assert!(!f.authority.snapshot().enabled);
    assert!(!f.authority.session_busy());
    assert_eq!(f.verifier.calls.load(Ordering::SeqCst), 0);
}

#[test]
fn owner_choice_starts_off_a_public_build_cannot_enable_it() {
    let f = setup();
    assert!(!f.authority.snapshot().enabled);
    assert_eq!(code(f.authority.open_pairing()), "web_remote_off");
    f.gate.close();
    assert_eq!(code(f.authority.set_enabled(true)), "web_remote_build_disabled");
    assert_eq!(code(f.authority.request_pairing(&input(&"a".repeat(64)))), "web_remote_off");
}

#[tokio::test]
async fn pending_browser_has_no_access_browser_confirmation_matching_code_and_local_approval_are_required() {
    let f = setup();
    assert!(f.authority.set_enabled(true).is_ok());
    let pending = f.authority.request_pairing(&input(&open(&f.authority))).unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(pending.code, "482917");
    assert_eq!(f.verifier.calls.load(Ordering::SeqCst), 0, "no account check before the browser user confirmed the codes");
    assert!(f.authority.snapshot().pending.is_empty());
    assert_eq!(f.authority.snapshot().matching[0].code, "482917");
    assert_eq!(code(f.authority.approve(&pending.request_id, &pending.code)), "web_remote_not_pending");
    assert_eq!(code(f.authority.pairing_status(&pending.request_id, "account-token", None).await), "web_remote_not_approved");
    assert_eq!(
        code(f.authority.confirm_pairing(&pending.request_id, "account-token", "another-session", None).await),
        "web_remote_account_changed"
    );
    assert!(confirm(&f.authority, &pending).await.is_ok());
    assert_eq!(code(confirm(&f.authority, &pending).await), "web_remote_not_pending");
    assert_eq!(f.authority.snapshot().pending.len(), 1);
    assert_eq!(code(read(&f.authority, &pending).await), "web_remote_not_approved");
    assert_eq!(code(f.authority.approve(&pending.request_id, "wrong")), "web_remote_code_mismatch");
    assert!(f.authority.approve(&pending.request_id, &pending.code).is_ok());
    assert_eq!(read(&f.authority, &pending).await.ok().as_deref(), Some("reply"));
}

#[tokio::test]
async fn deny_revoke_off_and_logout_invalidate_existing_grants() {
    for action in ["deny", "revoke", "off", "logout"] {
        let f = setup();
        let pending = pair(&f).await;
        match action {
            "off" => assert!(f.authority.set_enabled(false).is_ok()),
            "logout" => f.authority.revoke_all(),
            "deny" => f.authority.deny(&pending.request_id),
            _ => f.authority.revoke(&pending.request_id),
        }
        let refused = code(read(&f.authority, &pending).await);
        assert!(refused == "web_remote_off" || refused == "web_remote_not_approved", "{action}: {refused}");
        let approve = code(f.authority.approve(&pending.request_id, &pending.code));
        assert!(approve == "web_remote_off" || approve == "web_remote_not_pending", "{action}: {approve}");
    }
}

#[tokio::test]
async fn signing_all_browsers_out_keeps_web_remote_on_and_closes_the_open_code() {
    let f = setup();
    let pending = pair(&f).await;
    let nonce = open(&f.authority);
    f.authority.revoke_all();
    assert!(f.authority.snapshot().enabled);
    assert!(f.authority.snapshot().browsers.is_empty());
    assert_eq!(code(read(&f.authority, &pending).await), "web_remote_not_approved");
    assert_eq!(code(f.authority.request_pairing(&input(&nonce))), "web_remote_invitation_invalid");
    assert!(f.authority.request_pairing(&input(&open(&f.authority))).is_ok());
}

#[tokio::test]
async fn a_new_code_withdraws_requests_the_pc_never_approved_not_approved_browsers() {
    let f = setup();
    let pending = pair(&f).await;
    let waiting = f.authority.request_pairing(&input(&open(&f.authority))).unwrap_or_else(|e| panic!("{e}"));
    open(&f.authority);
    assert!(f.authority.snapshot().matching.is_empty());
    assert_eq!(code(confirm(&f.authority, &waiting).await), "web_remote_not_pending");
    assert_eq!(f.authority.snapshot().browsers[0].request_id, pending.request_id);
}

#[tokio::test]
async fn off_then_on_cannot_resurrect_an_approved_browser() {
    let f = setup();
    let pending = pair(&f).await;
    assert!(f.authority.set_enabled(false).is_ok());
    assert!(f.authority.set_enabled(true).is_ok());
    assert_eq!(code(read(&f.authority, &pending).await), "web_remote_not_approved");
}

#[tokio::test]
async fn build_gate_and_owner_account_changes_invalidate_grants() {
    for action in ["closeGate", "changeOwner"] {
        let f = setup();
        let pending = pair(&f).await;
        if action == "closeGate" {
            f.gate.close();
        } else {
            f.gate.set_owner("other");
        }
        let refused = code(read(&f.authority, &pending).await);
        assert!(refused == "web_remote_off" || refused == "web_remote_owner_changed", "{refused}");
        assert!(f.authority.snapshot().browsers.is_empty());
    }
}

#[tokio::test]
async fn idle_expiry_is_enforced_at_the_exact_boundary_and_polling_does_not_refresh_it() {
    let f = setup();
    let pending = pair(&f).await;
    f.clock.advance(IDLE_MS - 1);
    assert!(read(&f.authority, &pending).await.is_ok());
    f.clock.advance(1);
    assert_eq!(code(read(&f.authority, &pending).await), "web_remote_session_expired");
}

#[tokio::test]
async fn absolute_lifetime_cannot_be_renewed_by_activity() {
    let f = setup();
    let pending = pair(&f).await;
    for _ in 0..48 {
        let _ = f.authority.activity(&pending.request_id);
        f.clock.advance(10 * 60_000);
    }
    assert_eq!(code(read(&f.authority, &pending).await), "web_remote_session_expired");
}

#[tokio::test]
async fn pairing_expires_and_a_consumed_invitation_cannot_be_reused() {
    let f = setup();
    assert!(f.authority.set_enabled(true).is_ok());
    let nonce = open(&f.authority);
    let pending = f.authority.request_pairing(&input(&nonce)).unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(code(f.authority.request_pairing(&input(&nonce))), "web_remote_invitation_invalid");
    assert!(confirm(&f.authority, &pending).await.is_ok());
    f.clock.advance(PAIRING_MS);
    assert_eq!(code(f.authority.approve(&pending.request_id, &pending.code)), "web_remote_pairing_expired");
}

#[tokio::test]
async fn unverified_wrong_account_stale_or_mfa_insufficient_identities_fail_closed() {
    let mut cases: Vec<Option<super::authority::AccountIdentity>> = vec![None];
    let mut other = identity();
    other.user_id = "other".into();
    cases.push(Some(other));
    let mut stale = identity();
    stale.expires_at = 999_999;
    cases.push(Some(stale));
    let mut weak = identity();
    weak.aal = "aal1".into();
    cases.push(Some(weak));
    let mut unknown = identity();
    unknown.mfa_required = None;
    cases.push(Some(unknown));
    let mut empty = identity();
    empty.session_id = String::new();
    cases.push(Some(empty));
    for case in cases {
        let f = setup();
        f.verifier.set(move || Ok(case.clone()));
        assert!(f.authority.set_enabled(true).is_ok());
        let pending = f.authority.request_pairing(&input(&open(&f.authority))).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(code(confirm(&f.authority, &pending).await), "web_remote_account_required");
    }
}

#[tokio::test]
async fn revocation_is_checked_after_auth_await_before_any_upstream_call() {
    let f = setup();
    let pending = pair(&f).await;
    f.verifier.hold.store(true, Ordering::SeqCst);
    let calls = Arc::new(AtomicUsize::new(0));
    let counted = calls.clone();
    let authority = f.authority.clone();
    let request = read_input(&pending, "/mirror/runs");
    let task = tokio::spawn(async move {
        authority
            .execute(request, |_| async move {
                counted.fetch_add(1, Ordering::SeqCst);
                reply()
            })
            .await
            .map(|_| ())
    });
    f.verifier.entered.notified().await;
    f.authority.revoke(&pending.request_id);
    f.verifier.release.notify_one();
    let result = task.await.unwrap_or_else(|_| Err(Fail::web("join")));
    assert_eq!(code(result), "web_remote_not_approved");
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn in_flight_reads_are_aborted_and_never_publish_after_revoke() {
    let f = setup();
    let pending = pair(&f).await;
    let (signal_tx, signal_rx) = tokio::sync::oneshot::channel::<Signal>();
    let (complete_tx, complete_rx) = tokio::sync::oneshot::channel::<()>();
    let authority = f.authority.clone();
    let request = read_input(&pending, "/mirror/runs");
    let task = tokio::spawn(async move {
        authority
            .execute(request, |input| async move {
                let _ = signal_tx.send(input.signal.clone());
                let _ = complete_rx.await;
                Ok(Dispatched { status: 200, text: "sensitive reply".into(), completion: None })
            })
            .await
            .map(|d| d.text)
    });
    let signal = signal_rx.await.unwrap_or_default();
    f.authority.revoke(&pending.request_id);
    assert!(signal.is_aborted());
    let _ = complete_tx.send(());
    let result = task.await.unwrap_or_else(|_| Err(Fail::web("join")));
    assert_eq!(code(result), "web_remote_not_approved");
}

#[tokio::test]
async fn account_session_binding_is_revalidated_on_every_request() {
    let f = setup();
    let pending = pair(&f).await;
    f.verifier.set(|| {
        let mut replaced = identity();
        replaced.session_id = "replaced".into();
        Ok(Some(replaced))
    });
    assert_eq!(code(read(&f.authority, &pending).await), "web_remote_account_changed");
}

#[test]
fn pairing_spam_is_locked_out_globally_including_new_invitations() {
    let f = setup();
    assert!(f.authority.set_enabled(true).is_ok());
    for _ in 0..5 {
        assert_eq!(code(f.authority.request_pairing(&input("bad"))), "web_remote_invitation_invalid");
    }
    assert_eq!(code(f.authority.request_pairing(&input(&open(&f.authority)))), "web_remote_rate_limited");
}

#[tokio::test]
async fn requests_from_several_open_browsers_do_not_use_up_the_sign_in_limit() {
    let f = setup();
    assert!(f.authority.set_enabled(true).is_ok());
    let mut browsers = Vec::new();
    for key in ['1', '2', '3', '4', '5'] {
        let mut request = input(&open(&f.authority));
        request.browser_key_fingerprint = key.to_string().repeat(64);
        let pending = f.authority.request_pairing(&request).unwrap_or_else(|e| panic!("{e}"));
        assert!(confirm(&f.authority, &pending).await.is_ok());
        assert!(f.authority.approve(&pending.request_id, &pending.code).is_ok());
        browsers.push(pending);
    }
    for _ in 0..20 {
        for pending in &browsers {
            assert_eq!(read(&f.authority, pending).await.ok().as_deref(), Some("reply"));
        }
    }
    assert_eq!(f.authority.snapshot().browsers.len(), 5);
}

#[tokio::test]
async fn messages_are_bounded_and_cannot_exceed_phone_routes_or_approve_high_risk_actions() {
    let f = setup();
    let pending = pair(&f).await;
    for path in ["/companion/browser/dispatch", "/api/arbitrary", "//evil.invalid/runs", "/mirror/../mirror/runs"] {
        let result = f.authority.execute(read_input(&pending, path), |_| async { panic!("must refuse") }).await;
        assert_eq!(code(result), "web_remote_route_refused", "{path}");
    }
    let mut approval = read_input(&pending, "/companion/runs/run_123/approvals/allow_once");
    approval.method = "POST".into();
    approval.body = Some(json!({}));
    assert_eq!(code(f.authority.execute(approval, |_| async { panic!("must refuse") }).await), "web_remote_route_refused");
    for _ in 0..55 {
        let _ = read(&f.authority, &pending).await;
    }
    assert_eq!(code(read(&f.authority, &pending).await), "web_remote_rate_limited");
}

#[tokio::test]
async fn clock_regression_revokes_authority_rather_than_extending_lifetime() {
    let f = setup();
    let pending = pair(&f).await;
    f.clock.advance(-1);
    assert_eq!(code(read(&f.authority, &pending).await), "web_remote_clock_invalid");
}

#[tokio::test]
async fn public_snapshots_contain_no_credentials_fingerprints_or_account_identifiers() {
    let f = setup();
    pair(&f).await;
    let text = serde_json::to_string(&f.authority.snapshot()).unwrap_or_default();
    for secret in ["account-token", "account-session", "owner", &"a".repeat(64), &"b".repeat(64), "nonce"] {
        assert!(!text.contains(secret), "{secret}");
    }
    assert_eq!(f.authority.snapshot().browsers[0].browser, "Chrome");
}

#[test]
fn a_browser_cannot_select_native_permission_bypass_when_starting_a_new_run() {
    for permission in [json!({"contractId":"claude-code","value":"bypassPermissions"}), json!({"contractId":"codex","value":":danger-full-access"})] {
        let body = json!({"workspaceRoot":"C:/work/project","prompt":"review navigation","modelId":"model_a","nativePermission":permission});
        assert_eq!(code(route::resolve(&FakePolicy, "POST", "/companion/runs", Some(&body))), "web_remote_route_refused");
    }
}

#[tokio::test]
async fn relay_cancellation_during_account_verification_prevents_upstream_dispatch() {
    let f = setup();
    let pending = pair(&f).await;
    f.verifier.hold.store(true, Ordering::SeqCst);
    let controller = Signal::new();
    let mut request = read_input(&pending, "/mirror/runs");
    request.signal = Some(controller.clone());
    let calls = Arc::new(AtomicUsize::new(0));
    let counted = calls.clone();
    let authority = f.authority.clone();
    let task = tokio::spawn(async move {
        authority
            .execute(request, |_| async move {
                counted.fetch_add(1, Ordering::SeqCst);
                reply()
            })
            .await
            .map(|_| ())
    });
    f.verifier.entered.notified().await;
    controller.abort();
    f.verifier.release.notify_one();
    let refused = code(task.await.unwrap_or_else(|_| Err(Fail::web("join"))));
    assert!(refused == "web_remote_request_cancelled" || refused == "web_remote_account_required", "{refused}");
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn detached_upstream_continuation_stays_bound_to_revoke_after_the_202_reply() {
    let f = setup();
    let pending = pair(&f).await;
    let (complete_tx, complete_rx) = tokio::sync::oneshot::channel::<()>();
    let seen = Arc::new(std::sync::Mutex::new(None::<Signal>));
    let keep = seen.clone();
    let reply = f
        .authority
        .execute(read_input(&pending, "/mirror/runs"), |input| async move {
            if let Ok(mut slot) = keep.lock() {
                *slot = Some(input.signal.clone());
            }
            Ok(Dispatched {
                status: 202,
                text: "{}".into(),
                completion: Some(Box::pin(async move {
                    let _ = complete_rx.await;
                })),
            })
        })
        .await;
    assert_eq!(reply.map(|r| r.status).ok(), Some(202));
    f.authority.revoke(&pending.request_id);
    let signal = seen.lock().ok().and_then(|s| s.clone());
    assert!(signal.is_some_and(|s| s.is_aborted()));
    let _ = complete_tx.send(());
}
