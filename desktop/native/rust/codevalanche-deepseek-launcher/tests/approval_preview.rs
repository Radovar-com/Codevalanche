use codevalanche_deepseek_launcher::DeepseekProjection;
use serde_json::json;

#[test]
fn a_permission_preview_that_is_cut_says_so() {
    let ask = |command: &str| {
        DeepseekProjection::new(Some("run"))
            .permission(&json!({"toolCall":{"kind":"execute","title":"Shell","rawInput":command}}))
            ["commandPreview"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let long = ask(&format!("echo {} && rm -rf /srv", "a".repeat(3000)));
    assert!(
        long.ends_with('…'),
        "the end of the command is missing and nothing says so"
    );
    assert_eq!(long.encode_utf16().count(), 2001, "one huge input cannot push the decision off the card");
    assert!(long.starts_with("echo aaa"));
    assert_eq!(ask("npm test"), "npm test");
}
