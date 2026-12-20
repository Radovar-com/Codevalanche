//! The incumbent's native request preparers
//! (`chainCodevalancheDesktopNativeRequestPreparers` in
//! `_externalHarnessRuntime.ts`), run once on the provider request before the
//! accepted material is prepared and before the plan measures the turn:
//!
//! 1. #140 pasted text (`codevalancheDesktopPastedTextTurn.ts`): a long paste
//!    travels as a `pasted-context-*.md|txt` attachment; its text becomes words
//!    of the turn and its id leaves `attachmentIds`.
//! 2. The side chat note (`_sideChatNote.ts`): a side chat's first own turn is
//!    told it is a copy, before the handoff measures the turn.
//!
//! The conversation handoff and the fork continuation (Node's later two
//! preparers) live in the plan itself (`native_plans_context`, the continuity
//! stores). Every preparer is total: any reader failure leaves the request
//! exactly as it came. The run's journal keeps the admitted request.
use serde_json::{json, Value};

/// JavaScript's `String.prototype.trim` whitespace (also `\s` under `/u`).
fn js_space(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}
fn js_trim(s: &str) -> &str {
    s.trim_matches(js_space)
}

/// `isCodevalanchePastedTextAttachment`: the composer's exact name
/// (`/^pasted-context-\d{8}-\d{6}\.(?:md|txt)$/u`) and a text type. A `kind`
/// present and other than `document` (JSON null included) is never a paste.
pub fn is_pasted_text_attachment(summary: &Value) -> bool {
    if let Some(kind) = summary.get("kind") {
        if kind != "document" {
            return false;
        }
    }
    let mime = summary["mimeType"].as_str().unwrap_or("");
    let mime = js_trim(mime.split(';').next().unwrap_or("")).to_lowercase();
    if mime != "text/markdown" && mime != "text/plain" {
        return false;
    }
    let name = summary["fileName"].as_str().unwrap_or("");
    let Some(rest) = name.strip_prefix("pasted-context-") else {
        return false;
    };
    let bytes = rest.as_bytes();
    let digits = |range: std::ops::Range<usize>| bytes.get(range).is_some_and(|b| b.iter().all(u8::is_ascii_digit));
    bytes.len() > 16 && digits(0..8) && bytes[8] == b'-' && digits(9..15) && bytes[15] == b'.' && matches!(&rest[16..], "md" | "txt")
}

/// `composeCodevalanchePastedTextTurn`: the typed words, then each paste in
/// attachment order, blank parts dropped, joined by a blank line.
pub fn compose_pasted_text_turn(typed: &str, pasted: &[String]) -> String {
    std::iter::once(typed)
        .chain(pasted.iter().map(String::as_str))
        .filter(|part| !js_trim(part).is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// `new TextDecoder("utf-8").decode(bytes)`: a leading BOM is dropped and
/// invalid sequences become U+FFFD.
pub fn decode_utf8(bytes: &[u8]) -> String {
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    String::from_utf8_lossy(bytes).into_owned()
}

/// The attachment store the pasted-text preparer reads
/// (`readCodevalancheWorkspaceChatAttachmentSummariesForNativeRun` and
/// `resolveCodevalancheWorkspaceChatAttachmentBytesForNativeRun`, which
/// consumes what it resolves for this run). Any `Err` leaves the request as it
/// came.
pub trait PastedTextReader {
    fn summaries(&self, batch_id: Option<&str>, ids: &[String], run_id: &str) -> Result<Vec<Value>, ()>;
    /// `(attachment id, bytes)` for each resolved attachment.
    fn bytes(&self, batch_id: Option<&str>, ids: &[String], run_id: &str) -> Result<Vec<(String, Vec<u8>)>, ()>;
}

/// `createCodevalancheDesktopPastedTextTurnPreparer`: the request's new input,
/// or `None` when it stays exactly as it came.
pub fn pasted_text(input: &Value, run_id: &str, question_resume: bool, reader: &dyn PastedTextReader) -> Option<Value> {
    if question_resume {
        return None;
    }
    let record = input.as_object()?;
    let run_id = js_trim(run_id);
    let root = record.get("workspaceRoot").and_then(Value::as_str).map(js_trim).unwrap_or("");
    if run_id.is_empty() || root.is_empty() {
        return None;
    }
    let identity = super::accepted_material::normalize_identity(input).ok()?;
    if identity.ids.is_empty() {
        return None;
    }
    let batch = Some(identity.batch_id.as_str()).filter(|b| !b.is_empty());
    let summaries = reader.summaries(batch, &identity.ids, run_id).ok()?;
    let pasted_ids = identity
        .ids
        .iter()
        .filter(|id| summaries.iter().find(|s| s["id"] == id.as_str()).is_some_and(is_pasted_text_attachment))
        .cloned()
        .collect::<Vec<_>>();
    if pasted_ids.is_empty() {
        return None;
    }
    let resolved = reader.bytes(batch, &pasted_ids, run_id).ok()?;
    let mut texts = vec![];
    for id in &pasted_ids {
        let (_, bytes) = resolved.iter().find(|(candidate, _)| candidate == id)?;
        texts.push(decode_utf8(bytes));
    }
    let remaining = identity.ids.iter().filter(|id| !pasted_ids.contains(id)).cloned().collect::<Vec<_>>();
    let typed = |key: &str| record.get(key).and_then(Value::as_str).unwrap_or("").to_owned();
    let mut out = input.clone();
    out["displayPrompt"] = json!(compose_pasted_text_turn(&typed("displayPrompt"), &texts));
    out["prompt"] = json!(compose_pasted_text_turn(&typed("prompt"), &texts));
    out["attachmentIds"] = json!(remaining);
    Some(out)
}

/// `buildCodevalancheSideChatNote`: the model-only note before the person's
/// first words in a side chat.
pub fn side_chat_note(source_title: Option<&str>) -> String {
    let source = match source_title.map(js_trim).filter(|t| !t.is_empty()) {
        Some(title) => format!("the conversation \"{title}\""),
        None => "another conversation".into(),
    };
    [
        format!("[Codevalanche note: this is a side chat (\"btw\"), copied from {source}. You continue that conversation's session up to the copy."),
        "Nothing you write here reaches the main conversation on its own, and what is written there after the copy does not reach you,".into(),
        "unless the person brings it over with the side chat's buttons. You work on the same project files as the main conversation,".into(),
        "so do not change a file it may be changing at the same time without asking. Now answer the person's message below.]".into(),
    ]
    .join(" ")
}

const SIDE_CHAT_NOTE_START: &str = "[Codevalanche note: this is a side chat (\"btw\")";
const SIDE_CHAT_NOTE_END: &str = "Now answer the person's message below.]

";

/// The prompt without a leading side chat note: the person's own words only
/// (23 Nov 2026, for Antigravity under Google's consumer terms).
pub fn without_side_chat_note(prompt: &str) -> &str {
    if !prompt.starts_with(SIDE_CHAT_NOTE_START) {
        return prompt;
    }
    prompt.find(SIDE_CHAT_NOTE_END).map_or(prompt, |at| &prompt[at + SIDE_CHAT_NOTE_END.len()..])
}

/// What the side chat reader returns (`readSideChat`): the conversation row,
/// its source's title, and the side chat's own message rows (copied rows name
/// their `originConversationId`).
pub struct SideChatRead {
    pub conversation: Option<Value>,
    pub source_title: Option<String>,
    pub messages: Vec<Value>,
}

fn truthy_text(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::String(s) => !s.is_empty(),
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        _ => true,
    }
}

/// `createCodevalancheSideChatNotePreparer`: the request's new input, or
/// `None` when it stays as it came. `read` is called only when the turn could
/// carry the note.
pub fn side_chat(
    input: &Value,
    policy: &Value,
    run_id: &str,
    question_resume: bool,
    read: impl FnOnce(&str, &str) -> Result<SideChatRead, ()>,
) -> Option<Value> {
    if question_resume {
        return None;
    }
    let workspace_id = policy["workspace"]["id"].as_str().filter(|s| !s.is_empty())?;
    let conversation_id = policy["workspace"]["conversationId"].as_str().filter(|s| !s.is_empty())?;
    let record = input.as_object()?;
    let display = record.get("displayPrompt").and_then(Value::as_str);
    let prompt = record.get("prompt").and_then(Value::as_str);
    let words = display.or(prompt).unwrap_or("");
    if js_trim(words).is_empty() || words.trim_start_matches(js_space).starts_with('/') {
        return None;
    }
    let read = read(workspace_id, conversation_id).ok()?;
    let conversation = read.conversation.as_ref()?;
    if conversation.get("sideChat") != Some(&Value::Bool(true)) || !truthy_text(conversation.get("forkedFromConversationId").unwrap_or(&Value::Null)) {
        return None;
    }
    let own_answer = read.messages.iter().any(|row| {
        row.get("role").and_then(Value::as_str) == Some("assistant")
            && !truthy_text(row.get("originConversationId").unwrap_or(&Value::Null))
            && row.get("runId").and_then(Value::as_str) != Some(run_id)
    });
    if own_answer {
        return None;
    }
    let note = side_chat_note(read.source_title.as_deref());
    let mut out = input.clone();
    if let Some(display) = display {
        out["displayPrompt"] = json!(format!("{note}\n\n{display}"));
    }
    if let Some(prompt) = prompt.filter(|p| !js_trim(p).is_empty()) {
        out["prompt"] = json!(format!("{note}\n\n{prompt}"));
    }
    Some(out)
}
