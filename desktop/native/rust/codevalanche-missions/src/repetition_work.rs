//! Native read-only operations in their journal order. Unknown tools, an
//! incomplete result, or a request that could poll live state give no proof.
//! Only a digest and counters survive parsing each journal.
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

#[derive(PartialEq, Eq)]
pub(super) struct Work {
    pub commands: usize,
    pub reads: usize,
    digest: [u8; 32],
}

#[derive(Default)]
struct Trace {
    hash: Sha256,
    commands: usize,
    reads: usize,
    codex_turn: Option<String>,
    echo: Option<(String, [u8; 32])>,
    echoed: bool,
    calls: HashMap<String, Option<u64>>,
    partial_reads: HashSet<String>,
    finished: bool,
    claude: bool,
    codex: bool,
}

fn literal(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| {
        !s.trim().is_empty()
            && !s.contains("characters left out of the record")
            && !s.contains("[codevalanche-control-plane-redacted]")
            && !s.contains("[codevalanche-provider-session-redacted]")
            && !s.contains("[REDACTED]")
    })
}

impl Trace {
    // Length prefixes distinguish ("ab","c") from ("a","bc") even for
    // untrusted text with embedded separators. No command or path is logged.
    fn part(&mut self, data: &[u8]) {
        self.hash.update((data.len() as u64).to_le_bytes());
        self.hash.update(data);
    }
    // IDs change between turns. Use them only for matching in this
    // journal. Bind a result to its request position even when multiple
    // reads overlap. Keep the consumed slot to reject replayed IDs.
    fn start(&mut self, id: &str) -> Option<()> {
        let index = self.calls.len() as u64;
        self.calls
            .insert(id.into(), Some(index))
            .is_none()
            .then_some(())
    }

    fn complete(&mut self, id: &str) -> Option<()> {
        let index = self.calls.get_mut(id)?.take()?;
        self.part(&index.to_le_bytes());
        Some(())
    }

    fn codex(&mut self, frame: &Value) -> Option<()> {
        if self.claude || frame["harnessId"] != "codex" {
            return None;
        }
        self.codex = true;
        let raw = &frame["raw"];
        if raw["type"] != frame["eventType"] {
            return None;
        }
        match frame["eventType"].as_str()? {
            "thread/started" if self.codex_turn.is_none() => return Some(()),
            "thread/tokenUsage/updated"
            | "item/commandExecution/outputDelta"
            | "item/agentMessage/delta" => return Some(()),
            "turn/started" if self.codex_turn.is_none() && self.commands == 0 => {
                self.codex_turn = Some(literal(&raw["turn"]["id"])?.into());
                return Some(());
            }
            "turn/completed"
                if !self.finished
                    && self.codex_turn.as_deref() == Some(literal(&raw["turn"]["id"])?)
                    && raw["turn"]["status"] == "completed"
                    && raw["turn"]["error"].is_null() =>
            {
                self.finished = true;
                return Some(());
            }
            "item/started" | "item/completed" if !self.finished => {}
            _ => return None,
        }
        let item = &raw["item"];
        if raw["turnId"] != self.codex_turn.as_deref()? {
            return None;
        }
        match item["type"].as_str()? {
            "agentMessage" | "reasoning" => return Some(()),
            // Codex can echo the initial user instruction. A second
            // instruction or any change to the first is new work.
            "userMessage" if self.calls.is_empty() && !self.echoed => {
                let id = literal(&item["id"])?;
                let [block] = item["content"].as_array()?.as_slice() else {
                    return None;
                };
                if block["type"] != "text" {
                    return None;
                }
                literal(&block["text"])?;
                let digest: [u8; 32] = Sha256::digest(serde_json::to_vec(block).ok()?).into();
                if frame["eventType"] == "item/started" && self.echo.is_none() {
                    self.echo = Some((id.into(), digest));
                    return Some(());
                }
                let (start, original) = self.echo.take()?;
                if frame["eventType"] != "item/completed" || id != start || digest != original {
                    return None;
                }
                self.echoed = true;
                self.part(b"userMessage");
                self.part(&digest);
                return Some(());
            }
            "commandExecution" if self.echo.is_none() => {}
            _ => return None,
        }
        let id = literal(&item["id"])?;
        if frame["eventType"] == "item/started" {
            return self.start(id);
        }
        self.complete(id)?;
        let actions = item["commandActions"].as_array()?;
        let command = literal(&item["command"])?;
        let cwd = literal(&item["cwd"])?;
        let output = literal(&item["aggregatedOutput"])?;
        if item["status"] != "completed"
            || item["exitCode"] != 0
            || item["truncated"] == true
            || item["isBackground"] == true
            || actions.is_empty()
        {
            return None;
        }
        for action in actions {
            literal(&action["path"])?;
            literal(&action["command"])?;
            match action["type"].as_str()? {
                "read" => self.reads += 1,
                "search" => {
                    literal(&action["query"])?;
                }
                "listFiles" => {}
                _ => return None,
            }
        }
        self.part(b"codex");
        self.part(command.as_bytes());
        self.part(cwd.as_bytes());
        self.part(&serde_json::to_vec(actions).ok()?);
        self.part(output.as_bytes());
        self.commands += 1;
        Some(())
    }

    fn claude(&mut self, frame: &Value) -> Option<()> {
        if self.codex || self.finished || !frame["parent_tool_use_id"].is_null() {
            return None;
        }
        self.claude = true;
        match frame["type"].as_str()? {
            "system" if frame["subtype"] == "init" && self.reads == 0 => return Some(()),
            // --include-partial-messages announces each tool before the
            // assembled assistant block. Never infer arguments from the
            // incomplete block, and never lose an unmatched tool start.
            "stream_event" if frame["event"]["type"] == "content_block_start" => {
                let part = &frame["event"]["content_block"];
                return match part["type"].as_str()? {
                    "text" | "thinking" | "redacted_thinking" => Some(()),
                    "tool_use" if part["name"] == "Read" => self
                        .partial_reads
                        .insert(literal(&part["id"])?.into())
                        .then_some(()),
                    _ => None,
                };
            }
            // These contain transport framing, not tool results. The
            // assembled assistant block and matching user result still
            // have to be present in full.
            "stream_event"
                if matches!(
                    frame["event"]["type"].as_str()?,
                    "message_start" | "message_delta" | "message_stop" | "content_block_stop"
                ) =>
            {
                return Some(())
            }
            "result" if frame["subtype"] == "success" && frame["is_error"] == false => {
                self.finished = true;
                return Some(());
            }
            "assistant" | "user" => {}
            _ => return None,
        }
        for block in frame["message"]["content"].as_array()? {
            match (frame["type"].as_str()?, block["type"].as_str()?) {
                ("assistant", "text" | "thinking" | "redacted_thinking") => continue,
                ("assistant", "tool_use") if block["name"] == "Read" => {
                    let input = &block["input"];
                    literal(&input["file_path"])?;
                    let id = literal(&block["id"])?;
                    if !self.partial_reads.is_empty() && !self.partial_reads.remove(id) {
                        return None;
                    }
                    self.start(id)?;
                    self.part(b"claude");
                    self.part(&serde_json::to_vec(input).ok()?);
                }
                ("user", "tool_result")
                    if block["is_error"] != true && block["truncated"] != true =>
                {
                    self.complete(literal(&block["tool_use_id"])?)?;
                    self.part(literal(&block["content"])?.as_bytes());
                    self.reads += 1;
                }
                _ => return None,
            }
        }
        Some(())
    }
}

pub(super) fn read_work(events: &[Value], observed_idle: bool) -> Option<Work> {
    let mut trace = Trace::default();
    // The meter can skip damaged lines. An equality decision cannot.
    let output = events.iter().filter_map(crate::context_use::journal_output);
    for data in output {
        let text = data.as_str()?.trim();
        if text.is_empty() {
            return None;
        }
        for line in text.lines().filter(|line| !line.trim().is_empty()) {
            let frame: Value = serde_json::from_str(line).ok()?;
            if frame["schema"] == "codevalanche.harness_semantic_event.v1" {
                trace.codex(&frame)?;
            } else if frame["format"] == "codevalanche.agent_plan.v1" {
                if frame["activity"].is_object()
                    && !matches!(
                        frame["activity"]["kind"].as_str()?,
                        "read" | "search" | "command" | "thinking"
                    )
                {
                    return None;
                }
            } else if !matches!(
                frame["format"].as_str(),
                Some("codevalanche.harness_context.v1" | "codevalanche.assistant_delta.v1")
            ) {
                // Both native projectors also emit the assistant's text in
                // chunks. The ledger compares the complete answer, including
                // its blocker, so a text chunk is not another tool call.
                trace.claude(&frame)?;
            }
        }
    }
    // Parked tasks are a Claude signal. Neither ledger can replace a
    // closed native turn with all tool IDs matched exactly once.
    if (trace.reads == 0 && trace.commands == 0)
        || trace.calls.values().any(Option::is_some)
        || trace.echo.is_some()
        || !trace.partial_reads.is_empty()
        || (trace.claude && !observed_idle)
        || !trace.finished
    {
        return None;
    }
    Some(Work {
        commands: trace.commands,
        reads: trace.reads,
        digest: trace.hash.finalize().into(),
    })
}
