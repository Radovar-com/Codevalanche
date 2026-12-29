use super::{fn7_auth, Demand, Demand::*, HeaderMap, HeaderValue, Method, BACKGROUND_DEMAND_HEADER};
use http::header::CONNECTION;

#[test]
fn only_a_known_passive_read_accepts_the_hint() {
    let mut headers = HeaderMap::new();
    headers.insert(BACKGROUND_DEMAND_HEADER, HeaderValue::from_static("background"));
    for path in [
        "/api/codevalanche-desktop/usage",
        "/api/codevalanche-desktop/providers/inventory",
        "/api/codevalanche-desktop/claude/accounts",
        "/api/codevalanche-desktop/codex/accounts",
        "/api/codevalanche-desktop/automations/tick",
        "/api/codevalanche/unread-notifications",
        "/api/codevalanche/workspaces/workspace/agent-coordination",
        "/api/codevalanche/workspaces/workspace/android-device",
    ] {
        assert_eq!(Demand::classify(&Method::GET, path, &headers), Background);
        assert_eq!(Demand::classify(&Method::POST, path, &headers), Ordinary);
        assert_eq!(Demand::classify(&Method::HEAD, path, &headers), Ordinary);
    }
    for path in [
        fn7_auth::routes::SESSION,
        "/api/codevalanche-desktop/automations",
        "/api/codevalanche/workspaces/workspace/projects/approvals",
        "/api/codevalanche/workspaces/workspace/projects/owner-cards",
        "/api/codevalanche/workspaces//agent-coordination",
        "/api/codevalanche/workspaces/a/b/agent-coordination",
        "/api/codevalanche/workspaces/a/b/android-device",
        "/api/codevalanche-desktop/android-device/shutdown",
        "/unclassified",
    ] {
        assert_eq!(Demand::classify(&Method::GET, path, &headers), Ordinary);
    }
    let quota = "/api/codevalanche-desktop/usage";
    headers.insert(CONNECTION, HeaderValue::from_static(BACKGROUND_DEMAND_HEADER));
    assert_eq!(Demand::classify(&Method::GET, quota, &headers), Ordinary);
    headers.remove(CONNECTION);
    headers.append(BACKGROUND_DEMAND_HEADER, HeaderValue::from_static("background"));
    assert_eq!(Demand::classify(&Method::GET, quota, &headers), Ordinary);
}

#[test]
fn reconnect_is_scoped_to_session_read_and_ambiguous_hints_are_ignored() {
    let path = fn7_auth::routes::SESSION;
    let mut headers = HeaderMap::new();
    let marker = HeaderValue::from_static("reconnect");
    headers.insert(BACKGROUND_DEMAND_HEADER, marker.clone());
    assert_eq!(Demand::classify(&Method::GET, path, &headers), Reconnect);
    assert_eq!(Demand::classify(&Method::POST, path, &headers), Ordinary);
    assert_eq!(Demand::classify(&Method::GET, "/api/codevalanche-desktop/usage", &headers), Ordinary);
    headers.insert(CONNECTION, HeaderValue::from_static(BACKGROUND_DEMAND_HEADER));
    assert_eq!(Demand::classify(&Method::GET, path, &headers), Ordinary);
    headers.remove(CONNECTION);
    headers.append(BACKGROUND_DEMAND_HEADER, marker);
    assert_eq!(Demand::classify(&Method::GET, path, &headers), Ordinary);
}
