//! The wake-up tools' words and checks (`codevalancheDesktopWakeTools.ts`):
//! limits, the woken turn's text (item 18), the call checks of
//! `executeCodevalancheWakeTool` and the two projections.
use crate::peers::text::{self, len16};
use serde_json::{json, Map, Value};

pub const MIN_DELAY_SECONDS: i64 = 60;
pub const MAX_DELAY_SECONDS: i64 = 3_600;
pub const REASON_MAX_CHARS: usize = 2_000;
pub const MONITOR_MAX_MINUTES: i64 = 1_440;
pub const MONITOR_FILTER_MAX_CHARS: usize = 500;

/// The four tools and their argument names (the schema's `properties`).
pub const TOOLS: [(&str, &[&str]); 4] = [
    ("wake_after", &["delaySeconds", "reason"]),
    ("monitor_start", &["file", "pid", "filter", "maxMinutes", "reason"]),
    ("wake_cancel", &["id"]),
    ("wake_list", &[]),
];
pub fn is_tool(name: &str) -> bool {
    TOOLS.iter().any(|(tool, _)| *tool == name)
}

/// `readCodevalancheWakeFeatureState`: the kill switch's `wakeTool` (the
/// whole surface) and `processMonitor` (monitors, only with wake-ups on).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Features {
    pub wake_tool: bool,
    pub process_monitor: bool,
}
impl Features {
    pub fn read(disabled: impl Fn(&str) -> bool) -> Self {
        let wake_tool = !disabled("wakeTool");
        Self { wake_tool, process_monitor: wake_tool && !disabled("processMonitor") }
    }
}

/// `executeCodevalancheWakeTool`'s checks before the host's request; `Err` is
/// what it throws.
pub fn check(tool: &str, arguments: &Map<String, Value>, monitors_offered: bool, run_id: &str, workspace_root: &str, cancelled: bool) -> Result<(), String> {
    let Some((name, allowed)) = TOOLS.iter().find(|(name, _)| *name == tool) else { return Err("wake_tool_unavailable".into()) };
    if *name == "monitor_start" && !monitors_offered {
        return Err("wake_tool_unavailable".into());
    }
    if arguments.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err("wake_tool_arguments_invalid".into());
    }
    if run_id.is_empty() || workspace_root.is_empty() {
        return Err("wake_tool_binding_missing".into());
    }
    if cancelled {
        return Err("AbortError".into());
    }
    Ok(())
}

fn answer(result: &Value) -> String {
    codevalanche_projects::fs::json_stringify(result, false)
}
/// `projectCodevalancheWakeMcpResult`.
pub fn mcp_result(result: &Value) -> Value {
    let mut out = json!({"content":[{"type":"text","text":answer(result)}]});
    if result["ok"] != true {
        out["isError"] = json!(true);
    }
    out
}
/// `projectCodevalancheWakeCodexResult`.
pub fn codex_result(result: &Value) -> Value {
    json!({"success":result["ok"] == true,"contentItems":[{"type":"inputText","text":answer(result)}]})
}

/// `CODEVALANCHE_MONITOR_UNTRUSTED_DATA_SOURCE`.
pub const MONITOR_SOURCE: &str = "a file or process the agent asked Codevalanche to watch (lines its programs and their dependencies print)";

/// What ends a monitor (`CodevalancheMonitorEnd`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MonitorEnd {
    ProcessExited,
    Expired,
    Restarted,
}

/// `CodevalancheWakeTurnInput`.
pub enum TurnInput<'a> {
    Timer { catch_up: bool, wake_id: &'a str, note: &'a str, scheduled_at: &'a str, due_at: &'a str, fired_at: &'a str },
    Monitor {
        exit: bool,
        wake_id: &'a str,
        note: &'a str,
        target: &'a str,
        filter: Option<&'a str>,
        lines: &'a [String],
        omitted: usize,
        unjudged: usize,
        fired_at: &'a str,
        ended: Option<MonitorEnd>,
    },
}

/// `formatCodevalancheWakeTurnText`; `envelope_id` is the untrusted data
/// envelope's id (a seam for tests).
pub fn turn_text(input: &TurnInput<'_>, envelope_id: &str) -> String {
    match input {
        TurnInput::Timer { catch_up, wake_id, note, scheduled_at, due_at, fired_at } => {
            let reason = if *catch_up { "catch_up" } else { "timer" };
            let late = if *catch_up {
                format!("\nThis wake-up was due at {due_at}; Codevalanche was not running then, so it fires now ({fired_at}).")
            } else {
                String::new()
            };
            format!("[Codevalanche wake-up]\nWake reason: {reason}\nWake-up {wake_id}, scheduled at {scheduled_at}, fired at {fired_at}.{late}\nYour reason: {note}")
        }
        TurnInput::Monitor { exit, wake_id, note, target, filter, lines, omitted, unjudged, fired_at, ended } => {
            let reason = if *exit { "monitor_exit" } else { "monitor_line" };
            let what = if *exit {
                match ended {
                    Some(MonitorEnd::Expired) => "The monitor reached its time limit and has stopped.".to_owned(),
                    Some(MonitorEnd::Restarted) => "Codevalanche restarted, so it cannot confirm this process id still names the same process; the monitor has stopped. Check the process yourself and start a new monitor if you still need one.".to_owned(),
                    _ => "The watched process exited; the monitor has stopped.".to_owned(),
                }
            } else {
                let unjudged = if *unjudged > 0 {
                    format!(" {unjudged} new line(s) could not be checked against the filter in time and are not shown; a simpler filter avoids this.")
                } else {
                    String::new()
                };
                format!("{} new {}line(s).{unjudged} The monitor keeps watching; wake_cancel stops it.", lines.len() + omitted, if filter.is_some() { "matching " } else { "" })
            };
            let shown = if lines.is_empty() {
                String::new()
            } else {
                let more = if *omitted > 0 { format!("\n... {omitted} more line(s) not shown") } else { String::new() };
                format!("\n{}", text::wrap_untrusted(MONITOR_SOURCE, &format!("{}{more}", lines.join("\n")), envelope_id))
            };
            let filtered = filter.map(|f| format!(" (filter /{f}/)")).unwrap_or_default();
            format!("[Codevalanche wake-up]\nWake reason: {reason}\nMonitor {wake_id} on {target}{filtered}, fired at {fired_at}. {what}\nYour reason: {note}{shown}")
        }
    }
}

/// `CODEVALANCHE_WORKSPACE_MODEL_PROMPT_TEXT_MAX_CHARS` as the wake queue
/// payload's body cap.
pub const BODY_MAX_CHARS: usize = crate::peers::service::PROMPT_MAX_CHARS;

/// `buildCodevalancheWakeQueuePayload`'s body: cut to the cap with a marker.
pub fn queue_body(text_: &str) -> String {
    if len16(text_) > BODY_MAX_CHARS {
        format!("{}\n[... truncated]", text::slice16(text_, BODY_MAX_CHARS - 20))
    } else {
        text_.to_owned()
    }
}
