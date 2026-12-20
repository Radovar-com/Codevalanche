//! The engine boundary, kept as thin and as testable as possible.
//!
//! Both delegates — `WKUIDelegate` on macOS and `PermissionRequested` on
//! Windows — do exactly two things: pull primitives out of the engine's objects,
//! and call one of these functions. Everything semantic happens here, in code
//! that compiles and runs on the development host, so the only part that cannot
//! be tested without the target OS is the marshalling itself.

use crate::origin::origin_from_parts;
use crate::permission::{
    decide, DenyReason, PermissionOutcome, PermissionPolicy, PermissionQuery, PersistedLookup,
    WebviewEngine, WkMediaCaptureType,
};

/// The primitives `WKUIDelegate` hands over for a media-capture request.
///
/// `WKSecurityOrigin` exposes `protocol`, `host` and `port`; `WKFrameInfo`
/// exposes `isMainFrame` and its own `request`/`securityOrigin`. The top-level
/// origin is read from the webview's own `URL`, because a frame that says it is
/// the main frame is still only the frame's claim.
#[derive(Clone, Debug)]
pub struct WkMediaCaptureRequest<'a> {
    pub webview_label: &'a str,
    pub origin_scheme: &'a str,
    pub origin_host: &'a str,
    pub origin_port: u16,
    pub is_main_frame: bool,
    pub capture_type: WkMediaCaptureType,
    /// The current top-level URL of the webview that received the request.
    pub webview_url: &'a str,
    /// Whether the webview runs on a nonpersistent data store.
    pub incognito: bool,
    /// WebKit does not pass a gesture flag on this delegate method. The shell
    /// supplies what it knows; when it knows nothing it must pass `false`, and
    /// the request is denied for want of a gesture rather than granted.
    pub user_gesture: bool,
}

/// Decide a WKWebView media-capture request.
///
/// An origin WebKit reports in pieces this product cannot reassemble is a
/// denial, never a fall-through.
pub fn decide_wk_media_capture(
    policy: &PermissionPolicy,
    request: &WkMediaCaptureRequest<'_>,
    persisted: &dyn PersistedLookup,
) -> PermissionOutcome {
    let Some(requesting_origin) = origin_from_parts(
        request.origin_scheme,
        request.origin_host,
        request.origin_port,
    ) else {
        return PermissionOutcome::Deny(DenyReason::InvalidRequestingOrigin);
    };
    decide(
        policy,
        &PermissionQuery {
            engine: WebviewEngine::WkWebView,
            webview_label: request.webview_label,
            requesting_origin: &requesting_origin,
            top_level_origin: request.webview_url,
            is_main_frame: request.is_main_frame,
            kind: request.capture_type.kind(),
            user_gesture: request.user_gesture,
            incognito: request.incognito,
        },
        persisted,
    )
}

/// The primitives `ICoreWebView2PermissionRequestedEventArgs` hands over.
#[derive(Clone, Debug)]
pub struct WebView2PermissionRequest<'a> {
    pub webview_label: &'a str,
    /// `get_Uri` — the origin of the frame that asked.
    pub requesting_uri: &'a str,
    /// The current top-level `Source` of the WebView2 instance.
    pub webview_source_uri: &'a str,
    /// `get_IsMainFrame` (WebView2 1.0.1108.44+). A build that cannot read it
    /// must pass `false`.
    pub is_main_frame: bool,
    /// `get_PermissionKind`, as the raw `COREWEBVIEW2_PERMISSION_KIND`.
    pub raw_permission_kind: i32,
    /// `get_IsUserInitiated`.
    pub user_gesture: bool,
    pub incognito: bool,
}

/// Decide a WebView2 permission request. Same table, same reasons.
pub fn decide_webview2_permission(
    policy: &PermissionPolicy,
    request: &WebView2PermissionRequest<'_>,
    persisted: &dyn PersistedLookup,
) -> PermissionOutcome {
    decide(
        policy,
        &PermissionQuery {
            engine: WebviewEngine::WebView2,
            webview_label: request.webview_label,
            requesting_origin: request.requesting_uri,
            top_level_origin: request.webview_source_uri,
            is_main_frame: request.is_main_frame,
            kind: crate::permission::webview2_permission_kind(request.raw_permission_kind),
            user_gesture: request.user_gesture,
            incognito: request.incognito,
        },
        persisted,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::permission::{
        GrantReason, NoPersistedDecisions, PermissionKind, PermissionOutcome, PersistedChoice,
    };
    use crate::persistence::PermissionDecisionStore;
    use crate::permission::MAIN_STUDIO_SUBJECT_KEY;

    fn policy() -> PermissionPolicy {
        PermissionPolicy::new("http://127.0.0.1:53412").expect("policy")
    }

    fn allowed_store() -> PermissionDecisionStore {
        let mut store = PermissionDecisionStore::empty();
        store
            .record(
                MAIN_STUDIO_SUBJECT_KEY,
                PermissionKind::Microphone,
                PersistedChoice::Allow,
                1,
            )
            .expect("record");
        store
    }

    fn wk_request<'a>(label: &'a str, capture: WkMediaCaptureType) -> WkMediaCaptureRequest<'a> {
        WkMediaCaptureRequest {
            webview_label: label,
            origin_scheme: "http",
            origin_host: "127.0.0.1",
            origin_port: 53412,
            is_main_frame: true,
            capture_type: capture,
            webview_url: "http://127.0.0.1:53412/studio",
            incognito: false,
            user_gesture: true,
        }
    }

    #[test]
    fn wk_microphone_on_studio_asks_then_grants() {
        let policy = policy();
        let request = wk_request("main-studio", WkMediaCaptureType::Microphone);
        assert!(decide_wk_media_capture(&policy, &request, &NoPersistedDecisions).is_ask());
        assert_eq!(
            decide_wk_media_capture(&policy, &request, &allowed_store()),
            PermissionOutcome::Grant(GrantReason::PersistedUserAllow)
        );
    }

    #[test]
    fn wk_camera_is_denied_even_with_a_stored_microphone_allow() {
        let policy = policy();
        for capture in [
            WkMediaCaptureType::Camera,
            WkMediaCaptureType::CameraAndMicrophone,
        ] {
            assert_eq!(
                decide_wk_media_capture(&policy, &wk_request("main-studio", capture), &allowed_store()),
                PermissionOutcome::Deny(DenyReason::NoRule),
                "{capture:?}"
            );
        }
    }

    #[test]
    fn wk_child_webview_is_denied_with_every_stored_answer() {
        let policy = policy();
        let request = wk_request("user-browser-0123456789abcdef", WkMediaCaptureType::Microphone);
        assert_eq!(
            decide_wk_media_capture(&policy, &request, &allowed_store()),
            PermissionOutcome::Deny(DenyReason::ChildWebview)
        );
    }

    #[test]
    fn wk_unusable_origin_pieces_deny() {
        let policy = policy();
        let mut request = wk_request("main-studio", WkMediaCaptureType::Microphone);
        request.origin_host = "";
        assert_eq!(
            decide_wk_media_capture(&policy, &request, &allowed_store()),
            PermissionOutcome::Deny(DenyReason::InvalidRequestingOrigin)
        );
        let mut request = wk_request("main-studio", WkMediaCaptureType::Microphone);
        request.origin_scheme = "file";
        assert_eq!(
            decide_wk_media_capture(&policy, &request, &allowed_store()),
            PermissionOutcome::Deny(DenyReason::InvalidRequestingOrigin)
        );
    }

    #[test]
    fn wk_navigated_studio_loses_its_permission() {
        let policy = policy();
        let mut request = wk_request("main-studio", WkMediaCaptureType::Microphone);
        request.webview_url = "https://evil.example/page";
        assert_eq!(
            decide_wk_media_capture(&policy, &request, &allowed_store()),
            PermissionOutcome::Deny(DenyReason::TopLevelOriginMismatch)
        );
    }

    #[test]
    fn webview2_uses_the_same_table() {
        let policy = policy();
        let request = WebView2PermissionRequest {
            webview_label: "main-studio",
            requesting_uri: "http://127.0.0.1:53412/studio",
            webview_source_uri: "http://127.0.0.1:53412/studio",
            is_main_frame: true,
            raw_permission_kind: 1, // MICROPHONE
            user_gesture: true,
            incognito: false,
        };
        assert!(decide_webview2_permission(&policy, &request, &NoPersistedDecisions).is_ask());
        assert_eq!(
            decide_webview2_permission(&policy, &request, &allowed_store()),
            PermissionOutcome::Grant(GrantReason::PersistedUserAllow)
        );

        // CAMERA(2) is denied on both engines.
        let mut camera = request.clone();
        camera.raw_permission_kind = 2;
        assert_eq!(
            decide_webview2_permission(&policy, &camera, &allowed_store()),
            PermissionOutcome::Deny(DenyReason::NoRule)
        );
    }

    #[test]
    fn notifications_are_parity_on_webview2_and_not_routed_on_wkwebview() {
        let policy = policy();
        let notifications = WebView2PermissionRequest {
            webview_label: "main-studio",
            requesting_uri: "http://127.0.0.1:53412/studio",
            webview_source_uri: "http://127.0.0.1:53412/studio",
            is_main_frame: true,
            raw_permission_kind: 4, // NOTIFICATIONS
            user_gesture: false,
            incognito: false,
        };
        assert_eq!(
            decide_webview2_permission(&policy, &notifications, &NoPersistedDecisions),
            PermissionOutcome::Grant(GrantReason::ParityRule)
        );
        // The same kind arriving on WKWebView means the engine changed.
        assert_eq!(
            decide(
                &policy,
                &PermissionQuery {
                    engine: WebviewEngine::WkWebView,
                    webview_label: "main-studio",
                    requesting_origin: "http://127.0.0.1:53412",
                    top_level_origin: "http://127.0.0.1:53412",
                    is_main_frame: true,
                    kind: PermissionKind::Notifications,
                    user_gesture: false,
                    incognito: false,
                },
                &NoPersistedDecisions
            ),
            PermissionOutcome::Deny(DenyReason::EngineNotRouted)
        );
    }
}
