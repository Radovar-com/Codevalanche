//! Parse the coordinator's proposed check before any approval or execution.

use serde_json::{json, Value};

use super::comparison::Compare;
use super::invalid;
use crate::error::{MissionsError, MissionsResult};

/// K6.2.
pub const KINDS: [&str; 5] = ["command", "recompute", "cross", "review", "read"];

/// `check` of `missions_verify_agent` (K6).
#[derive(Debug, Clone, PartialEq)]
pub struct CheckArg {
    pub kind: String,
    pub check_id: Option<String>,
    pub command: Option<String>,
    pub protected_paths: Option<Vec<String>>,
    pub cwd: Option<String>,
    pub timeout_sec: Option<u64>,
    pub verifier: Option<String>,
    pub compare: Compare,
    pub tolerance: f64,
}

const CHECK_FIELDS: [&str; 10] = ["kind", "checkId", "command", "protectedPaths", "cwd", "timeoutSec", "verifier", "compare", "tolerance", "note"];

pub(super) fn runs_command(kind: &str) -> bool {
    matches!(kind, "command" | "recompute")
}

/// D1.4: a protected path is a literal path or a folder ending in `/`,
/// relative to the repository, without `*` or `..`.
pub(super) fn protected_path(raw: &str) -> Option<String> {
    let p = raw.trim().replace('\\', "/");
    let p = p.trim_start_matches("./").to_owned();
    let bad = p.is_empty() || p.contains('*') || p.starts_with('/') || p.contains(':') || p.split('/').any(|s| s == "..");
    (!bad).then_some(p)
}

pub fn parse_check(value: &Value) -> MissionsResult<CheckArg> {
    let Some(object) = value.as_object() else { return Err(invalid("check must be an object with kind.")) };
    if let Some(unknown) = object.keys().find(|k| !CHECK_FIELDS.contains(&k.as_str())) {
        return Err(MissionsError::invalid(
            "unknown_field",
            format!("check has no field \"{unknown}\". The value to compare is never given by the caller: recompute reads the agent's own report."),
        ));
    }
    let kind = object.get("kind").and_then(Value::as_str).filter(|k| KINDS.contains(k)).ok_or_else(|| {
        invalid("check.kind is command, recompute, cross, review or read.")
    })?;
    let text = |key: &str| -> MissionsResult<Option<String>> {
        match object.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) if !s.trim().is_empty() && s.chars().count() <= 4_000 && !s.contains('\0') => Ok(Some(s.trim().to_owned())),
            Some(_) => Err(invalid(format!("check.{key} must be a non-empty text."))),
        }
    };
    let protected_paths = match object.get("protectedPaths") {
        None | Some(Value::Null) => None,
        Some(Value::Array(items)) if items.len() <= 64 => Some(
            items
                .iter()
                .map(|i| i.as_str().and_then(protected_path).ok_or_else(|| invalid("protectedPaths are paths in the repository (a folder ends with /), without * or ..")))
                .collect::<MissionsResult<Vec<String>>>()?,
        ),
        Some(_) => return Err(invalid("protectedPaths must be a list of paths.")),
    };
    let compare = match object.get("compare").and_then(Value::as_str) {
        None | Some("exact") => Compare::Exact,
        Some("number") => Compare::Number,
        Some(_) => return Err(invalid("check.compare is exact or number.")),
    };
    let tolerance = match object.get("tolerance") {
        None | Some(Value::Null) => 0.0,
        Some(v) => v.as_f64().filter(|t| *t >= 0.0 && t.is_finite()).ok_or_else(|| invalid("check.tolerance is a number from 0."))?,
    };
    let timeout_sec = match object.get("timeoutSec") {
        None | Some(Value::Null) => None,
        Some(v) => Some(v.as_u64().filter(|t| (1..=24 * 3600).contains(t)).ok_or_else(|| invalid("check.timeoutSec is from 1 to 86400."))?),
    };
    let arg = CheckArg {
        kind: kind.to_owned(),
        check_id: text("checkId")?,
        command: text("command")?,
        protected_paths,
        cwd: text("cwd")?,
        timeout_sec,
        verifier: text("verifier")?,
        compare,
        tolerance,
    };
    if runs_command(kind) && arg.check_id.is_none() && arg.command.is_none() {
        return Err(invalid(format!("check.kind {kind} needs checkId (an approved check of this project) or command.")));
    }
    Ok(arg)
}

/// K6.13: what the evidence says, never "correct" or "met".
pub(super) fn evidence_text(kind: &str, exit_code: Option<i32>) -> (String, &'static str) {
    match kind {
        "command" => (format!("the command exited with {}", exit_code.map_or("no code".into(), |c| c.to_string())), "missions.evidence.commandExitZero"),
        "recompute" => ("recompute: the approved command gave the same value as the agent's report".into(), "missions.evidence.recomputeSame"),
        "cross" => ("agreement between two models".into(), "missions.evidence.crossAgreement"),
        "review" => ("another agent reviewed this version and found no problem".into(), "missions.evidence.review"),
        _ => ("evaluation by reading".into(), "missions.evidence.read"),
    }
}

#[cfg(test)]
mod check_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn comparison_defaults_and_validation_preserve_the_check_contract() {
        let default = parse_check(&json!({"kind":"recompute","command":" echo 1 "})).unwrap();
        assert_eq!((default.compare, default.tolerance), (Compare::Exact, 0.0));
        assert_eq!(default.command.as_deref(), Some("echo 1"));
        let numeric = parse_check(&json!({"kind":"cross","compare":"number","tolerance":0.5})).unwrap();
        assert_eq!((numeric.compare, numeric.tolerance), (Compare::Number, 0.5));
        for (input, message) in [
            (json!({"kind":"cross","compare":"approx"}), "check.compare is exact or number."),
            (json!({"kind":"cross","tolerance":-1}), "check.tolerance is a number from 0."),
        ] {
            let error = parse_check(&input).unwrap_err();
            assert_eq!(error.code, "missions_tool_invalid");
            assert_eq!(error.message, message);
        }
    }

    #[test]
    fn an_unknown_check_field_is_refused_by_name() {
        let e = parse_check(&json!({"kind": "recompute", "command": "echo 1", "expect": "1"})).unwrap_err();
        assert_eq!(e.code, "unknown_field");
        assert!(parse_check(&json!({"kind": "read"})).is_ok());
        assert_eq!(parse_check(&json!({"kind": "command"})).unwrap_err().code, "missions_tool_invalid");
        assert!(parse_check(&json!({"kind": "command", "command": "x", "protectedPaths": ["../etc"]})).is_err());
    }
}

/// F06: work that did not pass waits on what its verdict says, so another
/// verdict is another state of the agent: an "Accept" pressed on the one read
/// before it is refused (`expected_revision`).
pub(super) fn new_verdict(conn: &rusqlite::Connection, agent_id: &str, outcome: &str) -> rusqlite::Result<()> {
    if outcome != "passed" {
        conn.execute("UPDATE missions_agents SET revision = revision + 1 WHERE agent_id = ?1", [agent_id])?;
    }
    Ok(())
}

/// The answer to a "no" on a check command, `before` = how many asked before it.
/// Approved meanwhile, from another window: it stays approved, so this "no" did nothing.
/// Gone with nothing approved is what a "no" leaves.
pub(super) fn declined(project: &crate::model::Project, request: &str, before: usize) -> MissionsResult<()> {
    match project.settings.checks.iter().find(|c| c["requestId"] == request) {
        Some(approved) if project.settings.check_requests.len() == before => Err(MissionsError::conflict("check_request_gone",
            "This check command was already approved. To take the approval back, remove it in Project settings.")
            .with_current(json!({"state": "approved", "checkId": approved["id"], "command": approved["command"]}))),
        _ => Ok(()),
    }
}
