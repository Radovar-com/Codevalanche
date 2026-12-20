//! Execuție 36 (COR-H): what the Windows acceptance probes of the Coordinator
//! need from the simulated CLI beside the modes of the first QA rounds.
//!
//! - The session hook of a Full-mode launch (`-c hooks.PreToolUse=…`): the
//!   native actor asks `hooks/list` before the first turn and starts nothing
//!   unless its own declaration is listed as trusted. This CLI never runs a
//!   tool, so the hook never fires; it is listed exactly as declared.
//! - `reply`, `correct_reply`, `verify_read`: Coordinator turns (a fixed
//!   answer, `missions_correct` on it, `missions_verify_agent` with a read check).
//! - `write_file`, `write_pdf_verify`: worker turns that write one file in their
//!   working folder (their own copy when the project has Git) and report it.
//! - `approval_expires`: a command approval the CLI settles itself after a delay.

use crate::scenario::{Mode, Rule};
use serde_json::{json, Value};
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::Path;

const PDF_DEFAULT: &str = "raport.pdf";
pub const EXPIRE_DEFAULT_MS: u64 = 8_000;
const EXPIRE_MAX_MS: u64 = 10 * 60_000;

/// The deletion guard's session hook, as the launch declared it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionHook {
    key: String,
    matcher: String,
    command: String,
    hash: String,
}

/// The JSON string that follows `key` in a `-c` value.
fn declared(value: &str, key: &str) -> Option<String> {
    let at = value.find(key)? + key.len();
    serde_json::Deserializer::from_str(&value[at..])
        .into_iter::<String>()
        .next()?
        .ok()
}

/// The arguments after `app-server`: `--stdio` and `-c key=value` pairs only.
/// `Err` for anything else; `Ok(None)` when no session hook is declared.
pub fn session_hook(args: &[OsString]) -> Result<Option<SessionHook>, &'static str> {
    let mut rest = args.iter().map(|arg| arg.to_str().ok_or("launch argument is not text"));
    let (mut features, mut pre, mut state) = (false, None, None);
    while let Some(arg) = rest.next() {
        match arg? {
            "--stdio" => {}
            "-c" => {
                let value = rest.next().ok_or("-c without a value")??;
                if value == "features.hooks=true" {
                    features = true;
                } else if let Some(v) = value.strip_prefix("hooks.PreToolUse=") {
                    pre = Some(v.to_owned());
                } else if let Some(v) = value.strip_prefix("hooks.state=") {
                    state = Some(v.to_owned());
                }
                // Other configuration (plugin toggles) is accepted and unused.
            }
            _ => return Err("unknown launch argument"),
        }
    }
    let (Some(pre), Some(state)) = (pre, state) else {
        return if features { Err("hooks enabled without a declaration") } else { Ok(None) };
    };
    let hook = SessionHook {
        key: declared(&state, "{").ok_or("hooks.state has no key")?,
        hash: declared(&state, "trusted_hash=").ok_or("hooks.state has no trusted hash")?,
        matcher: declared(&pre, "matcher=").ok_or("hook has no matcher")?,
        command: declared(&pre, "command=").ok_or("hook has no command")?,
    };
    if !features {
        return Err("a hook declared without features.hooks=true");
    }
    Ok(Some(hook))
}

/// `hooks/list`: the session-flags hook as Codex lists a trusted one.
pub fn hooks_list(hook: Option<&SessionHook>, params: &Value) -> Value {
    let hooks: Vec<Value> = hook
        .map(|hook| {
            json!({"key": hook.key, "source": "sessionFlags", "matcher": hook.matcher,
                "eventName": "preToolUse", "handlerType": "command", "command": hook.command,
                "timeoutSec": 5, "currentHash": hook.hash, "enabled": true, "trustStatus": "trusted"})
        })
        .into_iter()
        .collect();
    let cwd = params["cwds"].get(0).cloned().unwrap_or(Value::Null);
    json!({"data": [{"cwd": cwd, "hooks": hooks}]})
}

fn file_name(name: &str) -> bool {
    (1..=80).contains(&name.len())
        && !name.starts_with('.')
        && !name.contains("..")
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn one_line(text: &Option<String>, max: usize) -> bool {
    text.as_deref()
        .is_some_and(|t| !t.trim().is_empty() && !t.contains('\n') && t.chars().count() <= max)
}

/// A mode whose values only a rule carries cannot be the scenario's default.
pub fn needs_rule(mode: Mode) -> bool {
    matches!(mode, Mode::Reply | Mode::CorrectReply | Mode::VerifyRead | Mode::WriteFile)
}

/// Each hook mode has exactly the values it reads; other modes have none.
pub fn rule_is_complete(rule: &Rule) -> bool {
    let (text, correction, agent, expire) =
        (&rule.text, &rule.correction, &rule.agent, rule.expire_after_ms);
    match rule.mode {
        Mode::Reply => one_line(text, 2_000) && correction.is_none() && agent.is_none() && expire.is_none(),
        Mode::CorrectReply => {
            one_line(text, 500) && one_line(correction, 500) && agent.is_none() && expire.is_none()
        }
        Mode::VerifyRead => text.is_none() && correction.is_none() && one_line(agent, 120) && expire.is_none(),
        Mode::WriteFile => {
            text.as_deref().is_some_and(file_name) && correction.is_none() && agent.is_none() && expire.is_none()
        }
        Mode::WritePdfVerify => {
            text.as_deref().is_none_or(file_name) && correction.is_none() && agent.is_none() && expire.is_none()
        }
        Mode::ApprovalExpires => {
            text.is_none() && correction.is_none() && agent.is_none()
                && expire.is_none_or(|ms| (1..=EXPIRE_MAX_MS).contains(&ms))
        }
        _ => text.is_none() && correction.is_none() && agent.is_none() && expire.is_none(),
    }
}

/// The Coordinator's tool call for a hook mode.
pub fn coordinator_call(mode: Mode, rule: Option<&Rule>) -> Option<(&'static str, Value)> {
    let rule = rule?;
    match mode {
        Mode::CorrectReply => Some((
            "missions_correct",
            json!({"wrong": rule.text, "correction": rule.correction}),
        )),
        Mode::VerifyRead => Some((
            "missions_verify_agent",
            json!({"agent": rule.agent, "outcome": "passed",
                "note": "Read the file the agent reported and compared it with its report.",
                "covers": "The deliverable the agent reported exists with the reported content.",
                "check": {"kind": "read"}}),
        )),
        _ => None,
    }
}

/// Whether the app's answer to a missions tool call says `ok: true`.
pub fn tool_succeeded(frame: &Value) -> bool {
    frame["error"].is_null()
        && frame["result"]["success"] == true
        && frame["result"]["contentItems"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| item["text"].as_str())
            .filter_map(|text| serde_json::from_str::<Value>(text).ok())
            .any(|answer| answer["ok"] == true)
}

/// A one-page PDF whose only text names the attempt: the same name written
/// again by the same agent has new bytes (another sha256) every attempt.
pub fn pdf(attempt: u64, name: &str) -> Vec<u8> {
    let text = format!("Codevalanche QA {name} attempt {attempt}");
    let stream = format!("BT /F1 18 Tf 72 720 Td ({text}) Tj ET");
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>".to_owned(),
        format!("<< /Length {} >>\nstream\n{stream}\nendstream", stream.len()),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
    ];
    let mut out = b"%PDF-1.4\n".to_vec();
    let mut offsets = vec![];
    for (index, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n{body}\nendobj\n", index + 1).bytes());
    }
    let xref = out.len();
    out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).bytes());
    for offset in offsets {
        out.extend(format!("{offset:010} 00000 n \n").bytes());
    }
    out.extend(format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", objects.len() + 1).bytes());
    out
}

/// The attempt a PDF of [`pdf`] names; 0 when there is none.
pub fn pdf_attempt(bytes: &[u8]) -> u64 {
    let text = String::from_utf8_lossy(bytes);
    text.find(" attempt ")
        .and_then(|at| text[at + 9..].split(|c: char| !c.is_ascii_digit()).next()?.parse().ok())
        .unwrap_or(0)
}

/// Writes the worker's file; returns its absolute path, whether it is new,
/// and the attempt (1 for a plain file).
pub fn write_worker_file(folder: &Path, mode: Mode, rule: Option<&Rule>, marker: &str) -> io::Result<(String, bool, u64)> {
    let name = rule.and_then(|rule| rule.text.as_deref()).unwrap_or(PDF_DEFAULT);
    if !file_name(name) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "fixture file name"));
    }
    let path = folder.join(name);
    let previous = fs::read(&path).ok();
    let created = previous.is_none();
    let (bytes, attempt) = if mode == Mode::WritePdfVerify {
        let attempt = previous.as_deref().map_or(0, pdf_attempt) + 1;
        (pdf(attempt, name), attempt)
    } else {
        (format!("Codevalanche QA file {name} ({marker})\n").into_bytes(), 1)
    };
    fs::write(&path, bytes)?;
    Ok((path.to_string_lossy().into_owned(), created, attempt))
}

/// The worker's answer: what it wrote, and the report block the app reads.
pub fn worker_answer(mode: Mode, name: &str, attempt: u64) -> String {
    let (summary, ask) = if mode == Mode::WritePdfVerify {
        (format!("Wrote {name} (attempt {attempt})."), format!(" Please verify {name}, attempt {attempt}."))
    } else {
        (format!("Wrote {name}."), String::new())
    };
    let report = json!({"status": "done", "summary": summary, "changed_files": [name], "tests": [],
        "result": format!("{name} attempt {attempt}"), "remaining": [], "questions": []});
    format!("{summary}{ask}\n\n```codevalanche-report\n{report}\n```")
}

pub fn file_change(thread: &str, turn: &str, path: &str, created: bool) -> Value {
    json!({"method": "item/completed", "params": {"threadId": thread, "turnId": turn,
        "item": {"id": format!("{turn}-file"), "type": "fileChange", "status": "completed",
            "changes": [{"path": path, "kind": {"type": if created { "add" } else { "update" }}, "diff": ""}]}}})
}
