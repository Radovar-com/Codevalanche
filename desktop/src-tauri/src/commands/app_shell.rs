//! Tauri command adapters for `notifications.publish` and `onMenuAction`.
//!
//! Contract: `lib/desktop/host-contract/codevalancheDesktopHostAppShellSchemas.ts`.
//! Injected authority: the notification authority `activity-notifications.cjs`
//! builds (`input.authority.publish`), unchanged — this adapter does not decide
//! whether a notification is shown, deduplicated or muted.
//!
//! The two producer gaps it closes: the Electron normalizer TRIMS identities and
//! SLICES the workspace name before validating, and it ignores unknown keys. A
//! notification is the one surface where "the host quietly edited what you sent"
//! is dangerous, because prompts, paths, diffs and terminal output must never be
//! accepted here at all — and a request carrying one is now refused by shape.

use serde_json::Value;

use super::validation::{
    bounded_optional_text, empty_request, enum_field, exact_object, trimmed_identity, Checked,
    Refusal,
};

pub const PATHS: &[&str] = &["notifications.publish", "onMenuAction"];

pub(super) const REQUEST_INVALID: &str = "activity_notification_request_invalid";

pub(super) const RESULT_INVALID: &str = "activity_notification_result_invalid";

/// `normalizeBoundedNotificationIdentity` bounds in activity-notifications.cjs.
pub(super) const MAX_EVENT_IDENTITY: usize = 240;
pub(super) const MAX_WORKSPACE_IDENTITY: usize = 160;
/// `normalizeWorkspaceName` slices to 80; the request itself is bounded here.
pub(super) const MAX_WORKSPACE_NAME: usize = 256;

pub(super) const EVENTS: &[&str] = &["approval", "question", "finished", "failure"];

/// Every action `application-menu.cjs` dispatches, plus the one the Studio
/// switch recognises but the current template routes in-process.
pub const MENU_ACTIONS: &[&str] = &[
    "new-chat",
    "open-folder",
    "settings",
    "toggle-sidebar",
    "toggle-terminal",
    "open-terminal",
    "toggle-file-tree",
    "open-browser-tab",
    "reload-browser-page",
    "toggle-side-panel",
    "find",
    "previous-chat",
    "next-chat",
    "back",
    "forward",
    "provide-feedback",
    "check-for-updates",
];

/// The injected notification authority — `input.authority` of
/// `installCodevalancheDesktopActivityNotificationIpc`.
pub trait NotificationAuthority {
    fn publish(&self, request: &Value) -> Value;
}

pub fn validate_request(path: &str, request: &Value) -> Checked<()> {
    match path {
        "onMenuAction" => empty_request(request, REQUEST_INVALID),
        "notifications.publish" => {
            let object = exact_object(
                request,
                &[
                    "event",
                    "eventId",
                    "providerTaskId",
                    "workspaceId",
                    "conversationId",
                    "workspaceName",
                ],
                &["approvalId"],
                REQUEST_INVALID,
            )?;
            enum_field(object, "event", EVENTS, REQUEST_INVALID)?;
            trimmed_identity(object, "eventId", MAX_EVENT_IDENTITY, REQUEST_INVALID)?;
            trimmed_identity(
                object,
                "providerTaskId",
                MAX_EVENT_IDENTITY,
                REQUEST_INVALID,
            )?;
            trimmed_identity(
                object,
                "workspaceId",
                MAX_WORKSPACE_IDENTITY,
                REQUEST_INVALID,
            )?;
            trimmed_identity(
                object,
                "conversationId",
                MAX_WORKSPACE_IDENTITY,
                REQUEST_INVALID,
            )?;
            bounded_optional_text(object, "workspaceName", MAX_WORKSPACE_NAME, REQUEST_INVALID)?;
            if object.contains_key("approvalId") {
                trimmed_identity(object, "approvalId", MAX_EVENT_IDENTITY, REQUEST_INVALID)?;
            }
            Ok(())
        }
        _ => Err(Refusal(REQUEST_INVALID)),
    }
}

/// One menu action on its way to the webview.
///
/// The Electron preload only checks that the payload is a string; the Tauri
/// adapter checks the vocabulary, so a compromised main process cannot make the
/// Studio act on an action nobody defined.
pub fn validate_menu_action(action: &str) -> Checked<()> {
    if MENU_ACTIONS.contains(&action) {
        Ok(())
    } else {
        Err(Refusal("menu_action_unknown"))
    }
}

/// Keeps the three success combinations the authority actually emits, and
/// refuses a fourth: muted means nothing went out, deduplicated means it went
/// out before, and delivered means it went out now.
pub fn validate_response(response: &Value) -> Checked<()> {
    let Some(object) = response.as_object() else {
        return Err(Refusal(REQUEST_INVALID));
    };
    if object.get("ok").and_then(Value::as_bool) != Some(true) {
        return Ok(());
    }
    let flag = |key: &str| object.get(key).and_then(Value::as_bool).unwrap_or(false);
    let (delivered, deduplicated, muted) = (flag("delivered"), flag("deduplicated"), flag("muted"));
    if (muted && (delivered || deduplicated)) || (deduplicated && delivered) {
        return Err(Refusal(RESULT_INVALID));
    }
    match object.get("href").and_then(Value::as_str) {
        Some(href) if is_studio_href(href) => Ok(()),
        _ => Err(Refusal(RESULT_INVALID)),
    }
}

/// `/studio?workspaceId=…&conversationId=…` — exactly those two parameters, in
/// that order, and nothing that could send the click somewhere else.
fn is_studio_href(href: &str) -> bool {
    let Some(query) = href.strip_prefix("/studio?") else {
        return false;
    };
    let parameters: Vec<&str> = query.split('&').collect();
    parameters.len() == 2
        && parameters[0].starts_with("workspaceId=")
        && parameters[1].starts_with("conversationId=")
        && parameters[0].len() > "workspaceId=".len()
        && parameters[1].len() > "conversationId=".len()
}

pub fn dispatch<A: NotificationAuthority>(authority: &A, request: &Value) -> Value {
    if let Err(refusal) = validate_request("notifications.publish", request) {
        return refusal.to_value();
    }
    let response = authority.publish(request);
    match validate_response(&response) {
        Ok(()) => response,
        Err(refusal) => refusal.to_value(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct StubAuthority(Value);

    impl NotificationAuthority for StubAuthority {
        fn publish(&self, _request: &Value) -> Value {
            self.0.clone()
        }
    }

    fn request() -> Value {
        json!({
            "event": "finished",
            "eventId": "evt_1",
            "providerTaskId": "task_1",
            "workspaceId": "ws_1",
            "conversationId": "conv_1",
            "workspaceName": ""
        })
    }

    #[test]
    fn the_adapter_covers_both_app_shell_methods() {
        assert_eq!(PATHS, ["notifications.publish", "onMenuAction"]);
        assert_eq!(MENU_ACTIONS.len(), 17);
    }

    #[test]
    fn requests_must_arrive_already_trimmed_and_without_content() {
        assert!(validate_request("notifications.publish", &request()).is_ok());
        let mut approval = request();
        approval["event"] = json!("approval");
        approval["approvalId"] = json!("appr_1");
        assert!(validate_request("notifications.publish", &approval).is_ok());

        for hostile in [
            json!({ "event": "started" }),
            {
                let mut value = request();
                value["eventId"] = json!(" evt_1 ");
                value
            },
            {
                let mut value = request();
                value["eventId"] = json!("");
                value
            },
            {
                let mut value = request();
                value["workspaceId"] = json!("w".repeat(161));
                value
            },
            // prompts, diffs and terminal output are refused BY SHAPE
            {
                let mut value = request();
                value["body"] = json!("the agent wrote src/index.ts");
                value
            },
            {
                let mut value = request();
                value["title"] = json!("custom");
                value
            },
        ] {
            assert!(
                validate_request("notifications.publish", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn menu_actions_outside_the_vocabulary_are_refused() {
        for action in MENU_ACTIONS {
            assert!(validate_menu_action(action).is_ok(), "{action}");
        }
        for hostile in ["quit", "new-chat ", "NEW-CHAT", ""] {
            assert!(validate_menu_action(hostile).is_err(), "{hostile}");
        }
        assert!(validate_request("onMenuAction", &Value::Null).is_ok());
        assert!(validate_request("onMenuAction", &json!({})).is_err());
    }

    #[test]
    fn a_result_that_claims_two_outcomes_at_once_is_refused() {
        let href = "/studio?workspaceId=ws_1&conversationId=conv_1";
        let honest = json!({
            "ok": true, "delivered": true, "deduplicated": false,
            "muted": false, "playSound": true, "href": href
        });
        assert_eq!(dispatch(&StubAuthority(honest.clone()), &request()), honest);

        let contradictory = json!({
            "ok": true, "delivered": true, "deduplicated": false,
            "muted": true, "playSound": false, "href": href
        });
        assert_eq!(
            dispatch(&StubAuthority(contradictory), &request())["ok"],
            json!(false)
        );

        // A href pointing off the Studio route would send the click elsewhere.
        let redirected = json!({
            "ok": true, "delivered": true, "deduplicated": false, "muted": false,
            "playSound": false, "href": "https://evil.example/studio?workspaceId=a&conversationId=b"
        });
        assert_eq!(
            dispatch(&StubAuthority(redirected), &request())["ok"],
            json!(false)
        );
    }

    #[test]
    fn a_refusal_is_forwarded_and_the_authority_never_sees_a_bad_request() {
        let refusal = json!({ "ok": false, "error": "notification_settings_unavailable" });
        assert_eq!(
            dispatch(&StubAuthority(refusal.clone()), &request()),
            refusal
        );
        let widened = {
            let mut value = request();
            value["prompt"] = json!("secret");
            value
        };
        let answer = dispatch(&StubAuthority(json!({ "ok": true })), &widened);
        assert_eq!(answer["error"], json!(REQUEST_INVALID));
    }
}
