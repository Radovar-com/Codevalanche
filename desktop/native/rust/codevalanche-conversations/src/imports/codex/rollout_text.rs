use super::{text_parts, text_parts_without, JsString, Json};
use std::collections::HashSet;

// Fixed input from Codex rollouts, independent of the display language.
const TURN_ABORTED_PREFIX: &str = include_str!("turn_aborted_prefix.txt");

// An image becomes a tagged triple in the response stream. Keep literal
// tags, even in the same prompt, unless they bracket a real image part.
pub(super) fn response_text(content: &Json, role: &str) -> JsString {
    let types = &["input_text", "output_text"];
    if role != "user" {
        return text_parts(content, types).trim();
    }
    let mut markers = HashSet::new();
    for triple in content.array().windows(3) {
        if !triple[1].get("type").eq("input_image")
            || !triple[0].get("type").eq("input_text")
            || !triple[2].get("type").eq("input_text")
            || !triple[2].get("text").eq("</image>")
        {
            continue;
        }
        let Some(open) = triple[0].get("text").text() else {
            continue;
        };
        if open == "<image>"
            || (open.starts_with("<image name=[Image #")
                && open.ends_with('>')
                && !open.contains('\n'))
        {
            for part in [&triple[0], &triple[2]] {
                if let Some(text) = part.get("text").string() {
                    markers.insert(std::ptr::from_ref(text));
                }
            }
        }
    }
    let text = text_parts_without(content, types, |part| {
        markers.contains(&std::ptr::from_ref(part))
    })
    .trim();
    if text.starts_with("<turn_aborted>") || text.starts_with("<skill>") {
        let block = text.to_utf8_lossy();
        let aborted = block
            .strip_prefix("<turn_aborted>")
            .and_then(|s| s.strip_suffix("</turn_aborted>"))
            .is_some_and(|s| {
                s.trim_start().starts_with(TURN_ABORTED_PREFIX.trim_end_matches(['\r', '\n']))
                    && !s.contains("</turn_aborted>")
            });
        let skill = block
            .strip_prefix("<skill>")
            .and_then(|s| s.strip_suffix("</skill>"))
            .is_some_and(|s| {
                s.trim_start().starts_with("<name>")
                    && s.contains("</name>")
                    && s.contains("<path>")
                    && s.contains("</path>")
                    && !s.contains("</skill>")
            });
        if aborted || skill {
            return JsString::default();
        }
    }
    text
}
