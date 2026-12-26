use super::startup_timeout_ms;
use serde_json::Value;

#[test]
fn startup_timeout_matches_the_extracted_pinned_source_launch_default() {
    let source: Value = serde_json::from_str(include_str!(
        "../../../desktop/native/rust/browser-cdp/vendor/playwright-injected/launch-defaults.json"
    ))
    .unwrap();
    assert_eq!(source["packageVersion"], "1.66.1");
    assert_eq!(
        startup_timeout_ms(),
        source["launchTimeoutMs"].as_u64().unwrap()
    );
}
