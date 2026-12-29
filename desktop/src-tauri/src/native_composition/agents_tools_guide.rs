use super::{catalog, js_trim, progressive, text};
use serde_json::{json, Value};

/// `readCodevalancheToolGuide` over `listEveryCodevalancheTool` (computer use,
/// browser with its screenshot, peer, preview without Vercel, wake with its
/// monitor), projected for Codex (`projectCodevalancheToolGuideCodexResult`).
pub fn guide_codex(arguments: &Value) -> Value {
    guide_for_run(arguments, || false)
}

pub(super) fn guide_for_run(arguments: &Value, pages_offered: impl FnOnce() -> bool) -> Value {
    let every: Vec<&Value> = ["computer", "browser", "peer", "preview", "android", "wake"]
        .iter()
        .flat_map(|group| catalog()[*group].as_array().into_iter().flatten())
        .filter(|tool| tool["name"] != "vercel_publish")
        .collect();
    let wanted = arguments.as_object().and_then(|args| args.get("name")).and_then(Value::as_str).map(js_trim);
    // Never add run-scoped names to the shared list in an unknown-tool reply.
    let found = wanted.and_then(|name| {
        every.iter().copied().find(|tool| tool["name"] == name).or_else(|| {
            let page = catalog()["pages"].as_array()?.iter().find(|tool| tool["name"] == name)?;
            (progressive::shortened(page).is_some() && pages_offered()).then_some(page)
        })
    });
    let (ok, answer) = match found {
        Some(tool) => (true, format!("{}\n\n{}", text(&tool["name"]), text(&tool["description"]))),
        None => (
            false,
            format!(
                "Unknown Codevalanche tool. Known tools: {}.",
                every.iter().map(|tool| text(&tool["name"])).collect::<Vec<_>>().join(", ")
            ),
        ),
    };
    json!({"success":ok,"contentItems":[{"type":"inputText","text":answer}]})
}
