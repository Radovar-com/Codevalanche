//! The Codex producer's emitted evidence and assistant text envelopes. Secret
//! matcher state is isolated by native thread, turn and item identity.
use crate::delta_tail::{without_key_files, DeltaTails};
use crate::projection::normalize_item_type;
use crate::{project_semantic, OutputCoalescer};
use codevalanche_agent_process::{
    redaction::{diagnostic, known_forms, owner, owner_frame_boundaries, FormsStream},
    secret_stream::{SecretEdit, SecretStreamReader, SecretStreamSource, SecretTextStream},
};
use serde_json::{json, Map, Value};
use std::{collections::BTreeMap, rc::Rc};
/// The format of a sub-agent thread's event in a run's journal.
pub const SUBAGENT_THREAD_EVENT: &str = "codevalanche.codex_subagent_thread_event.v1";
struct Context {
    key: String,
    id: usize,
    item_id: Option<String>,
    thread: Option<Value>,
    turn: Option<Value>,
    source: SecretStreamSource,
    stream: SecretTextStream,
    /// Signed tokens, `Bearer` and URL passwords, which `stream` does not know.
    forms: FormsStream,
}
struct Piece {
    context: usize,
    start: usize,
    end: usize,
    separator: bool,
    source: SecretStreamSource,
}
pub enum ImageStoreResult {
    Kept(Value),
    Refused(String),
    Unavailable,
}
pub struct OutputProjector {
    batch: OutputCoalescer,
    known: Vec<String>,
    tails: DeltaTails,
    contexts: Vec<Context>,
    completed: BTreeMap<usize, Vec<SecretEdit>>,
    pieces: Vec<Piece>,
    next_context: usize,
    last_item: Option<String>,
    events: Vec<Value>,
    safe: Option<String>,
    disposed_raw: Option<String>,
    image_store: Option<Box<dyn FnMut(&str) -> ImageStoreResult>>,
    first_output: Option<String>,
    first_observed: bool,
}
impl OutputProjector {
    pub fn new(known: Vec<String>) -> Self {
        Self {
            batch: OutputCoalescer::default(),
            known,
            tails: DeltaTails::default(),
            contexts: Vec::new(),
            completed: BTreeMap::new(),
            pieces: Vec::new(),
            next_context: 0,
            last_item: None,
            events: Vec::new(),
            safe: None,
            disposed_raw: None,
            image_store: None,
            first_output: None,
            first_observed: false,
        }
    }
    pub fn set_image_store(&mut self, store: Box<dyn FnMut(&str) -> ImageStoreResult>) {
        self.image_store = Some(store);
    }
    pub fn take_first_model_output(&mut self) -> Option<String> {
        self.first_output.take()
    }
    pub fn deadline_ms(&self) -> Option<u64> {
        self.batch.deadline_ms()
    }
    pub fn advance(&mut self, now: u64) {
        self.batch.advance(now);
        self.consume_batches();
    }
    pub fn push(&mut self, method: &str, mut params: Value) {
        if !self.first_observed {
            if let Some(source) = classify_first(method, &params) {
                self.first_output = Some(source.into());
                self.first_observed = true;
            }
        }
        if normalize_item_type(params["item"]["type"].as_str().unwrap_or("")) == "imagegeneration" {
            if let Some(result) = params["item"]["result"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_string)
            {
                if let Some(store) = self.image_store.as_mut() {
                    let stored =
                        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| store(&result)));
                    let reference = match stored {
                        Ok(ImageStoreResult::Kept(value)) => Some(value),
                        Ok(ImageStoreResult::Refused(reason))
                            if reason != "not_configured" && reason != "write_failed" =>
                        {
                            Some(json!({"refused":reason}))
                        }
                        _ => None,
                    };
                    if let Some(reference) = reference {
                        if let Some(item) = params["item"].as_object_mut() {
                            item.shift_remove("result");
                            item.insert("codevalancheGeneratedImage".into(), reference);
                        }
                    }
                }
            }
        }
        self.batch.push(method, params);
        self.consume_batches();
    }
    pub fn flush(&mut self) {
        self.batch.flush();
        self.consume_batches();
    }
    pub fn finish(&mut self) {
        self.flush();
        for (method, params) in self.tails.finish(&self.known) {
            self.emit_evidence(&method, params);
        }
        while !self.contexts.is_empty() {
            self.finish_context(0);
        }
    }
    fn consume_batches(&mut self) {
        for event in self.batch.take_events() {
            self.emit(
                event["method"].as_str().unwrap_or(""),
                event["params"].clone(),
            );
        }
    }
    fn emit_delta(&mut self, item_id: Option<String>, text: String) {
        if text.is_empty() {
            return;
        }
        let units: Vec<u16> = text.encode_utf16().collect();
        let mut through = 0;
        let mut boundaries = owner_frame_boundaries(&text);
        boundaries.push(units.len());
        for end in boundaries {
            if end > through && end <= units.len() {
                let frame = json!({"format":"codevalanche.assistant_delta.v1","source":"codex_app_server","itemId":item_id,"text":String::from_utf16_lossy(&units[through..end]),"done":false});
                self.events.push(json!({"kind":"stdout","text":format!("{}\n",crate::wire_json::stringify(&frame))}));
            }
            through = end;
        }
    }
    fn finish_context(&mut self, index: usize) {
        let mut context = self.contexts.remove(index);
        let rest = String::from_utf16_lossy(&context.stream.finish());
        let text = context.forms.push(&rest) + &context.forms.flush();
        self.emit_delta(context.item_id, text);
        self.completed.insert(context.id, context.stream.edits());
        context.stream.release();
    }
    fn emit_evidence(&mut self, method: &str, params: Value) {
        let visible = visible_params(method, params, &self.known);
        let mut raw = Map::new();
        raw.insert("type".into(), json!(method));
        if let Some(value) = visible.as_object() {
            for (key, value) in value {
                raw.insert(key.clone(), value.clone());
            }
        } else {
            raw.insert("params".into(), visible);
        }
        let mut raw = Value::Object(raw);
        fit_frame(&mut raw);
        let semantic = project_semantic("codex", &raw);
        self.events.push(json!({"kind":"evidence","entry":{"kind":"stream_json","content":crate::wire_json::stringify(&semantic),"stdoutLine":true}}));
    }
    fn emit(&mut self, method: &str, params: Value) {
        if method == "codevalanche/subagentThreadEvent" {
            let Some(real_method) = params["method"].as_str() else {
                return;
            };
            let visible = visible_params(real_method, params.clone(), &self.known);
            let mut encoded = Map::new();
            encoded.insert(
                "format".into(),
                json!(SUBAGENT_THREAD_EVENT),
            );
            if let Some(value) = visible.as_object() {
                for (key, value) in value {
                    if key != "format" {
                        encoded.insert(key.clone(), value.clone());
                    }
                }
            }
            self.events.push(json!({"kind":"evidence","entry":{"kind":"stream_json","content":crate::wire_json::stringify(&Value::Object(encoded))}}));
            return;
        }
        if method != "item/agentMessage/delta" {
            if params.is_object() {
                let event_thread = params
                    .get("threadId")
                    .cloned()
                    .or_else(|| params["thread"].get("id").cloned());
                let event_turn = params
                    .get("turnId")
                    .cloned()
                    .or_else(|| params["turn"].get("id").cloned());
                let mut index = 0;
                while index < self.contexts.len() {
                    let context = &self.contexts[index];
                    let same_thread = event_thread.is_none() || event_thread == context.thread;
                    let same_turn = event_turn.is_none() || event_turn == context.turn;
                    let boundary = method == "turn/completed"
                        || (method == "item/completed"
                            && params["item"]["type"] == "agentMessage"
                            && params["item"]["id"].as_str() == context.item_id.as_deref());
                    if same_thread && same_turn && boundary {
                        self.finish_context(index);
                    } else {
                        index += 1;
                    }
                }
            }
            for (waited, params) in self.tails.before(method, &params, &self.known) {
                self.emit_evidence(&waited, params);
            }
            if !DeltaTails::holds(method, &params) {
                self.emit_evidence(method, params);
            } else if let Some(params) = self.tails.push(method, params, &self.known) {
                self.emit_evidence(method, params);
            }
            return;
        }
        if method == "item/agentMessage/delta" {
            let Some(delta) = params["delta"].as_str().filter(|s| !s.is_empty()) else {
                return;
            };
            let item_id = params["itemId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let key = crate::wire_json::stringify(&json!([
                params.get("threadId").unwrap_or(&Value::Null),
                params.get("turnId").unwrap_or(&Value::Null),
                item_id
            ]));
            let index = if let Some(index) = self.contexts.iter().position(|c| c.key == key) {
                index
            } else {
                let id = self.next_context;
                self.next_context += 1;
                let source = SecretStreamSource::default();
                self.contexts.push(Context {
                    key,
                    id,
                    item_id: item_id.clone(),
                    thread: params.get("threadId").cloned(),
                    turn: params.get("turnId").cloned(),
                    source: source.clone(),
                    stream: SecretTextStream::new(Rc::new(source), self.known.clone()),
                    forms: FormsStream::default(),
                });
                self.contexts.len() - 1
            };
            let context = &mut self.contexts[index];
            let units: Vec<u16> = delta.encode_utf16().collect();
            let start = context.source.append(&units);
            let changed =
                item_id.is_some() && self.last_item.is_some() && item_id != self.last_item;
            self.pieces.push(Piece {
                context: context.id,
                start,
                end: start + units.len(),
                separator: changed && !self.pieces.is_empty(),
                source: context.source.clone(),
            });
            if item_id.is_some() {
                self.last_item = item_id.clone();
            }
            self.safe = None;
            let output = String::from_utf16_lossy(&context.stream.push(start, &units));
            let output = context.forms.push(&output);
            self.emit_delta(item_id, output);
        }
    }
    pub fn raw_answer(&self) -> String {
        if let Some(raw) = &self.disposed_raw {
            return raw.clone();
        }
        let mut out = Vec::new();
        for piece in &self.pieces {
            if piece.separator {
                out.extend("\n\n".encode_utf16());
            }
            out.extend(piece.source.read(piece.start, piece.end));
        }
        String::from_utf16_lossy(&out)
    }
    pub fn safe_answer(&mut self) -> String {
        self.finish();
        if let Some(safe) = &self.safe {
            return safe.clone();
        }
        let mut out = Vec::new();
        let mut cursors: BTreeMap<usize, usize> = BTreeMap::new();
        for piece in &self.pieces {
            if piece.separator {
                out.extend("\n\n".encode_utf16());
            }
            let text = piece.source.read(piece.start, piece.end);
            let changes = self
                .completed
                .get(&piece.context)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let mut index = *cursors.get(&piece.context).unwrap_or(&0);
            let mut through = piece.start;
            while index < changes.len() && changes[index].end < piece.start {
                index += 1;
            }
            while index < changes.len() && changes[index].start < piece.end {
                let edit = &changes[index];
                if edit.end <= through && edit.start != edit.end {
                    index += 1;
                    continue;
                }
                let until = through.max(piece.end.min(edit.start));
                out.extend_from_slice(&text[through - piece.start..until - piece.start]);
                if edit.start >= piece.start {
                    out.extend_from_slice(&edit.text);
                }
                through = through.max(piece.end.min(edit.end));
                if edit.end >= piece.end {
                    break;
                }
                index += 1;
            }
            out.extend_from_slice(&text[through - piece.start..]);
            cursors.insert(piece.context, index);
        }
        let safe = known_forms(&String::from_utf16_lossy(&out));
        self.safe = Some(safe.clone());
        safe
    }
    pub fn dispose(&mut self) {
        self.finish();
        self.disposed_raw = Some(self.raw_answer());
        self.safe_answer();
        self.contexts.clear();
        self.completed.clear();
        self.pieces.clear();
    }
    pub fn take_events(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.events)
    }
}
fn classify_first(method: &str, params: &Value) -> Option<&'static str> {
    if method == "item/agentMessage/delta" {
        return Some("text_delta");
    }
    if method.starts_with("item/reasoning/") {
        let last = method.rsplit('/').next().unwrap_or("");
        if (last.ends_with("Delta") || last.ends_with("delta"))
            && last.chars().all(|c| c.is_ascii_alphabetic())
        {
            return Some("reasoning_delta");
        }
    }
    if !["item/started", "item/completed"].contains(&method) {
        return None;
    }
    let key = normalize_item_type(params["item"]["type"].as_str()?);
    if ["agentmessage", "reasoning", "plan", "todolist"].contains(&key.as_str()) {
        Some("output_item")
    } else if ["commandexecution", "filechange", "websearch"].contains(&key.as_str())
        || key.ends_with("toolcall")
    {
        Some("tool_call")
    } else {
        None
    }
}
fn visible_params(method: &str, mut params: Value, known: &[String]) -> Value {
    if !params.is_object() {
        return params;
    }
    let change = |value: &mut Value, key: &str, diagnostic_first: bool| {
        if let Some(text) = value[key].as_str() {
            let text = if diagnostic_first {
                diagnostic(text)
            } else {
                text.to_string()
            };
            value[key] = json!(known_forms(&owner(&text, known)));
        }
    };
    if DeltaTails::holds(method, &params) {
        // Before the names and values: a value's mask would cut the file's header.
        if let Some(text) = params["delta"].as_str() {
            params["delta"] = json!(without_key_files(text));
        }
        change(&mut params, "delta", false);
    }
    for key in ["message", "explanation"] {
        change(&mut params, key, false);
    }
    let project_plan = |steps: &mut Value| {
        if let Some(steps) = steps.as_array_mut() {
            for step in steps.iter_mut().filter(|s| s.is_object()) {
                for key in ["step", "text", "content", "title"] {
                    change(step, key, false);
                }
            }
        }
    };
    if params["plan"].is_array() {
        project_plan(&mut params["plan"]);
    }
    if params["item"].is_object() {
        let item = &mut params["item"];
        let key = normalize_item_type(item["type"].as_str().unwrap_or(""));
        for field in ["text", "command", "aggregatedOutput", "query"] {
            change(item, field, false);
        }
        for field in ["plan", "items", "todos"] {
            if (field == "plan" || key == "plan" || key == "todolist") && item[field].is_array() {
                project_plan(&mut item[field]);
            }
        }
        if key == "commandexecution" {
            if let Some(actions) = item["commandActions"].as_array_mut() {
                for action in actions.iter_mut().filter(|v| v.is_object()) {
                    change(action, "command", false);
                }
            }
        }
    }
    if params["error"].is_object() {
        for key in ["message", "additionalDetails"] {
            change(&mut params["error"], key, true);
        }
    }
    params
}

/// The most a recorded Codex frame may weigh before its largest texts are cut.
/// The journal refuses an event over 1 MiB (2 MiB for a completed item), and a
/// refused event FAILS THE WHOLE RUN (`durable_writer_event_too_large`). Owner
/// incident 12 Nov 2026 ("Fonctionnaient"): an `rg` over a large tree finished
/// with megabytes of `aggregatedOutput` and the turn died after 4.5 minutes,
/// holding the phrases said meanwhile; again on 13 Nov in a Missions run. The
/// output already reached the screen as deltas and the agent got it from Codex
/// itself, so the record keeps the head and tail of what is too long, and says
/// how much it left out. A frame under the budget stays byte for byte.
pub(crate) use codevalanche_agent_durable_writer::evidence_fit::FRAME_BUDGET;

/// The shared fit every harness's evidence goes through
/// (`codevalanche_agent_durable_writer::evidence_fit`).
pub(crate) fn fit_frame(raw: &mut Value) {
    codevalanche_agent_durable_writer::evidence_fit::fit_frame(raw)
}

#[cfg(test)]
mod fit_frame_tests {
    use super::*;

    #[test]
    fn a_frame_under_the_budget_is_recorded_byte_for_byte() {
        let mut raw = json!({"type":"item/completed","item":{"type":"commandExecution","aggregatedOutput":"x".repeat(200_000),"command":"rg"}});
        let before = raw.clone();
        fit_frame(&mut raw);
        assert_eq!(raw, before);
    }

    #[test]
    fn a_huge_command_output_keeps_its_head_and_tail_and_fits_the_journal() {
        let output = format!("FIRST LINE
{}
LAST LINE", "src/a.tsx:12: reimbursement \"calc\" ăîș
".repeat(120_000));
        let mut raw = json!({"type":"item/completed","item":{"type":"commandExecution","id":"call_1","command":"rg -n reimburse","aggregatedOutput":output,"exitCode":0,"status":"completed"}});
        fit_frame(&mut raw);
        let item = &raw["item"];
        assert!(crate::wire_json::stringify(&raw).len() <= FRAME_BUDGET);
        // The frame wrapped as journal content (JSON inside JSON) stays under the 1 MiB event limit.
        let content = crate::wire_json::stringify(&project_semantic("codex", &raw));
        assert!(crate::wire_json::stringify(&json!({"content": content})).len() < 1024 * 1024);
        let kept = item["aggregatedOutput"].as_str().unwrap();
        assert!(kept.starts_with("FIRST LINE
") && kept.ends_with("
LAST LINE"), "head and tail kept");
        assert!(kept.contains("characters left out of the record"));
        assert_eq!((item["command"].as_str(), item["exitCode"].as_i64(), item["id"].as_str()), (Some("rg -n reimburse"), Some(0), Some("call_1")));
    }

    #[test]
    fn a_picture_too_large_for_the_record_is_named_not_cut_into_a_broken_image() {
        let picture = format!("data:image/png;base64,{}", "A".repeat(2_200_000));
        let mut raw = json!({"type":"item/completed","item":{"type":"dynamicToolCall","tool":"browser_screenshot","contentItems":[{"type":"inputText","text":"tab"},{"type":"inputImage","imageUrl":picture}]}});
        fit_frame(&mut raw);
        assert!(crate::wire_json::stringify(&raw).len() <= FRAME_BUDGET);
        assert_eq!(raw["item"]["contentItems"][0]["text"], "tab");
        assert!(raw["item"]["contentItems"][1]["imageUrl"].as_str().unwrap().starts_with("[picture left out of the record"));
    }
}
