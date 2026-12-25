//! What a running row shows of a run's output: its plan and its children.
use super::{
    child_envelope, js_trim_end, normalize_key, output_text, plan_envelope, utf16_len, wire_of, Children, CodexFold,
    NativeSignals, Plan, CODEX_ITEM,
};
use crate::projection::{js_trim, text, truthy};
use serde_json::Value;

/// The presentation facts a running row reads, folded one event at a time: an
/// active run is asked about on every change, so its past is read only once.
pub(in crate::http::runs) struct Facts {
    harness: Option<Value>,
    envelopes: Children,
    codex: CodexFold,
    codex_seen: bool,
    native: NativeSignals,
    plan: Option<Plan>,
}

/// `options.harnessId`: given (possibly null) whenever the run has an engine.
pub(in crate::http::runs) fn harness_of(state: &Value) -> Option<Value> {
    truthy(&state["engine"]).then(|| state["engine"]["modelChoice"]["harnessId"].clone())
}

impl Facts {
    pub(in crate::http::runs) fn new(harness: Option<Value>) -> Self {
        Self {
            envelopes: Children::default(),
            codex: CodexFold::default(),
            codex_seen: false,
            native: NativeSignals::new(harness.as_ref()),
            plan: None,
            harness,
        }
    }

    /// The harness decides how every line is read: another one means a new fold.
    pub(in crate::http::runs) fn reads_as(&self, harness: &Option<Value>) -> bool {
        self.harness == *harness
    }

    pub(in crate::http::runs) fn accept(&mut self, event: &Value) {
        let harness_text = self.harness.as_ref().and_then(Value::as_str).filter(|h| !h.is_empty());
        let read_evidence_wire = harness_text.is_none_or(|h| h == "codex");
        let kind = text(&event["kind"]);
        let payload = &event["payload"];
        let wire = match kind {
            "tool.stdout" => wire_of(output_text(event)),
            "evidence.added" if read_evidence_wire => {
                let line = if payload["kind"] == "stream_json" {
                    payload["content"].as_str()
                } else {
                    output_text(event)
                };
                wire_of(line)
            }
            _ => Value::Null,
        };
        self.native.accept(event);
        let chunk = if kind == "evidence.added" && harness_text.is_some_and(|h| h != "codex") {
            None
        } else {
            output_text(event)
        };
        if let Some(chunk) = chunk {
            let item = wire["raw"]["item"].as_object().filter(|_| wire.is_object() && wire["raw"].is_object());
            let named = CODEX_ITEM.is_match(chunk)
                && (chunk.contains("\"subAgentActivity\"") || chunk.contains("\"collabAgentToolCall\""));
            let codex_item = item.filter(|i| {
                named
                    && matches!(
                        normalize_key(i.get("type").and_then(Value::as_str).unwrap_or("")).as_str(),
                        "subagentactivity" | "collabagenttoolcall"
                    )
            });
            if let Some(item) = codex_item {
                if self.codex.accept(item) {
                    self.codex_seen = true;
                }
            } else if let Some((id, status)) = child_envelope(&wire) {
                self.envelopes.set(&id, id.clone(), status == "working");
            }
        }
        if kind == "tool.stdout" {
            if let Some(next) = plan_envelope(&wire) {
                self.plan = Some(next.after(self.plan.as_ref()));
            }
        }
    }

    pub(super) fn plan(&self) -> Option<&Plan> {
        self.plan.as_ref()
    }

    /// The children at work and all of them.
    pub(super) fn children(&self) -> (usize, usize) {
        let mut children = self.envelopes.clone();
        if self.codex_seen {
            for id in &self.codex.order {
                // `boundCodexSubagentText(threadId, 200)`.
                let trimmed = js_trim(id);
                let child_id = if utf16_len(trimmed) > 200 {
                    let units: Vec<u16> = trimmed.encode_utf16().take(199).collect();
                    format!("{}…", js_trim_end(&String::from_utf16_lossy(&units)))
                } else {
                    trimmed.to_owned()
                };
                children.set(id, child_id, self.codex.running[id]);
            }
        }
        for id in &self.native.order {
            let child_id: String = String::from_utf16_lossy(&id.encode_utf16().take(200).collect::<Vec<_>>());
            children.set(&child_id.clone(), child_id, self.native.working[id]);
        }
        children.counts()
    }
}
