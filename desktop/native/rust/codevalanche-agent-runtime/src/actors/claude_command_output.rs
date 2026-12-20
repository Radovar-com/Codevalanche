//! Read Claude's own foreground shell task output. A read never starts a model
//! turn, changes the task's background state or waits for a control reply.
use crate::steps::describe::claude_tool;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

const INTERVAL: Duration = Duration::from_secs(2);
const TIMEOUT: Duration = Duration::from_secs(5);
const PREFIX: &str = "codevalanche_command_tail_";

struct Command {
    task: Option<String>,
    due: Instant,
    pending: Option<String>,
    last: String,
}

#[derive(Default)]
pub(super) struct CommandOutput {
    calls: BTreeMap<String, Command>,
    sequence: u64,
}

impl CommandOutput {
    pub fn clear(&mut self) {
        self.calls.clear(); // Keep the sequence across retained CLI handoffs.
    }

    pub fn observe(&mut self, frame: &Value, now: Instant) {
        if !frame["parent_tool_use_id"].is_null() {
            return;
        }
        match frame["type"].as_str() {
            Some("assistant" | "user") => {
                for block in frame["message"]["content"].as_array().into_iter().flatten() {
                    if block["type"] == "tool_result" {
                        if let Some(id) = block["tool_use_id"].as_str() {
                            self.calls.remove(id);
                        }
                    } else if block["type"] == "tool_use" {
                        let (Some(id), Some(name)) = (block["id"].as_str(), block["name"].as_str())
                        else {
                            continue;
                        };
                        if !matches!(name, "Bash" | "PowerShell") {
                            continue;
                        }
                        let seed = claude_tool(name, &block["input"], &str::to_owned);
                        if seed.is_some_and(|s| {
                            !s.output_hidden && !s.background && !s.label.is_empty()
                        }) {
                            self.calls.entry(id.into()).or_insert_with(|| Command {
                                task: None,
                                due: now,
                                pending: None,
                                last: String::new(),
                            });
                        }
                    }
                }
            }
            Some("system")
                if frame["subtype"] == "task_started"
                    && frame["task_type"] == "local_bash"
                    && frame["is_backgrounded"] != true
                    && frame["parent_task_id"].is_null() =>
            {
                if let (Some(call), Some(task)) =
                    (frame["tool_use_id"].as_str(), frame["task_id"].as_str())
                {
                    if let Some(command) = self.calls.get_mut(call) {
                        command.task = Some(task.into());
                    }
                }
            }
            Some("system")
                if frame["subtype"] == "task_notification"
                    || (frame["subtype"] == "task_updated"
                        && (frame["patch"]["is_backgrounded"] == true
                            || matches!(
                                frame["patch"]["status"].as_str(),
                                Some("completed" | "failed" | "killed" | "stopped")
                            ))) =>
            {
                if let Some(task) = frame["task_id"].as_str() {
                    self.calls
                        .retain(|_, command| command.task.as_deref() != Some(task));
                }
            }
            Some("result") => self.clear(),
            _ => {}
        }
    }

    pub fn next_read(&mut self, now: Instant) -> Option<Value> {
        // Older CLIs may not answer this optional control. Leave the run alone.
        self.calls.retain(|_, c| c.pending.is_none() || now < c.due);
        let command = self
            .calls
            .values_mut()
            .find(|c| c.task.is_some() && c.pending.is_none() && now >= c.due)?;
        self.sequence += 1;
        let id = format!("{PREFIX}{}", self.sequence);
        command.due = now + TIMEOUT;
        command.pending = Some(id.clone());
        Some(
            json!({"type":"control_request","request_id":id,"request":{"subtype":"get_task_output","task_id":command.task}}),
        )
    }

    pub fn reply_id(frame: &Value) -> Option<&str> {
        if frame["type"] != "control_response" {
            return None;
        }
        frame["response"]["request_id"]
            .as_str()
            .filter(|s| s.starts_with(PREFIX))
    }

    pub fn accept(&mut self, id: &str, response: &Value, now: Instant) -> Option<(&str, &str)> {
        let (tool, command) = self
            .calls
            .iter_mut()
            .find(|(_, c)| c.pending.as_deref() == Some(id))?;
        // An unsupported read expires at its deadline.
        if response["subtype"] != "success" {
            return None;
        }
        // Claude bounds the tail in characters. A UTF-8 character may take four bytes.
        let output = response["response"]["output"]
            .as_str()
            .filter(|s| s.len() <= 8192 * 4)?;
        command.pending = None;
        command.due = now + INTERVAL;
        if command.last == output {
            return None;
        }
        command.last = output.into();
        Some((tool, &command.last))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_output_masks_private_values_before_publishing_partial_and_complete_lines() {
        let collector =
            codevalanche_claude_adapter::Collector::new(json!({"knownSecrets":["fixture-secret"]}));
        let sample =
            |text| collector.command_output_evidence("build", text)["content"]["output"].clone();
        assert_eq!(sample("compile: fixture-sec"), "compile: ");
        assert_eq!(
            sample("compile: fixture-secret\nlinked"),
            "compile: [REDACTED]\nlinked"
        );
    }

    #[test]
    fn command_output_journals_only_the_tail_a_row_can_show() {
        let collector = codevalanche_claude_adapter::Collector::new(json!({}));
        let mut text = (1..=50).map(|i| format!("line {i}\n")).collect::<String>();
        text.push_str(&"x".repeat(5000));
        text.push_str("\n10%\r55%\r100%\n");
        let sample = collector.command_output_evidence("build", &text)["content"]["output"].clone();
        let mut expected = (43..=50).map(|i| format!("line {i}\n")).collect::<String>();
        expected.push_str(&"x".repeat(300));
        expected.push_str("\n100%\n");
        assert_eq!(sample, expected);
    }

    fn start(
        reader: &mut CommandOutput,
        now: Instant,
        tool: &str,
        command: &str,
        background: bool,
    ) {
        reader.observe(&json!({"type":"assistant","message":{"content":[{
            "type":"tool_use","id":tool,"name":"Bash","input":{"command":command,"run_in_background":background}
        }]}}), now);
        reader.observe(
            &json!({"type":"system","subtype":"task_started","task_type":"local_bash",
            "tool_use_id": tool,"task_id":tool,"is_backgrounded":background}),
            now,
        );
    }

    #[test]
    fn command_output_reads_only_visible_foreground_tasks_and_expires_an_unanswered_request() {
        let now = Instant::now();
        let mut reader = CommandOutput::default();
        start(&mut reader, now, "private", "printenv", false);
        start(&mut reader, now, "background", "npm test", true);
        assert!(reader.next_read(now).is_none());
        start(&mut reader, now, "build", "npm run build", false);
        assert_eq!(
            reader.next_read(now).unwrap()["request"]["task_id"],
            "build"
        );
        assert!(reader.next_read(now + TIMEOUT).is_none());
    }

    #[test]
    fn command_output_deduplicates_quiet_reads_and_discards_late_replies_across_turns() {
        let now = Instant::now();
        let mut reader = CommandOutput::default();
        let reply = json!({"subtype":"success","response":{"output":"compiling"}});
        start(&mut reader, now, "build", "npm run build", false);
        let first = reader.next_read(now).unwrap();
        assert_eq!(
            reader.accept(first["request_id"].as_str().unwrap(), &reply, now),
            Some(("build", "compiling"))
        );
        assert!(reader.next_read(now).is_none());
        let second = reader.next_read(now + INTERVAL).unwrap();
        assert!(reader
            .accept(
                second["request_id"].as_str().unwrap(),
                &reply,
                now + INTERVAL
            )
            .is_none());
        let late = reader.next_read(now + INTERVAL * 2).unwrap();
        reader.clear();
        start(&mut reader, now, "test", "npm test", false);
        let current = reader.next_read(now).unwrap();
        assert_ne!(late["request_id"], current["request_id"]);
        assert!(reader
            .accept(late["request_id"].as_str().unwrap(), &reply, now)
            .is_none());
        assert_eq!(
            reader.accept(current["request_id"].as_str().unwrap(), &reply, now),
            Some(("test", "compiling"))
        );
    }
}
