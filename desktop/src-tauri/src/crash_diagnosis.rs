//! Derive a local explanation from fixed observations. A recent operation is
//! context only. Timing alone never identifies the root cause of a crash.
use super::{tail, TAIL_BYTES};
use serde_json::{json, Value};
use std::path::Path;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

type Finding = (&'static str, &'static str, &'static str, &'static str);

fn window_work(detail: &Value) -> &'static str {
    match detail["running"].as_str() {
        Some("terminal.conversation") => "terminal.conversation",
        Some("user_browser.invoke") => "user_browser.invoke",
        Some("user_browser.agent") => "user_browser.agent",
        Some("user_browser.close") => "user_browser.close",
        Some("open_project") => "open_project",
        _ => "dispatch",
    }
}

fn webview(detail: &Value) -> Finding {
    let (stage, operation) = match detail["kind"].as_str() {
        Some("render_process_exited" | "render_process_unresponsive") => ("renderer", "render"),
        Some("frame_render_process_exited") => ("renderer", "render_frame"),
        Some("gpu_process_exited") => ("webview", "graphics"),
        Some("browser_process_exited") => ("webview", "browser"),
        Some("utility_process_exited") => ("webview", "utility"),
        Some("sandbox_helper_process_exited") => ("webview", "sandbox"),
        Some("ppapi_plugin_process_exited" | "ppapi_broker_process_exited") => ("webview", "plugin"),
        _ => ("webview", "unknown"),
    };
    let cause = match detail["reason"].as_str() {
        Some("out_of_memory") => "out_of_memory",
        Some("profile_deleted") => "profile_deleted",
        Some("launch_failed") => "launch_failed",
        Some("terminated") => "terminated",
        Some("crashed") => "crashed",
        Some("unresponsive") => "unresponsive",
        _ if detail["kind"] == "render_process_unresponsive" => "unresponsive",
        _ => return (stage, operation, "unknown", "unknown"),
    };
    (stage, operation, cause, "confirmed")
}

fn classify(reason: &str, detail: &Value) -> Finding {
    match reason {
        "panic" if detail["phase"] == "boot" => ("boot", "initialize", "panic", "confirmed"),
        "panic" => match detail["location"].as_str().and_then(|site| site.split(':').next()) {
            Some("native_live_state.rs") => ("engine", "publish_state", "panic", "confirmed"),
            Some("engine_link.rs") => ("engine", "observe_listener", "panic", "confirmed"),
            Some("page_watchdog.rs") => ("renderer", "heartbeat", "panic", "confirmed"),
            Some("page_process.rs") => ("renderer", "process_event", "panic", "confirmed"),
            Some("main_thread_watchdog.rs") => ("window", "observe_dispatch", "panic", "confirmed"),
            _ => ("shell", "execute", "panic", "confirmed"),
        },
        "process_exit" => ("engine", "sidecar", "unexpected_exit", "confirmed"),
        "page_process_failed" => webview(detail),
        "renderer_recovered" => ("renderer", "render", "renderer_exit", "confirmed"),
        "main_thread_stall" | "main_thread_recovered" => ("window", window_work(detail), "window_not_responding", "confirmed"),
        "page_stall" | "page_recovered" => {
            // Only the *next* beat can describe a task that ran during silence.
            let task = detail["longTaskMaxMs"].as_u64().unwrap_or(0);
            let silent = detail["silentMs"].as_u64().unwrap_or(0);
            if reason == "page_recovered" && task >= 15_000 && task <= silent {
                ("renderer", "heartbeat", "long_task", "likely")
            } else {
                ("renderer", "heartbeat", "heartbeat_missing", "confirmed")
            }
        }
        "engine_link_stall" | "engine_link_recovered" => match detail["stage"].as_str() {
            Some("publisher") => ("engine", "publish_state", "lease_expired", "confirmed"),
            Some("listener") => ("engine", "accept_connection", "probe_pending", "confirmed"),
            Some("listener_closed") => ("engine", "accept_connection", "listener_closed", "confirmed"),
            _ => ("engine", "unknown", "unknown", "unknown"),
        },
        // A missing end, even with high memory, does not identify a cause.
        "unclean_exit" => ("process", "shutdown", "unknown", "unknown"),
        _ => ("unknown", "unknown", "unknown", "unknown"),
    }
}

pub(super) fn explain(reason: &str, detail: &Value, marker: Option<&Value>, logs: &Path, now: u64) -> Value {
    let (stage, operation, cause, confidence) = classify(reason, detail);
    let mut result = json!({
        "stage": stage, "operation": operation, "cause": cause, "confidence": confidence,
        "recovered": reason.ends_with("_recovered"),
    });
    // The next launch time is not the previous crash time. Don't associate
    // a new launch's recent operations with an unclean marker.
    if reason == "unclean_exit" {
        if let Some(prior) = marker.and_then(|m| last_observation(logs, m, now)) {
            result["prior"] = prior;
        }
    } else {
        if let Some(start) = marker.and_then(|m| m["startedAtMs"].as_u64()) {
            if let Some(context) = recent_operation(logs, start, now) {
                result["context"] = context;
            }
        }
    }
    result
}

fn trace_operation(step: &str) -> Option<&'static str> {
    match step {
        "turn_stop.actor_signalled" | "turn_stop.provider" | "turn_stop.reply" => Some("stop"),
        "turn_start.timing" | "turn_start.input_written" => Some("send"),
        "input.refused" | "input.refused_run_not_closed" => Some("input_refused"),
        "retained_process_dead" => Some("reuse_process"),
        "send_restart_read_failed" => Some("resume"),
        _ => None,
    }
}

/// Read at most two short tails, only after an incident. Compare run IDs in
/// memory and retain no identifiers. Never copy a trace message or payload.
fn recent_operation(logs: &Path, start: u64, now: u64) -> Option<Value> {
    let mut run: Option<String> = None;
    let mut recent = None;
    let mut latest = 0;
    let mut input: Option<(u64, Value)> = None;
    let mut timing: Option<(u64, Value)> = None;
    let mut stop = StopEvidence::default();
    for name in ["run-trace.log", "run-trace.log.1"] {
        let text = tail(&logs.join(name), TAIL_BYTES);
        for line in text.lines().rev() {
            let Ok(row) = serde_json::from_str::<Value>(line) else { continue };
            let Some(operation) = row["step"].as_str().and_then(trace_operation) else { continue };
            let Some(id) = row["runId"].as_str().filter(|v| !v.is_empty() && v.len() <= 256) else { continue };
            let Some(stamp) = row["time"].as_str().and_then(|v| OffsetDateTime::parse(v, &Rfc3339).ok()) else { continue };
            let Ok(at) = u64::try_from(stamp.unix_timestamp_nanos() / 1_000_000) else { continue };
            if at < start || at > now || now - at > 30_000 { continue; }
            if run.get_or_insert_with(|| id.to_owned()).as_str() != id {
                return Some(json!({"operation":"concurrent"}));
            }
            if operation == "stop" { stop.observe(&row, at); }
            if at > latest {
                latest = at;
                recent = Some(json!({"operation":operation, "ageMs":now-at}));
            }
            // The input and its timing can straddle log rotation. Keep only
            // the newest row of each kind in memory, independent of file order.
            let slot = match row["step"].as_str() {
                Some("turn_start.input_written") => &mut input,
                Some("turn_start.timing") => &mut timing,
                _ => continue,
            };
            if slot.as_ref().is_none_or(|(last, _)| at > *last) {
                *slot = Some((at, row));
            }
        }
    }
    let mut recent = recent?;
    if recent["operation"] == "send" {
        if let Some((at, row)) = timing {
            // A standalone timing describes its own launch. A later input
            // (including the same millisecond) must prove it was that launch.
            let applies = match &input {
                Some((written_at, written)) if *written_at >= at => {
                    launch_key(written).is_some_and(|key| launch_key(&row) == Some(key))
                }
                _ => at == latest,
            };
            if applies { add_slowest(&mut recent, &row); }
        }
    }
    if recent["operation"] == "stop" {
        if let Some((at, _)) = input.filter(|(t, _)| *t <= latest) {
            recent["afterInputMs"] = json!(latest - at);
        }
        stop.extend(&mut recent);
    }
    Some(recent)
}

fn launch_key(row: &Value) -> Option<(&str, &str)> {
    let incident = row["incidentId"].as_str().filter(|id| !id.is_empty() && id.len() <= 128)?;
    let request = row["requestId"].as_str().filter(|id| !id.is_empty() && id.len() <= 128)?;
    Some((incident, request))
}

fn add_slowest(context: &mut Value, row: &Value) {
    let Some(name) = row["slowest"].as_str() else { return };
    if matches!(name,
        "execute_requested" | "limits_checked" | "worker_dispatched" | "worker_running" |
        "model_requested" | "model_reserved" | "material_prepared" | "launch_planned" | "actor_launching" |
        "plan.conversation_read" | "plan.folders_read" | "plan.attachments_read" | "plan.transport_read" |
        "plan.prompt_built" | "plan.repository_checked" | "plan.tools_bridge_ready" |
        "acquire.launch_prepared" | "acquire.models_read" | "acquire.models_reread" | "acquire.invocation_reserved" |
        "handed_to_kept_cli" | "process_started" | "cli_spawned") {
        context["slowest"] = json!(name);
        if let Some(ms) = row["slowestMs"].as_u64() { context["slowestMs"] = json!(ms); }
    }
}

/// A crash discovered at the next launch has an unknown time and cause.
/// Preserve the last unresolved observation, never the last launch's raw
/// details. Both process id and session start must agree, even after PID reuse.
fn last_observation(logs: &Path, marker: &Value, now: u64) -> Option<Value> {
    use std::{fs, io::Read};
    let started = marker["startedAtMs"].as_u64()?;
    let pid = marker["pid"].as_u64()?;
    let last_beat = marker["lastBeatAtMs"].as_u64().unwrap_or(started);
    let earliest = started.max(last_beat.saturating_sub(60_000));
    let latest = now.min(last_beat.saturating_add(65_000));
    let entries = fs::read_dir(logs.join(super::BOX_DIR)).ok()?;
    let mut candidates: Vec<_> = entries.flatten().filter_map(|entry| {
        let path = entry.path();
        let order = super::report_order(&path)?;
        if !(earliest..=latest).contains(&order.0) || !entry.file_type().ok()?.is_file() { return None; }
        Some((order, path))
    }).collect();
    candidates.sort_unstable();
    // Newest first. A reply is evidence for its own channel only.
    let mut window_back = false;
    let mut listener_back = false;
    let mut publisher_back = false;
    let mut heartbeat_back = false;
    let mut renderer_back = false;
    for ((at, _), path) in candidates.into_iter().rev().take(super::KEEP) {
        let Ok(file) = fs::File::open(path) else { continue };
        let mut bytes = Vec::new();
        if file.take(4097).read_to_end(&mut bytes).is_err() || bytes.len() > 4096 { continue; }
        let Ok(record) = serde_json::from_slice::<Value>(&bytes) else { continue };
        if record["schema"] != "codevalanche-crash-box@1" || record["writtenAtMs"] != at
            || record["session"]["startedAtMs"] != started || record["session"]["pid"] != pid {
            continue;
        }
        let Some(reason) = record["reason"].as_str() else { continue };
        if !super::known_report(reason) || reason == "unclean_exit" { continue; }
        let detail = &record["detail"];
        match reason {
            "main_thread_recovered" => window_back = true,
            "engine_link_recovered" => match detail["stage"].as_str() {
                Some("listener") => listener_back = true,
                Some("publisher") => publisher_back = true,
                _ => {}
            },
            "page_recovered" => heartbeat_back = true,
            "renderer_recovered" => {
                // A fresh document beat also settles the old page silence.
                // A heartbeat alone cannot settle a renderer exit.
                renderer_back = true;
                heartbeat_back = true;
            }
            "main_thread_stall" if window_back => continue,
            "engine_link_stall" if listener_back && detail["stage"] == "listener" => continue,
            "engine_link_stall" if publisher_back && detail["stage"] == "publisher" => continue,
            "page_stall" if heartbeat_back => continue,
            "page_process_failed" if heartbeat_back && detail["kind"] == "render_process_unresponsive" => continue,
            "page_process_failed" if renderer_back && detail["kind"] == "render_process_exited" => continue,
            _ => {}
        }
        if reason.ends_with("_recovered") { continue; }
        let (stage, operation, cause, _) = classify(reason, detail);
        return Some(json!({"stage":stage,"operation":operation,"cause":cause,"atMs":at}));
    }
    None
}

/// P27 links the actor, provider write and reply by (runId, traceId).
/// The caller checks runId. Keep the second key in memory only. Do not equate
/// a successful write with acceptance, and never prefer arrival order.
#[derive(Default)]
struct StopEvidence {
    trace: Option<String>,
    delivery: Option<(u64, &'static str)>,
    reply: Option<(u64, &'static str)>,
    ambiguous: bool,
    incomplete: bool,
}

impl StopEvidence {
    fn observe(&mut self, row: &Value, at: u64) {
        let Some(id) = row["traceId"].as_str().filter(|v| !v.is_empty() && v.len() <= 256) else {
            self.incomplete = true;
            return;
        };
        if self.trace.get_or_insert_with(|| id.to_owned()).as_str() != id {
            self.ambiguous = true;
            return;
        }
        let (slot, word) = match (row["step"].as_str(), row["outcome"].as_str()) {
            (Some("turn_stop.provider"), Some(value)) => (&mut self.delivery, match value {
                "written" => "written",
                "write_failed" => "write_failed",
                "exit_observed" => "exit_observed",
                "exit_unconfirmed" => "exit_unconfirmed",
                "already_exited" => "already_exited",
                "no_target" => "no_target",
                _ => return,
            }),
            (Some("turn_stop.reply"), Some(value)) => (&mut self.reply, match value {
                "accepted" => "accepted",
                "refused" => "refused",
                "expired" => "expired",
                "late" => "late",
                "duplicate" => "duplicate",
                _ => return,
            }),
            _ => return,
        };
        if let Some((previous, old)) = slot {
            if at == *previous && *old != word { self.ambiguous = true; }
            if at <= *previous { return; }
        }
        *slot = Some((at, word));
    }

    fn extend(&self, context: &mut Value) {
        if self.ambiguous {
            *context = json!({"operation":"concurrent"});
            return;
        }
        // A missing trace cannot link delivery or reply to this Stop.
        // Only distinct, valid trace IDs demonstrate multiple attempts.
        if self.incomplete {
            context["correlation"] = json!("incomplete");
            return;
        }
        if let Some((_, delivery)) = self.delivery { context["delivery"] = json!(delivery); }
        if let Some((_, reply)) = self.reply { context["reply"] = json!(reply); }
    }
}
