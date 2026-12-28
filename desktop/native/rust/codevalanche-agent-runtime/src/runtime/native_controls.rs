//! Native human-control projections. Only declared protocol fields become decisions.
use crate::AgentResult;
use codevalanche_agent_process::delete_scope::ProjectFolders;
use serde_json::{json, Value};
use std::path::Path;
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
/// Node `readClaudeCliPermissionSuggestions(value, { projectSettingsTrusted })`
/// (F1, security audit 22 Oct 2026): in a folder whose own Claude settings are
/// not trusted, Claude Code runs with `--setting-sources user` and never reads
/// the folder's `.claude/settings*.json`, so a rule it would write there could
/// not outlive the session, and writing it would plant settings in a folder
/// nobody trusted. Such a rule is kept for the session instead; rules for the
/// person's own settings are untouched.
pub fn claude_project_suggestions(value: &Value, project_settings_trusted: bool) -> Value {
    match value.as_array() {
        Some(entries) if !project_settings_trusted => Value::Array(
            entries
                .iter()
                .map(|entry| {
                    let mut entry = entry.clone();
                    if matches!(
                        entry.get("destination").and_then(Value::as_str),
                        Some("localSettings" | "projectSettings")
                    ) {
                        entry["destination"] = json!("session");
                    }
                    entry
                })
                .collect(),
        ),
        _ => value.clone(),
    }
}
pub fn claude_permission_offer(value: &Value) -> Option<Value> {
    let entries = value
        .as_array()
        .filter(|a| !a.is_empty() && a.len() <= 16)?;
    if value.to_string().len() > 16384 {
        return None;
    }
    let (mut rules, mut persistent) = (Vec::new(), false);
    for entry in entries {
        if !entry.is_object() {
            return None;
        }
        let destination = text(&entry["destination"]);
        if !matches!(
            destination,
            "session" | "cliArg" | "userSettings" | "projectSettings" | "localSettings"
        ) {
            return None;
        }
        persistent |= !matches!(destination, "session" | "cliArg");
        match text(&entry["type"]) {
            "addRules" | "replaceRules" | "removeRules" => {
                let items = entry["rules"].as_array().filter(|a| !a.is_empty())?;
                let behavior = text(&entry["behavior"]);
                if !matches!(behavior, "allow" | "deny" | "ask") {
                    return None;
                }
                for rule in items {
                    let name = rule["toolName"].as_str().filter(|s| !s.trim().is_empty())?;
                    if rule.get("ruleContent").is_some_and(|v| !v.is_string()) {
                        return None;
                    }
                    let prefix = if entry["type"] == "removeRules" {
                        "remove ".into()
                    } else if behavior != "allow" {
                        format!("{behavior} ")
                    } else {
                        String::new()
                    };
                    let content = text(&rule["ruleContent"]);
                    rules.push(if content.is_empty() {
                        format!("{prefix}{name}")
                    } else {
                        format!("{prefix}{name}({content})")
                    });
                }
            }
            "setMode" => {
                let mode = entry["mode"].as_str().filter(|s| !s.trim().is_empty())?;
                rules.push(format!("mode {mode}"));
            }
            "addDirectories" | "removeDirectories" => {
                for directory in entry["directories"].as_array().filter(|a| !a.is_empty())? {
                    let d = directory.as_str().filter(|s| !s.trim().is_empty())?;
                    rules.push(format!(
                        "{}{d}",
                        if entry["type"] == "removeDirectories" {
                            "remove "
                        } else {
                            ""
                        }
                    ));
                }
            }
            _ => return None,
        }
    }
    if rules.is_empty() {
        return None;
    }
    let mut shown: Vec<String> = rules
        .iter()
        .take(8)
        .map(|line| {
            let clean = regex::Regex::new(r"[\x00-\x1f\x7f]+")
                .unwrap()
                .replace_all(line, " ")
                .trim()
                .to_owned();
            let units: Vec<u16> = clean.encode_utf16().collect();
            if units.len() > 200 {
                format!("{}…", String::from_utf16_lossy(&units[..199]))
            } else {
                clean
            }
        })
        .collect();
    if rules.len() > 8 {
        shown.push(format!("+{}", rules.len() - 8))
    }
    Some(
        json!({"suggestions":value,"scope":if persistent{"persistent"}else{"session"},"rules":shown}),
    )
}
pub fn claude_question_answers(input: &Value, questions: &Value, answers: &Value) -> Value {
    let mut result = serde_json::Map::new();
    for (i, q) in questions.as_array().into_iter().flatten().enumerate() {
        let native = &input["questions"][i];
        let name = native["question"].as_str().unwrap_or(text(&q["prompt"]));
        let a = &answers[text(&q["id"])];
        if a.is_null() {
            continue;
        }
        let mut labels = Vec::new();
        for id in a["selectedOptionIds"].as_array().into_iter().flatten() {
            if let Some(at) = q["options"]
                .as_array()
                .into_iter()
                .flatten()
                .position(|o| o["id"] == *id)
            {
                labels.push(
                    native["options"][at]["label"]
                        .as_str()
                        .unwrap_or(text(&q["options"][at]["label"]))
                        .to_owned(),
                )
            }
        }
        if let Some(note) = a["freeText"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            labels.push(note.into())
        }
        if !labels.is_empty() {
            result.insert(name.into(), json!(labels.join(", ")));
        }
    }
    Value::Object(result)
}
pub fn codex_question(params: &Value) -> Option<Value> {
    let item = params["itemId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 150)?;
    let id = format!(
        "codex_{}",
        item.chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            })
            .collect::<String>()
    );
    use codevalanche_agent_control::questions as card;
    let raw = params["questions"]
        .as_array()
        .filter(|a| !a.is_empty() && a.len() <= card::MAX_QUESTIONS)?;
    let mut questions = Vec::new();
    for (i, q) in raw.iter().enumerate() {
        if q["isSecret"] == true || !q.is_object() {
            return None;
        }
        let prompt = bounded(&q["question"], card::MAX_PROMPT_UTF16)?;
        let options = q["options"].as_array().map(Vec::as_slice).unwrap_or(&[]);
        if options.len() > card::MAX_OPTIONS {
            return None;
        }
        let mut out = vec![];
        for (j, o) in options.iter().enumerate() {
            if !o.is_object() {
                return None;
            }
            let mut option =
                json!({"id":format!("option_{}",j+1),"label":bounded(&o["label"],card::MAX_LABEL_UTF16)?});
            if let Some(description) = bounded(&o["description"], card::MAX_DESCRIPTION_UTF16) {
                option["description"] = json!(description)
            }
            out.push(option);
        }
        let mut question = json!({"id":format!("question_{}",i+1),"prompt":prompt,"multiSelect":false,"allowOther":q["isOther"]==true||out.is_empty(),"options":out});
        if let Some(header) = bounded(&q["header"], card::MAX_HEADER_UTF16) {
            question["header"] = json!(header)
        }
        questions.push(question);
    }
    Some(json!({"requestId":id,"questions":questions}))
}
fn bounded(v: &Value, max: usize) -> Option<&str> {
    v.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= max)
}
pub fn codex_question_response(params: &Value, questions: &Value, answers: &Value) -> Value {
    let mut reply = serde_json::Map::new();
    for (i, q) in questions.as_array().into_iter().flatten().enumerate() {
        let Some(id) = params["questions"][i]["id"]
            .as_str()
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let a = &answers[text(&q["id"])];
        if a.is_null() {
            continue;
        }
        let mut words = vec![];
        for selected in a["selectedOptionIds"].as_array().into_iter().flatten() {
            if let Some(option) = q["options"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|o| o["id"] == *selected)
            {
                words.push(text(&option["label"]).to_owned());
            }
        }
        if let Some(note) = a["freeText"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            words.push(format!("user_note: {note}"));
        }
        reply.insert(id.into(), json!({"answers":words}));
    }
    json!({"answers":reply})
}
pub fn codex_session_offered(value: &Value) -> bool {
    value.is_null()
        || value.as_array().is_some_and(|a| {
            a.iter().any(|v| {
                v == "acceptForSession"
                    || v.as_object()
                        .is_some_and(|m| m.len() == 1 && m.contains_key("acceptForSession"))
            })
        })
}
/// An agent's own text for a card, at most 2000 UTF-16 units; a cut one ends
/// with "…", so the person knows that they do not see all of it.
pub fn preview_text(value: &str) -> String {
    const LIMIT: usize = 2000;
    let mut units = 0;
    match value.char_indices().find(|(_, c)| {
        units += c.len_utf16();
        units > LIMIT
    }) {
        Some((end, _)) => format!("{}…", &value[..end]),
        None => value.to_owned(),
    }
}
/// A place Codex names without a path (`{type:"special",value:{kind:"root"}}`):
/// its kind, else its JSON. `None` for an entry that names nothing.
fn codex_special_place(target: &Value) -> Option<String> {
    let value = if target["value"].is_object() { &target["value"] } else { target };
    let fields = value.as_object().filter(|m| !m.is_empty())?;
    Some(match value["kind"].as_str() {
        Some(kind) if fields.len() == 1 => kind.to_owned(),
        _ => value.to_string(),
    })
}
/// What a Codex "more access" card shows in place of a command: the access
/// asked for, one line each (Node `describeCodexPermissionsRequest`). Allow
/// hands these blocks back verbatim (`approval_response`), so nothing it grants
/// may be left off: a block of a shape this build does not read is shown as
/// its raw JSON rather than dropped.
pub fn codex_permissions_preview(requested: &Value) -> Option<String> {
    let asked = requested.as_object()?;
    let mut lines: Vec<String> = Vec::new();
    if requested["network"]["enabled"] == true {
        lines.push("Network access".into());
    }
    let fs = &requested["fileSystem"];
    if fs.is_object() {
        let paths = |v: &Value| {
            v.as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect::<Vec<_>>()
        };
        lines.extend(paths(&fs["read"]).into_iter().map(|p| format!("Read {p}")));
        lines.extend(paths(&fs["write"]).into_iter().map(|p| format!("Write {p}")));
        for entry in fs["entries"].as_array().into_iter().flatten().filter(|e| e.is_object()) {
            let target = &entry["path"];
            let place = ["path", "pattern", "value"]
                .iter()
                .find_map(|k| target[*k].as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| codex_special_place(target));
            let Some(place) = place else { continue };
            let access = match text(&entry["access"]) {
                "write" => "Write",
                "deny" => "Deny",
                "read" | "" => "Read",
                other => other,
            };
            lines.push(format!("{access} {place}"));
        }
    }
    let mut seen = std::collections::HashSet::new();
    lines.retain(|line| seen.insert(line.clone()));
    let known = |key: &str| matches!(key, "network" | "fileSystem");
    let unread = asked.iter().any(|(k, v)| !known(k) && !v.is_null())
        || (fs.is_object() && lines.iter().all(|l| l == "Network access"));
    if unread {
        let raw = Value::Object(asked.clone()).to_string();
        lines.push(preview_text(&raw));
    }
    (!lines.is_empty()).then(|| lines.join("\n"))
}
/// The approval card for a Codex server request (`item/commandExecution`,
/// `item/fileChange` or `item/permissions` `requestApproval`) and the scope
/// it is journaled under. `default_cwd` is the run's workspace root.
pub fn codex_approval_card(
    harness: &str,
    method: &str,
    params: &Value,
    default_cwd: &Value,
) -> (&'static str, Value) {
    // n10 S3b: one of Codex's MCP tools asks before it runs.
    // n10-NATIV T8: it is Codex's own card, with the remember choice Codex
    // offers (`_meta.persist`).
    if method == CODEX_MCP_ELICITATION {
        let server = params["serverName"].as_str().unwrap_or_default();
        let mut card = json!({"harnessId":harness,"method":method,"title":format!("Use {server}"),"cwd":default_cwd.clone()});
        if let Some(persist) = codex_mcp_persist_offered(params) {
            card["allowAlways"] = json!({"scope":if persist == "always" {"persistent"} else {"session"}});
        }
        if let Some(message) = params["message"].as_str().map(str::trim).filter(|m| !m.is_empty()) {
            card["commandPreview"] = json!(preview_text(message));
        }
        return ("remote.execute", card);
    }
    let scope = if method == "item/permissions/requestApproval" {
        if params["permissions"]["network"]["enabled"] == true {
            "network"
        } else {
            "fs.write"
        }
    } else if method == "item/fileChange/requestApproval" {
        "fs.write"
    } else {
        "terminal.exec"
    };
    let mut card = json!({"harnessId":harness,"method":method,"title":if method=="item/permissions/requestApproval"{"Allow more access"}else if scope=="fs.write"{"Write project files"}else{"Run command"},"cwd":params.get("cwd").filter(|v|v.is_string()).cloned().unwrap_or_else(|| default_cwd.clone())});
    let preview = if method == "item/permissions/requestApproval" {
        codex_permissions_preview(&params["permissions"])
    } else {
        // A managed-network prompt asks for this host, with or without a command.
        let network = &params["networkApprovalContext"];
        let host = network["host"].as_str().filter(|s| !s.is_empty()).map(|host| match network["protocol"].as_str() {
            Some(protocol) => format!("Network access {host} ({protocol})"),
            None => format!("Network access {host}"),
        });
        let asked = params["command"]
            .as_str()
            .or_else(|| params["grantRoot"].as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let lines: Vec<String> = host.into_iter().chain(asked).collect();
        (!lines.is_empty()).then(|| lines.join("\n"))
    };
    if let Some(preview) = preview {
        card["commandPreview"] = json!(preview)
    }
    if method == "item/permissions/requestApproval" || codex_session_offered(&params["availableDecisions"]) {
        card["allowAlways"] = json!({"scope":"session"});
    }
    (scope, card)
}
/// The Codex app-server request for an MCP elicitation (v2 API).
pub const CODEX_MCP_ELICITATION: &str = "mcpServer/elicitation/request";

/// The remember choice Codex offers on an MCP tool question (`_meta.persist`,
/// one word or a list of "session" and "always"), the longest one first, as
/// its own CLI's "Allow and don't ask me again" / "Allow for this session".
/// `None` when it offers neither.
fn codex_mcp_persist_offered(params: &Value) -> Option<&'static str> {
    let persist = &params["_meta"]["persist"];
    let offered = |word: &str| persist == word || persist.as_array().is_some_and(|list| list.iter().any(|v| v == word));
    ["always", "session"].into_iter().find(|word| offered(word))
}

/// The Codex requests the owner's card answers: the three native approvals
/// and (n10 S3b) an MCP tool's approval. An MCP server's own form or link
/// has its own card (n10 V5, `codex_elicitation`); anything else is refused.
pub fn codex_approval_relayed(method: &str, params: &Value) -> bool {
    matches!(method, "item/permissions/requestApproval" | "item/commandExecution/requestApproval" | "item/fileChange/requestApproval")
        || (method == CODEX_MCP_ELICITATION && codex_mcp_tool_call(params))
}

/// n10 S3b: Codex asks before one of its MCP tools runs (a server set to
/// `default_tools_approval_mode = "prompt"`) with an MCP elicitation marked
/// `_meta.codex_approval_kind = "mcp_tool_call"` (`params` of
/// `mcpServer/elicitation/request`).
fn codex_mcp_tool_call(params: &Value) -> bool {
    params["_meta"]["codex_approval_kind"] == "mcp_tool_call" && params["serverName"].as_str().is_some_and(|s| !s.is_empty())
}

/// Whether a full-access run answers this native request itself, as the CLI would not ask.
/// n10 NATIV (Pi V3 N1): Pi in full mode never asks about its own tools, so a confirm
/// it still sends is meant for the owner and is never answered for him.
/// 1.1.70 review #3: Claude Code in Bypass asks only what it still asks in its
/// own terminal (an explicit `ask` rule, `rm` on a critical path): every request
/// it sends goes to the owner, never answered for him; a push it lets through
/// sends none, so no card.
/// 1.1.70.3 Astra #6: Codex on full runs with `approvalPolicy: never`, so it
/// sends no approval of its own; what it still sends (an MCP server set to
/// prompt, `codex_approval_kind = mcp_tool_call`) its own CLI shows too:
/// every Codex request goes to the owner.
pub fn full_access_answers(protocol: &str, method: &str) -> bool {
    // A native request that survives the tool's own full-access mode
    // is an explicit question. App tool policy is handled separately.
    !matches!(protocol, "claude" | "codex" | "acp" | "opencode" | "deepseek" | "muse")
        && !(protocol == "pi" && method.starts_with("confirm/"))
}

/// Answers a structured native permission request before any owner approval card.
pub(super) fn automatic_permission_response(
    protocol: &str,
    method: &str,
    params: &Value,
    project: &ProjectFolders,
    // The actor knows its session's server and calls (`reaction_requests`).
    app_reaction: bool,
    full_access: impl FnOnce() -> AgentResult<bool>,
) -> AgentResult<Option<Value>> {
    if let Some(response) = native_delete_refusal(protocol, method, params, project) {
        return Ok(Some(response));
    }
    if app_reaction {
        return Ok(Some(approval_response(protocol, method, params, "allow_once")));
    }
    if full_access_answers(protocol, method) && full_access()? {
        return Ok(Some(approval_response(protocol, method, params, "auto")));
    }
    Ok(None)
}

fn native_delete_refusal(
    protocol: &str,
    method: &str,
    params: &Value,
    project: &ProjectFolders,
) -> Option<Value> {
    let command = match (protocol, method) {
        ("codex", "item/commandExecution/requestApproval") => params["command"].as_str(),
        ("claude", "can_use_tool")
            if matches!(params["tool_name"].as_str(), Some("Bash" | "PowerShell")) =>
        {
            params["input"]["command"].as_str()
        }
        _ => None,
    }?;
    let cwd = params["cwd"]
        .as_str()
        .map_or_else(|| project.root().to_path_buf(), |cwd| project.root().join(cwd));
    let refuses = if params["tool_name"] == "PowerShell" { ProjectFolders::refuses_powershell_delete } else { ProjectFolders::refuses_delete };
    if !refuses(project, command, &cwd) {
        return None;
    }
    let mut response = approval_response(protocol, method, params, "deny");
    if protocol == "claude" {
        response["message"] = json!(codevalanche_agent_process::codex_delete_guard::REASON);
    }
    Some(response)
}

pub fn approval_response(protocol: &str, method: &str, params: &Value, grant: &str) -> Value {
    approval_response_with_reason(protocol, method, params, grant, None)
}
/// Which native protocols carry the owner's words with a "Deny" to the agent. Only Claude Code's
/// permission answer has a place for them (its deny `message`); Codex and the others answer a
/// bare decision, so the app shows no reason field for them (SPEC-DECISIONS, 14 Nov 2026).
pub fn deny_reason_reaches_agent(protocol: &str) -> bool {
    protocol == "claude"
}
/// `approval_response`, with the owner's optional words for a "Deny". Claude Code receives them the
/// way its own CLI sends a rejection with feedback; protocols with no place for them ignore them.
pub fn approval_response_with_reason(protocol: &str, method: &str, params: &Value, grant: &str, reason: Option<&str>) -> Value {
    let deny = grant == "deny";
    let session = grant == "batch";
    if protocol == "claude" {
        if deny {
            let subagent = params["agent_id"].as_str().is_some_and(|s| !s.is_empty());
            let reason: Option<String> = reason
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.chars().take(1000).collect());
            let message = match (subagent, reason) {
                (true, Some(reason)) => format!("Permission for this tool use was denied. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). The user said:
{reason}"),
                (false, Some(reason)) => format!("The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:
{reason}"),
                (true, None) => "Permission for this tool use was denied. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). Try a different approach or report the limitation to complete your task.".to_owned(),
                (false, None) => "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.".to_owned(),
            };
            return json!({"behavior":"deny","message":message});
        }
        let mut result = json!({"behavior":"allow","updatedInput":params["input"]});
        if session && params["suppress_always_allow_rule"] != true {
            if let Some(offer) = claude_permission_offer(&params["permission_suggestions"]) {
                result["updatedPermissions"] = offer["suggestions"].clone();
            }
        }
        return result;
    }
    if protocol == "codex" {
        // n10 S3b: the MCP elicitation answer (`accept` with the empty form a
        // tool approval asks for, or `decline`). n10-NATIV T8: "allow always"
        // carries the remember choice Codex offered; with the kept gate on,
        // never.
        if method == CODEX_MCP_ELICITATION {
            if deny {
                return json!({"action":"decline","content":null});
            }
            return match codex_mcp_persist_offered(params).filter(|_| session) {
                Some(persist) => json!({"action":"accept","content":{},"_meta":{"persist":persist}}),
                None => json!({"action":"accept","content":{}}),
            };
        }
        if method == "item/permissions/requestApproval" {
            let mut permissions = json!({});
            if !deny {
                for key in ["network", "fileSystem"] {
                    if params["permissions"][key].is_object() {
                        permissions[key] = params["permissions"][key].clone();
                    }
                }
            }
            return json!({"permissions":permissions,"scope":if !deny&&session{"session"}else{"turn"}});
        }
        return json!({"decision":if deny{"decline"}else if session&&codex_session_offered(&params["availableDecisions"]){"acceptForSession"}else{"accept"}});
    }
    json!({"decision":if deny{"deny"}else if session{"allow_session"}else{"allow_once"}})
}
pub fn codex_terminal_failure(turn: &Value) -> Option<String> {
    let status = turn["status"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("codex_cli_turn_status_absent");
    if status == "completed" {
        return None;
    }
    Some(
        turn["error"]["message"]
            .as_str()
            .or_else(|| turn["error"].as_str())
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| {
                if status == "codex_cli_turn_status_absent" {
                    status.into()
                } else {
                    format!("codex_cli_turn_{status}")
                }
            }),
    )
}

#[cfg(test)]
mod n10_pi_confirm_tests {
    use super::*;

    /// Outside Windows PowerShell keeps the folder change made in `( )`; Bash does not.
    #[cfg(not(windows))]
    #[test]
    fn a_powershell_command_is_judged_as_powershell_reads_it() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().canonicalize().unwrap().join("proj");
        std::fs::create_dir_all(project.join("dist")).unwrap();
        std::fs::create_dir_all(project.join("../other/dist")).unwrap();
        let refused = |tool: &str| {
            let params = json!({"tool_name":tool,"input":{"command":"(cd ../other && ls) && rm -rf dist"},"cwd":project});
            native_delete_refusal("claude", "can_use_tool", &params, &ProjectFolders::new(&project, [])).is_some()
        };
        assert!(refused("PowerShell"));
        assert!(!refused("Bash"));
    }

    #[test]
    fn a_cleanup_loop_reaches_the_owner_and_a_delete_outside_says_what_to_do() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().canonicalize().unwrap().join("project");
        std::fs::create_dir_all(project.join("dist")).unwrap();
        let reply = |command: &str| {
            let params = json!({"tool_name":"Bash","input":{"command":command}});
            automatic_permission_response("claude", "can_use_tool", &params, &ProjectFolders::new(&project, []), false, || Ok(false)).unwrap()
        };
        assert_eq!(reply("for d in dist build; do rm -rf \"$d\"; done"), None);
        let refused = reply("for d in dist ../other; do rm -rf \"$d\"; done").unwrap();
        let message = refused["message"].as_str().unwrap();
        assert!(message.starts_with("terminal_command_blocked") && message.contains("Name the files"), "{message}");
    }

    #[test]
    fn a_delete_in_a_folder_added_to_the_project_reaches_the_owner() {
        let root = tempfile::tempdir().unwrap();
        let top = root.path().canonicalize().unwrap();
        for folder in ["project", "shared/dist", "other/dist"] {
            std::fs::create_dir_all(top.join(folder)).unwrap();
        }
        let project = ProjectFolders::new(&top.join("project"), [top.join("shared")]);
        let refused = |command: &str| [("claude", "can_use_tool", json!({"tool_name":"Bash","input":{"command":command}})), ("codex", "item/commandExecution/requestApproval", json!({"command":command}))]
            .map(|(protocol, method, params)| native_delete_refusal(protocol, method, &params, &project).is_some());
        assert_eq!(refused("rm -r ../shared/dist"), [false; 2]);
        assert_eq!(refused("rm -r ../other/dist"), [true; 2]);
        assert_eq!(refused("rm -r ../shared"), [true; 2]);
    }

    #[test]
    fn project_native_requests_wait_for_the_owner_even_on_full() {
        for (protocol, method) in [
            ("acp", "session/request_permission"), ("pi", "confirm/dialog"),
            ("muse", "approval/decide/a/0"), ("opencode", "webfetch"),
            ("deepseek", "session/request_permission"),
        ] {
            let reply = automatic_permission_response(protocol, method, &json!({}), &ProjectFolders::new(Path::new("."), []), false, || Ok(true)).unwrap();
            assert!(reply.is_none(), "{protocol}: an explicit request still needs the owner's answer");
        }
    }

    #[test]
    fn a_reaction_is_answered_once_without_a_card() {
        let answer = |reaction| automatic_permission_response("acp", "session/request_permission", &json!({}), &ProjectFolders::new(Path::new("."), []), reaction, || Ok(false)).unwrap();
        assert_eq!(answer(true).unwrap()["decision"], "allow_once");
        assert_eq!(answer(false), None);
    }

    /// n10 NATIV (Pi V3 N1): Pi in full mode never asks about its own tools, so a
    /// confirm it still sends is a question it means for the owner (its own, or an
    /// extension's): even a full run puts it in front of him.
    #[test]
    fn a_full_run_never_answers_pis_own_confirm() {
        assert!(!full_access_answers("pi", "confirm/ui-1"));
        assert!(full_access_answers("zcode", "confirm/ui-1"));
    }

    /// 1.1.70 review #3: what Claude Code asks in Bypass reaches the owner.
    #[test]
    fn a_full_claude_run_never_answers_what_claude_asks() {
        assert!(!full_access_answers("claude", "can_use_tool"));
        assert!(!full_access_answers("claude", "control_request"));
    }

    /// 1.1.70.3 Astra #6: an MCP tool's prompt Codex sends on full (its CLI
    /// shows it too) reaches the owner, as any request Codex sends there.
    #[test]
    fn a_full_codex_run_never_answers_what_codex_asks() {
        assert!(!full_access_answers("codex", CODEX_MCP_ELICITATION));
        assert!(!full_access_answers("codex", "item/commandExecution/requestApproval"));
        assert!(!full_access_answers("codex", "item/permissions/requestApproval"));
    }
}
#[cfg(test)]
mod n10_s3b_codex_mcp_tests {
    use super::*;
    use serde_json::json;

    fn elicitation(kind: &str) -> Value {
        json!({"threadId": "t", "turnId": "u", "serverName": "github", "mode": "form", "message": "Allow github to run push_files?",
            "requestedSchema": {"type": "object", "properties": {}}, "_meta": {"codex_approval_kind": kind}})
    }

    /// n10 S3b: Codex's question before one of its MCP tools runs reaches the
    /// owner's card (it was refused with -32001 before), for this call only,
    /// never answered by the app, even in full access. Other elicitations
    /// are not approvals: they get their own card (n10 V5).
    #[test]
    fn n10_s3b_codex_mcp_tool_question_reaches_the_owner_and_only_that() {
        let ask = elicitation("mcp_tool_call");
        assert!(codex_approval_relayed(CODEX_MCP_ELICITATION, &ask));
        assert!(!codex_approval_relayed(CODEX_MCP_ELICITATION, &elicitation("form")), "another elicitation");
        assert!(!codex_approval_relayed(CODEX_MCP_ELICITATION, &json!({"serverName": "github"})), "unmarked");
        assert!(!codex_approval_relayed("item/tool/requestUserInput", &ask));
        for method in ["item/permissions/requestApproval", "item/commandExecution/requestApproval", "item/fileChange/requestApproval"] {
            assert!(codex_approval_relayed(method, &json!({})), "{method} as before");
        }
        let (scope, card) = codex_approval_card("codex", CODEX_MCP_ELICITATION, &ask, &json!("/w"));
        assert_eq!(scope, "remote.execute");
        assert!(card.get("ownerApproval").is_none(), "the harness's own card, not the app's");
        assert!(card.get("allowAlways").is_none(), "Codex offered no remember choice here");
        assert_eq!(card["title"], "Use github");
        assert_eq!(card["commandPreview"], "Allow github to run push_files?");
        assert_eq!(approval_response("codex", CODEX_MCP_ELICITATION, &ask, "allow_once"), json!({"action": "accept", "content": {}}));
        assert_eq!(approval_response("codex", CODEX_MCP_ELICITATION, &ask, "batch"), json!({"action": "accept", "content": {}}), "never for the session");
        assert_eq!(approval_response("codex", CODEX_MCP_ELICITATION, &ask, "deny"), json!({"action": "decline", "content": null}));
    }
    fn offering(persist: Value) -> Value {
        let mut ask = elicitation("mcp_tool_call");
        ask["_meta"]["persist"] = persist;
        ask
    }

    /// n10-NATIV T8: Codex's MCP tool question is the CLI's own: the card offers "allow always" exactly as
    /// the request does (`_meta.persist`: "always" preferred over "session"),
    /// and that answer goes back as Codex's own remember choice. Nothing is
    /// offered that the request did not list.
    #[test]
    fn n10_nativ_t8_codex_mcp_card_offers_the_clis_own_allow_always() {
        for (persist, scope, answer) in [
            (json!(["session", "always"]), "persistent", "always"),
            (json!("always"), "persistent", "always"),
            (json!(["session"]), "session", "session"),
            (json!("session"), "session", "session"),
        ] {
            let ask = offering(persist.clone());
            let (scope_key, card) = codex_approval_card("codex", CODEX_MCP_ELICITATION, &ask, &json!("/w"));
            assert_eq!(scope_key, "remote.execute");
            assert!(card.get("ownerApproval").is_none(), "{persist}: the harness's card, not the app's: {card}");
            assert_eq!(card["allowAlways"], json!({"scope": scope}), "{persist}");
            assert_eq!(approval_response("codex", CODEX_MCP_ELICITATION, &ask, "batch"),
                json!({"action": "accept", "content": {}, "_meta": {"persist": answer}}), "{persist}");
            assert_eq!(approval_response("codex", CODEX_MCP_ELICITATION, &ask, "allow_once"), json!({"action": "accept", "content": {}}), "{persist}");
            assert_eq!(approval_response("codex", CODEX_MCP_ELICITATION, &ask, "deny"), json!({"action": "decline", "content": null}), "{persist}");
        }
        for persist in [Value::Null, json!([]), json!("forever"), json!(["forever"]), json!(7)] {
            let ask = offering(persist.clone());
            let (_, card) = codex_approval_card("codex", CODEX_MCP_ELICITATION, &ask, &json!("/w"));
            assert!(card.get("ownerApproval").is_none(), "{persist}");
            assert!(card.get("allowAlways").is_none(), "{persist}: not offered by Codex, not offered here");
            assert_eq!(approval_response("codex", CODEX_MCP_ELICITATION, &ask, "batch"), json!({"action": "accept", "content": {}}), "{persist}");
        }
    }
}
