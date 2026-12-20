use codevalanche_deepseek_launcher::{model_tag, DeepseekProjection};
use serde_json::json;
#[test]
fn model_and_permission_previews_follow_javascript_whitespace() {
    assert_eq!(
        model_tag(Some("\u{feff}creator-local:\u{feff}qwen\u{feff}")),
        Some("qwen".into())
    );
    assert_eq!(model_tag(Some("\u{0085}creator-local:qwen")), None);
    let mut projection = DeepseekProjection::new(None);
    assert!(projection
        .permission(&json!({"toolCall":{"rawInput":"\u{feff}"}}))
        .get("commandPreview")
        .is_none());
    assert_eq!(
        projection.permission(&json!({"toolCall":{"rawInput":"\u{0085}"}}))["commandPreview"],
        "\u{0085}"
    );
}
