//! Phase-one GETs answered without an upstream request, and every fallback
//! row refused exactly once (split out of native_dispatch.rs by topic).
use super::*;

#[test]
fn phase_one_routes_are_answered_without_an_upstream_request() {
    let profile = Profile::new();
    let notices = b"Example notices \xff\n".to_vec();
    profile.notices(&notices);
    let fixture = Fixture::canonical(&profile);
    fixture.publish(&[("phoneCompanionRemoteDisabled", 1, json!(false))]);
    let api_policy = api_policy();
    let frame = codevalanche_desktop_route_domains::visual_frame();

    let visual = fixture.get("/api/codevalanche-desktop/visual-frame");
    assert_eq!(visual.status, 200);
    assert_eq!(visual.body, frame["body"].as_str().unwrap().as_bytes());
    let own_policy = frame["headers"]
        .as_object()
        .unwrap()
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("content-security-policy"))
        .map(|(_, value)| value.as_str().unwrap())
        .unwrap();
    assert_eq!(visual.header("content-security-policy"), Some(own_policy));
    assert_ne!(own_policy, api_policy);

    let page = fixture.get("/api/codevalanche-desktop/page-frame");
    let page_shell = codevalanche_desktop_route_domains::page_frame();
    assert_eq!(page.status, 200);
    assert_eq!(page.body, page_shell["body"].as_str().unwrap().as_bytes());
    assert_ne!(page.body, visual.body);
    assert_eq!(page_shell["headers"], frame["headers"]);

    let notices_answer = fixture.get("/api/codevalanche-desktop/third-party-notices");
    assert_eq!(notices_answer.status, 200);
    assert_eq!(
        notices_answer.body,
        String::from_utf8_lossy(&notices).as_bytes()
    );
    assert_eq!(
        notices_answer.header("content-type"),
        Some("text/plain; charset=utf-8")
    );

    let studio = fixture.get("/api/codevalanche/studio-ui-state");
    assert_eq!(studio.status, 200);
    assert!(studio.body.starts_with(b"{\"ok\":true,"));

    let flags = fixture.get("/api/codevalanche-desktop/feature-flags");
    assert_eq!(flags.status, 200);
    assert!(flags.json().is_object());

    let health = fixture.get("/api/health");
    assert_eq!(health.status, 200);
    let health_body = health.json();
    assert_eq!(health_body["status"], "pass");
    assert_eq!(health_body["readiness"]["agentJournal"], "not_configured");

    for (answer, route_policy) in [
        (&visual, own_policy),
        (&page, own_policy),
        (&notices_answer, api_policy.as_str()),
        (&studio, api_policy.as_str()),
        (&flags, api_policy.as_str()),
        (&health, api_policy.as_str()),
    ] {
        assert_eq!(answer.header("x-request-id"), Some("fixed-131"));
        assert_eq!(answer.header("vary"), Some(VARY));
        assert_eq!(answer.header("content-security-policy"), Some(route_policy));
        assert_eq!(
            answer.header("content-length").map(str::to_owned),
            Some(answer.body.len().to_string())
        );
        // Every one is session-bearing: health because the jar has a cookie.
        assert!(
            answer
                .header("cache-control")
                .is_some_and(|value| value.contains("no-store")),
            "{:?}",
            answer.headers
        );
        assert!(answer.header("set-cookie").is_none());
        assert!(answer.header("x-codevalanche-legacy-route").is_none());
    }
    assert!(fixture.upstream.requests().is_empty());
    assert!(fixture.relays().is_empty());
    assert_eq!(
        fixture.answers(),
        BTreeMap::from([
            ("feature_flags", 1),
            ("health", 1),
            ("page_frame", 1),
            ("studio_ui_state", 1),
            ("third_party_notices", 1),
            ("visual_frame", 1),
        ])
    );
}

#[test]
fn feature_flags_answer_the_settled_kill_switch_value() {
    let profile = Profile::new();
    let fixture = Fixture::canonical(&profile);
    fixture.publish(&[]);
    let mut bodies = Vec::new();
    for (seq, disabled) in [(1, false), (2, true), (3, false)] {
        remote_kill_switch(&fixture, seq, disabled);
        let answer = fixture.get("/api/codevalanche-desktop/feature-flags");
        assert_eq!(answer.status, 200);
        bodies.push(answer.body);
    }
    // The body follows the value settled at the time of each request.
    assert_ne!(bodies[0], bodies[1]);
    assert_eq!(bodies[0], bodies[2]);
    assert!(fixture.upstream.requests().is_empty());
    assert_eq!(fixture.answers(), BTreeMap::from([("feature_flags", 3)]));
}

#[test]
fn every_fallback_row_is_refused_exactly_once() {
    let profile = Profile::new();
    let canonical = profile.environment();
    let visual = "/api/codevalanche-desktop/visual-frame";

    // F1: the native-routes flag off is today's path.
    for flag in [None, Some("0"), Some("true")] {
        let fixture = Fixture::start(&canonical, flag, &profile.standalone, local_owner(), None);
        refused_once(&fixture, "GET", visual, "", None);
    }

    // F2: Node would not take the native domain owner.
    let mut node_backend = canonical.clone();
    node_backend.insert("CODEVALANCHE_DESKTOP_API_BACKEND".into(), "node".into());
    let fixture = Fixture::start(
        &node_backend,
        Some("1"),
        &profile.standalone,
        local_owner(),
        None,
    );
    refused_once(&fixture, "GET", visual, "", Some("profile_non_canonical"));
    let fixture = Fixture::start(
        &node_backend,
        Some("1"),
        &profile.standalone,
        local_owner(),
        None,
    );
    fixture.publish(&[("phoneCompanionRemoteDisabled", 1, json!(false))]);
    refused_once(
        &fixture,
        "GET",
        "/api/health",
        "",
        Some("profile_non_canonical"),
    );

    // F3: another method, HEAD, or a header Next varies on.
    for (method, headers) in [
        ("HEAD", ""),
        ("POST", ""),
        ("GET", "x-browser-workspace-policy: 1\r\n"),
        ("GET", "rsc: 1\r\n"),
    ] {
        let fixture = Fixture::canonical(&profile);
        refused_once(&fixture, method, visual, headers, Some("route_unknown"));
    }

    // F4: a signed-out jar, and a jar fenced by a sign-out in flight.
    let fixture = Fixture::start(
        &canonical,
        Some("1"),
        &profile.standalone,
        accounts_with(None),
        None,
    );
    refused_once(&fixture, "GET", visual, "", Some("session_absent"));
    let fixture = Fixture::canonical(&profile);
    fixture.jar.current(now_ms()).unwrap();
    assert!(fixture.call("POST", LOGOUT, "").refused_natively());
    refused_once(&fixture, "GET", visual, "", Some("session_fenced"));

    // F5: not the canonical token of this secret, or no longer valid.
    let foreign = mint_local_owner_cookie(
        "another-secret-of-thirty-two-characters",
        now_ms(),
        3_600_000,
    )
    .unwrap()
    .value;
    let fixture = Fixture::start(
        &canonical,
        Some("1"),
        &profile.standalone,
        accounts_with(Some(foreign)),
        None,
    );
    refused_once(&fixture, "GET", visual, "", Some("session_non_canonical"));
    let expired = mint_local_owner_cookie(SECRET, now_ms() - 7_200_000, 3_600_000)
        .unwrap()
        .value;
    let fixture = Fixture::start(
        &canonical,
        Some("1"),
        &profile.standalone,
        accounts_with(Some(expired)),
        None,
    );
    refused_once(&fixture, "GET", visual, "", Some("session_invalid"));

    // F6: a mirror Node could not load, and a watermark covering the token.
    let auth = profile.user_data.join("auth");
    fs::create_dir_all(&auth).unwrap();
    let mirror = auth.join("codevalanche-session-revocations.json");
    for (content, reason) in [
        ("{\"version\":1,", "revocation_unparseable"),
        ("{\"version\":3,\"revocations\":{}}", "revocation_version"),
        (
            &*format!(
                "{{\"version\":2,\"revocations\":{{}},\"integrityResetAtMs\":{}}}",
                now_ms() + 60_000
            ),
            "revocation_watermark_covers",
        ),
    ] {
        fs::write(&mirror, content).unwrap();
        let fixture = Fixture::canonical(&profile);
        refused_once(&fixture, "GET", visual, "", Some(reason));
    }
    fs::remove_file(&mirror).unwrap();

    // F7: ai-usage for another tenant (Node answers an audited 404).
    let fixture = Fixture::canonical(&profile);
    refused_once(
        &fixture,
        "GET",
        "/api/ai-usage?tenantId=another-tenant",
        "",
        Some("authz_non_allow"),
    );

    // F8: nothing settled for the current generation. With no generation at
    // all, health is refused and nothing wakes Node (decision D1 is gone).
    for path in ["/api/codevalanche-desktop/feature-flags", "/api/health"] {
        let fixture = Fixture::canonical(&profile);
        refused_once(&fixture, "GET", path, "", Some("live_state_unsettled"));
    }
    let fixture = Fixture::canonical(&profile);
    fixture.publish(&[("journalPreparation", 1, json!("ready"))]);
    refused_once(
        &fixture,
        "GET",
        "/api/codevalanche-desktop/feature-flags",
        "",
        Some("live_state_unsettled"),
    );

    // F9: a domain frame Node turns into a 500 (no tenant storage root).
    let mut no_workspace = canonical.clone();
    no_workspace.remove("CODEVALANCHE_WORKSPACE_ROOT");
    let fixture = Fixture::start(
        &no_workspace,
        Some("1"),
        &profile.standalone,
        local_owner(),
        None,
    );
    refused_once(
        &fixture,
        "GET",
        "/api/codevalanche/studio-ui-state",
        "",
        Some("domain_error"),
    );

    // F11: a phase-2 profile outside the proven ICU subset.
    let fixture = Fixture::canonical(&profile);
    fixture.publish(&[("icuProfile", 1, json!({"protocolVersion":1,"runtime":{}}))]);
    refused_once(
        &fixture,
        "GET",
        "/api/codevalanche/profile",
        "",
        Some("icu_out_of_subset"),
    );
    // Models: production admits no diagnostic and the catalogue logs one for
    // every request it may send, so it is refused before any live state or kernel
    // call (native_models.rs covers the rest); a provider key Node would report.
    let fixture = Fixture::canonical(&profile);
    refused_once(
        &fixture,
        "GET",
        "/api/codevalanche/models",
        "",
        Some("models_diagnostics"),
    );
    let mut with_key = canonical.clone();
    with_key.insert("OPENAI_API_KEY".into(), "test-openai".into());
    let fixture = Fixture::start(
        &with_key,
        Some("1"),
        &profile.standalone,
        local_owner(),
        None,
    );
    refused_once(
        &fixture,
        "GET",
        "/api/codevalanche/models",
        "",
        Some("models_credentials"),
    );
}
