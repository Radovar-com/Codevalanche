//! FN-7 account authority: issuance, verification by the ingress verifier,
//! durable revocation, offline admission and the auth routes, against a
//! synthetic loopback identity provider. No real account or profile.
use super::{
    admission, broker::{GovernedTransport, NativeBroker}, routes, store::account_tenant_id, AccountAuthority,
};
use crate::proxy::{
    cookies::{self, SessionAuthority as JarAuthority, SessionCookieJar},
    http_ingress::{
        extensions::{ExtensionHandler, ExtensionRequest, PreSessionRequest},
        session::{self, Admission, SessionConfig, SessionSource},
    },
};
use codevalanche_desktop_host_domain::auth::resolve_public_configuration;
use http::{HeaderMap, HeaderValue, Method, Uri};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Read, Write},
    net::TcpListener,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
};

const SECRET: &str = "fn7-auth-isolated-session-secret-0123456789";
const LAUNCH: &str = "launch-token-0123456789abcdef0123456789abcdef";
const ADMISSION: &str = "admission-secret-0123456789abcdef0123456789";

include!("native_account_1126_tests.rs");
#[path = "production_backend_1126_tests.rs"]
mod production_backend_1126;

mod private_refresh_profiles {
use super::*;
use crate::commands::authorities::{
    account_auth::{AccountAuthAuthorityImpl, AccountAuthBackend, AccountAuthConfig},
    account_auth_backend::{
        self as backend, native_client::NativeOidcBrokerClient, BrokerConfiguration,
        CredentialVault, OidcBrokerClient, PendingSignOut, ProductionAccountAuthBackend, StoredCredential,
    },
};
use crate::fn7_auth::custody::{AccountService, ServiceConfig, ServiceRequest, ServiceResponse, SupabaseCustody};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use std::sync::{Condvar, Mutex};
use codevalanche_desktop_host_domain::auth::{OidcHttpRequest, OidcHttpResponse, OidcFailure, OidcTransport};
use std::time::{Duration, Instant};

fn reference(second: bool) -> String { format!("acct_{}", if second { "B" } else { "A" }.repeat(43)) }

#[derive(Default)]
struct Vault {
    accounts: Mutex<HashMap<String, StoredCredential>>,
    active: Mutex<Option<String>>,
    pending: Mutex<Option<PendingSignOut>>,
}
impl CredentialVault for Vault {
    fn list(&self) -> Result<Value, String> {
        Ok(json!({"ok": true, "activeAccountRef": self.active.lock().unwrap().clone(), "accounts": self.accounts.lock().unwrap().keys().map(|key| json!({"accountRef": key})).collect::<Vec<_>>() }))
    }
    fn save(&self, payload: &Value) -> Result<(), String> {
        let snapshot = payload["identitySnapshot"].clone();
        let account_ref = reference(snapshot["sub"] == "fixture-b");
        self.accounts.lock().unwrap().insert(account_ref.clone(), StoredCredential {
            account_ref: account_ref.clone(), refresh_token: payload["refreshToken"].as_str().unwrap().into(),
            id_token: payload["idToken"].as_str().filter(|value| !value.is_empty()).map(str::to_owned),
            identity_snapshot: snapshot, last_online_auth_at: payload["lastOnlineAuthAt"].as_str().map(str::to_owned),
        });
        *self.active.lock().unwrap() = Some(account_ref);
        Ok(())
    }
    fn load(&self) -> Result<StoredCredential, String> {
        let active = self.active.lock().unwrap().clone().ok_or(backend::VAULT_NOTHING_STORED)?;
        self.accounts.lock().unwrap().get(&active).cloned().ok_or(backend::VAULT_NOTHING_STORED.into())
    }
    fn clear(&self) -> Result<(), String> {
        if let Some(active) = self.active.lock().unwrap().take() { self.accounts.lock().unwrap().remove(&active); }
        Ok(())
    }
    fn select(&self, account_ref: &str) -> Result<(), String> {
        if !self.accounts.lock().unwrap().contains_key(account_ref) { return Err("account_not_found".into()); }
        *self.active.lock().unwrap() = Some(account_ref.into()); Ok(())
    }
    fn load_sign_out_pending(&self) -> Result<Option<PendingSignOut>, String> { Ok(self.pending.lock().unwrap().clone()) }
    fn save_sign_out_pending(&self, value: &PendingSignOut) -> Result<(), String> { *self.pending.lock().unwrap() = Some(value.clone()); Ok(()) }
    fn clear_sign_out_pending(&self) -> Result<(), String> { *self.pending.lock().unwrap() = None; Ok(()) }
}
struct NoCallback;
impl backend::CallbackFactory for NoCallback {
    fn bind(&self, _: Option<u16>) -> Result<Box<dyn backend::CallbackSession>, String> {
        panic!("no callback is allowed in a restore")
    }
}

struct ScriptedProvider(Arc<Mutex<Option<Value>>>);
impl OidcTransport for ScriptedProvider {
    fn send(&self, request: OidcHttpRequest<'_>) -> Result<OidcHttpResponse, OidcFailure> {
        let reply = if request.method == "GET" {
            json!({
                "issuer": "https://accounts.example.test/realm",
                "authorization_endpoint": "https://accounts.example.test/authorize",
                "token_endpoint": "https://accounts.example.test/token",
                "jwks_uri": "https://accounts.example.test/jwks"
            })
        } else {
            assert_eq!(request.method, "POST");
            self.0.lock().unwrap().take().expect("unexpected renewal")
        };
        Ok(OidcHttpResponse { status: 200, body: serde_json::to_vec(&reply).unwrap() })
    }
}
#[derive(Default)]
struct Gate {
    state: Mutex<(bool, bool)>,
    wake: Condvar,
}
impl Gate {
    fn block(&self) {
        let mut state = self.state.lock().unwrap(); state.0 = true; self.wake.notify_all();
        while !state.1 { state = self.wake.wait(state).unwrap(); }
    }
    fn wait_entered(&self) {
        let (state, timed) = self.wake.wait_timeout_while(self.state.lock().unwrap(), Duration::from_secs(5), |state| !state.0).unwrap();
        assert!(state.0 && !timed.timed_out(), "native account admission never reached its controlled remote boundary");
    }
    fn release(&self) { self.state.lock().unwrap().1 = true; self.wake.notify_all(); }
}
#[derive(Default)]
struct TrustedService {
    gate: Mutex<Option<Arc<Gate>>>,
    display_name: Mutex<Option<&'static str>>,
    revocations: AtomicUsize,
}
impl AccountService for TrustedService {
    fn send(&self, request: &ServiceRequest<'_>) -> Result<ServiceResponse, ()> {
        assert_eq!(request.apikey, "sb_publishable_fixture");
        if request.method == "POST" {
            assert_eq!(request.url, "https://accounts.invalid/auth/v1/logout?scope=local");
            self.revocations.fetch_add(1, Ordering::SeqCst);
            return Ok(ServiceResponse { status: 200, content_type: None, retry_after: None, body: vec![] });
        }
        assert_eq!((request.method, request.url), ("GET", "https://accounts.invalid/functions/v1/codevalanche-account"));
        let gate = self.gate.lock().unwrap().take();
        if let Some(gate) = gate { gate.block(); }
        let subject = match request.bearer { "fixture-access-a" => "fixture-a", "fixture-access-b" => "fixture-b", _ => panic!("unrecognized fixture credential") };
        let mut body = json!({"sub": subject, "session_id": format!("session-{subject}"), "email": "fixture@example.invalid", "email_verified": true});
        if let Some(name) = *self.display_name.lock().unwrap() { body["display_name"] = json!(name); }
        Ok(ServiceResponse { status: 200, content_type: None, retry_after: None, body: body.to_string().into_bytes() })
    }
}
struct Fixture {
    profile: Profile,
    service: Arc<TrustedService>,
    next: Arc<Mutex<Option<Value>>>,
    authority: Arc<AccountAuthority>,
    custody: Arc<SupabaseCustody>,
    client: Arc<NativeOidcBrokerClient>,
    jar: Arc<SessionCookieJar>,
    vault: Arc<Vault>,
    configuration: BrokerConfiguration,
}
impl Fixture {
    fn new() -> Self {
        let profile = Profile::new();
        let next = Arc::new(Mutex::new(None));
        let mut values = profile.values();
        for (key, value) in [("NODE_ENV", "test"), ("CODEVALANCHE_ACCOUNTS_ENABLED", "1"), ("CODEVALANCHE_ACCOUNTS_BACKEND", "supabase"), ("CODEVALANCHE_OIDC_CLIENT_ID", "desktop"), ("CODEVALANCHE_OIDC_SCOPES", "openid profile email offline_access"), ("CODEVALANCHE_SUPABASE_URL", "https://accounts.invalid/"), ("CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_fixture")] { values.insert(key.into(), value.into()); }
        values.insert("CODEVALANCHE_OIDC_ISSUER_URL".into(), "https://accounts.example.test/realm".into());
        let service = Arc::new(TrustedService::default());
        let custody = SupabaseCustody::new(ServiceConfig::from_values(&values), service.clone(), crate::fn7_auth::custody::system_clock(), Arc::new(|job| job()));
        let broker = NativeBroker::with_custody(resolve_public_configuration(&values, None, false), Box::new(ScriptedProvider(next.clone())), true, Some(custody.clone()));
        let refs = values.iter().map(|(k,v)| (k.as_str(),v.as_str())).collect();
        let authority = Arc::new(AccountAuthority::from_values(&refs, Arc::new(|| true)).unwrap().with_broker(broker).with_custody(Some(custody.clone())));
        let jar = Arc::new(SessionCookieJar::new(JarAuthority::Accounts));
        let (configuration, client) = NativeOidcBrokerClient::connect(authority.clone(), String::new(), LAUNCH.into(), ADMISSION.into(), jar.clone()).unwrap();
        let vault = Arc::new(Vault::default());
        Self { profile, service, next, authority, custody, client, jar, configuration, vault }
    }
    fn backend(&self) -> Arc<ProductionAccountAuthBackend> {
        Arc::new(ProductionAccountAuthBackend::new(self.configuration.clone(), self.client.clone(),
            self.vault.clone(), Arc::new(NoCallback), Arc::new(|_| panic!("no browser"))))
    }
    fn refresh_as(&self, second: bool) {
        let mut reply = self.next.lock().unwrap();
        assert!(reply.is_none());
        *reply = Some(json!({
            "access_token": if second { "fixture-access-b" } else { "fixture-access-a" },
            "refresh_token": if second { "fixture-rotated-b" } else { "fixture-rotated-a" },
            "expires_in": 300
        }));
    }
    fn seed(&self) {
        let claims = json!({"sub":"fixture-a","nonce":"sample","name":"Ada"});
        let token = format!("fixture.{}.sample", URL_SAFE_NO_PAD.encode(claims.to_string()));
        self.custody.remember_tokens(Some(&token), Some("fixture-access-a"), &json!(300));
        let admission = self.client.admit_interactive(&token, "sample").unwrap();
        self.client.establish_session(&admission.grant_code).unwrap();
        assert_eq!(self.current_user().as_deref(), Some("fixture-a"));
        let mut snapshot = admission.user;
        snapshot["sub"] = json!("fixture-a");
        self.vault.save(&json!({
            "identitySnapshot":snapshot, "lastOnlineAuthAt":snapshot["offlineSealedAt"],
            "idToken":token, "refreshToken":"fixture-refresh-a"
        })).unwrap();
    }
    fn current_user(&self) -> Option<String> { let cookie = self.jar.current(cookies::now_ms())?; self.authority.store.verify(&cookie, now())?.claims["userId"].as_str().map(str::to_owned) }
}
fn restore_for_periodic_refresh(fixture: &Fixture) -> (
    Arc<ProductionAccountAuthBackend>, AccountAuthAuthorityImpl, std::sync::mpsc::Receiver<Value>,
) {
    fixture.seed();
    fixture.client.destroy_session().unwrap();
    fixture.refresh_as(false);
    let backend = fixture.backend();
    let (send, receive) = std::sync::mpsc::channel();
    let mut config = AccountAuthConfig::with_backend(
        backend.clone(), Arc::new(move |frame| { let _ = send.send(frame); }),
    );
    config.binding.user_data_path = fixture.profile.user_data().display().to_string();
    let authority = AccountAuthAuthorityImpl::new(config);
    authority.restore_at_boot();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let frame = receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).unwrap();
        if frame["phase"] == "success" && frame["offline"].is_null() { break; }
    }
    (backend, authority, receive)
}

#[test]
fn a_late_periodic_refusal_cannot_replace_the_guest_choice() {
    let fixture = Fixture::new();
    let (backend, authority, _receive) = restore_for_periodic_refresh(&fixture);
    fixture.refresh_as(true);
    let gate = Arc::new(Gate::default());
    *fixture.service.gate.lock().unwrap() = Some(gate.clone());
    let worker = std::thread::spawn(move || backend.poll_synthetic_renewal(Some(u64::MAX)));
    gate.wait_entered();
    let guest = authority.invoke("accountAuth.skip", &Value::Null);
    gate.release();
    assert!(worker.join().unwrap());
    assert_eq!(guest["ok"], true);
    let state = authority.invoke("accountAuth.getState", &Value::Null)["state"].clone();
    assert_eq!(state["mode"], "skip");
    assert_ne!(state["phase"], "error");
    assert!(fixture.vault.load().is_ok());
}

#[test]
fn lost_confirmation_renews_early_and_only_a_final_refusal_ends_the_identity() {
    let fixture = Fixture::new();
    let (backend, authority, receive) = restore_for_periodic_refresh(&fixture);
    let forget = || {
        let cookie = fixture.jar.current(cookies::now_ms()).unwrap();
        let verified = fixture.authority.store.verify(&cookie, now()).unwrap();
        fixture.custody.forget(verified.claims["sourceVersion"].as_str().unwrap());
    };
    assert!(!backend.poll_synthetic_renewal(None));
    forget();
    fixture.refresh_as(false);
    assert!(backend.poll_synthetic_renewal(None));
    assert!(!backend.poll_synthetic_renewal(None));
    assert_eq!(fixture.current_user().as_deref(), Some("fixture-a"));
    fixture.refresh_as(true);
    forget();
    assert!(backend.poll_synthetic_renewal(None));
    let state = authority.invoke("accountAuth.getState", &Value::Null)["state"].clone();
    assert_eq!(state["phase"], "error");
    assert_eq!(state["mode"], "restore");
    assert_eq!(state["errorCode"], "subject_mismatch");
    assert!(state["user"].is_null());
    assert!(fixture.vault.load().is_err());
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let frame = receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).unwrap();
        if frame["phase"] == "error" {
            assert_eq!(frame, state);
            break;
        }
    }
}

#[test]
fn reference_refresh_preserves_only_the_verified_display_profile() {
    for (changed, fresh) in [(false, None), (true, None), (false, Some("Alex"))] {
        let fixture = Fixture::new();
        let claims = json!({"sub":"fixture-a", "nonce":"sample", "name":"Ada",
            "picture":"https://example.test/avatar.png"});
        let token = format!("fixture.{}.sample", URL_SAFE_NO_PAD.encode(claims.to_string()));
        fixture.custody.remember_tokens(Some(&token), Some("fixture-access-a"), &json!(300));
        let mut snapshot = fixture.client.admit_interactive(&token, "sample").unwrap().user;
        snapshot["sub"] = json!("fixture-a");
        let checkpoint = snapshot["offlineSealedAt"].clone();
        if changed { snapshot["displayName"] = json!("Changed"); }
        fixture.vault.save(&json!({
            "identitySnapshot":snapshot, "lastOnlineAuthAt":checkpoint,
            "idToken":token, "refreshToken":"fixture-refresh-a"
        })).unwrap();
        *fixture.service.display_name.lock().unwrap() = fresh;
        fixture.refresh_as(false);
        let user = fixture.backend().restore_session().unwrap().unwrap();
        let cookie = fixture.jar.current(cookies::now_ms()).unwrap();
        let verified = fixture.authority.store.verify(&cookie, now()).unwrap();
        let saved = fixture.vault.load().unwrap();
        let avatar = if changed { Value::Null } else { json!("https://example.test/avatar.png") };
        assert_eq!(user["avatarUrl"], avatar);
        assert_eq!(verified.claims["avatarUrl"], avatar);
        assert_eq!(saved.identity_snapshot["avatarUrl"], avatar);
        if changed {
            assert_ne!(user["displayName"], "Changed");
        } else {
            let expected = fresh.unwrap_or("Ada");
            assert_eq!(user["displayName"], expected);
            assert_eq!(verified.claims["displayName"], expected);
            assert_eq!(saved.identity_snapshot["displayName"], expected);
        }
        let offline = fixture.client.admit_offline(
            &saved.identity_snapshot, saved.last_online_auth_at.as_deref().unwrap(),
        ).unwrap();
        assert_eq!(offline.user["avatarUrl"], avatar);
    }
}
}

struct Profile {
    root: tempfile::TempDir,
    kernel: std::path::PathBuf,
}
impl Profile {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let kernel = root.path().join("kernel-host");
        codevalanche_fs_journal::atomic::write_scratch_file(&kernel, b"").unwrap();
        std::fs::create_dir_all(root.path().join("user-data")).unwrap();
        Self { root, kernel }
    }
    fn user_data(&self) -> std::path::PathBuf {
        self.root.path().join("user-data")
    }
    /// The sidecar environment of a packaged desktop launch with accounts on.
    fn values(&self) -> HashMap<String, String> {
        HashMap::from([
            ("CODEVALANCHE_IDENTITY_ADAPTER".into(), "desktop-cookie".into()),
            ("NODE_ENV".into(), "production".into()),
            ("CODEVALANCHE_SESSION_SECRET".into(), SECRET.into()),
            ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".into(), self.kernel.display().to_string()),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), self.user_data().display().to_string()),
            ("CODEVALANCHE_ACCOUNTS_MODE".into(), "oidc".into()),
            ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN".into(), LAUNCH.into()),
            ("CODEVALANCHE_DESKTOP_ADMISSION_SECRET".into(), ADMISSION.into()),
            ("PORT".into(), "3999".into()),
        ])
    }
    fn authority_with(&self, values: &HashMap<String, String>, node_running: Arc<AtomicBool>) -> Arc<AccountAuthority> {
        let refs: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        Arc::new(
            AccountAuthority::from_values(&refs, Arc::new(move || node_running.load(Ordering::SeqCst))).unwrap(),
        )
    }
    fn authority(&self) -> Arc<AccountAuthority> {
        self.authority_with(&self.values(), Arc::new(AtomicBool::new(false)))
    }
    fn verifier(&self) -> SessionConfig {
        let values = self.values();
        let refs: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        SessionConfig::from_values(&refs)
    }
}

fn now() -> i64 {
    cookies::now_ms() as i64
}

fn sealed_snapshot(authority: &AccountAuthority, sub: &str, sealed_at: &str) -> Value {
    let user_id = sub;
    let tenant = account_tenant_id(sub);
    let roles = vec!["owner".to_owned()];
    let seal = authority.store.offline_seal(
        sub, user_id, &tenant, "https://accounts.example.test", &roles,
        Some("Ada"), Some("ada@example.test"), None, sealed_at,
    );
    json!({
        "sub": sub, "userId": user_id, "tenantId": tenant, "issuer": "https://accounts.example.test",
        "roles": roles, "displayName": "Ada", "email": "ada@example.test", "avatarUrl": null,
        "offlineSeal": seal, "offlineSealedAt": sealed_at, "lastOnlineAuthAt": sealed_at,
    })
}

fn cookie_value(set_cookie: &str) -> String {
    let parsed = cookies::parse_set_cookie_session(set_cookie).unwrap();
    parsed.value
}

#[test]
fn an_offline_admission_issues_a_session_the_ingress_verifier_admits() {
    let profile = Profile::new();
    let authority = profile.authority();
    let sealed_at = super::store::iso_ms(now() - 60_000).unwrap();
    let request = json!({"mode": "offline", "snapshot": sealed_snapshot(&authority, "user-7", &sealed_at)});
    let (status, body) = admission::admit_offline(&authority, &request, now());
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["user"]["created"], false);
    assert_eq!(body["user"]["roles"], json!(["owner"]));
    let grant = body["grantCode"].as_str().unwrap();
    assert_eq!(grant.len(), 43);
    let issued = admission::redeem_grant(&authority, grant, now()).ok().unwrap();
    assert_eq!(issued.body["session"]["source"], "codevalanche-account-offline");
    assert!(issued.set_cookie.starts_with("codevalanche_session="));
    assert!(issued.set_cookie.contains("; Path=/; Expires="));
    assert!(issued.set_cookie.contains("; Max-Age="));
    assert!(issued.set_cookie.ends_with("; HttpOnly; SameSite=lax"));
    assert!(!issued.set_cookie.contains("Secure"), "the desktop cookie identity is not Secure");
    let token = cookie_value(&issued.set_cookie);
    match session::admit(&profile.verifier(), &token, cookies::now_ms()) {
        Admission::Admit(admitted) => {
            assert_eq!(admitted.source, SessionSource::CodevalancheAccountOffline);
            assert_eq!(admitted.user_id, "user-7");
            assert_eq!(admitted.tenant_id, account_tenant_id("user-7"));
        }
        other => panic!("the ingress verifier refused a native session: {other:?}"),
    }
    // A grant is redeemed once; the second redemption is not this authority's.
    assert!(matches!(admission::redeem_grant(&authority, grant, now()), Err(Err(admission::GRANT_NOT_HELD))));
}

#[test]
fn offline_admission_refuses_tampering_expiry_and_a_future_checkpoint() {
    let profile = Profile::new();
    let authority = profile.authority();
    let sealed_at = super::store::iso_ms(now() - 60_000).unwrap();
    let admit = |snapshot: Value, extra: Value| {
        let mut request = json!({"mode": "offline", "snapshot": snapshot});
        if let Value::Object(more) = extra {
            request.as_object_mut().unwrap().extend(more);
        }
        admission::admit_offline(&authority, &request, now())
    };
    let base = sealed_snapshot(&authority, "user-7", &sealed_at);
    let mut tampered = base.clone();
    tampered["roles"] = json!(["owner", "tenant_admin"]);
    assert_eq!(admit(tampered, json!({})), (403, json!({"ok": false, "reason": "offline_snapshot_unsealed"})));
    let mut unsealed = base.clone();
    unsealed.as_object_mut().unwrap().remove("offlineSeal");
    assert_eq!(admit(unsealed, json!({})).1["reason"], "offline_snapshot_unsealed");
    let mut missing = base.clone();
    missing["issuer"] = json!("  ");
    assert_eq!(admit(missing, json!({})), (400, json!({"ok": false, "reason": "offline_snapshot_invalid"})));
    let future = super::store::iso_ms(now() + 10 * 60_000).unwrap();
    assert_eq!(admit(sealed_snapshot(&authority, "user-7", &future), json!({})).1["reason"], "offline_checkpoint_invalid");
    let old = super::store::iso_ms(now() - 31 * 24 * 3600 * 1000).unwrap();
    assert_eq!(admit(sealed_snapshot(&authority, "user-7", &old), json!({})).1["reason"], "offline_grace_expired");
    // The shell may only shorten the window policy grants.
    let shorter = super::store::iso_ms(now() + 3_600_000).unwrap();
    let (status, body) = admit(base.clone(), json!({"offlineGraceUntil": shorter}));
    assert_eq!((status, body["offlineGraceUntil"].as_str()), (200, Some(shorter.as_str())));
    let past = super::store::iso_ms(now() - 1_000).unwrap();
    assert_eq!(admit(base, json!({"offlineGraceUntil": past})).1["reason"], "offline_grace_expired");
    // Accounts not in OIDC mode: the route does not exist.
    let mut values = profile.values();
    values.remove("CODEVALANCHE_ACCOUNTS_MODE");
    let disabled = profile.authority_with(&values, Arc::new(AtomicBool::new(false)));
    assert_eq!(admission::admit_offline(&disabled, &json!({"mode":"offline"}), now()).0, 404);
}

#[test]
fn sign_out_writes_the_record_the_ingress_verifier_reads_and_keeps_other_writers() {
    let profile = Profile::new();
    let authority = profile.authority();
    let auth_dir = profile.user_data().join("auth");
    std::fs::create_dir_all(&auth_dir).unwrap();
    let mirror = auth_dir.join("codevalanche-session-revocations.json");
    // An entry another writer (Node) committed survives this one's write.
    let far = now() + 86_400_000;
    std::fs::write(&mirror, json!({"version": 2, "revocations": {"other:jti": far}, "integrityResetAtMs": null}).to_string()).unwrap();
    let claims = json!({"tenantId": "local-dev", "userId": "local-user", "email": null, "displayName": "Local Codevalanche", "avatarUrl": null, "groups": [], "provider": "codevalanche-desktop", "expiresAt": super::store::iso_ms(now() + 3_600_000).unwrap(), "source": "local-dev", "sourceVersion": null});
    let token = authority.store.sign(&claims, now()).unwrap();
    let verifier = profile.verifier();
    let Admission::Admit(admitted) = session::admit(&verifier, &token, cookies::now_ms()) else { panic!("fresh token") };
    assert!(authority.store.revoke_jti(&admitted.user_id, &admitted.jti, admitted.expires_at_ms, now()));
    assert_eq!(session::admit(&verifier, &token, cookies::now_ms()), Admission::Relay("revocation_listed"));
    let written: Value = serde_json::from_slice(&std::fs::read(&mirror).unwrap()).unwrap();
    assert_eq!(written["version"], 2);
    assert_eq!(written["revocations"]["other:jti"], json!(far));
    assert!(written["revocations"].get(format!("local-user:{}", admitted.jti)).is_some());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&mirror).unwrap().permissions().mode() & 0o777, 0o600);
    }
    // A mirror that no longer parses keeps every older token out: issuance
    // repairs it behind a watermark, as Node's integrity repair does.
    let older = authority.store.sign(&claims, now()).unwrap();
    std::fs::write(&mirror, b"{not json").unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    let newer = authority.store.sign(&claims, now()).unwrap();
    assert_eq!(session::admit(&verifier, &older, cookies::now_ms()), Admission::Relay("revocation_watermark_covers"));
    assert!(matches!(session::admit(&verifier, &newer, cookies::now_ms()), Admission::Admit(_)));
}

fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
    let mut map = HeaderMap::new();
    for (name, value) in pairs {
        map.append(*name, HeaderValue::from_str(value).unwrap());
    }
    map
}

fn pre_session(
    entry: &routes::Entry,
    method: Method,
    path: &str,
    headers: &HeaderMap,
    body: &[u8],
) -> Result<crate::proxy::http_ingress::extensions::ExtensionResponse, &'static str> {
    entry.serve_pre_session(&PreSessionRequest {
        method: &method,
        uri: &path.parse::<Uri>().unwrap(),
        headers,
        action: "auth.entry.write",
        body,
    })
}

fn body_json(response: &crate::proxy::http_ingress::extensions::ExtensionResponse) -> Value {
    serde_json::from_slice(&response.body).unwrap()
}

fn header_of<'a>(response: &'a crate::proxy::http_ingress::extensions::ExtensionResponse, name: &str) -> Option<&'a str> {
    response.headers.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
}

#[test]
fn the_admission_routes_answer_the_offline_arm_and_relay_what_node_owns() {
    let profile = Profile::new();
    let node = Arc::new(AtomicBool::new(false));
    let authority = profile.authority_with(&profile.values(), node.clone());
    let entry = routes::Entry(authority.clone());
    let private = headers(&[("x-codevalanche-desktop-launch-token", LAUNCH), ("x-codevalanche-desktop-admission", ADMISSION)]);
    let sealed_at = super::store::iso_ms(now() - 60_000).unwrap();
    let offline = json!({"mode": "offline", "snapshot": sealed_snapshot(&authority, "user-9", &sealed_at)}).to_string();

    let rejected = pre_session(&entry, Method::POST, routes::OIDC_ADMIT, &headers(&[("x-codevalanche-desktop-launch-token", LAUNCH)]), offline.as_bytes()).unwrap();
    assert_eq!((rejected.status, body_json(&rejected)), (403, json!({"ok": false, "reason": "admission_rejected"})));
    let invalid = pre_session(&entry, Method::POST, routes::OIDC_ADMIT, &private, b"{").unwrap();
    assert_eq!(body_json(&invalid)["reason"], "admission_request_invalid");
    let online = json!({"mode": "online", "flow": "interactive", "idToken": "x", "expectedNonce": "n"}).to_string();
    assert_eq!(pre_session(&entry, Method::POST, routes::OIDC_ADMIT, &private, online.as_bytes()).err(), Some("fn7_auth_online_node"));
    node.store(true, Ordering::SeqCst);
    assert_eq!(pre_session(&entry, Method::POST, routes::OIDC_ADMIT, &private, offline.as_bytes()).err(), Some("fn7_auth_node_runs"));
    node.store(false, Ordering::SeqCst);
    let admitted = pre_session(&entry, Method::POST, routes::OIDC_ADMIT, &private, offline.as_bytes()).unwrap();
    assert_eq!(admitted.status, 200);
    assert_eq!(header_of(&admitted, "cache-control"), Some("no-store, max-age=0"));
    let grant = body_json(&admitted)["grantCode"].as_str().unwrap().to_owned();

    let missing = pre_session(&entry, Method::POST, routes::OIDC_SESSION, &private, b"{}").unwrap();
    assert_eq!((missing.status, body_json(&missing)["reason"].as_str()), (400, Some("grant_missing")));
    let long = json!({"grantCode": "g".repeat(513)}).to_string();
    assert_eq!(body_json(&pre_session(&entry, Method::POST, routes::OIDC_SESSION, &private, long.as_bytes()).unwrap())["reason"], "grant_invalid");
    let foreign = json!({"grantCode": "held-by-node"}).to_string();
    assert_eq!(pre_session(&entry, Method::POST, routes::OIDC_SESSION, &private, foreign.as_bytes()).err(), Some(admission::GRANT_NOT_HELD));
    let redeem = json!({"grantCode": grant}).to_string();
    let issued = pre_session(&entry, Method::POST, routes::OIDC_SESSION, &private, redeem.as_bytes()).unwrap();
    assert_eq!(issued.status, 200);
    assert_eq!(body_json(&issued)["session"]["userId"], "user-9");
    let cookie = header_of(&issued, "set-cookie").unwrap();
    // The proxy takes exactly this header into the jar.
    let jar = SessionCookieJar::new(JarAuthority::Accounts);
    assert!(jar.adopt_set_cookie(cookie, cookies::now_ms()));
    assert!(matches!(session::admit(&profile.verifier(), &jar.current(cookies::now_ms()).unwrap(), cookies::now_ms()), Admission::Admit(_)));
}

#[test]
fn dev_signin_is_fenced_off_in_a_packaged_launch_and_mints_a_real_session_in_development() {
    let profile = Profile::new();
    let packaged = routes::Entry(profile.authority());
    let loopback = headers(&[("host", "127.0.0.1:3999")]);
    let closed = pre_session(&packaged, Method::GET, routes::DEV_SIGNIN, &loopback, b"").unwrap();
    assert_eq!((closed.status, closed.body.len(), closed.headers.len()), (404, 0, 0));
    let capabilities = pre_session(&packaged, Method::GET, routes::WEB_CAPABILITIES, &loopback, b"").unwrap();
    assert_eq!((capabilities.status, body_json(&capabilities)), (503, json!({"enabledBrokers": [], "signup": false, "localFallback": false})));

    let mut values = profile.values();
    values.extend([
        ("NODE_ENV".to_owned(), "test".to_owned()),
        ("CODEVALANCHE_DEV_SIGNIN".to_owned(), "1".to_owned()),
        ("CODEVALANCHE_ALLOW_LOCAL_DEV".to_owned(), "1".to_owned()),
    ]);
    let development = routes::Entry(profile.authority_with(&values, Arc::new(AtomicBool::new(false))));
    let redirect = pre_session(&development, Method::GET, &format!("{}?next=/account", routes::DEV_SIGNIN), &loopback, b"").unwrap();
    assert_eq!(redirect.status, 307);
    assert_eq!(header_of(&redirect, "location"), Some("http://127.0.0.1:3999/account"));
    assert_eq!(header_of(&redirect, "cache-control"), Some("no-store, max-age=0"));
    let cookie = header_of(&redirect, "set-cookie").unwrap();
    assert!(cookie.contains("; Max-Age=28800; HttpOnly; SameSite=lax"), "{cookie}");
    let token = cookie_value(cookie);
    let verified = development.0.store.verify(&token, now()).unwrap();
    assert_eq!(verified.claims["sourceVersion"], "dev-signin-route");
    assert_eq!(verified.claims["provider"], "local-dev");
    let escape = pre_session(&development, Method::GET, &format!("{}?next=//attacker.test", routes::DEV_SIGNIN), &loopback, b"").unwrap();
    assert_eq!(header_of(&escape, "location"), Some("http://127.0.0.1:3999/studio"));
    let json_ack = pre_session(&development, Method::GET, routes::DEV_SIGNIN, &headers(&[("host", "127.0.0.1:3999"), ("accept", "application/json")]), b"").unwrap();
    assert_eq!((json_ack.status, body_json(&json_ack)), (200, json!({"ok": true})));
    let lan = pre_session(&development, Method::GET, routes::DEV_SIGNIN, &headers(&[("host", "192.168.1.4:3999")]), b"").unwrap();
    assert_eq!(lan.status, 404);
    let fallback = pre_session(&development, Method::GET, routes::WEB_CAPABILITIES, &loopback, b"").unwrap();
    assert_eq!(body_json(&fallback)["localFallback"], true);
}

fn admitted_request<'a>(
    method: &'a Method,
    uri: &'a Uri,
    headers: &'a HeaderMap,
    session: &'a session::AdmittedSession,
) -> ExtensionRequest<'a> {
    ExtensionRequest { method, uri, headers, action: "auth.logout", session, body: b"" }
}

#[test]
fn sign_out_answers_with_the_deletion_and_a_durable_revocation_unless_node_holds_runs() {
    let profile = Profile::new();
    let node = Arc::new(AtomicBool::new(false));
    let authority = profile.authority_with(&profile.values(), node.clone());
    let claims = json!({"tenantId": account_tenant_id("user-3"), "userId": "user-3", "email": null, "displayName": null, "avatarUrl": null, "groups": ["owner"], "provider": "https://accounts.example.test", "expiresAt": super::store::iso_ms(now() + 3_600_000).unwrap(), "source": "codevalanche-account-offline", "sourceVersion": null});
    let token = authority.store.sign(&claims, now()).unwrap();
    let Admission::Admit(admitted) = session::admit(&profile.verifier(), &token, cookies::now_ms()) else { panic!() };
    let sign_out = routes::SignOut(authority.clone());
    assert!(sign_out.revokes_session(&Method::POST, "auth.logout"));
    let uri: Uri = routes::LOGOUT.parse().unwrap();
    let cross = headers(&[("host", "127.0.0.1:3999"), ("sec-fetch-site", "cross-site")]);
    let refused = sign_out.serve(&admitted_request(&Method::POST, &uri, &cross, &admitted)).unwrap();
    assert_eq!(refused.status, 403);
    assert_eq!(body_json(&refused)["reasons"], json!(["sec-fetch-site rejected by logout CSRF guard"]));
    let foreign = headers(&[("host", "127.0.0.1:3999"), ("origin", "http://evil.test")]);
    assert_eq!(body_json(&sign_out.serve(&admitted_request(&Method::POST, &uri, &foreign, &admitted)).unwrap())["reasons"], json!(["origin rejected by logout CSRF guard"]));
    let same = headers(&[("host", "127.0.0.1:3999"), ("origin", "http://127.0.0.1:3999"), ("sec-fetch-site", "same-origin")]);
    node.store(true, Ordering::SeqCst);
    assert_eq!(sign_out.serve(&admitted_request(&Method::POST, &uri, &same, &admitted)).err(), Some("fn7_auth_node_runs"));
    node.store(false, Ordering::SeqCst);
    let answer = sign_out.serve(&admitted_request(&Method::POST, &uri, &same, &admitted)).unwrap();
    assert_eq!((answer.status, body_json(&answer)), (200, json!({"ok": true, "revoked": true})));
    assert_eq!(header_of(&answer, "set-cookie"), Some("codevalanche_session=; Path=/; Max-Age=0; HttpOnly; SameSite=lax"));
    assert_eq!(session::admit(&profile.verifier(), &token, cookies::now_ms()), Admission::Relay("revocation_listed"));
    let jar = SessionCookieJar::new(JarAuthority::Accounts);
    jar.adopt(token, None);
    assert!(jar.adopt_set_cookie(header_of(&answer, "set-cookie").unwrap(), cookies::now_ms()));
    assert!(jar.current(cookies::now_ms()).is_none());
}

#[test]
fn an_online_account_admitted_natively_still_signs_out_on_node() {
    use crate::proxy::http_ingress::live_state::{LiveKey, LiveStateRegister};
    let profile = Profile::new();
    let authority = profile.authority();
    let reference = "3f0c2b6e-8d1a-4e7b-9c5d-2a6f1e8b7c40";
    let claims = json!({"tenantId": account_tenant_id("user-4"), "userId": "user-4", "email": "user-4@example.test", "displayName": null, "avatarUrl": null, "groups": [], "provider": "https://accounts.example.test", "expiresAt": super::store::iso_ms(now() + 3_600_000).unwrap(), "source": "supabase-account", "sourceVersion": reference});
    let token = authority.store.sign(&claims, now()).unwrap();
    // Without Node's published sessions an online account relays.
    assert_eq!(session::admit(&profile.verifier(), &token, cookies::now_ms()), Admission::Relay("online_sessions_unpublished"));
    let register = LiveStateRegister::default();
    let at = std::time::Instant::now();
    register.begin_generation_at("generation", at);
    let entry = json!({reference: {"subject": "user-4", "verifiedUntil": now() + 10_000, "expires": now() + 3_600_000}});
    assert_eq!(register.apply(&json!({"kind":"liveStateFence","protocolVersion":1,"generation":"generation","pid":7,"key":"supabaseSessions","seq":1}), at).0, 200);
    assert_eq!(register.apply(&json!({"kind":"liveStateSettle","protocolVersion":1,"generation":"generation","pid":7,"key":"supabaseSessions","seq":1,"value":entry,"sentAtMs":0}), at).0, 200);
    assert!(register.read(LiveKey::SupabaseSessions, at).is_some());
    let Admission::Admit(admitted) = session::admit_live(&profile.verifier(), &token, cookies::now_ms(), Some(&register)) else { panic!() };
    assert_eq!(admitted.source, SessionSource::SupabaseAccount);
    assert_eq!(admitted.source.name(), "supabase-account");
    let uri: Uri = routes::LOGOUT.parse().unwrap();
    let same = headers(&[("host", "127.0.0.1:3999"), ("origin", "http://127.0.0.1:3999"), ("sec-fetch-site", "same-origin")]);
    let sign_out = routes::SignOut(authority.clone());
    assert_eq!(sign_out.serve(&admitted_request(&Method::POST, &uri, &same, &admitted)).err(), Some("fn7_auth_online_node"));
    // Nothing was revoked here: Node's sign-out does it, with its credential.
    assert!(matches!(session::admit_live(&profile.verifier(), &token, cookies::now_ms(), Some(&register)), Admission::Admit(_)));
}

#[test]
fn an_online_account_is_admitted_from_the_shells_custody() {
    use super::custody::{AccountService, ServiceConfig, ServiceRequest, ServiceResponse, SupabaseCustody};
    use std::sync::atomic::{AtomicU64, AtomicUsize};
    struct Service(AtomicUsize);
    impl AccountService for Service {
        fn send(&self, _: &ServiceRequest<'_>) -> Result<ServiceResponse, ()> {
            self.0.fetch_add(1, Ordering::SeqCst);
            let user = json!({"sub": "user-4", "session_id": "session-4", "email": "user-4@example.test", "email_verified": true});
            Ok(ServiceResponse { status: 200, content_type: None, retry_after: None, body: user.to_string().into_bytes() })
        }
    }
    let values = [("CODEVALANCHE_SUPABASE_URL", "https://accounts.invalid/"), ("CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_tests")]
        .iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
    let service = Arc::new(Service(AtomicUsize::new(0)));
    let at = Arc::new(AtomicU64::new(1_000_000f64.to_bits()));
    let clock = { let at = at.clone(); Arc::new(move || f64::from_bits(at.load(Ordering::SeqCst))) };
    let custody = SupabaseCustody::new(ServiceConfig::from_values(&values), service.clone(), clock, Arc::new(|job: Box<dyn FnOnce() + Send>| job()));
    custody.remember_tokens(Some("private-id"), Some("private-access"), &json!(3600));
    let reference = custody.admit_identity("private-id", "user-4").unwrap().reference;
    assert_eq!(service.0.load(Ordering::SeqCst), 1);
    let profile = Profile::new();
    let authority = profile.authority();
    let cookie = |source_version: &str, user: &str| {
        let claims = json!({"tenantId": account_tenant_id(user), "userId": user, "email": null, "displayName": null, "avatarUrl": null, "groups": [], "provider": "https://accounts.example.test", "expiresAt": super::store::iso_ms(now() + 3_600_000).unwrap(), "source": "supabase-account", "sourceVersion": source_version});
        authority.store.sign(&claims, now()).unwrap()
    };
    let token = cookie(&reference, "user-4");
    // Node's published register plays no part: the custody's verdict is the one.
    let Admission::Admit(admitted) = session::admit_with(&profile.verifier(), &token, cookies::now_ms(), None, Some(&custody)) else { panic!() };
    assert_eq!(admitted.source, SessionSource::SupabaseAccount);
    assert_eq!(service.0.load(Ordering::SeqCst), 1, "inside the window nothing is asked");
    for forged in [cookie("forged", "user-4"), cookie(&reference, "user-5")] {
        assert_eq!(session::admit_with(&profile.verifier(), &forged, cookies::now_ms(), None, Some(&custody)), Admission::Relay("online_session_unverified"));
    }
    // Past the window: answered at once, rechecked once (stale while revalidate).
    at.store(1_015_001f64.to_bits(), Ordering::SeqCst);
    assert!(matches!(session::admit_with(&profile.verifier(), &token, cookies::now_ms(), None, Some(&custody)), Admission::Admit(_)));
    assert_eq!(service.0.load(Ordering::SeqCst), 2);
    // Signed out or expired: relayed, so Node answers with its own refusal.
    custody.forget(&reference);
    assert_eq!(session::admit_with(&profile.verifier(), &token, cookies::now_ms(), None, Some(&custody)), Admission::Relay("online_session_unverified"));
    assert_eq!(service.0.load(Ordering::SeqCst), 2);
}

#[test]
fn the_session_projection_is_the_desktop_profile_resolve_session() {
    let claims = json!({"tenantId": "local-dev", "userId": "local-user", "email": null, "displayName": "Local Codevalanche", "avatarUrl": null, "provider": "codevalanche-desktop", "source": "local-dev"});
    let projection = routes::session_projection(claims.as_object().unwrap(), "req_0123456789ab");
    assert_eq!(projection, json!({"ok": true, "session": {
        "tenantId": "local-dev", "userId": "local-user", "displayName": "Local Codevalanche",
        "email": null, "avatarUrl": null, "authProvider": "codevalanche-desktop", "identitySource": "local-dev",
        "entitlementsSource": "local-dev", "sourceVersion": null, "globalRoles": ["owner", "tenant_admin"],
        "projectRoles": {}, "apps": ["codevalanche", "codevalanche-studio", "codevalanche-workspaces"],
        "requestId": "req_0123456789ab", "identityAdapter": "desktop-cookie", "enterpriseRequired": false,
    }}));
    let fresh = routes::request_id(&HeaderMap::new());
    assert!(fresh.starts_with("req_") && fresh.len() == 16);
    assert_eq!(routes::request_id(&headers(&[("x-request-id", " id-1 ")])), "id-1");
}

/// A loopback identity provider: discovery, token and end-session endpoints.
struct Idp {
    issuer: String,
    requests: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
    token_response: Arc<std::sync::Mutex<Value>>,
    token_forms: Arc<std::sync::Mutex<Vec<HashMap<String, String>>>>,
}
impl Idp {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let issuer = format!("http://127.0.0.1:{}/realm", listener.local_addr().unwrap().port());
        let (requests, stop) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicBool::new(false)));
        let token_response = Arc::new(std::sync::Mutex::new(json!({"access_token": "synthetic-access", "id_token": "synthetic-id", "refresh_token": "synthetic-refresh", "expires_in": 300})));
        let token_reply = token_response.clone();
        let token_forms = Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded_forms = token_forms.clone();
        let (count, done, base) = (requests.clone(), stop.clone(), issuer.clone());
        std::thread::spawn(move || {
            while !done.load(Ordering::Acquire) {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                    continue;
                };
                stream.set_nonblocking(false).unwrap();
                stream.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
                let mut head = Vec::new();
                let mut byte = [0u8; 1];
                while !head.ends_with(b"\r\n\r\n") && stream.read_exact(&mut byte).is_ok() {
                    head.push(byte[0]);
                }
                let head = String::from_utf8_lossy(&head).to_string();
                let length = head.lines().find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0))).unwrap_or(0);
                let mut body = vec![0; length];
                let _ = stream.read_exact(&mut body);
                count.fetch_add(1, Ordering::SeqCst);
                let answer = if head.starts_with("GET /realm/.well-known/openid-configuration") {
                    json!({"issuer": base, "authorization_endpoint": format!("{base}/auth"), "token_endpoint": format!("{base}/token"), "jwks_uri": format!("{base}/certs"), "end_session_endpoint": format!("{base}/logout")})
                } else if head.starts_with("POST /realm/token") {
                    let form = String::from_utf8_lossy(&body);
                    assert!(form.contains("client_id=desktop"));
                    recorded_forms.lock().unwrap().push(url::form_urlencoded::parse(form.as_bytes()).into_owned().collect());
                    token_reply.lock().unwrap().clone()
                } else {
                    json!({"error": "not_found"})
                };
                let text = answer.to_string();
                let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}", text.len());
            }
        });
        Self { issuer, requests, stop, token_response, token_forms }
    }
}
impl Drop for Idp {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}

fn client_with(profile: &Profile, idp: &Idp, supabase: bool) -> TestClient {
    client_starting_at(profile, idp, supabase, None)
}

type TestClient = (Arc<crate::commands::authorities::account_auth_backend::native_client::NativeOidcBrokerClient>, Arc<SessionCookieJar>, Arc<AccountAuthority>);

fn client_starting_at(profile: &Profile, idp: &Idp, supabase: bool, start: Option<&str>) -> TestClient {
    let mut values = profile.values();
    values.insert("NODE_ENV".into(), "test".into());
    if supabase {
        values.insert("CODEVALANCHE_ACCOUNTS_BACKEND".into(), "supabase".into());
    }
    let mut env = HashMap::from([
        ("CODEVALANCHE_ACCOUNTS_ENABLED".to_owned(), "1".to_owned()),
        ("CODEVALANCHE_OIDC_ISSUER_URL".to_owned(), idp.issuer.clone()),
        ("CODEVALANCHE_OIDC_CLIENT_ID".to_owned(), "desktop".to_owned()),
        ("CODEVALANCHE_OIDC_SCOPES".to_owned(), "openid email offline_access".to_owned()),
    ]);
    if let Some(start) = start {
        env.insert("CODEVALANCHE_OIDC_START_URL".to_owned(), start.to_owned());
        env.insert("CODEVALANCHE_OIDC_REGISTRATION_PATH".to_owned(), "/oauth/authorize".to_owned());
    }
    let configuration = resolve_public_configuration(&env, None, false);
    let broker = NativeBroker::with(configuration, Box::new(GovernedTransport::plain_loopback_for_tests()), supabase);
    let refs: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    // Node holds the custody here (the broker above has none): no shell
    // custody.
    let authority = Arc::new(
        AccountAuthority::from_values(&refs, Arc::new(|| false)).unwrap().with_broker(broker).with_custody(None),
    );
    let jar = Arc::new(SessionCookieJar::new(JarAuthority::Accounts));
    // Node is not running at this origin: any call that reached it fails.
    let (_, client) = crate::commands::authorities::account_auth_backend::native_client::NativeOidcBrokerClient::connect(
        authority.clone(), "http://127.0.0.1:9".into(), LAUNCH.into(), ADMISSION.into(), jar.clone(),
    )
    .unwrap();
    (client, jar, authority)
}

#[test]
fn the_in_process_broker_signs_in_restores_offline_and_signs_out_without_node() {
    use crate::commands::authorities::account_auth_backend::OidcBrokerClient;
    let profile = Profile::new();
    let idp = Idp::start();
    let (client, jar, authority) = client_with(&profile, &idp, false);
    let plan = client.begin("signin", "http://127.0.0.1:41837/callback").unwrap();
    let url = url::Url::parse(&plan.url).unwrap();
    assert_eq!(url.path(), "/realm/auth");
    let query: HashMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(query["state"], plan.state);
    assert_eq!(query["code_challenge_method"], "S256");
    assert_eq!(query["client_id"], "desktop");
    let tokens = client.exchange("code", &plan.code_verifier, "http://127.0.0.1:41837/callback").unwrap();
    assert_eq!((tokens.id_token.as_str(), tokens.refresh_token.as_str()), ("synthetic-id", "synthetic-refresh"));
    assert_eq!(client.end_session_url("synthetic-id").unwrap().map(|u| u.starts_with(&format!("{}/logout", idp.issuer))), Some(true));
    assert!(client.begin("twitter", "http://127.0.0.1:41837/callback").is_err());
    assert!(idp.requests.load(Ordering::SeqCst) >= 2);

    // Boot restore: the vault's sealed snapshot becomes the jar's session.
    let sealed_at = super::store::iso_ms(now() - 60_000).unwrap();
    let mut snapshot = sealed_snapshot(&authority, "user-5", &sealed_at);
    snapshot.as_object_mut().unwrap().remove("lastOnlineAuthAt");
    let admission = client.admit_offline(&snapshot, &sealed_at).unwrap();
    assert!(admission.offline_grace_until.is_some());
    client.establish_session(&admission.grant_code).unwrap();
    let token = jar.current(cookies::now_ms()).unwrap();
    assert!(matches!(session::admit(&profile.verifier(), &token, cookies::now_ms()), Admission::Admit(_)));
    // Sign-out: the durable record, then an empty jar.
    client.destroy_session().unwrap();
    assert!(jar.current(cookies::now_ms()).is_none());
    assert_eq!(session::admit(&profile.verifier(), &token, cookies::now_ms()), Admission::Relay("revocation_listed"));
}

/// 1.1.1 boot: the readiness probe is false while the account restores, so a
/// restore that waited for it held the whole app until its attempts ran out.
#[test]
fn native_account_refusals_never_wait_for_or_wake_legacy_readiness() {
    use crate::commands::authorities::account_auth_backend::{native_client::NativeOidcBrokerClient, OidcBrokerClient};
    use crate::sidecar_supervisor::{demand, demand_registry};
    use std::time::Duration;
    let profile = Profile::new();
    let idp = Idp::start();
    let (_, jar, authority) = client_with(&profile, &idp, true);
    let origin = "http://127.0.0.1:11";
    let (_, client) = NativeOidcBrokerClient::connect(authority, origin.into(), LAUNCH.into(), ADMISSION.into(), jar).unwrap();
    let config = demand::DemandConfig { enabled: true, idle_timeout: Duration::from_secs(60), wait_timeout: Duration::from_millis(200) };
    let node = demand::NodeDemand::new(config, true, Arc::new(|| Ok(())), Arc::new(|| Ok(())));
    node.require_readiness();
    let probes = Arc::new(AtomicUsize::new(0));
    let probed = probes.clone();
    node.set_readiness_probe(Arc::new(move || {
        probed.fetch_add(1, Ordering::SeqCst);
        Ok(false)
    }));
    demand_registry::register(origin, &node);
    assert_eq!(client.refresh("refresh").err().as_deref(), Some("account_custody_unavailable"));
    assert_eq!(client.admit_interactive("id", "nonce").err().as_deref(), Some("account_custody_unavailable"));
    assert_eq!(client.establish_session("node-grant").err().as_deref(), Some("grant_invalid"));
    assert_eq!(probes.load(Ordering::SeqCst), 0, "an account operation waited for readiness");
}

#[test]
fn missing_supabase_custody_refuses_locally_without_legacy_account_transport() {
    use crate::commands::authorities::account_auth_backend::OidcBrokerClient;
    let profile = Profile::new();
    let idp = Idp::start();
    let (client, _, _) = client_with(&profile, &idp, true);
    // Protocol steps without custody still answer in process...
    assert!(client.begin("signin", "http://127.0.0.1:41837/callback").is_ok());
    // ...custody and online admission refuse locally when their owner is absent.
    assert_eq!(client.exchange("code", "verifier", "http://127.0.0.1:41837/callback").err().as_deref(), Some("account_custody_unavailable"));
    assert_eq!(client.refresh("refresh").err().as_deref(), Some("account_custody_unavailable"));
    assert_eq!(client.admit_interactive("id", "nonce").err().as_deref(), Some("account_custody_unavailable"));
    assert_eq!(client.establish_session("node-grant").err().as_deref(), Some("grant_invalid"));
}

/// The whole online account lifecycle with the shell's custody,
/// and Node never reached (nothing answers at its origin): an interactive
/// sign-in, the boot restore's refresh by reference, then sign-out, which
/// withdraws the credential and clears the web-remote owner. Synthetic
/// tokens, a scripted account service.
#[test]
fn the_in_process_broker_runs_the_online_account_without_node() {
    use super::custody::{AccountService, ServiceConfig, ServiceRequest, ServiceResponse, SupabaseCustody};
    use crate::commands::authorities::account_auth_backend::OidcBrokerClient;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    struct Service;
    impl AccountService for Service {
        fn send(&self, request: &ServiceRequest<'_>) -> Result<ServiceResponse, ()> {
            assert_eq!(request.url, "https://accounts.invalid/functions/v1/codevalanche-account");
            let user = json!({"sub": "subject-e2e", "session_id": "session-e2e", "email": "e2e@example.invalid", "email_verified": true});
            Ok(ServiceResponse { status: 200, content_type: None, retry_after: None, body: user.to_string().into_bytes() })
        }
    }
    let profile = Profile::new();
    let idp = Idp::start();
    let mut values = profile.values();
    values.insert("NODE_ENV".into(), "test".into());
    values.insert("CODEVALANCHE_ACCOUNTS_BACKEND".into(), "supabase".into());
    values.insert("CODEVALANCHE_SUPABASE_URL".into(), "https://accounts.invalid/".into());
    values.insert("CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY".into(), "sb_publishable_tests".into());
    values.insert("CODEVALANCHE_OIDC_ISSUER_URL".into(), idp.issuer.clone());
    let custody = SupabaseCustody::new(ServiceConfig::from_values(&values), Arc::new(Service), super::custody::system_clock(), Arc::new(|job| job()));
    let env = HashMap::from([
        ("CODEVALANCHE_ACCOUNTS_ENABLED".to_owned(), "1".to_owned()),
        ("CODEVALANCHE_OIDC_ISSUER_URL".to_owned(), idp.issuer.clone()),
        ("CODEVALANCHE_OIDC_CLIENT_ID".to_owned(), "desktop".to_owned()),
        ("CODEVALANCHE_OIDC_SCOPES".to_owned(), "openid email offline_access".to_owned()),
    ]);
    let broker = NativeBroker::with_custody(resolve_public_configuration(&env, None, false), Box::new(GovernedTransport::plain_loopback_for_tests()), true, Some(custody.clone()));
    let refs: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let authority = Arc::new(
        AccountAuthority::from_values(&refs, Arc::new(|| false)).unwrap().with_broker(broker).with_custody(Some(custody.clone())),
    );
    let jar = Arc::new(SessionCookieJar::new(JarAuthority::Accounts));
    let (_, client) = crate::commands::authorities::account_auth_backend::native_client::NativeOidcBrokerClient::connect(
        authority.clone(), "http://127.0.0.1:9".into(), LAUNCH.into(), ADMISSION.into(), jar.clone(),
    )
    .unwrap();

    // The exchange parked the tokens (the broker's custody); admission redeems them.
    let iat = now() / 1000;
    let header = URL_SAFE_NO_PAD.encode(json!({"alg": "ES256", "typ": "JWT", "kid": "e2e"}).to_string());
    let claims = json!({"iss": idp.issuer, "aud": "desktop", "sub": "subject-e2e", "iat": iat, "exp": iat + 600, "nonce": "nonce-e2e", "name": "E2E", "email": "e2e@example.invalid", "email_verified": true});
    let payload = URL_SAFE_NO_PAD.encode(claims.to_string());
    let id_token = format!("{header}.{payload}.{}", URL_SAFE_NO_PAD.encode("synthetic-signature"));
    custody.remember_tokens(Some(&id_token), Some("synthetic-access"), &json!(300));
    assert_eq!(client.admit_interactive(&id_token, "other-nonce").err().as_deref(), Some("id_token_rejected"));
    let admission = client.admit_interactive(&id_token, "nonce-e2e").unwrap();
    assert_eq!(admission.user["userId"], "subject-e2e");
    assert_eq!(admission.user["displayName"], "E2E");
    assert!(admission.user["offlineSeal"].is_string());
    client.establish_session(&admission.grant_code).unwrap();
    let cookie = jar.current(cookies::now_ms()).unwrap();
    let reference = authority.store.verify(&cookie, now()).unwrap().claims["sourceVersion"].as_str().unwrap().to_owned();
    let Admission::Admit(admitted) = session::admit_with(&profile.verifier(), &cookie, cookies::now_ms(), None, Some(&custody)) else { panic!("admitted") };
    assert_eq!((admitted.source, admitted.source_version.as_deref()), (SessionSource::SupabaseAccount, Some(reference.as_str())));
    assert_eq!(custody.web_remote_owner().as_deref(), Some("subject-e2e"));

    // Boot restore: the broker's refresh parked a reference; it renews the session.
    let parked = custody.remember_refresh(Some("synthetic-access-2"), &json!(300)).unwrap();
    let renewed = client.admit_refresh_by_reference(&parked, " subject-e2e ").unwrap();
    assert_eq!(renewed.user["issuer"], idp.issuer.as_str());
    client.establish_session(&renewed.grant_code).unwrap();
    let cookie = jar.current(cookies::now_ms()).unwrap();
    let renewed_reference = authority.store.verify(&cookie, now()).unwrap().claims["sourceVersion"].as_str().unwrap().to_owned();
    assert_ne!(renewed_reference, reference);

    // Sign-out: the jar's credential withdrawn, the owner cleared, the cookie revoked.
    client.destroy_session().unwrap();
    assert!(jar.current(cookies::now_ms()).is_none());
    assert!(!custody.present(&renewed_reference, "subject-e2e"));
    assert_eq!(custody.web_remote_owner(), None);
    assert_eq!(session::admit_with(&profile.verifier(), &cookie, cookies::now_ms(), None, Some(&custody)), Admission::Relay("revocation_listed"));
}

#[test]
fn account_requests_name_the_app_version_and_nothing_else() {
    use super::broker::client_user_agent;
    let system = if cfg!(windows) { "Windows" } else { std::env::consts::OS };
    assert_eq!(client_user_agent(Some("1.1.78+6")), format!("Codevalanche-Desktop/1.1.78+6 ({system})"));
    assert_eq!(client_user_agent(Some(" 1.1.79 ")), format!("Codevalanche-Desktop/1.1.79 ({system})"));
    assert_eq!(client_user_agent(None), format!("Codevalanche-Desktop/unknown ({system})"));
    assert_eq!(client_user_agent(Some("1.1.78
X-Evil: 1")), format!("Codevalanche-Desktop/unknown ({system})"));
    assert_eq!(client_user_agent(Some("")), format!("Codevalanche-Desktop/unknown ({system})"));
}

/// One address of another class in the answer used to refuse the whole host:
/// nobody on an IPv6-only network or behind a VPN app that answers names from
/// 198.18.0.0/15 could sign in.
#[test]
fn the_account_door_keeps_the_addresses_it_can_use() {
    use super::broker::admitted;
    let kept = |host: &str, ips: &[&str]| {
        let addresses: Vec<std::net::SocketAddr> = ips.iter().map(|ip| std::net::SocketAddr::new(ip.parse().unwrap(), 443)).collect();
        admitted(host, &addresses).iter().map(|address| address.ip().to_string()).collect::<Vec<_>>()
    };
    let host = "project.supabase.co";
    assert_eq!(kept(host, &["104.18.38.10", "64:ff9b::6812:260a"]), ["104.18.38.10", "64:ff9b::6812:260a"]);
    assert_eq!(kept(host, &["198.18.0.7"]), ["198.18.0.7"]);
    assert_eq!(kept(host, &["10.0.0.1", "104.18.38.10"]), ["104.18.38.10"]);
    for private in ["127.0.0.1", "10.0.0.1", "192.168.1.1", "169.254.169.254", "::1", "fd00::1", "64:ff9b::a00:1", "64:ff9b::7f00:1"] {
        assert!(kept(host, &[private]).is_empty(), "{private}");
    }
    assert_eq!(kept("localhost", &["127.0.0.1", "104.18.38.10"]), ["127.0.0.1"]);
}

/// The app opens the site's start page for a sign-in and for a new account: the
/// page then shows the right form at once and says what is being connected. The
/// request it carries is the one the provider would have received.
#[test]
fn the_shipped_configuration_opens_the_start_page_with_the_whole_request() {
    use crate::commands::authorities::account_auth_backend::OidcBrokerClient;
    let shipped: Value = serde_json::from_str(include_str!(
        "../../../../../lib/desktop/runtime-shared/creator-desktop-auth-config.json"
    ))
    .unwrap();
    let start = shipped["oidc"]["startUrl"].as_str().unwrap();
    assert_eq!(start, "https://codevalanche.com/account/start/");
    let profile = Profile::new();
    let idp = Idp::start();
    let redirect = "http://127.0.0.1:43121/codevalanche/oidc/callback";
    let keys = |url: &str| {
        let mut keys: Vec<String> = url::Url::parse(url).unwrap().query_pairs().map(|(key, _)| key.into_owned()).collect();
        keys.sort();
        keys
    };
    let (direct, _, _) = client_with(&profile, &idp, false);
    let direct = direct.begin("signin", redirect).unwrap();
    assert!(direct.url.starts_with(&idp.issuer), "without a start page the provider opens: {}", direct.url);
    let (client, _, _) = client_starting_at(&profile, &idp, false, Some(start));
    for mode in ["signin", "signup"] {
        let plan = client.begin(mode, redirect).unwrap();
        let url = url::Url::parse(&plan.url).unwrap();
        assert_eq!(format!("{}{}", url.origin().ascii_serialization(), url.path()), start);
        let query: HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!((query["start"].as_str(), query["state"].as_str()), (mode, plan.state.as_str()));
        assert_eq!((query["redirect_uri"].as_str(), query["code_challenge_method"].as_str()), (redirect, "S256"));
        assert!(!plan.url.contains(&plan.code_verifier), "the verifier never leaves the app");
        let mut expected = keys(&direct.url);
        expected.push("start".into());
        expected.sort();
        assert_eq!(keys(&plan.url), expected);
    }
}
