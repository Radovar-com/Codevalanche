//! `upstreamSession.mjs`: the desktop's own "no usable session" refusals,
//! answered to the phone as the one retriable `desktop_session_unavailable`.
//!
//! Device authentication already succeeded when an engine call is made, so a
//! 401 from the desktop means its session is gone (a reconnect fixes it), not
//! the phone's; behind the native proxy, its identified `proxy_client_unauthorized`
//! 403 and its own `native_route_unavailable` 503 for `session_absent` /
//! `session_fenced` mean the same. The refusal's body is never relayed: it
//! may name provider or session detail. Every other answer passes unchanged.
use bytes::Bytes;
use serde_json::Value;

use crate::policy::dispatch::EngineResponse;

const NATIVE_NO_SESSION: [&str; 2] = ["session_absent", "session_fenced"];

/// `normalizeDesktopSessionResponse(response, managedProxy)`.
pub fn normalize_desktop_session(response: EngineResponse, managed_proxy: bool) -> EngineResponse {
    let refused = || serde_json::from_slice::<Value>(&response.body).ok();
    let unavailable = match response.status {
        401 => true,
        403 if managed_proxy => refused().is_some_and(|body| body["error"] == "proxy_client_unauthorized"),
        503 if managed_proxy => refused().is_some_and(|body| {
            body["error"] == "native_route_unavailable"
                && body["reason"].as_str().is_some_and(|reason| NATIVE_NO_SESSION.contains(&reason))
        }),
        _ => false,
    };
    if !unavailable {
        return response;
    }
    EngineResponse {
        status: 503,
        content_type: Some("application/json".into()),
        body: Bytes::from_static(br#"{"ok":false,"error":"desktop_session_unavailable"}"#),
        command_replayed: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(status: u16, body: &str) -> EngineResponse {
        EngineResponse { status, content_type: Some("application/json".into()), body: Bytes::from(body.to_owned()), command_replayed: false }
    }
    const UNAVAILABLE: &[u8] = br#"{"ok":false,"error":"desktop_session_unavailable"}"#;

    // upstream-session-reconnect.test.mjs, test 1: a desktop 401 is retriable.
    #[test]
    fn a_desktop_401_is_the_retriable_session_refusal_without_its_body() {
        for managed in [false, true] {
            let out = normalize_desktop_session(answer(401, r#"{"error":"secret detail"}"#), managed);
            assert_eq!((out.status, out.body.as_ref()), (503, UNAVAILABLE));
        }
    }

    // test 2: only the proxy's identified 403 is retriable; denials stay 403.
    #[test]
    fn only_the_native_proxys_identified_403_is_retriable() {
        let out = normalize_desktop_session(answer(403, r#"{"ok":false,"error":"proxy_client_unauthorized"}"#), true);
        assert_eq!((out.status, out.body.as_ref()), (503, UNAVAILABLE));
        let out = normalize_desktop_session(answer(403, r#"{"ok":false,"error":"proxy_client_unauthorized"}"#), false);
        assert_eq!(out.status, 403);
        let out = normalize_desktop_session(answer(403, r#"{"ok":false,"error":"operation_denied"}"#), true);
        assert_eq!((out.status, out.body.as_ref()), (403, br#"{"ok":false,"error":"operation_denied"}"#.as_ref()));
    }

    // test 3: the proxy's own no-session 503s; other native 503s as answered.
    #[test]
    fn the_native_no_session_503_is_retriable_and_other_503s_pass() {
        for reason in NATIVE_NO_SESSION {
            let body = format!(r#"{{"ok":false,"error":"native_route_unavailable","reason":"{reason}"}}"#);
            let out = normalize_desktop_session(answer(503, &body), true);
            assert_eq!((out.status, out.body.as_ref()), (503, UNAVAILABLE), "{reason}");
            assert_eq!(normalize_desktop_session(answer(503, &body), false).body, Bytes::from(body));
        }
        let other = r#"{"ok":false,"error":"native_route_unavailable","reason":"missions_path"}"#;
        assert_eq!(normalize_desktop_session(answer(503, other), true).body, Bytes::from(other));
        assert_eq!(normalize_desktop_session(answer(200, "{}"), true).status, 200);
    }
}
