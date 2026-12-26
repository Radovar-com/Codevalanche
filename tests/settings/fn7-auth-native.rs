use super::*;
use serde_json::json;
use std::sync::Mutex;

struct Wire {
    replies: Mutex<std::collections::VecDeque<OidcHttpResponse>>,
    requests: Mutex<Vec<(String, String, String)>>,
}
impl Wire {
    fn new(token: Value) -> Self {
        Self { replies: Mutex::new([
            OidcHttpResponse { status: 200, body: serde_json::to_vec(&json!({
                "issuer":"https://accounts.example.test/realm",
                "authorization_endpoint":"https://accounts.example.test/authorize?state=hostile",
                "token_endpoint":"https://accounts.example.test/token",
                "jwks_uri":"https://accounts.example.test/jwks",
                "end_session_endpoint":"https://accounts.example.test/logout#private"
            })).unwrap() },
            OidcHttpResponse { status: 200, body: serde_json::to_vec(&token).unwrap() },
        ].into()), requests: Mutex::new(vec![]) }
    }
}
impl OidcTransport for Wire {
    fn send(&self, request: OidcHttpRequest<'_>) -> Result<OidcHttpResponse, OidcFailure> {
        assert_eq!(request.timeout_ms, 8_000);
        assert_eq!(request.max_response_bytes, 128 * 1024);
        self.requests.lock().unwrap().push((
            request.method.into(),
            request.url.into(),
            request.body.into(),
        ));
        self.replies
            .lock()
            .unwrap()
            .pop_front()
            .ok_or_else(|| OidcFailure::new(503, "network_error"))
    }
}
struct Entropy;
impl OidcEntropy for Entropy {
    fn fill(&self, bytes: &mut [u8]) -> Result<(), OidcFailure> {
        bytes.fill(7);
        Ok(())
    }
}
struct Custody;
impl AccountTokenCustody for Custody {
    fn remember_tokens(&self, tokens: &OidcTokens) -> Result<(), OidcFailure> {
        assert_eq!(tokens.access_token.as_deref(), Some("private-access"));
        Ok(())
    }
    fn remember_refresh(&self, tokens: &OidcTokens) -> Result<Option<String>, OidcFailure> {
        match tokens.access_token.as_deref() {
            Some(token) => {
                assert_eq!(token, "private-access");
                Ok(Some("one-shot-reference".into()))
            }
            None => Ok(None),
        }
    }
    fn revoke_access_token(&self, token: &str) -> Result<String, OidcFailure> {
        assert_eq!(token, "private-access");
        Ok("ended".into())
    }
}
fn configured() -> OidcConfiguration {
    OidcConfiguration::configured(OidcConfig {
        issuer_url: "https://accounts.example.test/realm".into(),
        client_id: "desktop".into(),
        scopes: vec!["openid".into(), "email".into(), "offline_access".into()],
        registration_path: Some("/register".into()),
        start_url: None,
        enabled_brokers: vec!["google".into()],
        idp_hints: std::collections::HashMap::from([(
            "google".to_owned(),
            vec![
                ("state".to_owned(), "forged".to_owned()),
                ("client_id".to_owned(), "attacker".to_owned()),
                ("kc_idp_hint".to_owned(), "google".to_owned()),
            ],
        )]),
        fixed_callback_port: Some(41837),
        packaged: true,
    })
}
fn broker(wire: &Wire, supabase: bool) -> OidcBroker<'_> {
    OidcBroker::new(configured(), wire, &Entropy, &Custody, supabase)
}

#[test]
fn admission_refusal_precedes_body_read_and_oidc_work() {
    let wire = Wire::new(Value::Null);
    let owner = broker(&wire, false);
    let reply = owner.dispatch(
        Err(OidcFailure::new(403, "admission_rejected")),
        || panic!("must not read"),
        0,
    );
    assert_eq!(reply.status, 403);
    assert_eq!(
        reply.body,
        json!({"ok":false,"reason":"admission_rejected"})
    );
    assert!(wire.requests.lock().unwrap().is_empty());
}

#[test]
fn malformed_and_oversized_requests_never_reach_discovery() {
    let wire = Wire::new(Value::Null);
    let owner = broker(&wire, false);
    for body in [
        br#"{"action":"config","issuerUrl":"https://attacker.test"}"#.as_slice(),
        br#"[]"#,
        br#"{"action":"begin","mode":"unknown","redirectUri":"http://localhost/"}"#,
    ] {
        assert_eq!(
            owner.execute(body, 0).body["reason"],
            "oidc_request_invalid"
        );
    }
    assert_eq!(
        owner.execute(&vec![b' '; 16 * 1024 + 1], 0).body["reason"],
        "oidc_request_too_large"
    );
    assert!(wire.requests.lock().unwrap().is_empty());
}

#[test]
fn authorization_uses_s256_and_overwrites_untrusted_hints() {
    let wire = Wire::new(Value::Null);
    let owner = broker(&wire, false);
    let reply = owner.execute(
        br#"{"action":"begin","mode":"google","redirectUri":"http://[::1]:41837/callback"}"#,
        0,
    );
    assert_eq!(reply.status, 200);
    let url = url::Url::parse(reply.body["url"].as_str().unwrap()).unwrap();
    let params: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(params["client_id"], "desktop");
    assert_eq!(params["kc_idp_hint"], "google");
    assert_eq!(params["state"], "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH");
    assert_eq!(
        params["code_challenge"],
        "3Ev4DHdHPRMPoN6GukAY_pi7IUAF5qWJHRK6kURvnoE"
    );
    assert_eq!(params["code_challenge_method"], "S256");
}

#[test]
fn discovery_is_cached_for_five_minutes_and_never_accepts_foreign_issuer() {
    let wire = Wire::new(Value::Null);
    let owner = broker(&wire, false);
    for now in [0, 299_999] {
        assert_eq!(
            owner
                .execute(br#"{"action":"endSession","idToken":"id"}"#, now)
                .status,
            200
        );
    }
    assert_eq!(wire.requests.lock().unwrap().len(), 1);
    assert_eq!(
        owner
            .execute(br#"{"action":"endSession","idToken":"id"}"#, 300_000)
            .body["reason"],
        "discovery_invalid"
    );
    let wire = Wire::new(Value::Null);
    wire.replies.lock().unwrap().front_mut().unwrap().body =
        br#"{"issuer":"https://foreign.test"}"#.to_vec();
    assert_eq!(
        broker(&wire, false)
            .execute(br#"{"action":"endSession","idToken":"id"}"#, 0)
            .body["reason"],
        "discovery_issuer_mismatch"
    );
}

#[test]
fn exchange_sends_form_to_discovered_endpoint_without_exposing_access_token() {
    let wire = Wire::new(
        json!({"access_token":"private-access","id_token":"id","refresh_token":"refresh","expires_in":300}),
    );
    let owner = broker(&wire, true);
    let reply=owner.execute(br#"{"action":"exchange","code":"a&b","codeVerifier":"verifier","redirectUri":"http://localhost:41837/callback"}"#,0);
    assert_eq!(
        reply.body,
        json!({"ok":true,"idToken":"id","refreshToken":"refresh","expiresInSeconds":300})
    );
    assert!(!String::from_utf8(reply.encoded_body())
        .unwrap()
        .contains("private-access"));
    let requests = wire.requests.lock().unwrap();
    assert_eq!(requests[1].0, "POST");
    assert_eq!(requests[1].1, "https://accounts.example.test/token");
    assert!(requests[1].2.contains("code=a%26b"));
    assert!(requests[1].2.contains("code_verifier=verifier"));
}

#[test]
fn refresh_without_id_token_uses_private_one_shot_custody_and_keeps_original_refresh() {
    let wire = Wire::new(json!({"access_token":"private-access","expires_in":3600}));
    let reply =
        broker(&wire, true).execute(br#"{"action":"refresh","refreshToken":"original"}"#, 0);
    assert_eq!(
        reply.body,
        json!({"ok":true,"idToken":null,"refreshReference":"one-shot-reference","refreshToken":"original","expiresInSeconds":3600})
    );
}

#[test]
fn refresh_without_an_access_token_preserves_null_reference_from_custody() {
    let wire = Wire::new(json!({"expires_in":3600}));
    let reply =
        broker(&wire, true).execute(br#"{"action":"refresh","refreshToken":"original"}"#, 0);
    assert_eq!(
        reply.body,
        json!({"ok":true,"idToken":null,"refreshReference":null,"refreshToken":"original","expiresInSeconds":3600})
    );
}

#[test]
fn token_invalid_grant_and_unavailability_keep_their_distinct_meaning() {
    for (status, payload, expected_status, reason) in [
        (400, json!({"error":"invalid_grant"}), 401, "invalid_grant"),
        (
            429,
            json!({"error":"invalid_grant"}),
            503,
            "idp_unavailable",
        ),
        (
            400,
            json!({"error_code":"refresh_token_not_found"}),
            401,
            "invalid_grant",
        ),
        (400, json!({"error_code":"refresh_token_already_used"}), 401, "invalid_grant"),
        // Answers about the service, not about the saved sign-in: it is kept.
        (400, json!({"error":"invalid_client"}), 400, "exchange_invalid"),
        (401, json!({"message":"Invalid API key"}), 401, "exchange_invalid"),
        (404, json!({"error":"requested path is invalid"}), 404, "exchange_invalid"),
        // Answers a network in between gave: tried again.
        (200, json!({"expires_in":0}), 503, "idp_unavailable"),
        (200, json!({"expires_in":86401}), 503, "idp_unavailable"),
        (302, json!({}), 503, "idp_unavailable"),
    ] {
        let wire = Wire::new(payload);
        wire.replies.lock().unwrap().back_mut().unwrap().status = status;
        let reply =
            broker(&wire, false).execute(br#"{"action":"refresh","refreshToken":"secret"}"#, 0);
        assert_eq!(reply.status, expected_status);
        assert_eq!(reply.body["reason"], reason);
    }
}

#[test]
fn sign_out_reuses_provider_revocation_and_non_supabase_does_no_network() {
    let wire = Wire::new(Value::Null);
    let reply = broker(&wire, false).execute(br#"{"action":"revoke","refreshToken":"secret"}"#, 0);
    assert_eq!(reply.body, json!({"ok":true,"outcome":"unsupported"}));
    assert!(wire.requests.lock().unwrap().is_empty());
    let wire = Wire::new(json!({"access_token":"private-access"}));
    assert_eq!(
        broker(&wire, true)
            .execute(br#"{"action":"revoke","refreshToken":"secret"}"#, 0)
            .body,
        json!({"ok":true,"outcome":"ended"})
    );
}

#[test]
fn end_session_uses_id_token_hint_without_fragment_or_post_logout_redirect() {
    let wire = Wire::new(Value::Null);
    let reply =
        broker(&wire, false).execute(br#"{"action":"endSession","idToken":" id&token "}"#, 0);
    assert_eq!(
        reply.body,
        json!({"ok":true,"url":"https://accounts.example.test/logout?id_token_hint=id%26token"})
    );
}

#[test]
fn logout_csrf_preserves_host_authority_and_rejects_cross_site() {
    assert!(logout_same_origin(
        "http://localhost:3000/",
        Some("127.0.0.1:3000"),
        Some("http://127.0.0.1:3000"),
        Some("same-origin")
    )
    .is_ok());
    assert_eq!(
        logout_same_origin("http://localhost:3000/", None, None, Some("cross-site")),
        Err("sec-fetch-site rejected by logout CSRF guard")
    );
    assert_eq!(
        logout_same_origin(
            "http://localhost:3000/",
            None,
            Some("http://foreign.test"),
            None
        ),
        Err("origin rejected by logout CSRF guard")
    );
}

#[test]
fn public_configuration_matches_cjs_without_reading_environment_or_disk() {
    let fixture: Value = serde_json::from_str(include_str!("fn7-auth-oracle.json")).unwrap();
    for row in fixture["configuration"].as_array().unwrap() {
        let env: HashMap<String, String> = serde_json::from_value(row["env"].clone()).unwrap();
        let actual = resolve_public_configuration(
            &env,
            row["file"].as_str().map(str::as_bytes),
            row["packaged"].as_bool().unwrap(),
        );
        let config=actual.config.map(|config|json!({"issuerUrl":config.issuer_url,"clientId":config.client_id,"scopes":config.scopes,"registrationPath":config.registration_path,"enabledBrokers":config.enabled_brokers,"idpHints":config.idp_hints,"fixedCallbackPort":config.fixed_callback_port}));
        assert_eq!(
            json!({"status":actual.status,"reason":actual.reason,"config":config}),
            row["expected"],
            "{row}"
        );
    }
}

#[test]
fn system_entropy_gives_separate_unpredictable_pkce_state_and_nonce() {
    let wire = Wire::new(Value::Null);
    let owner = OidcBroker::new(configured(), &wire, &SystemOidcEntropy, &Custody, false);
    let request =
        br#"{"action":"begin","mode":"signin","redirectUri":"http://127.0.0.1:41837/callback"}"#;
    let first = owner.execute(request, 0);
    let second = owner.execute(request, 0);
    assert_eq!(first.status, 200);
    assert_eq!(second.status, 200);
    for key in ["state", "nonce", "codeVerifier"] {
        assert_ne!(first.body[key], second.body[key]);
    }
    assert_ne!(first.body["state"], first.body["nonce"]);
    assert_eq!(first.body["codeVerifier"].as_str().unwrap().len(), 43);
}

#[test]
fn discovery_transport_failure_keeps_the_discovery_outage_reason() {
    struct Unreachable;
    impl OidcTransport for Unreachable {
        fn send(&self, _: OidcHttpRequest<'_>) -> Result<OidcHttpResponse, OidcFailure> {
            Err(OidcFailure::new(503, "network_error"))
        }
    }
    let owner = OidcBroker::new(configured(), &Unreachable, &Entropy, &Custody, false);
    let reply = owner.execute(
        br#"{"action":"begin","mode":"signin","redirectUri":"http://localhost/callback"}"#,
        0,
    );
    assert_eq!(reply.status, 503);
    assert_eq!(reply.body["reason"], "discovery_unavailable");
}

#[test]
fn discovery_outage_during_refresh_stops_before_token_exchange() {
    let refresh = br#"{"action":"refresh","refreshToken":"original"}"#;
    for (response, reason) in [
        (None, "discovery_unavailable"),
        (Some((503, "")), "discovery_unavailable"),
        (Some((200, "  <html>Sign in</html>")), "discovery_unavailable"),
        (Some((200, "{")), "discovery_invalid"),
        (Some((200, r#"{"issuer":"https://foreign.test"}"#)), "discovery_issuer_mismatch"),
        (Some((200, r#"{"issuer":"https://accounts.example.test/realm"}"#)), "discovery_invalid"),
    ] {
        let wire = Wire::new(Value::Null);
        let mut replies = wire.replies.lock().unwrap();
        replies.clear();
        if let Some((status, body)) = response {
            replies.push_back(OidcHttpResponse { status, body: body.as_bytes().to_vec() });
        }
        drop(replies);
        let reply = broker(&wire, true).execute(refresh, 0);
        assert_eq!(reply.status, 503);
        assert_eq!(reply.body["reason"], reason, "{response:?}");
        let requests = wire.requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].0, "GET");
        assert!(requests[0].1.ends_with("/.well-known/openid-configuration"));
        assert!(requests[0].2.is_empty());
    }
}

#[test]
fn discovery_refusals_and_interactive_markup_stay_definitive() {
    let refresh = br#"{"action":"refresh","refreshToken":"original"}"#.as_slice();
    let interactive = br#"{"action":"begin","mode":"signin","redirectUri":"http://localhost/callback"}"#.as_slice();
    for (action, status, expected) in [(refresh, 401, 401), (refresh, 403, 403), (interactive, 200, 503)] {
        let wire = Wire::new(Value::Null);
        wire.replies.lock().unwrap()[0] = OidcHttpResponse { status, body: b"<html>offline</html>".to_vec() };
        let reply = broker(&wire, false).execute(action, 0);
        assert_eq!(reply.status, expected);
        assert_eq!(reply.body["reason"], "discovery_invalid");
        let requests = wire.requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].0, "GET");
    }
}

#[test]
fn signup_cannot_be_enabled_by_a_broker_name_without_a_registration_path() {
    let wire = Wire::new(Value::Null);
    let mut configuration = configured();
    let config = configuration.config.as_mut().unwrap();
    config.registration_path = None;
    config.enabled_brokers.push("signup".into());
    let owner = OidcBroker::new(configuration, &wire, &Entropy, &Custody, false);
    let reply = owner.execute(
        br#"{"action":"begin","mode":"signup","redirectUri":"http://localhost/callback"}"#,
        0,
    );
    assert_eq!(reply.status, 400);
    assert_eq!(reply.body["reason"], "sign_in_method_unavailable");
    assert!(wire.requests.lock().unwrap().is_empty());
}
