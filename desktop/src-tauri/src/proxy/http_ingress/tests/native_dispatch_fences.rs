//! Session changes, fences and sign-out around a native call, and the proxy's
//! own limits (split out of native_dispatch.rs by topic).
use super::*;

#[cfg(unix)]
#[test]
fn a_change_during_the_domain_call_discards_its_answer() {
    // F10, the jar: a sign-out passes the proxy while the call runs.
    let profile = Profile::new();
    let fixture = Fixture::canonical(&profile);
    fixture.publish(&[("phoneCompanionRemoteDisabled", 1, json!(false))]);
    fixture.jar.current(now_ms()).unwrap();
    let answer = blocked_feature_flags(&fixture, &profile, || {
        assert!(fixture.call("POST", LOGOUT, "").refused_natively());
    });
    assert!(answer.refused_natively());
    // Neither the sign-out nor the discarded read reaches Node any more. The
    // refused sign-out still fenced the value the read was admitted with, so
    // the read is discarded as fenced (it relayed as `state_changed`).
    assert!(fixture.upstream.requests().is_empty(), "a request reached Node");
    assert_eq!(fixture.relays(), BTreeMap::from([("session_fenced", 1)]));

    // F10, the live state: the jar replaced, then the kill switch moving.
    for change in ["jar", "kill_switch"] {
        let fixture = Fixture::canonical(&profile);
        fixture.publish(&[("phoneCompanionRemoteDisabled", 1, json!(false))]);
        fixture.jar.current(now_ms()).unwrap();
        let answer = blocked_feature_flags(&fixture, &profile, || match change {
            "jar" => fixture.jar.clear(),
            _ => remote_kill_switch(&fixture, 2, true),
        });
        // A read whose state moved is read again in place (owner, 8 Nov
        // 2026): answered natively, never relayed to Node.
        assert_eq!(answer.status, 200, "{change}: {}", String::from_utf8_lossy(&answer.body));
        assert!(!answer.refused_natively(), "{change}");
        assert!(fixture.upstream.requests().is_empty(), "{change}");
        assert!(fixture.relays().is_empty(), "{change}: {:?}", fixture.relays());
        assert_eq!(fixture.answers(), BTreeMap::from([("feature_flags", 1)]), "{change}");
    }
}

#[test]
fn a_sign_out_fences_the_jar_until_its_deletion_cookie() {
    let profile = Profile::new();
    let fixture = Fixture::canonical(&profile);
    let visual = "/api/codevalanche-desktop/visual-frame";
    assert_eq!(fixture.get(visual).status, 200);
    assert!(fixture.upstream.requests().is_empty());

    // Every spelling Next routes under `/auth/` fences; a GET does not.
    for (method, path) in [
        ("POST", LOGOUT),
        ("POST", "/api/creator/auth/logout"),
        ("DELETE", "/api/codevalanche/%61uth/logout"),
        ("POST", "/api/codevalanche/AUTH%2Flogout"),
    ] {
        let fixture = Fixture::canonical(&profile);
        assert_eq!(fixture.get(visual).status, 200);
        let _ = fixture.call(method, path, "");
        let fenced = fixture.get(visual);
        assert!(fenced.refused_natively(), "{method} {path}");
        assert_eq!(
            fixture.relays().get("session_fenced"),
            Some(&1),
            "{method} {path}"
        );
    }
    let unfenced = Fixture::canonical(&profile);
    let _ = unfenced.call("GET", "/api/codevalanche/auth/session", "");
    assert_eq!(unfenced.get(visual).status, 200);
    assert!(unfenced.get(visual).header("x-request-id").is_some());
    assert_eq!(unfenced.answers(), BTreeMap::from([("visual_frame", 2)]));
    // An `/auth/` write the proxy refuses never reaches Node, so it fences
    // nothing: one the gate refuses, and one whose declared body is too large.
    let refused = Fixture::canonical(&profile);
    assert_eq!(refused.get(visual).status, 200);
    let gate = refused.call("POST", "/api/codevalanche/auth/session", "Sec-Fetch-Site: cross-site\r\n");
    assert_eq!(gate.status, 403);
    let oversized = refused.call("DELETE", "/api/codevalanche/auth/logout", "Content-Length: 300000000\r\n");
    assert_eq!(oversized.status, 413);
    let answer = refused.get(visual);
    assert_eq!(answer.status, 200);
    assert!(!answer.refused_natively());
    assert!(refused.upstream.requests().is_empty());
    assert!(refused.relays().is_empty());
    assert_eq!(refused.answers(), BTreeMap::from([("visual_frame", 2)]));

    // A sign-out no route answers is refused here and never reaches Node; the
    // value it carried stays fenced. Node's deletion cookie once lifted the
    // fence; with no Node, only a new value does.
    assert!(fixture.call("POST", LOGOUT, "").refused_natively());
    assert!(fixture.get(visual).refused_natively());
    assert_eq!(fixture.relays(), BTreeMap::from([("session_fenced", 1)]));
    fixture.jar.clear();
    fixture.jar.current(now_ms()).unwrap();
    let answer = fixture.get(visual);
    assert_eq!(answer.status, 200);
    assert!(!answer.refused_natively());
    assert_eq!(fixture.answers(), BTreeMap::from([("visual_frame", 2)]));
    assert!(fixture.upstream.requests().is_empty(), "a request reached Node");
}

#[cfg(unix)]
#[test]
fn the_permit_is_held_while_the_native_call_runs() {
    let profile = Profile::new();
    let fixture = Fixture::start(
        &profile.environment(),
        Some("1"),
        &profile.standalone,
        local_owner(),
        Some(1),
    );
    fixture.publish(&[("phoneCompanionRemoteDisabled", 1, json!(false))]);
    let mut waiting = None;
    let flags = blocked_feature_flags(&fixture, &profile, || {
        let stream = fixture.connect("GET", "/api/codevalanche-desktop/visual-frame", "");
        stream
            .set_read_timeout(Some(Duration::from_millis(500)))
            .unwrap();
        let mut probe = [0; 1];
        assert!(
            (&stream).read(&mut probe).is_err(),
            "answered while the only permit was held"
        );
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        waiting = Some(stream);
    });
    assert_eq!(flags.status, 200);
    assert!(!flags.refused_natively());
    let answer = Answer::read(waiting.unwrap());
    assert_eq!(answer.status, 200);
    assert!(fixture.upstream.requests().is_empty());
    assert_eq!(
        fixture.answers(),
        BTreeMap::from([("feature_flags", 1), ("visual_frame", 1)])
    );
}

#[test]
fn the_proxy_stays_within_its_line_ceiling() {
    let source = include_str!("../../../../../../desktop/src-tauri/src/proxy/mod.rs");
    assert!(source.lines().count() <= 1496);
}

#[test]
fn a_fence_taken_outside_the_proxy_holds_until_the_jar_is_cleared() {
    // The jar's side of decision D3: a fence taken past the proxy, as the
    // account broker's `destroy_session` takes one before it posts the logout
    // to Node, is refused from then on until the jar is cleared. This harness does
    // not compile the broker; that it takes the fence before its post is
    // proved by the src-tauri test
    // `private_logout_fences_native_admission_from_before_its_post_until_the_jar_clears`
    // (account_auth_backend_tests/guest_repair.rs).
    let profile = Profile::new();
    // Node's mirror loads and does not list the token: its revocation stayed
    // in memory because the mirror write failed.
    let auth = profile.user_data.join("auth");
    fs::create_dir_all(&auth).unwrap();
    fs::write(
        auth.join("codevalanche-session-revocations.json"),
        "{\"version\":2,\"revocations\":{}}",
    )
    .unwrap();
    let account = |at: u64| {
        mint_local_owner_cookie(SECRET, at, 3_600_000)
            .unwrap()
            .value
    };
    let fixture = Fixture::start(
        &profile.environment(),
        Some("1"),
        &profile.standalone,
        accounts_with(Some(account(now_ms()))),
        None,
    );
    let visual = "/api/codevalanche-desktop/visual-frame";
    // The mirror alone admits the token.
    let answer = fixture.get(visual);
    assert_eq!(answer.status, 200);
    assert!(!answer.refused_natively());
    let fence = fixture.jar.fence_revocation();
    // Node revoked in memory and has not answered: the GET is refused.
    assert!(fixture.get(visual).refused_natively());
    assert_eq!(fixture.relays(), BTreeMap::from([("session_fenced", 1)]));
    // Node answered (here without a deletion) and the broker released the
    // fence: the value it carried stays fenced until the jar is reset.
    drop(fence);
    assert!(fixture.get(visual).refused_natively());
    assert_eq!(fixture.relays(), BTreeMap::from([("session_fenced", 2)]));
    // `clear()`: the signed-out refusal.
    fixture.jar.clear();
    assert!(fixture.get(visual).refused_natively());
    assert_eq!(
        fixture.relays(),
        BTreeMap::from([("session_absent", 1), ("session_fenced", 2)])
    );
    // A later sign-in is a value no sign-out carried.
    fixture.jar.adopt(account(now_ms() + 1), None);
    let answer = fixture.get(visual);
    assert_eq!(answer.status, 200);
    assert!(!answer.refused_natively());
    assert_eq!(fixture.answers(), BTreeMap::from([("visual_frame", 2)]));
    assert!(fixture.upstream.requests().is_empty(), "a request reached Node");
}

#[cfg(feature = "native-route-test-hooks")]
#[test]
fn a_panic_in_the_native_path_is_refused_with_native_internal() {
    // F12: no input makes the domain call panic, so the harness seam does.
    let profile = Profile::new();
    let environment = profile.environment();
    let upstream = Upstream::start();
    let mut native =
        NativeRoutesConfig::from_values(Some("1"), &environment, Some(&profile.standalone))
            .unwrap();
    native.before_domain_call = Some(|route| panic!("injected panic before {route:?}"));
    let ingress = HttpIngress::from_values(Some("1"), &environment)
        .unwrap()
        .with_native_routes(Some(native));
    let config = ProxyConfig::new(&upstream.origin, "a".repeat(64))
        .with_http_ingress(Some(ingress.clone()));
    let jar = Arc::new(local_owner());
    let proxy = AuthenticatedProxy::start(config, jar.clone()).unwrap();
    let fixture = Fixture {
        live: register_for(proxy.origin()),
        proxy,
        ingress,
        upstream,
        jar,
    };
    for _ in 0..2 {
        assert!(fixture.get("/api/codevalanche-desktop/visual-frame").refused_natively());
    }
    assert!(fixture.upstream.requests().is_empty(), "a request reached Node");
    assert_eq!(fixture.relays(), BTreeMap::from([("native_internal", 2)]));
    assert!(fixture.answers().is_empty());
}

#[test]
fn a_value_adopted_during_sign_out_stays_fenced_after_the_guard_drops() {
    let jar = Arc::new(SessionCookieJar::new(SessionAuthority::Accounts));
    let check = |expected: &str, blocked: bool| {
        let (value, _, fenced) = jar.native_snapshot(1).expect("an adopted value");
        assert_eq!(value, expected);
        assert_eq!(fenced, blocked);
    };

    jar.adopt("synthetic-before", None);
    check("synthetic-before", false);
    let guard = jar.fence_revocation();
    check("synthetic-before", true);
    jar.clear();
    assert!(jar.native_snapshot(1).is_none());
    jar.adopt("synthetic-during", None);
    check("synthetic-during", true);

    // Releasing the guard cannot make the replacement admissible.
    drop(guard);
    check("synthetic-during", true);
    jar.adopt("synthetic-during", None);
    check("synthetic-during", true);
    jar.adopt("synthetic-after", None);
    check("synthetic-after", false);
}
