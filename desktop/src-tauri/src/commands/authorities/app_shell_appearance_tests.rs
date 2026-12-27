//! Every notification answer, written by the real authority, fits its declared shape.
use std::sync::atomic::Ordering;

use serde_json::json;

use super::tests::{request, Harness};
use super::*;

#[test]
fn notification_appearance_emission() {
    use crate::commands::appearance::tests::probe;
    let command = "notifications_publish";
    for (case, writes) in [
        ("Delivered", 6), ("Muted", 6), ("Duplicate", 6), ("Failed", 4), ("Invalid", 2),
    ] {
        let body = probe(command, case, writes, || {
            let (harness, authority) = Harness::new(
                (case == "Muted").then_some(r#"{"notifications":{"enabled":false}}"#),
            );
            harness.fail.store(case == "Failed", Ordering::Release);
            let request = request(if case == "Invalid" { "unknown" } else { "failure" });
            if case == "Duplicate" {
                // Establish the first delivery outside the intercepted writer.
                assert!(!authority.claim_identity("evt_1"));
            }
            authority.publish(&request)
        });
        assert!(crate::commands::app_shell::validate_response(&body).is_ok());
        if case != "Invalid" {
            assert_eq!(body["href"], "/studio?workspaceId=ws_1&conversationId=conv_1");
        }
    }
    let mission = probe(command, "Muted", 6, || {
        let (_harness, authority) = Harness::new(None);
        let mut event = request("finished");
        event["providerTaskId"] = json!(format!("{}1", crate::native_composition::missions::MISSIONS_RUN));
        authority.publish(&event)
    });
    assert_eq!(mission["playSound"], false);
}
