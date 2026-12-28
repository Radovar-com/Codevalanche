#[path = "fn3a-codex-recorded.rs"]
mod recorded;
use codevalanche_codex_adapter::{StartupNoticeFilter, StartupNoticeRegistry};
use serde_json::json;
#[test]
fn startup_notices_repeat_per_conversation_but_during_turn_warnings_stay_visible() {
    let events = json!([
     {"method":"configWarning","params":{"summary":"  Same config ","details":"message  "},"turnStarted":false},
     {"method":"warning","params":{"message":"Same config message"},"turnStarted":false},
     {"method":"warning","params":{"message":"Same config message"},"turnStarted":true},
     {"method":"deprecationNotice","params":{"summary":"Different"},"turnStarted":true},
     {"method":"deprecationNotice","params":{"summary":"Different"},"turnStarted":true}
    ]);
    let cases = json!([{"workspaceId":"fn3a-notice","conversationId":"one","events":events},{"workspaceId":"fn3a-notice","conversationId":"one","events":events},{"workspaceId":"fn3a-notice","conversationId":"two","events":events},{"workspaceId":"","conversationId":"","events":events},{"workspaceId":"","conversationId":"","events":events}]);
    let registry = StartupNoticeRegistry::default();
    let actual: Vec<_> = cases
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            let mut filter = StartupNoticeFilter::new(
                registry.clone(),
                c["workspaceId"].as_str().unwrap(),
                c["conversationId"].as_str().unwrap(),
            );
            c["events"]
                .as_array()
                .unwrap()
                .iter()
                .map(|e| {
                    filter.repeats(
                        e["method"].as_str().unwrap(),
                        &e["params"],
                        e["turnStarted"] == true,
                    )
                })
                .collect::<Vec<_>>()
        })
        .collect();
    let expected = recorded::expected("startup notices", &cases);
    assert_eq!(json!(actual), expected);
}
