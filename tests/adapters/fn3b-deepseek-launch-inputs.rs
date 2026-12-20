use codevalanche_deepseek_launcher::{model_tag, permission_mode};
#[test]
fn selected_model_must_be_local() {
    assert_eq!(
        model_tag(Some(" creator-local:qwen:small ")),
        Some("qwen:small".into())
    );
    assert_eq!(model_tag(Some("openai:gpt")), None);
}
#[test]
fn sandbox_mode_does_not_implicitly_decide_permissions() {
    assert_eq!(permission_mode(Some("full")), "danger-full-access");
    assert_eq!(permission_mode(None), "read-only");
}
