//! FOLLOW-UPS TYPED DURING ONE TURN RUN AS ONE TURN (B7/P5,
//! `workspacePromptQueueCoalesce.ts`).
//!
//! Before the background dispatcher claims the head row, it folds the
//! compatible pending rows right behind it into that row in one durable write
//! (`coalesce`), then claims the single row as before. Only plain text from
//! the same person for the same conversation, under the same run shape
//! (model, harness, permission, effort, mode, skills, execution context,
//! workspace revision) folds: no slash command, no references, no attachment
//! on a folded row, nothing claimed, blocked or held by a Steer. The first row
//! that does not fit ends the fold.
//!
//! Also here: the single blocked-row predicate
//! (`isWorkspacePromptQueuePayloadBlocked`), and the Figma block and
//! hands-free voice instruction rules the fold keeps to one copy each
//! (`codevalancheFigmaContextPrompt.ts`, `codevalancheVoiceSpokenReply.ts`).
//! Replayed against scripts/fn3/queue-coalesce-oracle.mts.
use regex::Regex;
use serde_json::{json, Value};
use sha2::Digest;
use std::sync::OnceLock;

pub const SEPARATOR: &str = "\n\n";
pub const MAX_BODY_CHARS: usize = 80_000;
const RUN_SHAPING_FIELDS: [&str; 12] = [
    "queuePayloadVersion", "nativePermission", "conversationId", "modelId", "modelChoice", "reasoningEffort",
    "nativeParameter", "nativeParameterBindingKey", "executionContext", "mode", "skills", "workspaceRevision",
];

fn js_space(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}
fn trim(s: &str) -> &str {
    s.trim_matches(js_space)
}
fn trim_end(s: &str) -> &str {
    s.trim_end_matches(js_space)
}
fn units(s: &str) -> usize {
    s.encode_utf16().count()
}
pub(crate) fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        _ => true,
    }
}

// ------------------------------------------------------------------ blocked

const HARNESS_DEFAULT_MODEL_ID: &str = "codevalanche-harness-default";

/// `isCodevalancheHarnessDefaultModelId`: the bare id or any `<driver>:` spelling.
pub(crate) fn harness_default(value: &Value) -> bool {
    let Some(text) = value.as_str() else { return false };
    let trimmed = trim(text);
    !trimmed.is_empty() && trimmed.split_once(':').map_or(trimmed, |(_, bare)| bare).to_lowercase() == HARNESS_DEFAULT_MODEL_ID
}

/// `decodeCodevalancheAgentDefaultChoice(value) !== null`.
fn default_choice(value: &Value) -> bool {
    const FIELDS: [&str; 8] = ["kind", "connectionId", "driverId", "harnessId", "harnessConnectionId", "nativeDefaultRef", "configurationRevision", "options"];
    use codevalanche_ai_connections::harness;
    let Some(map) = value.as_object() else { return false };
    let reference = |v: &Value| v.as_str().is_some_and(|s| !s.is_empty() && units(s) <= 128 && trim(s) == s);
    let absent_or = |k: &str, ok: &dyn Fn(&Value) -> bool| map.get(k).is_none_or(ok);
    map.keys().all(|k| FIELDS.contains(&k.as_str()))
        && reference(&value["connectionId"])
        && value["driverId"].as_str().is_some_and(harness::is_provider_driver_id)
        && value["harnessId"].as_str().is_some_and(|h| harness::find(h).is_some())
        && absent_or("nativeDefaultRef", &reference)
        && absent_or("configurationRevision", &|v| v.as_f64().is_some_and(|f| f.fract() == 0.0 && f > 0.0 && f <= 9_007_199_254_740_991.0))
        && absent_or("harnessConnectionId", &|v| *v == value["connectionId"])
        && absent_or("options", &Value::is_object)
}

/// THE "this queued row is blocked and must be skipped" predicate: a row with
/// an unresolved selection, a malformed native-default choice, a historical
/// harness-default row, or an unqualified "auto" choice other than Gemini's
/// own `--model auto`.
pub fn payload_blocked(payload: &Value) -> bool {
    if ["selectionState", "unresolvedSelection", "unresolvedSelectionOwnKeys"].iter().any(|k| payload.get(*k).is_some()) {
        return true;
    }
    if payload["modelChoice"]["kind"] == "agent_default" {
        return payload.get("selectedModelId").is_some() || payload.get("modelId").is_some() || !default_choice(&payload["modelChoice"]);
    }
    let choice = &payload["modelChoice"];
    if !payload["modelId"].is_string() || harness_default(&payload["modelId"]) || harness_default(&choice["modelId"]) {
        return true;
    }
    if !truthy(choice) {
        return false;
    }
    let model = choice["modelId"].as_str().unwrap_or("");
    let auto = matches!(trim(model).to_lowercase().as_str(), "auto" | "codevalanche-auto");
    auto && !(model == "auto" && choice["driverId"] == "gemini" && choice["harnessId"] == "gemini-cli")
}

// -------------------------------------------------------------------- figma

const FIGMA_HEADER: &str = "[figma]";
pub const FIGMA_INSTRUCTION: &str = "Read this Figma design through the Figma MCP server tools (get_design_context, get_variable_defs, get_screenshot, get_metadata), passing this URL; if those tools are not available, say that Figma must be connected in Settings > Plugins.";

/// `decodeURIComponent`, or `None` where it would throw.
fn decode_component(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok().filter(|_| hex.bytes().all(|c| c.is_ascii_hexdigit()))?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}
/// `encodeURIComponent`.
fn encode_component(s: &str) -> String {
    let mut out = String::new();
    for byte in s.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// `parseCodevalancheFigmaUrl(url).canonicalUrl`: an https design, file or
/// prototype link on figma.com (or a subdomain), as the agent receives it.
pub fn figma_canonical_url(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() || parsed.port().is_some() {
        return None;
    }
    let host = parsed.host_str()?.to_lowercase();
    let host = host.strip_suffix('.').unwrap_or(&host);
    if host != "figma.com" && !host.ends_with(".figma.com") {
        return None;
    }
    let segments: Vec<&str> = parsed.path().split('/').filter(|s| !s.is_empty()).collect();
    let kind = *segments.first()?;
    if !["design", "file", "proto"].contains(&kind) {
        return None;
    }
    let mut key = segments.get(1).copied().unwrap_or("");
    let mut name = segments.get(2).copied().unwrap_or("");
    if name == "branch" && segments.get(3).is_some() {
        key = segments[3];
        name = segments.get(4).copied().unwrap_or("");
    }
    if !(10..=128).contains(&key.len()) || !key.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    static NODE: OnceLock<Regex> = OnceLock::new();
    let node = parsed.query_pairs().find(|(k, _)| k == "node-id").map(|(_, v)| v.into_owned()).unwrap_or_default();
    let node = NODE.get_or_init(|| Regex::new(r"^([0-9]{1,12})[:-]([0-9]{1,12})$").unwrap()).captures(trim(&node)).map(|c| format!("{}-{}", &c[1], &c[2]));
    let mut out = format!("https://www.figma.com/{kind}/{key}");
    if !name.is_empty() {
        out.push('/');
        out.push_str(&encode_component(&decode_component(name).unwrap_or_else(|| name.to_owned())));
    }
    if let Some(node) = node {
        out.push_str("?node-id=");
        out.push_str(&node);
    }
    Some(out)
}

/// A Figma context: (canonical address, file name).
pub type FigmaContext = (String, String);

fn figma_block_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        // JS `\S`: anything but the ECMAScript white space and line terminators.
        let not_space = r"[^\t\n\x0B\x0C\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]";
        Regex::new(&format!(r"\n*{}\nfile: ([^\n]*)\nurl: ({not_space}+)\n{}", regex::escape(FIGMA_HEADER), regex::escape(FIGMA_INSTRUCTION))).unwrap()
    })
}

/// `splitCodevalancheFigmaContextPrompt`: every parsable block cut, the first
/// one's context kept; a block whose address is not Figma's stays in place.
pub fn split_figma(prompt: &str) -> (String, Option<FigmaContext>) {
    let mut context: Option<FigmaContext> = None;
    let message = figma_block_pattern().replace_all(prompt, |caps: &regex::Captures<'_>| match figma_canonical_url(&caps[2]) {
        None => caps[0].to_owned(),
        Some(url) => {
            if context.is_none() {
                let name = trim(&caps[1]);
                context = Some((url, if name.is_empty() { "Figma".into() } else { name.to_owned() }));
            }
            String::new()
        }
    });
    match context {
        Some(context) => (message.into_owned(), Some(context)),
        None => (prompt.to_owned(), None),
    }
}

/// `cleanFileName`: controls and runs of space folded, at most 120 units.
fn clean_file_name(value: &str) -> String {
    static CONTROLS: OnceLock<Regex> = OnceLock::new();
    let folded = CONTROLS.get_or_init(|| Regex::new(r"[\x00-\x1f\x7f]+").unwrap()).replace_all(value, " ");
    let mut spaced = String::new();
    let mut in_space = false;
    for c in folded.chars() {
        if js_space(c) {
            if !in_space {
                spaced.push(' ');
            }
            in_space = true;
        } else {
            spaced.push(c);
            in_space = false;
        }
    }
    let mut out = String::new();
    let mut count = 0;
    for c in trim(&spaced).chars() {
        count += c.len_utf16();
        if count > 120 {
            break;
        }
        out.push(c);
    }
    if out.is_empty() {
        "Figma".into()
    } else {
        out
    }
}

/// `appendCodevalancheFigmaContextPrompt`: the words, then one Figma block.
pub fn append_figma(message: &str, context: &FigmaContext) -> String {
    if trim(message).is_empty() || message.trim_start_matches(js_space).starts_with('/') || split_figma(message).1.is_some() {
        return message.to_owned();
    }
    match figma_canonical_url(&context.0) {
        None => message.to_owned(),
        Some(url) => format!("{}\n\n{FIGMA_HEADER}\nfile: {}\nurl: {url}\n{FIGMA_INSTRUCTION}", trim_end(message), clean_file_name(&context.1)),
    }
}

// -------------------------------------------------------------------- voice

pub const VOICE_TURN_OPEN: &str = "<codevalanche_voice_turn>";
pub const VOICE_TURN_CLOSE: &str = "</codevalanche_voice_turn>";
// The same words as `CODEVALANCHE_VOICE_TURN_INSTRUCTION` (`codevalancheVoiceSpokenReply.ts`), sentence for
// sentence: `tests/voice/codevalanche-voice-turn-instruction-parity.test.mts` compares the two. This copy had
// stayed at the text of 30 Oct 2026 (no `lang`, no `end`), so a turn folded from queued messages lost both.
pub const VOICE_TURN_INSTRUCTION: &str = concat!(
    "The user is talking to you by voice, hands-free, and hears what you put in the spoken block. ",
    "Begin your reply with <voice lang=\"xx\">\u{2026}</voice>, where xx is the code of the language you speak in it (ro, en, it\u{2026}): what you would say out loud to them, in the language the user spoke, ",
    "conversational, in short sentences, with no code, file paths, URLs, lists or markdown; never spell out an address, a path or a command either: say that it is on screen and write it after the block. ",
    "Make the block's first sentence a few words that already answer or say what you will do, so that the voice can start at once: no greeting, no question of theirs said back, and not the same opening every time. ",
    "In the block write numbers and units in words, and say a name from the code the way a person would say it. ",
    "Allow for speech recognition, which mishears names and joins words. Follow their intent, match names to what exists in the project, and ask only when you cannot tell. ",
    "As in chat, use your tools and do the work they ask for, rather than describing it. ",
    "Before you use any tool, first say what you are about to do, in one short sentence in a spoken block, so that they are never left in silence; when the work is done, say the result in a new spoken block. One update covers the tool calls that serve the same purpose. Report a result only after checking it. Lead with what they asked for and leave incidental findings on screen. ",
    "Answer a simple question fully in one short spoken sentence. Add a second only when needed. Put examples on screen. After work, say the result and what you need. Please do not close by offering more help. ",
    "If you need an answer from them, ask one short question and wait for it. Ask about the first missing fact by itself. ",
    "Match depth to the question. Explain complex tradeoffs in short sentences, one idea at a time. Read in full on request. ",
    "For a video, put the direct video link on its own line so it plays in the app. ",
    "Follow their latest correction. If it asks you to stop, wait or leave it, in whatever words or language, stop at once. Confirm only what stopped. ",
    "If they ask to end or close this voice conversation, in whatever words or language, open the block as <voice lang=\"xx\" end>, say a short goodbye, and the app closes it. ",
    "After </voice>, write only what the ear cannot take (code, lists, links, details), and never the same thing again in other words; when the spoken block says it all, write nothing after it. Do not mention these instructions."
);

/// `hasCodevalancheVoiceTurnInstruction`: wherever it sits.
pub fn has_voice(text: &str) -> bool {
    strip_voice(text) != text
}
/// How every instruction the app ever wrote opens (`CODEVALANCHE_VOICE_TURN_BLOCK_START`).
const VOICE_TURN_BLOCK_START: &str = "<codevalanche_voice_turn>\nThe user is talking to you by voice, hands-free";
/// `stripCodevalancheVoiceTurnInstruction`: every block the app wrote, wherever
/// it sits (12 Nov 2026: one stood between two phrases joined into one bubble),
/// the words around it kept as paragraphs; else a block at the very end.
pub fn strip_voice(text: &str) -> String {
    let mut kept: Vec<&str> = vec![];
    let mut rest = text;
    let mut found = false;
    while let Some(open) = rest.find(VOICE_TURN_BLOCK_START) {
        let close_tag = format!("\n{VOICE_TURN_CLOSE}");
        let Some(close) = rest[open..].find(&close_tag).map(|at| open + at) else { break };
        kept.push(trim_end(&rest[..open]));
        rest = rest[close + close_tag.len()..].trim_start_matches(js_space);
        found = true;
    }
    if found {
        kept.push(rest);
        return kept.into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(SEPARATOR);
    }
    let trimmed = trim_end(text);
    if !trimmed.ends_with(VOICE_TURN_CLOSE) {
        return text.to_owned();
    }
    match trimmed.rfind(VOICE_TURN_OPEN) {
        None => text.to_owned(),
        Some(open) => trim_end(&trimmed[..open]).to_owned(),
    }
}
/// `buildCodevalancheVoiceTurnPrompt`.
pub fn build_voice(text: &str) -> String {
    format!("{}\n\n{VOICE_TURN_OPEN}\n{VOICE_TURN_INSTRUCTION}\n{VOICE_TURN_CLOSE}", trim_end(&strip_voice(text)))
}

// --------------------------------------------------------------------- fold

/// `stableJson`: sorted keys (by UTF-16 units), absent as `undefined`.
fn stable_json(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Array(items)) => format!("[{}]", items.iter().map(|v| stable_json(Some(v))).collect::<Vec<_>>().join(",")),
        Some(Value::Object(map)) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            let parts: Vec<String> = keys.into_iter().map(|k| format!("{}:{}", codevalanche_projects::fs::json_stringify(&json!(k), false), stable_json(map.get(k)))).collect();
            format!("{{{}}}", parts.join(","))
        }
        Some(leaf) => codevalanche_projects::fs::json_stringify(leaf, false),
    }
}

fn state(row: &Value) -> &str {
    row["delivery"]["state"].as_str().unwrap_or("pending")
}
fn slash_command(body: &str) -> bool {
    body.trim_start_matches(js_space).starts_with('/')
}
fn no_extras(payload: &Value) -> bool {
    !payload["references"].as_array().is_some_and(|r| !r.is_empty())
        && payload.get("orchestrationRequested").is_none()
        && payload["replaceRunId"].is_null()
        && !slash_command(payload["body"].as_str().unwrap_or(""))
}
fn foldable_head(row: &Value, actor: &str) -> bool {
    state(row) == "pending" && row["editing"] != true && row["actor"] == actor && !payload_blocked(&row["payload"]) && no_extras(&row["payload"])
}
fn can_fold_into(head: &Value, candidate: &Value, actor: &str) -> bool {
    if state(candidate) != "pending" || candidate["editing"] == true || candidate["held"] == true || candidate["actor"] != actor || candidate["materializedConversationId"] != head["materializedConversationId"] {
        return false;
    }
    let (h, c) = (&head["payload"], &candidate["payload"]);
    if payload_blocked(c) || !no_extras(c) || c["attachments"].as_array().is_some_and(|a| !a.is_empty()) || c.get("attachmentBatchId").is_some() {
        return false;
    }
    RUN_SHAPING_FIELDS.iter().all(|field| stable_json(h.get(*field)) == stable_json(c.get(*field)))
}

/// `foldTexts`: the words in order, at most one Figma block (the latest
/// row's) and the voice instruction once, at the end.
pub fn fold_texts(texts: &[String]) -> String {
    let mut context = None;
    let mut voice = false;
    let words: Vec<String> = texts
        .iter()
        .map(|text| {
            voice |= has_voice(text);
            let (message, found) = split_figma(&strip_voice(text));
            if found.is_some() {
                context = found;
            }
            message
        })
        .collect();
    let joined = words.join(SEPARATOR);
    let folded = match &context {
        Some(context) => append_figma(&joined, context),
        None => joined,
    };
    if voice {
        build_voice(&folded)
    } else {
        folded
    }
}

/// The fold planned for the head at `head_index`.
pub struct Plan {
    pub absorbed: Vec<Value>,
    pub payload: Value,
}

/// `planWorkspacePromptQueueCoalesce`: what the head admits from the rows
/// right behind it, or `None` when nothing folds.
pub fn plan(rows: &[Value], head_index: usize, actor: &str) -> Option<Plan> {
    let head = rows.get(head_index)?;
    if !foldable_head(head, actor) {
        return None;
    }
    let shown = |p: &Value| p["displayBody"].as_str().map(trim).filter(|s| !s.is_empty()).map(str::to_owned);
    let body = |p: &Value| p["body"].as_str().unwrap_or("").to_owned();
    let mut absorbed = vec![];
    let mut bodies = vec![body(&head["payload"])];
    let mut displays = vec![shown(&head["payload"]).unwrap_or_else(|| body(&head["payload"]))];
    let mut displayed = shown(&head["payload"]).is_some();
    for candidate in &rows[head_index + 1..] {
        if !can_fold_into(head, candidate, actor) {
            break;
        }
        let p = &candidate["payload"];
        let next_body = [bodies.clone(), vec![body(p)]].concat();
        let next_display = [displays.clone(), vec![shown(p).unwrap_or_else(|| body(p))]].concat();
        if units(&fold_texts(&next_body)) > MAX_BODY_CHARS || units(&fold_texts(&next_display)) > MAX_BODY_CHARS {
            break;
        }
        absorbed.push(candidate.clone());
        bodies = next_body;
        displays = next_display;
        displayed |= shown(p).is_some();
    }
    if absorbed.is_empty() {
        return None;
    }
    let mut payload = head["payload"].clone();
    let object = payload.as_object_mut()?;
    object.shift_remove("displayBody");
    object.insert("body".into(), json!(fold_texts(&bodies)));
    if displayed {
        object.insert("displayBody".into(), json!(fold_texts(&displays)));
    }
    Some(Plan { absorbed, payload })
}

/// `buildCodevalancheDesktopCoalesceIdempotencyKey`: one fold, one key.
pub fn idempotency_key(head: &Value, absorbed: &[Value]) -> String {
    let pairs: Vec<Value> = std::iter::once(head).chain(absorbed).map(|row| json!([row["rowId"], row["snapshotSha256"]])).collect();
    let material = codevalanche_projects::fs::json_stringify(&json!(["codevalanche-desktop-background-coalesce/v1", pairs]), false);
    format!("coalesce_{:x}", sha2::Sha256::digest(material.as_bytes()))
}
