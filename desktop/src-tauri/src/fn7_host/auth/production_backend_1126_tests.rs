//! Production backend + production native client; only the credential vault
//! and trusted remote account service are replaced. Provider and callback
//! traffic use real loopback HTTP. No real browser or identity is used.
use super::*;
use crate::commands::authorities::{
    account_auth::{AccountAuthAuthorityImpl, AccountAuthBackend, AccountAuthConfig, CancellationToken},
    account_auth_backend::{
        self as backend, native_client::NativeOidcBrokerClient, BrokerConfiguration,
        CredentialVault, OidcBrokerClient, PendingSignOut, ProductionAccountAuthBackend, StoredCredential,
    },
};
use crate::fn7_auth::custody::{AccountService, ServiceConfig, ServiceRequest, ServiceResponse, SupabaseCustody};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use sha2::{Digest, Sha256};
use std::sync::{Condvar, Mutex};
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
        let body = json!({"sub": subject, "session_id": format!("session-{subject}"), "email": "fixture@example.invalid", "email_verified": true});
        Ok(ServiceResponse { status: 200, content_type: None, retry_after: None, body: body.to_string().into_bytes() })
    }
}

struct Fixture {
    profile: Profile,
    idp: Idp,
    legacy: Idp,
    authority: Arc<AccountAuthority>,
    custody: Arc<SupabaseCustody>,
    client: Arc<NativeOidcBrokerClient>,
    jar: Arc<SessionCookieJar>,
    service: Arc<TrustedService>,
    vault: Arc<Vault>,
    configuration: BrokerConfiguration,
    opener: backend::BrowserOpener,
    browser_query: Arc<Mutex<HashMap<String, String>>>,
    callback_statuses: Arc<Mutex<Vec<u16>>>,
}
impl Fixture {
    fn new() -> Self {
        let profile = Profile::new(); let idp = Idp::start(); let legacy = Idp::start();
        let mut values = profile.values();
        for (key, value) in [("NODE_ENV", "test"), ("CODEVALANCHE_ACCOUNTS_ENABLED", "1"), ("CODEVALANCHE_ACCOUNTS_BACKEND", "supabase"), ("CODEVALANCHE_OIDC_CLIENT_ID", "desktop"), ("CODEVALANCHE_OIDC_SCOPES", "openid profile email offline_access"), ("CODEVALANCHE_SUPABASE_URL", "https://accounts.invalid/"), ("CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_fixture")] { values.insert(key.into(), value.into()); }
        values.insert("CODEVALANCHE_OIDC_ISSUER_URL".into(), idp.issuer.clone());
        let service = Arc::new(TrustedService::default());
        let custody = SupabaseCustody::new(ServiceConfig::from_values(&values), service.clone(), crate::fn7_auth::custody::system_clock(), Arc::new(|job| job()));
        let broker = NativeBroker::with_custody(resolve_public_configuration(&values, None, false), Box::new(GovernedTransport::plain_loopback_for_tests()), true, Some(custody.clone()));
        let refs = values.iter().map(|(k,v)| (k.as_str(),v.as_str())).collect();
        let authority = Arc::new(AccountAuthority::from_values(&refs, Arc::new(|| true)).unwrap().with_broker(broker).with_custody(Some(custody.clone())));
        let jar = Arc::new(SessionCookieJar::new(JarAuthority::Accounts));
        let (configuration, client) = NativeOidcBrokerClient::connect(authority.clone(), legacy.issuer.strip_suffix("/realm").unwrap().into(), LAUNCH.into(), ADMISSION.into(), jar.clone()).unwrap();
        let vault = Arc::new(Vault::default());
        let stored_b_token = format!("{}.{}.{}", URL_SAFE_NO_PAD.encode(r#"{"alg":"ES256","typ":"JWT"}"#), URL_SAFE_NO_PAD.encode(json!({"iss": idp.issuer, "aud": "desktop", "sub": "fixture-b", "iat": now()/1000, "exp":now()/1000+600}).to_string()), URL_SAFE_NO_PAD.encode("fixture-signature"));
        vault.accounts.lock().unwrap().insert(reference(true), StoredCredential { account_ref: reference(true), refresh_token: "fixture-refresh-b".into(), id_token: Some(stored_b_token), identity_snapshot: json!({"sub": "fixture-b"}), last_online_auth_at: None });
        let browser_query = Arc::new(Mutex::new(HashMap::new())); let callback_statuses = Arc::new(Mutex::new(Vec::new()));
        let (query_slot, statuses, response, issuer) = (browser_query.clone(), callback_statuses.clone(), idp.token_response.clone(), idp.issuer.clone());
        let opener: backend::BrowserOpener = Arc::new(move |raw| {
            let url = url::Url::parse(raw).unwrap();
            if url.path() == "/realm/logout" { return Ok(()); }
            assert_eq!(url.path(), "/realm/auth");
            let query: HashMap<String,String> = url.query_pairs().into_owned().collect(); *query_slot.lock().unwrap() = query.clone();
            let iat = now()/1000;
            let token = format!("{}.{}.{}", URL_SAFE_NO_PAD.encode(r#"{"alg":"ES256","typ":"JWT"}"#), URL_SAFE_NO_PAD.encode(json!({"iss": issuer, "aud": "desktop", "sub": "fixture-a", "iat": iat, "exp": iat+600, "nonce": query["nonce"]}).to_string()), URL_SAFE_NO_PAD.encode("fixture-signature"));
            *response.lock().unwrap() = json!({"access_token":"fixture-access-a", "id_token":token, "refresh_token":"fixture-refresh-a", "expires_in":300});
            let statuses = statuses.clone();
            std::thread::spawn(move || {
                let agent = ureq::AgentBuilder::new().redirects(0).timeout(Duration::from_secs(5)).build();
                for state in ["wrong-state", query["state"].as_str()] {
                    let mut callback = url::Url::parse(&query["redirect_uri"]).unwrap(); callback.query_pairs_mut().append_pair("code", "fixture-code").append_pair("state", state);
                    let response = match agent.get(callback.as_str()).call() { Ok(response) | Err(ureq::Error::Status(_,response)) => response, Err(_) => return };
                    statuses.lock().unwrap().push(response.status());
                }
            });
            Ok(())
        });
        Self { profile, idp, legacy, authority, custody, client, jar, service, vault, configuration, opener, browser_query, callback_statuses }
    }
    fn backend(&self) -> Arc<ProductionAccountAuthBackend> { Arc::new(ProductionAccountAuthBackend::new(self.configuration.clone(), self.client.clone(), self.vault.clone(), Arc::new(backend::LoopbackCallbackFactory), self.opener.clone())) }
    fn refresh_as(&self, second: bool) { *self.idp.token_response.lock().unwrap() = json!({"access_token": if second {"fixture-access-b"} else {"fixture-access-a"}, "refresh_token": if second {"fixture-rotated-b"} else {"fixture-rotated-a"}, "expires_in":300}); }
    fn sign_in(&self) {
        let user = self.backend().sign_in("signin", &CancellationToken::new(), &mut |_| {}).unwrap(); assert_eq!(user["userId"], "fixture-a");
        let query = self.browser_query.lock().unwrap(); let forms = self.idp.token_forms.lock().unwrap();
        assert_eq!(forms[0]["redirect_uri"], query["redirect_uri"]);
        assert_eq!(URL_SAFE_NO_PAD.encode(Sha256::digest(forms[0]["code_verifier"].as_bytes())), query["code_challenge"]);
        assert_eq!(forms[0]["grant_type"], "authorization_code");
    }
    fn current_user(&self) -> Option<String> { let cookie = self.jar.current(cookies::now_ms())?; self.authority.store.verify(&cookie, now())?.claims["userId"].as_str().map(str::to_owned) }
}

fn wait_state(authority: &AccountAuthAuthorityImpl, receiver: &std::sync::mpsc::Receiver<Value>, fixture: &Fixture, subject: &str) {
    let deadline = Instant::now()+Duration::from_secs(5);
    loop {
        let state = authority.invoke("accountAuth.getState", &Value::Null)["state"].clone();
        let online = fixture.jar.current(cookies::now_ms()).and_then(|cookie| fixture.authority.store.verify(&cookie, now())).is_some_and(|verified| verified.claims["source"] == "supabase-account");
        if state["phase"] == "success" && state["user"]["userId"] == subject && online { return; }
        assert!(Instant::now()<deadline, "production account state never reached the expected identity");
        receiver.recv_timeout(Duration::from_millis(250)).ok();
    }
}

#[test]
fn v1126_production_backend_restores_lists_switches_guest_and_signs_out_through_real_native_client() {
    let fixture = Fixture::new(); fixture.sign_in(); fixture.client.destroy_session().unwrap(); fixture.refresh_as(false);
    let (send, receive) = std::sync::mpsc::channel();
    let staged = Arc::new(AtomicBool::new(false)); let observed_stage=staged.clone();
    let mut config = AccountAuthConfig::with_backend(fixture.backend(), Arc::new(move |frame| {
        if frame["offline"]["active"]==true && frame["user"]["userId"]=="fixture-a" { observed_stage.store(true,Ordering::SeqCst); }
        let _ = send.send(frame);
    }));
    config.binding.user_data_path = fixture.profile.user_data().display().to_string();
    let authority = AccountAuthAuthorityImpl::new(config); authority.restore_at_boot();
    wait_state(&authority, &receive, &fixture, "fixture-a");
    let deadline=Instant::now()+Duration::from_secs(5);
    while !staged.load(Ordering::SeqCst) && Instant::now()<deadline { receive.recv_timeout(Duration::from_millis(50)).ok(); }
    assert!(staged.load(Ordering::SeqCst),"first restore did not publish its sealed offline identity");
    assert!(fixture.vault.load().unwrap().identity_snapshot["offlineSeal"].is_string());
    assert_eq!(fixture.callback_statuses.lock().unwrap().as_slice(), [400,302]);
    let listed = authority.invoke("accountAuth.listAccounts", &Value::Null);
    assert_eq!(listed["state"]["accounts"].as_array().unwrap().len(), 2);
    assert_eq!(listed["state"]["activeAccountRef"], reference(false));
    let old_cookie = fixture.jar.current(cookies::now_ms()).unwrap();
    fixture.refresh_as(true); authority.invoke("accountAuth.switchAccount", &json!({"accountRef":reference(true)}));
    wait_state(&authority, &receive, &fixture, "fixture-b");
    assert_eq!(fixture.current_user().as_deref(), Some("fixture-b"));
    assert_eq!(session::admit(&fixture.profile.verifier(), &old_cookie, cookies::now_ms()), Admission::Relay("revocation_listed"));
    assert_eq!(authority.invoke("accountAuth.skip", &Value::Null)["ok"], true);
    assert!(fixture.jar.current(cookies::now_ms()).is_none());
    assert!(authority.invoke("accountAuth.getState", &Value::Null)["state"]["user"].is_null());
    assert_eq!(fixture.vault.list().unwrap()["accounts"].as_array().unwrap().len(), 2);
    authority.invoke("accountAuth.switchAccount", &json!({"accountRef":reference(true)})); wait_state(&authority, &receive, &fixture, "fixture-b");
    assert_eq!(authority.invoke("accountAuth.signOut", &Value::Null)["ok"], true);
    assert!(fixture.jar.current(cookies::now_ms()).is_none()); assert!(fixture.custody.web_remote_owner().is_none());
    assert_eq!(fixture.vault.list().unwrap()["accounts"].as_array().unwrap().len(), 1);
    let deadline=Instant::now()+Duration::from_secs(5);
    while fixture.service.revocations.load(Ordering::SeqCst)==0 && Instant::now()<deadline { std::thread::sleep(Duration::from_millis(5)); }
    assert_eq!(fixture.service.revocations.load(Ordering::SeqCst),1);
    assert_eq!(fixture.legacy.requests.load(Ordering::SeqCst),0);
}

#[test]
fn v1126_production_native_restore_generation_cannot_revive_session_after_guest() {
    let fixture=Fixture::new(); fixture.sign_in(); fixture.client.destroy_session().unwrap(); fixture.refresh_as(false);
    let backend=fixture.backend(); let gate=Arc::new(Gate::default()); *fixture.service.gate.lock().unwrap()=Some(gate.clone());
    let restoring=backend.clone(); let restored=std::thread::spawn(move || restoring.restore_session());
    gate.wait_entered(); assert_eq!(fixture.current_user().as_deref(),Some("fixture-a"));
    backend.continue_as_guest().unwrap(); assert!(fixture.jar.current(cookies::now_ms()).is_none());
    gate.release(); assert_eq!(restored.join().unwrap().err().as_deref(),Some("operation_canceled"));
    assert!(fixture.jar.current(cookies::now_ms()).is_none());
    assert_eq!(fixture.vault.load().unwrap().refresh_token,"fixture-rotated-a");
    assert_eq!(fixture.legacy.requests.load(Ordering::SeqCst),0);
}

#[test]
fn v1126_already_revoked_online_cookie_logout_withdraws_native_custody() {
    let fixture=Fixture::new(); fixture.sign_in();
    let cookie=fixture.jar.current(cookies::now_ms()).unwrap(); assert!(fixture.authority.store.revoke_token(&cookie,now()));
    fixture.client.destroy_session().unwrap();
    assert!(fixture.jar.current(cookies::now_ms()).is_none());
    assert!(fixture.custody.web_remote_owner().is_none(),"already-revoked signed cookie prevented native custody withdrawal");
    assert_eq!(fixture.legacy.requests.load(Ordering::SeqCst),0);
}
