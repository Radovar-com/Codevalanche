// Regression: an awake legacy runtime must not become the account authority.
// Both servers below are isolated loopback fixtures; no installed profile or
// real provider credential is read or changed.

fn v1126_client(
    profile: &Profile,
    idp: &Idp,
    legacy: &Idp,
    node_awake: bool,
    supabase: bool,
) -> (
    Arc<crate::commands::authorities::account_auth_backend::native_client::NativeOidcBrokerClient>,
    Arc<SessionCookieJar>,
    Arc<AccountAuthority>,
) {
    let mut values = profile.values();
    values.insert("NODE_ENV".into(), "test".into());
    values.insert("CODEVALANCHE_ACCOUNTS_ENABLED".into(), "1".into());
    values.insert("CODEVALANCHE_OIDC_ISSUER_URL".into(), idp.issuer.clone());
    values.insert("CODEVALANCHE_OIDC_CLIENT_ID".into(), "desktop".into());
    values.insert("CODEVALANCHE_OIDC_SCOPES".into(), "openid profile email offline_access".into());
    if supabase {
        values.insert("CODEVALANCHE_ACCOUNTS_BACKEND".into(), "supabase".into());
    }
    let broker = NativeBroker::with(
        resolve_public_configuration(&values, None, false),
        Box::new(GovernedTransport::plain_loopback_for_tests()),
        supabase,
    );
    let refs = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let authority = Arc::new(
        AccountAuthority::from_values(&refs, Arc::new(move || node_awake))
            .unwrap()
            .with_broker(broker)
            .with_custody(None),
    );
    let jar = Arc::new(SessionCookieJar::new(JarAuthority::Accounts));
    let legacy_origin = legacy.issuer.strip_suffix("/realm").unwrap().to_owned();
    let (_, client) = crate::commands::authorities::account_auth_backend::native_client::NativeOidcBrokerClient::connect(
        authority.clone(), legacy_origin, LAUNCH.into(), ADMISSION.into(), jar.clone(),
    ).unwrap();
    (client, jar, authority)
}

#[test]
fn v1126_awake_node_cannot_take_over_native_offline_restore() {
    use crate::commands::authorities::account_auth_backend::OidcBrokerClient;
    let profile = Profile::new();
    let idp = Idp::start();
    let legacy = Idp::start();
    let (client, jar, authority) = v1126_client(&profile, &idp, &legacy, true, false);
    let sealed_at = super::store::iso_ms(now() - 60_000).unwrap();
    let snapshot = sealed_snapshot(&authority, "user-native-restore", &sealed_at);
    let result = client.admit_offline(&snapshot, &sealed_at);
    assert_eq!(legacy.requests.load(Ordering::SeqCst), 0, "offline restore contacted the legacy account origin");
    let admitted = result.expect("a valid sealed restore must be admitted by Rust while Node is awake");
    client.establish_session(&admitted.grant_code).unwrap();
    assert!(jar.current(cookies::now_ms()).is_some());
}

#[test]
fn v1126_awake_node_cannot_take_over_native_logout() {
    use crate::commands::authorities::account_auth_backend::OidcBrokerClient;
    let profile = Profile::new();
    let idp = Idp::start();
    let legacy = Idp::start();
    let (client, jar, authority) = v1126_client(&profile, &idp, &legacy, true, false);
    let sealed_at = super::store::iso_ms(now() - 60_000).unwrap();
    let snapshot = sealed_snapshot(&authority, "user-native-logout", &sealed_at);
    let (status, body) = admission::admit_offline(&authority, &json!({"mode": "offline", "snapshot": snapshot}), now());
    assert_eq!(status, 200);
    client.establish_session(body["grantCode"].as_str().unwrap()).unwrap();
    let cookie = jar.current(cookies::now_ms()).unwrap();
    let result = client.destroy_session();
    assert_eq!(legacy.requests.load(Ordering::SeqCst), 0, "logout contacted the legacy account origin");
    result.unwrap();
    assert!(jar.current(cookies::now_ms()).is_none());
    assert_eq!(session::admit(&profile.verifier(), &cookie, cookies::now_ms()), Admission::Relay("revocation_listed"));
}

#[test]
fn v1126_missing_custody_is_a_native_refusal_without_node_fallback() {
    use crate::commands::authorities::account_auth_backend::OidcBrokerClient;
    let profile = Profile::new();
    let idp = Idp::start();
    let legacy = Idp::start();
    let (client, _, _) = v1126_client(&profile, &idp, &legacy, false, true);
    let result = client.refresh("fixture-refresh");
    assert_eq!(legacy.requests.load(Ordering::SeqCst), 0, "missing native custody woke the legacy account origin");
    assert_eq!(result.err().as_deref(), Some("account_custody_unavailable"));
}

#[test]
fn v1126_unknown_grant_is_refused_without_node_fallback() {
    use crate::commands::authorities::account_auth_backend::OidcBrokerClient;
    let profile = Profile::new();
    let idp = Idp::start();
    let legacy = Idp::start();
    let (client, jar, _) = v1126_client(&profile, &idp, &legacy, false, false);
    let result = client.establish_session("fixture-unknown-grant");
    assert_eq!(legacy.requests.load(Ordering::SeqCst), 0, "unknown native grant contacted the legacy account origin");
    assert!(result.is_err());
    assert!(jar.current(cookies::now_ms()).is_none());
}

#[test]
fn v1126_real_native_exchange_refresh_admission_and_logout_never_call_node() {
    use super::custody::{AccountService, ServiceConfig, ServiceRequest, ServiceResponse, SupabaseCustody};
    use crate::commands::authorities::account_auth_backend::OidcBrokerClient;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use sha2::{Digest, Sha256};
    struct TrustedAccountService(AtomicUsize);
    impl AccountService for TrustedAccountService {
        fn send(&self, request: &ServiceRequest<'_>) -> Result<ServiceResponse, ()> {
            assert_eq!(request.method, "GET");
            assert_eq!(request.url, "https://accounts.invalid/functions/v1/codevalanche-account");
            assert!(["fixture-access-1", "fixture-access-2"].contains(&request.bearer));
            self.0.fetch_add(1, Ordering::SeqCst);
            let body = json!({"sub": "fixture-subject", "session_id": "fixture-session", "email": "fixture@example.invalid", "email_verified": true});
            Ok(ServiceResponse { status: 200, content_type: None, retry_after: None, body: body.to_string().into_bytes() })
        }
    }
    let profile = Profile::new();
    let idp = Idp::start();
    let legacy = Idp::start();
    let mut values = profile.values();
    for (key, value) in [
        ("NODE_ENV", "test"),
        ("CODEVALANCHE_ACCOUNTS_ENABLED", "1"),
        ("CODEVALANCHE_ACCOUNTS_BACKEND", "supabase"),
        ("CODEVALANCHE_OIDC_CLIENT_ID", "desktop"),
        ("CODEVALANCHE_OIDC_SCOPES", "openid profile email offline_access"),
        ("CODEVALANCHE_SUPABASE_URL", "https://accounts.invalid/"),
        ("CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_fixture"),
    ] { values.insert(key.into(), value.into()); }
    values.insert("CODEVALANCHE_OIDC_ISSUER_URL".into(), idp.issuer.clone());
    let service = Arc::new(TrustedAccountService(AtomicUsize::new(0)));
    let custody = SupabaseCustody::new(ServiceConfig::from_values(&values), service.clone(), super::custody::system_clock(), Arc::new(|job| job()));
    let broker = NativeBroker::with_custody(resolve_public_configuration(&values, None, false), Box::new(GovernedTransport::plain_loopback_for_tests()), true, Some(custody.clone()));
    let refs = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    // The native-only bootstrap has no demand entry, so production currently
    // reports Node activity even though this origin is only our trap.
    let legacy_origin = legacy.issuer.strip_suffix("/realm").unwrap().to_owned();
    let activity_origin = legacy_origin.clone();
    let authority = Arc::new(AccountAuthority::from_values(&refs, Arc::new(move || super::node_running(&activity_origin))).unwrap().with_broker(broker).with_custody(Some(custody.clone())));
    let jar = Arc::new(SessionCookieJar::new(JarAuthority::Accounts));
    let (_, client) = crate::commands::authorities::account_auth_backend::native_client::NativeOidcBrokerClient::connect(authority.clone(), legacy_origin, LAUNCH.into(), ADMISSION.into(), jar.clone()).unwrap();
    let redirect = "http://127.0.0.1:41837/callback";
    let plan = client.begin("signin", redirect).unwrap();
    assert_eq!(client.begin("signin", "https://remote.invalid/callback").err().as_deref(), Some("redirect_uri_invalid"));
    let url = url::Url::parse(&plan.url).unwrap();
    let query: HashMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(query["code_challenge"], URL_SAFE_NO_PAD.encode(Sha256::digest(plan.code_verifier.as_bytes())));
    assert_eq!(query["redirect_uri"], redirect);
    assert_eq!(query["nonce"], plan.nonce);
    assert_eq!(query["state"], plan.state);
    let iat = now() / 1000;
    let token = format!("{}.{}.{}", URL_SAFE_NO_PAD.encode(r#"{"alg":"ES256","typ":"JWT"}"#), URL_SAFE_NO_PAD.encode(json!({"iss": idp.issuer, "aud": "desktop", "sub": "fixture-subject", "iat": iat, "exp": iat + 600, "nonce": plan.nonce}).to_string()), URL_SAFE_NO_PAD.encode("fixture-signature"));
    *idp.token_response.lock().unwrap() = json!({"access_token": "fixture-access-1", "id_token": token, "refresh_token": "fixture-refresh-1", "expires_in": 300});
    let tokens = client.exchange("fixture-code", &plan.code_verifier, redirect).unwrap();
    assert_eq!(tokens.id_token, token);
    assert_eq!(client.admit_interactive(&token, "wrong-nonce").err().as_deref(), Some("id_token_rejected"));
    let admitted = client.admit_interactive(&token, &plan.nonce);
    assert_eq!(legacy.requests.load(Ordering::SeqCst), 0, "native-only launch delegated online admission to absent Node");
    let admitted = admitted.unwrap();
    client.establish_session(&admitted.grant_code).unwrap();
    assert_eq!(client.establish_session(&admitted.grant_code).err().as_deref(), Some("grant_invalid"));
    assert_eq!(admitted.user["userId"], "fixture-subject");
    let original = jar.current(cookies::now_ms()).unwrap();
    // The identity token's custody is one-shot; an unparked token is refused.
    assert_eq!(client.admit_interactive(&token, &plan.nonce).err().as_deref(), Some("account_access_token_missing"));
    *idp.token_response.lock().unwrap() = json!({"access_token": "fixture-access-2", "refresh_token": "fixture-refresh-2", "expires_in": 300});
    let refreshed = client.refresh("fixture-refresh-1").unwrap();
    assert_eq!(refreshed.refresh_token, "fixture-refresh-2");
    let reference = refreshed.refresh_reference.as_deref().unwrap();
    assert_eq!(client.admit_refresh_by_reference(reference, "another-subject").err().as_deref(), Some("subject_mismatch"));
    let refreshed = client.refresh("fixture-refresh-2").unwrap();
    let reference = refreshed.refresh_reference.as_deref().unwrap();
    let renewed = client.admit_refresh_by_reference(reference, "fixture-subject").unwrap();
    client.establish_session(&renewed.grant_code).unwrap();
    assert_ne!(jar.current(cookies::now_ms()).unwrap(), original);
    assert_eq!(client.admit_refresh_by_reference(reference, "fixture-subject").err().as_deref(), Some("account_access_token_missing"));
    assert_eq!(service.0.load(Ordering::SeqCst), 3);
    assert_eq!(idp.requests.load(Ordering::SeqCst), 4, "discovery plus code and refresh exchanges must use real loopback HTTP");
    client.destroy_session().unwrap();
    assert!(jar.current(cookies::now_ms()).is_none());
    assert!(custody.web_remote_owner().is_none());
    assert_eq!(legacy.requests.load(Ordering::SeqCst), 0);
}

#[test]
fn v1126_native_only_http_restore_and_logout_have_no_phantom_node_owner() {
    let profile = Profile::new();
    let values = profile.values();
    let refs = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let origin = "http://127.0.0.1:41981";
    assert!(crate::sidecar_supervisor::demand_registry::registered(origin).is_none());
    let authority = Arc::new(AccountAuthority::from_values(&refs, Arc::new(move || super::node_running(origin))).unwrap());
    let entry = routes::Entry(authority.clone());
    let private = headers(&[("x-codevalanche-desktop-launch-token", LAUNCH), ("x-codevalanche-desktop-admission", ADMISSION)]);
    let sealed_at = super::store::iso_ms(now() - 60_000).unwrap();
    let request = json!({"mode": "offline", "snapshot": sealed_snapshot(&authority, "native-http-user", &sealed_at)}).to_string();
    let admitted = pre_session(&entry, Method::POST, routes::OIDC_ADMIT, &private, request.as_bytes()).expect("native HTTP admission must not require an absent Node supervisor");
    assert_eq!(admitted.status, 200);
    let grant = body_json(&admitted)["grantCode"].as_str().unwrap().to_owned();
    let redeemed = pre_session(&entry, Method::POST, routes::OIDC_SESSION, &private, json!({"grantCode": grant}).to_string().as_bytes()).unwrap();
    assert_eq!(redeemed.status, 200);
    let token = cookie_value(header_of(&redeemed, "set-cookie").unwrap());
    let Admission::Admit(session) = session::admit(&profile.verifier(), &token, cookies::now_ms()) else { panic!("native HTTP session was not admitted") };
    let same = headers(&[("host", "127.0.0.1:3999"), ("origin", "http://127.0.0.1:3999"), ("sec-fetch-site", "same-origin")]);
    let uri = routes::LOGOUT.parse().unwrap();
    let answer = routes::SignOut(authority).serve(&admitted_request(&Method::POST, &uri, &same, &session)).unwrap();
    assert_eq!(answer.status, 200);
    assert_eq!(session::admit(&profile.verifier(), &token, cookies::now_ms()), Admission::Relay("revocation_listed"));
}

#[test]
fn v1126_missing_installed_native_authority_never_connects_to_legacy_accounts() {
    assert!(super::installed().is_none(), "this test requires an uncomposed unit-test shell");
    let legacy = Idp::start();
    let jar = Arc::new(SessionCookieJar::new(JarAuthority::Accounts));
    let result = crate::commands::authorities::account_auth_backend::connect_production_backend(
        legacy.issuer.strip_suffix("/realm").unwrap().to_owned(),
        LAUNCH.into(), ADMISSION.into(), jar, None,
        crate::commands::authorities::account_auth::AuthorityBinding::default(),
        Arc::new(|_| panic!("missing native authority opened a browser")),
    );
    assert_eq!(result.err().as_deref(), Some("account_auth_native_authority_unavailable"));
    assert_eq!(legacy.requests.load(Ordering::SeqCst), 0);
}
