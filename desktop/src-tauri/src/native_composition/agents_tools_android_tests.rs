use super::*;
use crate::native_composition::agents_tools::{bridge_flags, codex_dynamic_tools, mcp_handler, Harness, Offer, ToolEnv};
use codevalanche_agent_runtime::runtime::RunScope;
use codevalanche_claude_permission_bridge::host::{Cancellation, RunOptions};
use std::path::PathBuf;

const ID: &str = "0123456789abcdef";

fn frame() -> Value {
    json!({"ok": true, "result": {"width": 1080, "height": 2400, "image": "data:image/png;base64,iVBORw0KGgo"}})
}

#[test]
fn a_frame_reaches_the_model_as_an_image_part_and_its_text_inside_the_envelope() {
    let mcp = mcp_with_id(&frame(), ID);
    let text = mcp["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("[screenshot attached]"), "{text}");
    assert!(!text.contains("iVBORw0KGgo"), "the pixels never travel as text");
    assert!(text.contains(ID) && text.contains(UNTRUSTED_SOURCE), "{text}");
    assert_eq!(mcp["content"][1], json!({"type": "image", "mimeType": "image/png", "data": "iVBORw0KGgo"}));
    assert!(mcp.get("isError").is_none());

    let codex = codex_with_id(&frame(), ID);
    assert_eq!(codex["success"], true);
    assert_eq!(codex["contentItems"][0]["type"], "inputText");
    assert_eq!(codex["contentItems"][1], json!({"type": "inputImage", "imageUrl": "data:image/png;base64,iVBORw0KGgo"}));
}

#[test]
fn a_refusal_is_plain_words_an_error_and_no_envelope() {
    let refused = json!({"ok": false, "error": "sdk_missing", "message": "The Android SDK is not installed yet."});
    let mcp = mcp_with_id(&refused, ID);
    assert_eq!(mcp["isError"], true);
    let text = mcp["content"][0]["text"].as_str().unwrap();
    assert!(!text.contains(ID) && text.contains("sdk_missing"), "{text}");
    assert_eq!(mcp["content"].as_array().unwrap().len(), 1);
    assert_eq!(codex_with_id(&refused, ID)["success"], false);
    // A result without a frame keeps its text, wrapped.
    let logs = mcp_with_id(&json!({"ok": true, "result": {"lines": ["E/AndroidRuntime: boom"]}}), ID);
    assert!(logs["content"][0]["text"].as_str().unwrap().contains(ID));
    assert_eq!(logs["content"].as_array().unwrap().len(), 1);
}

#[test]
fn the_tool_is_offered_only_with_its_flag_and_never_to_gemini() {
    assert!(is_tool("android_device") && !is_tool("android"));
    assert!(!Offer::default().android);
    let names = |offer: Offer| -> Vec<String> { codex_dynamic_tools(offer, false).iter().map(|t| t["name"].as_str().unwrap().to_owned()).collect() };
    assert!(!names(Offer { wake: Some(true), ..Offer::default() }).contains(&TOOL.to_owned()));
    let offer = Offer { android: true, ..Offer::default() };
    assert!(!offer.is_empty());
    let tools = codex_dynamic_tools(offer, false);
    let tool = tools.iter().find(|t| t["name"] == TOOL).expect("offered");
    assert_eq!(tool["inputSchema"]["additionalProperties"], false);
    let actions: Vec<&str> = tool["inputSchema"]["properties"]["action"]["enum"].as_array().unwrap().iter().map(|a| a.as_str().unwrap()).collect();
    assert_eq!(actions, codevalanche_device_preview::android::agent::ACTIONS);

    let env = ToolEnv::default();
    let flags = |harness: Harness| bridge_flags(&env, harness.narrow(offer), harness, RunOptions::new(std::env::temp_dir(), PathBuf::from("/bridge"), "run_x")).flags;
    assert_eq!(flags(Harness::Claude)["CODEVALANCHE_ANDROID_TOOLS_ENABLED"], "1");
    // Every family flag is written, off ("0") unless offered.
    assert_eq!(flags(Harness::Gemini)["CODEVALANCHE_ANDROID_TOOLS_ENABLED"], "0");
    assert!(!Harness::Gemini.narrow(offer).android);
}

#[test]
fn the_bridge_answers_the_android_kind_only_when_offered() {
    let scope = RunScope { tenant_id: "t".into(), actor_id: "a".into(), workspace_id: "ws".into(), workspace_root: std::env::temp_dir(), conversation_id: "c".into() };
    let ask = json!({"kind": "android", "tool": TOOL, "arguments": {"action": "status"}});
    let unoffered = mcp_handler(ToolEnv::default(), None, scope.clone(), "run_x".into(), Offer::default(), None);
    assert_eq!(unoffered(ask.clone(), Cancellation::default()).unwrap_err(), "android_tool_unavailable");
    // A wrong tool name under the android kind is refused the same way.
    let offered = mcp_handler(ToolEnv::default(), None, scope, "run_x".into(), Offer { android: true, ..Offer::default() }, None);
    let wrong = json!({"kind": "android", "tool": "android_root_shell", "arguments": {}});
    assert_eq!(offered(wrong, Cancellation::default()).unwrap_err(), "android_tool_unavailable");
}
