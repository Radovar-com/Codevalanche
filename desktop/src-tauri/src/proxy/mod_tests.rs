//! Unit tests of the authenticated proxy, kept beside it so the proxy itself
//! stays within its size ceiling.

use super::*;
use super::forwarding::leaks_launch_token;
use http::header::{HOST, REFERER};

#[test]
fn only_native_inventory_receives_the_single_passive_display_hint() {
    let cx = context();
    let path = "/api/codevalanche-desktop/providers/inventory";
    let key = BACKGROUND_DEMAND_HEADER;
    let background = HeaderValue::from_static("background");
    let mut incoming = HeaderMap::new();
    incoming.insert(key, background.clone());
    incoming.insert("x-codevalanche-tenant-id", HeaderValue::from_static("untrusted"));
    incoming.insert(policy::LAUNCH_TOKEN_HEADER, HeaderValue::from_static("untrusted"));
    let native = |headers: &HeaderMap, route: &str| forwarding::build_native_headers(headers, &cx, &Method::GET, route, true);
    assert!(!forwarding::build_native_headers(&incoming, &cx, &Method::POST, path, true).contains_key(key));
    let passive = native(&incoming, path);
    assert_eq!(passive.get(key), Some(&background));
    assert!(!passive.contains_key("x-codevalanche-tenant-id"));
    assert_eq!(passive[policy::LAUNCH_TOKEN_HEADER], cx.launch_token);
    assert!(!native(&incoming, "/api/codevalanche-desktop/models").contains_key(key));
    assert!(!forwarding::build_upstream_headers(&incoming, &cx, true, None, None).contains_key(key));
    incoming.append(key, background.clone());
    assert!(!native(&incoming, path).contains_key(key));
    incoming.insert(key, HeaderValue::from_static("anything-else"));
    assert!(!native(&incoming, path).contains_key(key));
    incoming.insert(key, background);
    incoming.insert(http::header::CONNECTION, HeaderValue::from_static("x-codevalanche-demand"));
    assert!(!native(&incoming, path).contains_key(key));
    assert!(!native(&HeaderMap::new(), path).contains_key(key));
}

pub(super) fn context() -> ProxyContext {
    ProxyContext {
        sidecar_addr: "127.0.0.1:4200".parse().unwrap(),
        sidecar_authority: "127.0.0.1:4200".into(),
        sidecar_origin: "http://127.0.0.1:4200".into(),
        proxy_origin: "http://127.0.0.1:4300".into(),
        launch_token: "a".repeat(64),
        host_capability: "b".repeat(64),
        client_capability: ClientCapability::new("c".repeat(64), "d".repeat(64)),
        jar: Arc::new(SessionCookieJar::new(cookies::SessionAuthority::Accounts)),
        max_request_bytes: 1024,
        concurrency: Arc::new(Semaphore::new(4)),
        lifecycle_concurrency: Arc::new(Semaphore::new(LIFECYCLE_CONCURRENCY)),
        browser_handoff_concurrency: Arc::new(Semaphore::new(BROWSER_HANDOFF_CONCURRENCY)),
        browser_handoff_control_concurrency: Arc::new(Semaphore::new(BROWSER_HANDOFF_CONTROL_CONCURRENCY)),
        connections: Arc::new(Semaphore::new(4)),
        client_header_read_timeout: DEFAULT_CLIENT_HEADER_READ_TIMEOUT,
        sidecar_status: None,
        restart_grace: SIDECAR_RESTART_GRACE,
        node_demand: None,
        static_studio: None,
        http_ingress: None,
        browser: None,
        state_notifications: None,
    }
}

/// ITEM 11, THE PROXY HALF. Before the supervisor existed every one of
/// these answered `502 sidecar_unavailable` and the Studio had no way to
/// tell a shell that was coming back from one that was gone for good.
#[test]
fn an_unreachable_sidecar_is_classified_by_what_the_supervisor_is_doing() {
    use crate::sidecar_supervisor::{SidecarPhase, SidecarReason, SidecarStatus};

    // No supervisor at all: unchanged behaviour, and nothing waits.
    assert_eq!(classify_unreachable(None), UnreachableSidecar::Unavailable);

    let classify = |phase| {
        let status = SidecarStatus::pinned(phase, SidecarReason::ProcessExit);
        classify_unreachable(Some(&status))
    };
    assert_eq!(
        classify(SidecarPhase::Restarting),
        UnreachableSidecar::Recovering
    );
    assert_eq!(
        classify(SidecarPhase::Starting),
        UnreachableSidecar::Recovering
    );
    assert_eq!(
        classify(SidecarPhase::Dead),
        UnreachableSidecar::Unrecoverable
    );
    assert_eq!(
        classify(SidecarPhase::Stopped),
        UnreachableSidecar::Unavailable
    );
    assert_eq!(
        classify(SidecarPhase::Healthy),
        UnreachableSidecar::Unavailable
    );
}

/// The classification reads the LIVE supervisor status, so a request that
/// arrives during a restart sees `restarting` and not the phase the proxy
/// was started with.
#[test]
fn the_classification_follows_the_live_supervisor_status() {
    let status = Arc::new(crate::sidecar_supervisor::SidecarStatus::default());
    // A freshly defaulted status is `starting`, which is a recovery.
    assert_eq!(
        classify_unreachable(Some(status.as_ref())),
        UnreachableSidecar::Recovering
    );
}

#[test]
fn each_unreachable_answer_carries_its_own_typed_code_and_status() {
    let unavailable = unreachable_refusal(UnreachableSidecar::Unavailable, None);
    assert_eq!(unavailable.status(), StatusCode::BAD_GATEWAY);
    assert!(unavailable.headers().get(http::header::RETRY_AFTER).is_none());

    let recovering = unreachable_refusal(UnreachableSidecar::Recovering, None);
    assert_eq!(recovering.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        recovering.headers().get(http::header::RETRY_AFTER),
        Some(&HeaderValue::from_static("1")),
        "a recovering shell must tell the renderer to come back"
    );

    let unrecoverable = unreachable_refusal(UnreachableSidecar::Unrecoverable, None);
    assert_eq!(unrecoverable.status(), StatusCode::SERVICE_UNAVAILABLE);
    // Never cached: the answer is about right now.
    for response in [&unavailable, &recovering, &unrecoverable] {
        assert_eq!(
            response.headers().get(CACHE_CONTROL),
            Some(&HeaderValue::from_static("no-store"))
        );
    }
}

/// OWNER DECISION, 2026-09-21: the application stays open after the restart
/// budget is exhausted, so the window has to show something a person can
/// act on. A NAVIGATION gets the page; everything else keeps the typed code
/// the renderer parses, and the status is the same 503 either way.
#[test]
fn a_window_asking_for_a_page_gets_words_and_everything_else_keeps_the_code() {
    let page = unreachable_refusal(
        UnreachableSidecar::Unrecoverable,
        Some(PageLanguage::English),
    );
    assert_eq!(page.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        page.headers().get(http::header::CONTENT_TYPE),
        Some(&HeaderValue::from_static("text/html; charset=utf-8"))
    );
    assert_eq!(
        page.headers().get(CACHE_CONTROL),
        Some(&HeaderValue::from_static("no-store"))
    );

    // The two states that CAN still change by themselves never become a
    // page: a renderer polling through a restart must keep parsing a code.
    for kind in [
        UnreachableSidecar::Unavailable,
        UnreachableSidecar::Recovering,
    ] {
        let response = unreachable_refusal(kind, Some(PageLanguage::English));
        assert_eq!(
            response.headers().get(http::header::CONTENT_TYPE),
            Some(&HeaderValue::from_static("text/plain; charset=utf-8")),
            "{kind:?} is not terminal and must stay machine-readable"
        );
    }
}

/// The words the user reads, with nothing from inside the machine in them.
///
/// "Restart Sidecar" is allowed exactly once and only as the NAME OF THE
/// MENU ITEM the reader has to click; everything else — the status code,
/// the phase strings, the typed refusal codes, the process names — must not
/// be there. Owner rule: user-facing text carries no error codes and no
/// internal names.
///
/// EXTENDED 2026-09-21, SECOND ROUND. The page's instruction now leads with
/// its own control rather than with a menu the reader may not be able to
/// see, so the two new sentences are pinned verbatim here and the
/// forbidden-word scan runs over the restarting variant as well. Nothing
/// that was asserted before is asserted less.
#[test]
fn the_service_stopped_page_speaks_to_a_person_and_not_to_an_engineer() {
    let page = service_stopped_page();
    assert!(page.contains("<!DOCTYPE html"));
    assert!(page.contains("background service stopped"));
    // N2 S1 (13 Oct 2026): the menu row is named only where it is still
    // on screen, the macOS menu bar; elsewhere this page replaced it.
    assert_eq!(
        page.contains("Restart Sidecar"),
        cfg!(target_os = "macos"),
        "the page must name the menu item only where the reader can see it"
    );

    // The instruction, in the order a reader can follow on any platform:
    // the control first, closing and reopening second, the menu as the
    // other way of doing the same thing.
    assert!(
        page.contains(SERVICE_STOPPED_LEAD),
        "the page must lead with the control and with closing the app"
    );
    assert!(
        page.contains("Restart the background service"),
        "the control must say what it does"
    );
    assert_eq!(
        page.contains("Wherever the menu is on screen, <b>Help &#9656; Restart Sidecar</b> does the same thing."),
        cfg!(target_os = "macos"),
        "the page keeps naming the other way where there is one"
    );
    assert!(
        SERVICE_STOPPED_LEAD.find("button below")
            < SERVICE_STOPPED_LEAD.find("close and reopen the app"),
        "the control is offered before the reader is told to close the app"
    );

    // Strip the one allowed occurrence, then nothing internal may remain —
    // in either version of the page.
    for words in [page.to_owned(), service_restarting_page()] {
        let remainder = words.replace("Restart Sidecar", "").to_ascii_lowercase();
        for forbidden in [
            "sidecar",
            "503",
            "502",
            "restart_limit",
            "sidecar_restart_limit_reached",
            "proxy",
            "node.exe",
            "panic",
            "stack trace",
            "at codevalanche",
            "supervisor",
            "exit code",
        ] {
            assert!(
                !remainder.contains(forbidden),
                "the page shows the user {forbidden:?}"
            );
        }
    }
}

/// The page carries ONE control, it is a link, and it points at a path on
/// the address the document itself came from.
///
/// A same-origin relative path is the whole security posture of the
/// control: no scheme, no host, nothing that could be re-pointed at another
/// machine by editing one attribute.
#[test]
fn the_stopped_page_carries_one_control_and_no_other_destination() {
    let page = service_stopped_page();
    assert_eq!(
        page.matches("href=").count(),
        1,
        "one control, and nothing else that names a destination"
    );
    assert!(
        page.contains(&format!("href=\"{SERVICE_RESTART_PATH}\"")),
        "the control must point at the path the shell answers itself"
    );
    assert!(SERVICE_RESTART_PATH.starts_with('/'));
    assert!(!SERVICE_RESTART_PATH.starts_with("//"));
    assert!(!SERVICE_RESTART_PATH.contains(':'));
    // Nothing is fetched, so the policy did not have to be widened for it.
    assert!(page.contains("script-src 'none'"));
    assert!(page.contains("form-action 'none'"));
    assert!(!page.contains("src="));
}

/// The restarting answer is the SAME page with one line replaced.
#[test]
fn the_restarting_page_changes_exactly_one_line() {
    let stopped = service_stopped_page();
    assert_eq!(
        stopped.matches(SERVICE_STOPPED_LEAD).count(),
        1,
        "the line that changes must occur exactly once, or the swap is a guess"
    );
    let restarting = service_restarting_page();
    assert!(!restarting.contains(SERVICE_STOPPED_LEAD));
    assert!(restarting.contains(SERVICE_RESTARTING_LEAD));
    assert_eq!(
        restarting,
        stopped.replace(SERVICE_STOPPED_LEAD, SERVICE_RESTARTING_LEAD),
        "nothing else about the page may differ"
    );
    // The control is still there, and still the only destination.
    assert_eq!(restarting.matches("href=").count(), 1);
}

/// Only a window may ask for a recovery, and a launch with no recovery
/// wired answers the same page it would have answered anyway.
#[test]
fn the_restart_path_answers_a_window_and_refuses_everything_else() {
    let context = context();

    let mut navigating = HeaderMap::new();
    navigating.insert(
        http::header::ACCEPT,
        HeaderValue::from_static("text/html,application/xhtml+xml"),
    );

    // No handle registered for this origin: nothing to recover, so the page
    // as it always reads, with the status it always had.
    let unwired = service_restart_answer(&context, &Method::GET, &navigating);
    assert_eq!(unwired.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        unwired.headers().get(http::header::CONTENT_TYPE),
        Some(&HeaderValue::from_static("text/html; charset=utf-8"))
    );

    // A subresource, a script's fetch, a POST: a typed code, and the shell
    // is asked for nothing.
    let mut fetching = HeaderMap::new();
    fetching.insert(http::header::ACCEPT, HeaderValue::from_static("*/*"));
    let silent = HeaderMap::new();
    for (method, headers) in [
        (Method::GET, &fetching),
        (Method::POST, &navigating),
        (Method::GET, &silent),
    ] {
        let refused = service_restart_answer(&context, &method, headers);
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            refused.headers().get(http::header::CONTENT_TYPE),
            Some(&HeaderValue::from_static("text/plain; charset=utf-8")),
            "a non-navigation must stay machine-readable"
        );
    }
}

/// The two answers that send the window somewhere both name the startup URL
/// on this proxy's own origin, and neither is cacheable.
#[test]
fn a_recovery_sends_the_window_back_to_the_startup_url() {
    let context = context();
    let expected = format!("{}/studio", context.proxy_origin);

    let restarting = service_restarting_response(&context, PageLanguage::English);
    assert_eq!(restarting.status(), StatusCode::OK);
    assert_eq!(
        restarting
            .headers()
            .get(HeaderName::from_static("refresh"))
            .and_then(|value| value.to_str().ok()),
        Some(format!("1; url={expected}").as_str()),
        "the window must walk back to the workspace by itself"
    );
    assert_eq!(
        restarting.headers().get(CACHE_CONTROL),
        Some(&HeaderValue::from_static("no-store"))
    );

    let redirect = studio_redirect(&context);
    assert_eq!(redirect.status(), StatusCode::FOUND);
    assert_eq!(
        redirect.headers().get(LOCATION).and_then(|value| value.to_str().ok()),
        Some(expected.as_str())
    );
    assert_eq!(
        redirect.headers().get(CACHE_CONTROL),
        Some(&HeaderValue::from_static("no-store"))
    );
}

/// Only a top-level navigation gets the page. Keyed on what the engine
/// actually sends, so a `fetch` that is polling through the failure still
/// receives the typed code.
#[test]
fn only_a_top_level_navigation_counts_as_a_window_asking_for_a_page() {
    let accepting = |value: &'static str| {
        let mut headers = HeaderMap::new();
        headers.insert(http::header::ACCEPT, HeaderValue::from_static(value));
        headers
    };

    // What WebView2/Chromium sends for a document navigation.
    assert!(is_document_navigation(
        &Method::GET,
        &accepting("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
    ));
    assert!(is_document_navigation(
        &Method::GET,
        &accepting("text/html; charset=utf-8")
    ));

    // Subresources and application traffic.
    for accept in [
        "*/*",
        "application/json",
        "text/css,*/*;q=0.1",
        "image/avif,image/webp,*/*",
        "text/event-stream",
        "application/xhtml+xml,text/html",
    ] {
        let mut headers = HeaderMap::new();
        headers.insert(
            http::header::ACCEPT,
            HeaderValue::from_str(accept).expect("test header"),
        );
        assert!(
            !is_document_navigation(&Method::GET, &headers),
            "{accept:?} is not a document navigation"
        );
    }

    // No `Accept` at all, and a method that cannot be a navigation.
    assert!(!is_document_navigation(&Method::GET, &HeaderMap::new()));
    assert!(!is_document_navigation(
        &Method::POST,
        &accepting("text/html,*/*;q=0.8")
    ));
}

#[test]
fn a_forging_page_loses_every_credential_header_it_supplied() {
    let mut incoming = HeaderMap::new();
    incoming.insert(
        COOKIE,
        HeaderValue::from_static("a=1; codevalanche_session=forged"),
    );
    incoming.insert(
        HeaderName::from_static("x-codevalanche-desktop-launch-token"),
        HeaderValue::from_static("forged"),
    );
    incoming.insert(
        HeaderName::from_static("authorization"),
        HeaderValue::from_static("Bearer forged"),
    );
    incoming.insert(ORIGIN, HeaderValue::from_static("https://evil.example"));
    incoming.insert(REFERER, HeaderValue::from_static("https://evil.example/x"));

    let context = context();
    let forwarded = build_upstream_headers(&incoming, &context, true, Some("real"), None);

    assert_eq!(forwarded.get(HOST).unwrap(), "127.0.0.1:4200");
    assert_eq!(forwarded.get(ORIGIN).unwrap(), "http://127.0.0.1:4200");
    assert!(forwarded.get(REFERER).is_none());
    assert!(forwarded.get("authorization").is_none());
    assert_eq!(
        forwarded.get(COOKIE).unwrap(),
        "a=1; codevalanche_session=real"
    );
    assert_eq!(
        forwarded.get(policy::LAUNCH_TOKEN_HEADER).unwrap(),
        &"a".repeat(64)
    );
}

#[test]
fn an_unprotected_route_travels_without_the_launch_token() {
    let context = context();
    let forwarded =
        build_upstream_headers(&HeaderMap::new(), &context, false, Some("real"), None);
    assert!(forwarded.get(policy::LAUNCH_TOKEN_HEADER).is_none());
    assert_eq!(forwarded.get(COOKIE).unwrap(), "codevalanche_session=real");
}

#[test]
fn a_same_origin_referer_moves_onto_the_sidecar_origin() {
    let mut incoming = HeaderMap::new();
    incoming.insert(
        REFERER,
        HeaderValue::from_static("http://127.0.0.1:4300/studio/chat"),
    );
    let forwarded = build_upstream_headers(&incoming, &context(), true, None, None);
    assert_eq!(
        forwarded.get(REFERER).unwrap(),
        "http://127.0.0.1:4200/studio/chat"
    );
}

#[test]
fn an_upgrade_request_rebuilds_the_connection_headers_it_needs() {
    let mut incoming = HeaderMap::new();
    incoming.insert(CONNECTION, HeaderValue::from_static("keep-alive, Upgrade"));
    incoming.insert(UPGRADE, HeaderValue::from_static("websocket"));
    incoming.insert(
        HeaderName::from_static("sec-websocket-key"),
        HeaderValue::from_static("dGhlIHNhbXBsZSBub25jZQ=="),
    );
    let forwarded =
        build_upstream_headers(&incoming, &context(), false, None, Some("websocket"));
    assert_eq!(forwarded.get(CONNECTION).unwrap(), "Upgrade");
    assert_eq!(forwarded.get(UPGRADE).unwrap(), "websocket");
    assert_eq!(
        forwarded.get("sec-websocket-key").unwrap(),
        "dGhlIHNhbXBsZSBub25jZQ=="
    );
}

#[test]
fn a_header_carrying_the_launch_token_never_returns_to_the_page() {
    let token = "a".repeat(64);
    assert!(leaks_launch_token(
        &HeaderName::from_static("x-codevalanche-desktop-launch-token"),
        &HeaderValue::from_static("anything"),
        &token,
    ));
    assert!(leaks_launch_token(
        &HeaderName::from_static("x-debug-echo"),
        &HeaderValue::from_str(&format!("saw {token} here")).unwrap(),
        &token,
    ));
    assert!(!leaks_launch_token(
        &HeaderName::from_static("content-type"),
        &HeaderValue::from_static("text/html"),
        &token,
    ));
}

/// 27 Nov 2026, drum-40 on 1.1.75.3 and 1.1.76: "Restart to update" answered
/// `update_activity_unavailable` although the census was bound, because the
/// shell's own census call (`BackendLifecycleControl::observe_update_idle`,
/// `sidecar_http::request_private_get_json`) was reshaped by the proxy like a
/// page request (Origin and the jar's Cookie added, the admission header
/// dropped) and FN-7 refused it as `fn7_private_caller`. This crosses the real
/// hop: the exact header block the native caller writes, the proxy's own
/// shaping, then FN-7's own admission.
#[test]
fn the_shells_update_census_reaches_fn7_as_a_private_caller_and_a_page_does_not() {
    let path = "/api/codevalanche-desktop/update/idle";
    let admission = "e".repeat(64);
    let context = context();
    context.jar.adopt("synthetic-session-value", None);
    let fn7 = crate::native_route_fn7::NativeFn7::new(
        codevalanche_desktop_domain_api::Router::new(),
        context.launch_token.clone(),
        admission.clone(),
    );
    // What `request_private_get_json` writes (sidecar_http.rs).
    let mut census = HeaderMap::new();
    census.insert(HOST, HeaderValue::from_static("127.0.0.1:4300"));
    census.insert("accept", HeaderValue::from_static("application/json"));
    census.insert("cache-control", HeaderValue::from_static("no-store"));
    census.insert(HeaderName::from_static(HOST_CAPABILITY_HEADER), HeaderValue::from_str(&context.host_capability).unwrap());
    census.insert(HeaderName::from_static(policy::LAUNCH_TOKEN_HEADER), HeaderValue::from_str(&context.launch_token).unwrap());
    census.insert(HeaderName::from_static(policy::ADMISSION_HEADER), HeaderValue::from_str(&admission).unwrap());
    let shaped = forwarding::build_native_headers(&census, &context, &Method::GET, path, policy::should_inject_launch_token(path));
    assert!(!shaped.contains_key(http::header::ORIGIN), "the census must not gain an Origin: {shaped:?}");
    assert!(!shaped.contains_key(http::header::COOKIE), "the census must not gain the jar's Cookie");
    assert_eq!(fn7.admit_headers("GET", path, &shaped), Ok(()));

    // The same route asked by a page (no host capability): still refused.
    let mut page = census.clone();
    page.remove(HOST_CAPABILITY_HEADER);
    let shaped = forwarding::build_native_headers(&page, &context, &Method::GET, path, policy::should_inject_launch_token(path));
    assert_eq!(fn7.admit_headers("GET", path, &shaped), Err("fn7_private_caller"));

    // A page that also carries its own Origin keeps it, and stays refused.
    let mut page = census.clone();
    page.insert(http::header::ORIGIN, HeaderValue::from_str(&context.proxy_origin).unwrap());
    let shaped = forwarding::build_native_headers(&page, &context, &Method::GET, path, policy::should_inject_launch_token(path));
    assert_eq!(fn7.admit_headers("GET", path, &shaped), Err("fn7_private_caller"));
}

#[test]
fn the_windows_command_id_reaches_the_engine_on_a_post_and_never_a_scope() {
    let cx = context();
    let path = "/api/codevalanche-desktop/agent/runs/run_1/cancel";
    let mut incoming = HeaderMap::new();
    incoming.insert(forwarding::COMMAND_ID_HEADER, HeaderValue::from_static("cmd_stop_0001"));
    incoming.insert(forwarding::COMMAND_SCOPE_HEADER, HeaderValue::from_static("device:forged"));
    incoming.insert(in_process::WEB_CATALOG, HeaderValue::from_static("1"));
    let browser = forwarding::build_native_headers(&incoming, &cx, &Method::GET, crate::native_route_extensions::agents::COMPANION, true);
    assert!(!browser.contains_key(in_process::WEB_CATALOG));
    let native = forwarding::build_native_headers(&incoming, &cx, &Method::POST, path, true);
    assert_eq!(native.get(forwarding::COMMAND_ID_HEADER).unwrap(), "cmd_stop_0001");
    assert!(!native.contains_key(forwarding::COMMAND_SCOPE_HEADER), "the window cannot pick a sender scope");
    assert!(!forwarding::build_native_headers(&incoming, &cx, &Method::GET, path, true).contains_key(forwarding::COMMAND_ID_HEADER));
    incoming.append(forwarding::COMMAND_ID_HEADER, HeaderValue::from_static("cmd_other_002"));
    assert!(!forwarding::build_native_headers(&incoming, &cx, &Method::POST, path, true).contains_key(forwarding::COMMAND_ID_HEADER), "two ids are none");
}
