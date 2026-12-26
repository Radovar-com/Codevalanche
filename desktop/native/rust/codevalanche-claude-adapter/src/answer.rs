//! Claude may send both streamed text and complete or incremental assistant
//! frames. Keep one answer per message, in the order messages first appeared.
#[derive(Default)]
struct AnswerMessage {
    id: String,
    streamed: String,
    framed: String,
}

impl AnswerMessage {
    fn text(&self) -> &str {
        if self.framed.starts_with(&self.streamed) {
            &self.framed
        } else {
            &self.streamed
        }
    }
}

#[derive(Default)]
pub(super) struct Answer {
    closed: Vec<String>,
    open: Vec<AnswerMessage>,
}

impl Answer {
    fn message(&mut self, id: &str) -> &mut AnswerMessage {
        let index = match self.open.iter().position(|m| m.id == id) {
            Some(index) => index,
            None => {
                self.open.push(AnswerMessage {
                    id: id.into(),
                    ..Default::default()
                });
                self.open.len() - 1
            }
        };
        &mut self.open[index]
    }

    pub(super) fn streamed(&mut self, id: &str, text: &str) {
        self.message(id).streamed.push_str(text)
    }

    pub(super) fn framed<'a>(&mut self, id: &str, text: &'a str) -> &'a str {
        let m = self.message(id);
        // A cumulative frame repeats the prefix already stored. A separate
        // text block only contains the new words. Never copy the prefix back.
        let delta = text.strip_prefix(m.framed.as_str()).unwrap_or(text);
        m.framed.push_str(delta);
        if m.streamed.is_empty() { delta } else { "" }
    }

    fn open_text(&self) -> String {
        self.open
            .iter()
            .map(AnswerMessage::text)
            .filter(|s| !s.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n\n")
    }

    pub(super) fn close(&mut self, reported: Option<&str>) {
        let body = self.open_text();
        let body = body.trim();
        let result = reported.unwrap_or("").trim();
        let flat = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
        let combined = if body.is_empty() {
            result.into()
        } else if result.is_empty() || flat(body).contains(&flat(result)) {
            body.into()
        } else {
            format!("{body}\n\n{result}")
        };
        self.open.clear();
        if !combined.is_empty() {
            self.closed.push(combined)
        }
    }

    pub(super) fn text(&self) -> String {
        let mut turns = self.closed.join("\n\n");
        let open = self.open_text();
        let body = open.trim();
        if !body.is_empty() {
            if !turns.is_empty() {
                turns.push_str("\n\n");
            }
            turns.push_str(body);
        }
        turns
    }
}

/// Only the contiguous messages connected by the CLI's output-limit prompt.
/// Use the same cumulative/incremental frame handling as the live answer.
#[derive(Default)]
pub struct ContinuedAnswer {
    parts: Answer,
    pending: bool,
    can_resume: bool,
    session: serde_json::Value,
}

impl ContinuedAnswer {
    pub fn observe_root(&mut self, frame: &serde_json::Value) {
        let message = &frame["message"];
        let content = &message["content"];
        let blocks = content.as_array().map(Vec::as_slice).unwrap_or_default();
        match frame["type"].as_str() {
            Some("user") => {
                let prompt = match blocks {
                    [one] if one["type"] == "text" => one["text"].as_str(),
                    _ => content.as_str(),
                };
                if self.can_resume && !self.pending && frame["isSynthetic"] == true
                    && self.session.as_str().is_some_and(|id| !id.is_empty())
                    && message["role"] == "user" && self.session == frame["session_id"]
                    && prompt.is_some_and(|s| s.starts_with("Output token limit hit. Resume directly"))
                {
                    self.pending = true;
                } else {
                    *self = Self::default();
                }
            }
            Some("assistant") => {
                let id = message["id"].as_str().unwrap_or_default();
                if id.is_empty() || message["role"] != "assistant" || message["model"] == "<synthetic>"
                    || frame["is_error"] == true || !message["error"].is_null()
                    || !frame["error"].is_null() || blocks.is_empty()
                    || blocks.iter().any(|b| !matches!(b["type"].as_str(), Some("text" | "thinking" | "redacted_thinking")))
                {
                    *self = Self::default();
                    return;
                }
                let continues = if self.pending {
                    self.parts.open.iter().all(|part| part.id != id)
                } else {
                    self.parts.open.last().is_some_and(|part| part.id == id)
                };
                if !continues || self.session != frame["session_id"] {
                    *self = Self::default();
                }
                self.session = frame["session_id"].clone();
                self.pending = false;
                let body: String = blocks.iter().filter(|b| b["type"] == "text")
                    .filter_map(|b| b["text"].as_str()).collect();
                self.parts.framed(id, &body);
                self.can_resume = (message["stop_reason"].is_null() || message["stop_reason"] == "max_tokens")
                    && self.parts.open.last().is_some_and(|part| !part.text().trim().is_empty());
            }
            Some("system") if frame["subtype"] == "init" || frame["subtype"] == "compact_boundary" => {
                *self = Self::default();
            }
            Some("stream_event") if frame["event"]["content_block"]["type"] == "tool_use" => {
                *self = Self::default();
            }
            Some("error") => *self = Self::default(),
            _ => {}
        }
    }

    pub fn complete(self, result: &serde_json::Value) -> Option<String> {
        let tail = result["result"].as_str()?;
        let parts = &self.parts.open;
        if self.pending || self.session != result["session_id"] || parts.len() < 2
            || tail.trim().is_empty() || parts.last()?.text().trim() != tail.trim()
        {
            return None;
        }
        Some(parts.iter().map(AnswerMessage::text).collect())
    }
}
