use crate::{
    identity::digest40,
    js_string::whitespace,
    json_value::JsonValue,
    types::{ExternalConversation, ExternalMessage, SourceBranches},
    JsString,
};
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};

pub fn title_from_text(text: impl Into<JsString>) -> JsString {
    let text = text.into();
    let mut collapsed = Vec::new();
    let mut gap = false;
    for &unit in text.units() {
        if whitespace(unit) {
            gap = !collapsed.is_empty();
        } else {
            if gap {
                collapsed.push(32);
                gap = false;
            }
            collapsed.push(unit);
        }
    }
    if collapsed.len() <= 80 {
        return collapsed.into();
    }
    let mut end = 79;
    if (0xd800..=0xdbff).contains(&collapsed[end - 1])
        && (0xdc00..=0xdfff).contains(&collapsed[end])
    {
        end -= 1;
    }
    collapsed.truncate(end);
    while collapsed.last().is_some_and(|&c| whitespace(c)) {
        collapsed.pop();
    }
    collapsed.push(0x2026);
    collapsed.into()
}
fn nonempty(value: Option<&JsonValue>) -> Option<&JsString> {
    value.and_then(JsonValue::string).filter(|s| !s.is_empty())
}
fn array_index(key: &JsString) -> Option<u32> {
    if key.len() > 10 || key.units().iter().any(|c| !(48..=57).contains(c)) {
        return None;
    }
    let text = key.to_utf8_lossy();
    let index = text.parse::<u32>().ok()?;
    (index != u32::MAX && index.to_string() == text).then_some(index)
}
fn entries(map: &IndexMap<JsString, JsonValue>) -> Vec<(&JsString, &JsonValue)> {
    let mut result: Vec<_> = map.iter().collect();
    result.sort_by_key(|(key, _)| array_index(key).map_or((1, 0), |i| (0, i)));
    result
}
pub(crate) fn js_round(value: f64) -> f64 {
    let lower = value.floor();
    if value - lower < 0.5 {
        lower
    } else {
        lower + 1.0
    }
}
fn epoch_seconds(value: Option<&JsonValue>) -> Option<f64> {
    value
        .and_then(JsonValue::number)
        .filter(|n| js_round(n * 1000.0).abs() <= 8.64e15)
}
/// Complete ECMAScript Date range, including its signed six-digit expanded years.
pub(crate) fn iso_from_millis(milliseconds: f64) -> Option<String> {
    let rounded = js_round(milliseconds);
    if !rounded.is_finite() || rounded.abs() > 8.64e15 {
        return None;
    }
    let millis = rounded as i64;
    let days = millis.div_euclid(86_400_000);
    let within = millis.rem_euclid(86_400_000);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    year += i64::from(month <= 2);
    let year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else if year < 0 {
        format!("-{:06}", -year)
    } else {
        format!("+{year:06}")
    };
    Some(format!(
        "{year}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        within / 3_600_000,
        within / 60_000 % 60,
        within / 1000 % 60,
        within % 1000
    ))
}
fn iso(seconds: f64) -> String {
    iso_from_millis(seconds * 1000.0).expect("validated JS Date")
}
/// `placeholders`: a part that is not text (an image, a file) stays visible as "[image]" instead of vanishing.
/// Conversation identity is computed without placeholders so earlier imports keep matching.
fn text(message: &JsonValue, placeholders: bool) -> JsString {
    let Some(content) = message.get("content") else {
        return JsString::default();
    };
    if !content
        .get("content_type")
        .and_then(JsonValue::string)
        .is_some_and(|s| s == "text" || s == "multimodal_text")
    {
        return JsString::default();
    }
    let mut result = JsString::default();
    let mut first = true;
    if let Some(parts) = content.get("parts").and_then(JsonValue::array) {
        for part in parts {
            let placeholder = JsString::from("[image]");
            let Some(part) = part.string().or_else(|| (placeholders && part.object().is_some()).then_some(&placeholder)) else {
                continue;
            };
            if !first {
                result.push_str("\n");
            }
            first = false;
            result.push(part);
        }
    }
    result.trim()
}
fn role(message: &JsonValue) -> Option<&JsString> {
    message.get("author")?.get("role")?.string()
}
fn visible(message: &JsonValue, placeholders: bool) -> bool {
    message.object().is_some()
        && role(message).is_some_and(|role| role == "user" || role == "assistant")
        && !message
            .get("metadata")
            .and_then(|m| m.get("is_visually_hidden_from_conversation"))
            .is_some_and(JsonValue::is_true)
        && !text(message, placeholders).is_empty()
}
/// Convenience boundary for already-valid Unicode scalar JSON values.
pub fn normalize_entry(entry: &serde_json::Value, mtime_ms: f64) -> Option<ExternalConversation> {
    normalize_lossless(&JsonValue::from(entry), mtime_ms)
}
pub(crate) fn normalize_lossless(
    conversation: &JsonValue,
    mtime_ms: f64,
) -> Option<ExternalConversation> {
    let mapping_raw = conversation.get("mapping")?.object()?;
    let mapping: Vec<_> = entries(mapping_raw)
        .into_iter()
        .filter(|(_, value)| value.object().is_some())
        .collect();
    let by_id: HashMap<_, _> = mapping.iter().copied().collect();
    let leaf = conversation
        .get("current_node")
        .and_then(JsonValue::string)
        .filter(|id| by_id.contains_key(id))
        .or_else(|| {
            mapping
                .iter()
                .find(|(_, node)| {
                    node.get("children")
                        .and_then(JsonValue::array)
                        .is_none_or(Vec::is_empty)
                })
                .map(|(key, _)| *key)
        })?;
    if leaf.is_empty() {
        return None;
    }
    let create = epoch_seconds(conversation.get("create_time"));
    let update = epoch_seconds(conversation.get("update_time"));
    let fallback = create.map(iso).or_else(|| iso_from_millis(mtime_ms))?;
    let mut chain = Vec::new();
    let mut seen = HashSet::new();
    let mut cursor = Some(leaf);
    while let Some(id) = cursor.filter(|id| !id.is_empty()) {
        if !seen.insert(id) {
            break;
        }
        let Some(node) = by_id.get(id) else {
            break;
        };
        chain.push((id, *node));
        cursor = node.get("parent").and_then(JsonValue::string);
    }
    chain.reverse();
    let path: Vec<_> = chain.iter().map(|(id, _)| *id).collect();
    let mut messages = Vec::new();
    for (node_id, node) in chain {
        let Some(message) = node.get("message") else {
            continue;
        };
        if !visible(message, true) {
            continue;
        }
        messages.push(ExternalMessage {
            role: role(message)?.to_utf8_lossy(),
            text: text(message, true),
            created_at: epoch_seconds(message.get("create_time"))
                .map(iso)
                .unwrap_or_else(|| fallback.clone()),
            external_id: nonempty(message.get("id")).unwrap_or(node_id).clone(),
            paired_external_id: None,
            model: nonempty(message.get("metadata").and_then(|m| m.get("model_slug"))).cloned(),
        });
    }
    if messages.is_empty() {
        return None;
    }
    let explicit =
        nonempty(conversation.get("id")).or_else(|| nonempty(conversation.get("conversation_id")));
    let mut roots = Vec::new();
    let mut children: HashMap<&JsString, Vec<&JsString>> = HashMap::new();
    let mut message_ids = Vec::new();
    for &(node_id, node) in &mapping {
        if let Some(message) = node.get("message").filter(|m| m.object().is_some()) {
            message_ids.push(nonempty(message.get("id")).unwrap_or(node_id).clone());
        }
        match node
            .get("parent")
            .and_then(JsonValue::string)
            .filter(|id| by_id.contains_key(id))
        {
            None => roots.push(node_id),
            Some(parent) => children.entry(parent).or_default().push(node_id),
        }
    }
    let branches = branches(&mapping, path, &children);
    let mut anchors = Vec::new();
    let mut visited = HashSet::new();
    let mut queue = roots;
    let mut index = 0;
    while index < queue.len() {
        let id = queue[index];
        index += 1;
        if !visited.insert(id) {
            continue;
        }
        let message = by_id[id].get("message");
        if let Some(message) = message.filter(|message| visible(message, false)) {
            anchors.push(nonempty(message.get("id")).unwrap_or(id).clone());
        } else if let Some(next) = children.get(id) {
            queue.extend(next);
        }
    }
    if anchors.is_empty() {
        anchors.extend(mapping.iter().map(|(id, _)| (*id).clone()));
    }
    anchors.sort();
    let external_id = explicit.cloned().unwrap_or_else(|| {
        digest40(format!(
            "[\"chatgpt-tree-v2\",[{}]]",
            anchors
                .iter()
                .map(JsString::to_json)
                .collect::<Vec<_>>()
                .join(",")
        ))
        .into()
    });
    let legacy_external_id = if explicit.is_none() {
        let mut input = nonempty(conversation.get("title"))
            .cloned()
            .unwrap_or_default();
        input.push_str("\0");
        if let Some(number) = create {
            input.push_str(ryu_js::Buffer::new().format(number));
        }
        Some(digest40(input.to_utf8_lossy()))
    } else {
        None
    };
    let mut title = nonempty(conversation.get("title"))
        .cloned()
        .unwrap_or_default()
        .trim();
    if title.is_empty() {
        title = title_from_text(
            messages
                .iter()
                .find(|m| m.role == "user")
                .map(|m| m.text.clone())
                .unwrap_or_default(),
        );
    }
    if title.is_empty() {
        title = "ChatGPT conversation".into();
    }
    Some(ExternalConversation {
        source_id: "chatgpt-export".into(),
        external_id,
        legacy_external_id,
        identity_message_ids: explicit.is_none().then_some(message_ids),
        title,
        project_dir: None,
        created_at: create.map(iso),
        updated_at: update.map(iso),
        messages,
        source_path: None,
        branches: Some(branches),
    })
}
/// Sorts the messages of the tree by whether they are on the open branch.
fn branches<'a>(
    mapping: &[(&JsString, &JsonValue)],
    mut path: Vec<&'a JsString>,
    children: &HashMap<&JsString, Vec<&'a JsString>>,
) -> SourceBranches {
    let mut on_path: HashSet<_> = path.iter().copied().collect();
    let mut index = path.len().saturating_sub(1);
    while index < path.len() {
        for child in children.get(path[index]).into_iter().flatten().copied() {
            if on_path.insert(child) {
                path.push(child);
            }
        }
        index += 1;
    }
    let nodes: HashMap<_, _> = mapping.iter().copied().collect();
    let message_id = |id: &JsString| {
        let message = nodes.get(id)?.get("message").filter(|m| m.object().is_some())?;
        Some(nonempty(message.get("id")).unwrap_or(id).clone())
    };
    let active: Vec<_> = path.into_iter().filter_map(message_id).collect();
    let known: HashSet<_> = active.iter().collect();
    let other = mapping
        .iter()
        .filter(|(id, _)| !on_path.contains(id))
        .filter_map(|(id, _)| message_id(id))
        .filter(|id| !known.contains(id))
        .collect();
    SourceBranches { active, other }
}
