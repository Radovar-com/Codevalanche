// Replays tests/fixtures/fn7-l7c/next-method-errors-node.json, written by
// scripts/fn7/next-method-errors-oracle.mts from Next's real method rules.
use super::{resolve, Verdict};
use serde_json::Value;

const FIXTURE: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../tests/fixtures/fn7-l7c/next-method-errors-node.json"
));

#[test]
fn every_method_on_every_export_set_is_answered_as_the_router_does() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 90);
    for case in cases {
        let exported: Vec<&str> = case["exported"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        let method = case["method"].as_str().unwrap();
        let status = case["status"].as_u64().unwrap() as u16;
        let label = format!("{exported:?} {method:?}");
        match resolve(&exported, method) {
            Verdict::Serve(served) => {
                // The fixture's exported handler answered (200); a HEAD runs the GET.
                assert_eq!(status, 200, "{label}");
                let expected = if method == "HEAD" && !exported.contains(&"HEAD") { "GET" } else { method };
                assert_eq!(served, expected, "{label}");
            }
            Verdict::Reply(response) => {
                assert_eq!(response.status, status, "{label}");
                assert_eq!(response.headers.get("allow").map(String::as_str), case["allow"].as_str(), "{label}");
                let names: Vec<&str> = case["headerNames"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
                assert_eq!(response.headers.keys().map(String::as_str).collect::<Vec<_>>(), names, "{label}");
                assert_eq!(response.body, case["body"].as_str().unwrap().as_bytes(), "{label}");
            }
        }
    }
}
