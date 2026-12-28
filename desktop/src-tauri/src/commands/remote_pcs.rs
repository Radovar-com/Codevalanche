//! Tauri command adapters for the six "Calculatoare" methods (several PCs,
//! part 4, 18 Dec 2026).
//!
//! Contract: `lib/desktop/host-contract/codevalancheDesktopHostRemotePcsSchemas.ts`.
//! Authority: `commands/authorities/remote_pcs.rs`, a thin adapter over the
//! client crate `codevalanche-remote-pc` (`RemotePcs`).
//!
//! What may cross into the renderer is closed here, on the way out: a PC row
//! is its handle (the other PC's bridge id, 16 lower hex, never shown), a
//! display name, one of nine states and the few numbers that state needs. A
//! device id, a device secret, an endpoint, a pin or an error code from the
//! other PC never fits these shapes, so a regression that leaked one would be
//! refused as `remote_pcs_result_invalid` rather than rendered.
//!
//! Remote conversations are memory-only: `readConversations` carries titles
//! and message text. Part 5 (18 Dec 2026) adds the writes, each one user
//! action with one command id the shell mints: `send` (a message in one of
//! the other PC's conversations; the shell finds its folder and model in the
//! catalog it read, so no path crosses), `stop`, `answerApproval`,
//! `answerQuestion`; `followRun` reads the live answer and the open approval
//! or question; `pendingCommands`, `resend` and `discard` handle a Send whose
//! fate is unknown (it never resends by itself).
//!
//! Part 6: `startRun` starts a NEW conversation's first run on another PC,
//! chosen by the user or by "Automatic" (`RemotePcs::place_run`). It answers
//! where the run went and why, in closed words the renderer localizes.

use serde_json::{Map, Value};

use super::validation::{empty_request, exact_object, Checked, Refusal};

pub const PATHS: &[&str] = &[
    "remotePcs.answerApproval",
    "remotePcs.answerQuestion",
    "remotePcs.check",
    "remotePcs.connect",
    "remotePcs.discard",
    "remotePcs.followRun",
    "remotePcs.forget",
    "remotePcs.list",
    "remotePcs.pendingCommands",
    "remotePcs.readConversations",
    "remotePcs.rename",
    "remotePcs.resend",
    "remotePcs.send",
    "remotePcs.startRun",
    "remotePcs.stop",
];

pub const REQUEST_INVALID: &str = "remote_pcs_request_invalid";
pub const RESULT_INVALID: &str = "remote_pcs_result_invalid";
const PC_ID_INVALID: &str = "pc_id_invalid";
const PC_NAME_INVALID: &str = "pc_name_invalid";
const PC_KEY_INVALID: &str = "pc_key_invalid";
/// A pasted key is one line of base64url; anything much longer is not a key.
pub const PAIRING_KEY_MAX_CHARS: usize = 16_384;
/// The most conversations and messages one read may carry (as the web remote).
pub const MAX_CONVERSATIONS: usize = 2_000;
pub const MAX_MESSAGES: usize = 20_000;
const JS_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// Refusals every method may answer with.
const COMMON_ERRORS: &[&str] = &["unauthorized_sender", "feature_disabled", "host_authority_unavailable"];
/// Why pasting a key did not pair; the UI has one sentence for each.
pub const CONNECT_ERRORS: &[&str] = &[
    "pc_key_invalid",
    "pc_key_expired",
    "pc_key_version",
    "pc_unreachable",
    "pc_wrong_identity",
    "pc_key_refused",
    "pc_update_host",
    "pc_turned_off_on_host",
    "pc_host_refused",
    "pc_store_failed",
];
/// Why a read, rename or forget did nothing.
pub const PC_ERRORS: &[&str] = &["pc_unknown", "pc_not_connected", "pc_read_failed", "pc_store_failed"];

/// Why a write did not (yet) run. `pc_command_unsent` and
/// `pc_command_refused` carry the command id (a pending Send can be resent).
pub const WRITE_ERRORS: &[&str] = &[
    "pc_unknown",
    "pc_not_connected",
    "pc_store_failed",
    "pc_command_invalid",
    "pc_command_unsent",
    "pc_command_refused",
    "pc_conversation_unknown",
    "pc_run_unknown",
];
/// The two of them that name a command, and the one that names a chosen PC.
pub const COMMAND_ERRORS: &[&str] = &["pc_command_unsent", "pc_command_refused"];
pub const CANNOT_RUN_ERROR: &str = "pc_cannot_run";
/// A run nobody follows here.
pub const RUN_UNKNOWN: &str = "pc_run_unknown";
/// The longest message a Send carries, and the bounds of a streamed answer.
pub const MESSAGE_MAX_CHARS: usize = 100_000;
pub const ANSWER_MAX_CHARS: usize = 2_000_000;
/// The size of one page of run events: the command to allow is never cut.
pub const APPROVAL_COMMAND_MAX: usize = 262_144;
const ANSWER_FIELDS: &[&str] = &["selectedOptionIds", "freeText"];
pub(crate) const ANSWER_ID_MAX: usize = 160;
const ANSWER_TEXT_MAX: usize = 10_000;
pub(crate) const QUESTIONS_MAX: usize = 20;
pub(crate) const OPTIONS_MAX: usize = 50;
const RUN_FIELDS: &[&str] = &["pcId", "runId"];
const APPROVAL_FIELDS: &[&str] = &["pcId", "runId", "approvalId", "decision"];
const QUESTION_FIELDS: &[&str] = &["pcId", "runId", "requestId", "answers"];
const DECISIONS: &[&str] = &["allowOnce", "allowAlways", "deny"];
/// What the approval and question cards carry, and what they may leave out.
const APPROVAL_CARD: &[&str] = &["approvalId", "allowAlways"];
const APPROVAL_CARD_OPTIONAL: &[&str] = &["title", "command"];
const QUESTION_CARD: &[&str] = &["requestId", "questions"];
const QUESTION_ROW: &[&str] = &["id", "prompt", "multiSelect", "allowOther", "options"];
const QUESTION_ROW_OPTIONAL: &[&str] = &["header", "promptCode"];
const OPTION_ROW: &[&str] = &["id", "label"];
const OPTION_ROW_OPTIONAL: &[&str] = &["description"];
pub(crate) const CARD_TITLE_MAX: usize = 500;
pub(crate) const PROMPT_MAX: usize = 4_000;
pub(crate) const HEADER_MAX: usize = 200;
pub(crate) const LABEL_MAX: usize = 500;
pub(crate) const DESCRIPTION_MAX: usize = 2_000;
/// Asked without words: the card finds its own.
pub(crate) const UNWORDED: &str = "unworded";
const RUN_ENDS: &[&str] = &["finished", "failed", "cancelled"];
pub(crate) const MAX_PENDING_ROWS: usize = 100;
const COMMAND_KINDS: &[&str] = &["send", "stop", "approval", "question"];
/// Why "Automatic" chose where it did (`placement::Reason`).
const PLACE_REASONS: &[&str] = &["leastBusy", "thisPcLeastBusy", "thisPcWithinTie", "othersBusyOrOffline", "noOtherPc", "chosen", "keptHere"];
/// Why the chosen PC cannot take the run (`placement::Skip`, busy ones as one).
const CANNOT_RUN: &[&str] = &["notConnected", "noFreshLoad", "busy", "noProject", "noModel"];
/// The longest local project path a `startRun` names.
const PROJECT_ROOT_MAX_CHARS: usize = 4_096;

/// The nine states a row can be in (`PcState` in the client crate).
pub const STATES: &[&str] = &[
    "connected",
    "reconnecting",
    "offline",
    "waitingForApproval",
    "removed",
    "notApproved",
    "updateHost",
    "clockSkew",
    "turnedOffOnHost",
];
const LEVELS: &[&str] = &["none", "elevated", "severe"];

pub trait RemotePcsAuthority {
    fn invoke(&self, path: &str, request: &Value) -> Value;
}

/// The other PC's bridge id: 8 bytes of its pin as lower hex.
pub fn is_pc_id(value: &str) -> bool {
    value.len() == 16 && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// A name the owner gives a PC on this side: trimmed, 1..64 UTF-16 units, no
/// control characters and no bidirectional overrides (the device rename rule).
pub fn is_pc_name(value: &str) -> bool {
    !value.is_empty()
        && value.trim() == value
        && value.encode_utf16().count() <= 64
        && !value.chars().any(|character| {
            character.is_control() || matches!(character, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
        })
}

fn has_exact_keys(object: &Map<String, Value>, required: &[&str], optional: &[&str]) -> bool {
    required.iter().all(|key| object.contains_key(*key))
        && object.keys().all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
}

fn is_time(value: Option<&Value>) -> bool {
    value.and_then(Value::as_u64).is_some_and(|number| number <= JS_MAX_SAFE_INTEGER)
}

fn is_number_in(value: Option<&Value>, max: f64) -> bool {
    value.and_then(Value::as_f64).is_some_and(|number| number.is_finite() && (0.0..=max).contains(&number))
}

fn is_text(value: Option<&Value>, max_units: usize) -> bool {
    value.and_then(Value::as_str).is_some_and(|text| text.encode_utf16().count() <= max_units)
}

fn is_failure(object: &Map<String, Value>, errors: &[&str]) -> bool {
    has_exact_keys(object, &["ok", "error"], &[])
        && object.get("ok") == Some(&Value::Bool(false))
        && object
            .get("error")
            .and_then(Value::as_str)
            .is_some_and(|error| COMMON_ERRORS.contains(&error) || errors.contains(&error))
}

/// The load chip's numbers (from the other PC's HostLoadSnapshot).
fn is_load(value: &Value) -> bool {
    let Some(load) = value.as_object() else { return false };
    has_exact_keys(load, &["overall", "cpuPercent", "memoryAvailableBytes", "memoryTotalBytes", "receivedAt"], &["heaviest"])
        && load.get("overall").and_then(Value::as_str).is_some_and(|level| LEVELS.contains(&level))
        && is_number_in(load.get("cpuPercent"), 100.0)
        && is_number_in(load.get("memoryAvailableBytes"), JS_MAX_SAFE_INTEGER as f64)
        && is_number_in(load.get("memoryTotalBytes"), JS_MAX_SAFE_INTEGER as f64)
        && is_time(load.get("receivedAt"))
        && load.get("heaviest").is_none_or(|label| is_text(Some(label), 120))
}

/// One row: what the state needs and nothing else.
pub fn is_pc_row(value: &Value) -> bool {
    let Some(row) = value.as_object() else { return false };
    let Some(state) = row.get("state").and_then(Value::as_str).filter(|state| STATES.contains(state)) else {
        return false;
    };
    let (required, optional): (&[&str], &[&str]) = match state {
        "waitingForApproval" => (&["id", "name", "state"], &["matchNumber"]),
        "connected" => (&["id", "name", "state", "route"], &["load"]),
        "reconnecting" => (&["id", "name", "state", "lostAt"], &["load"]),
        "offline" => (&["id", "name", "state", "lastSeenAt"], &["load"]),
        _ => (&["id", "name", "state"], &[]),
    };
    has_exact_keys(row, required, optional)
        && row.get("id").and_then(Value::as_str).is_some_and(is_pc_id)
        && is_text(row.get("name"), 128)
        && row.get("matchNumber").is_none_or(|number| {
            number.as_str().is_some_and(|number| number.len() == 4 && number.bytes().all(|byte| byte.is_ascii_digit()))
        })
        && row.get("route").is_none_or(|route| matches!(route.as_str(), Some("home" | "internet")))
        && row.get("lostAt").is_none_or(|at| is_time(Some(at)))
        && row.get("lastSeenAt").is_none_or(|at| at.is_null() || is_time(Some(at)))
        && row.get("load").is_none_or(is_load)
}

fn is_message(value: &Value) -> bool {
    let Some(message) = value.as_object() else { return false };
    has_exact_keys(message, &["id", "role", "body"], &[])
        && is_text(message.get("id"), 256)
        && matches!(message.get("role").and_then(Value::as_str), Some("user" | "assistant"))
        && message.get("body").is_some_and(Value::is_string)
}

fn is_conversation(value: &Value) -> bool {
    let Some(conversation) = value.as_object() else { return false };
    has_exact_keys(conversation, &["id", "workspaceId", "title", "messages"], &["updatedAt"])
        && is_text(conversation.get("id"), 256)
        && is_text(conversation.get("workspaceId"), 256)
        && is_text(conversation.get("title"), 1_024)
        && conversation.get("updatedAt").is_none_or(|at| is_text(Some(at), 64))
        && conversation
            .get("messages")
            .and_then(Value::as_array)
            .is_some_and(|messages| messages.len() <= MAX_MESSAGES && messages.iter().all(is_message))
}

fn is_workspace(value: &Value) -> bool {
    value.as_object().is_some_and(|workspace| {
        has_exact_keys(workspace, &["id", "name"], &[]) && is_text(workspace.get("id"), 256) && is_text(workspace.get("name"), 256)
    })
}

/// A command id as the client crate mints it (`[A-Za-z0-9_-]{8,128}`).
pub fn is_command_id(value: &str) -> bool {
    (8..=128).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn is_run_id(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(codevalanche_phone_bridge::policy::contracts::run_id)
}

fn is_word_id(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(codevalanche_phone_bridge::policy::contracts::approval_id)
}

/// `{questionId: {selectedOptionIds?, freeText?}}`, as the question route takes it.
fn is_answers(value: Option<&Value>) -> bool {
    value.and_then(Value::as_object).is_some_and(|answers| {
        !answers.is_empty()
            && answers.len() <= QUESTIONS_MAX
            && answers.iter().all(|(id, answer)| {
                id.chars().count() <= ANSWER_ID_MAX
                    && answer.as_object().is_some_and(|answer| {
                        has_exact_keys(answer, &[], ANSWER_FIELDS)
                            && !answer.is_empty()
                            && answer.get("selectedOptionIds").is_none_or(|ids| {
                                ids.as_array().is_some_and(|ids| ids.len() <= OPTIONS_MAX && ids.iter().all(|id| is_text(Some(id), ANSWER_ID_MAX)))
                            })
                            && answer.get("freeText").is_none_or(|text| is_text(Some(text), ANSWER_TEXT_MAX))
                    })
            })
    })
}

/// A write's answer: done (with the run a Send started), or why not.
fn is_write_result(object: &Map<String, Value>) -> bool {
    let ok = object.get("ok") == Some(&Value::Bool(true));
    if ok {
        return has_exact_keys(object, &["ok", "commandId", "replayed"], &["runId"])
            && object.get("commandId").and_then(Value::as_str).is_some_and(is_command_id)
            && object.get("replayed").is_some_and(Value::is_boolean)
            && object.get("runId").is_none_or(|run| is_run_id(Some(run)));
    }
    let error = object.get("error").and_then(Value::as_str).unwrap_or_default();
    let carries_command = COMMAND_ERRORS.contains(&error);
    if carries_command {
        return has_exact_keys(object, &["ok", "error", "commandId"], &[])
            && object.get("commandId").and_then(Value::as_str).is_some_and(is_command_id);
    }
    is_failure(object, WRITE_ERRORS)
}

/// Where a new conversation's first run went, and why; or why it did not go.
fn is_start_result(object: &Map<String, Value>) -> bool {
    let reason = |object: &Map<String, Value>| object.get("reason").and_then(Value::as_str).is_some_and(|reason| PLACE_REASONS.contains(&reason));
    match (object.get("ok"), object.get("ranOn").and_then(Value::as_str)) {
        (Some(Value::Bool(true)), Some("thisPc")) => has_exact_keys(object, &["ok", "ranOn", "reason"], &[]) && reason(object),
        (Some(Value::Bool(true)), Some("otherPc")) => {
            has_exact_keys(object, &["ok", "ranOn", "reason", "pcId", "name", "commandId", "runId"], &["conversationId"])
                && reason(object)
                && object.get("pcId").and_then(Value::as_str).is_some_and(is_pc_id)
                && is_text(object.get("name"), 128)
                && object.get("commandId").and_then(Value::as_str).is_some_and(is_command_id)
                && is_run_id(object.get("runId"))
                && object.get("conversationId").is_none_or(|id| is_text(Some(id), 256))
        }
        (Some(Value::Bool(false)), _) => match object.get("error").and_then(Value::as_str) {
            Some(CANNOT_RUN_ERROR) => {
                has_exact_keys(object, &["ok", "error", "name", "why"], &[])
                    && is_text(object.get("name"), 128)
                    && object.get("why").and_then(Value::as_str).is_some_and(|why| CANNOT_RUN.contains(&why))
            }
            Some(error) if COMMAND_ERRORS.contains(&error) => {
                has_exact_keys(object, &["ok", "error", "name"], &[]) && is_text(object.get("name"), 128)
            }
            _ => is_failure(object, WRITE_ERRORS),
        },
        _ => false,
    }
}

fn is_approval(value: &Value) -> bool {
    let Some(approval) = value.as_object() else { return false };
    has_exact_keys(approval, APPROVAL_CARD, APPROVAL_CARD_OPTIONAL)
        && is_word_id(approval.get("approvalId"))
        && approval.get("allowAlways").is_some_and(Value::is_boolean)
        && approval.get("title").is_none_or(|title| is_text(Some(title), CARD_TITLE_MAX))
        && approval.get("command").is_none_or(|command| is_text(Some(command), APPROVAL_COMMAND_MAX))
}

fn is_question(value: &Value) -> bool {
    let Some(question) = value.as_object() else { return false };
    has_exact_keys(question, QUESTION_CARD, &[])
        && is_word_id(question.get("requestId"))
        && question.get("questions").and_then(Value::as_array).is_some_and(|questions| {
            !questions.is_empty()
                && questions.len() <= QUESTIONS_MAX
                && questions.iter().all(|item| {
                    item.as_object().is_some_and(|item| {
                        has_exact_keys(item, QUESTION_ROW, QUESTION_ROW_OPTIONAL)
                            && is_text(item.get("id"), ANSWER_ID_MAX)
                            && is_text(item.get("prompt"), PROMPT_MAX)
                            && item.get("header").is_none_or(|header| is_text(Some(header), HEADER_MAX))
                            && item.get("promptCode").is_none_or(|code| code == UNWORDED)
                            && item.get("multiSelect").is_some_and(Value::is_boolean)
                            && item.get("allowOther").is_some_and(Value::is_boolean)
                            && item.get("options").and_then(Value::as_array).is_some_and(|options| {
                                options.len() <= OPTIONS_MAX
                                    && options.iter().all(|option| {
                                        option.as_object().is_some_and(|option| {
                                            has_exact_keys(option, OPTION_ROW, OPTION_ROW_OPTIONAL)
                                                && is_text(option.get("id"), ANSWER_ID_MAX)
                                                && is_text(option.get("label"), LABEL_MAX)
                                                && option.get("description").is_none_or(|text| is_text(Some(text), DESCRIPTION_MAX))
                                        })
                                    })
                            })
                    })
                })
        })
}

fn pc_id_request(request: &Value, optional: &[&str]) -> Checked<()> {
    let object = exact_object(request, &["pcId"], optional, REQUEST_INVALID)?;
    match object.get("pcId").and_then(Value::as_str) {
        Some(id) if is_pc_id(id) => Ok(()),
        _ => Err(Refusal(PC_ID_INVALID)),
    }
}

pub fn validate_request(path: &str, request: &Value) -> Checked<()> {
    match path {
        "remotePcs.list" => empty_request(request, REQUEST_INVALID),
        "remotePcs.connect" => {
            let object = exact_object(request, &["key"], &[], REQUEST_INVALID)?;
            match object.get("key").and_then(Value::as_str) {
                Some(key) if !key.trim().is_empty() && key.chars().count() <= PAIRING_KEY_MAX_CHARS => Ok(()),
                _ => Err(Refusal(PC_KEY_INVALID)),
            }
        }
        "remotePcs.check" | "remotePcs.forget" | "remotePcs.readConversations" | "remotePcs.pendingCommands" => pc_id_request(request, &[]),
        "remotePcs.send" => {
            let object = exact_object(request, &["pcId", "conversationId", "text"], &[], REQUEST_INVALID)?;
            if !object.get("pcId").and_then(Value::as_str).is_some_and(is_pc_id) {
                return Err(Refusal(PC_ID_INVALID));
            }
            let conversation = object.get("conversationId").and_then(Value::as_str).is_some_and(|id| !id.is_empty() && id.chars().count() <= 256);
            let text = object.get("text").and_then(Value::as_str).is_some_and(|text| !text.trim().is_empty() && text.chars().count() <= MESSAGE_MAX_CHARS);
            if conversation && text { Ok(()) } else { Err(Refusal(REQUEST_INVALID)) }
        }
        "remotePcs.stop" | "remotePcs.followRun" => {
            let object = exact_object(request, RUN_FIELDS, &[], REQUEST_INVALID)?;
            if !object.get("pcId").and_then(Value::as_str).is_some_and(is_pc_id) {
                return Err(Refusal(PC_ID_INVALID));
            }
            if is_run_id(object.get("runId")) { Ok(()) } else { Err(Refusal(REQUEST_INVALID)) }
        }
        "remotePcs.answerApproval" => {
            let object = exact_object(request, APPROVAL_FIELDS, &[], REQUEST_INVALID)?;
            if !object.get("pcId").and_then(Value::as_str).is_some_and(is_pc_id) {
                return Err(Refusal(PC_ID_INVALID));
            }
            let decision = object.get("decision").and_then(Value::as_str).is_some_and(|word| DECISIONS.contains(&word));
            if is_run_id(object.get("runId")) && is_word_id(object.get("approvalId")) && decision { Ok(()) } else { Err(Refusal(REQUEST_INVALID)) }
        }
        "remotePcs.answerQuestion" => {
            let object = exact_object(request, QUESTION_FIELDS, &[], REQUEST_INVALID)?;
            if !object.get("pcId").and_then(Value::as_str).is_some_and(is_pc_id) {
                return Err(Refusal(PC_ID_INVALID));
            }
            if is_run_id(object.get("runId")) && is_word_id(object.get("requestId")) && is_answers(object.get("answers")) { Ok(()) } else { Err(Refusal(REQUEST_INVALID)) }
        }
        "remotePcs.startRun" => {
            let object = exact_object(request, &["target", "projectRoot", "modelId", "text"], &[], REQUEST_INVALID)?;
            let target = object.get("target").and_then(Value::as_str).unwrap_or_default();
            if target != "auto" && !is_pc_id(target) {
                return Err(Refusal(PC_ID_INVALID));
            }
            let root = object.get("projectRoot").and_then(Value::as_str).is_some_and(|root| !root.trim().is_empty() && root.chars().count() <= PROJECT_ROOT_MAX_CHARS);
            let model = object.get("modelId").and_then(Value::as_str).is_some_and(|model| !model.is_empty() && model.chars().count() <= 256);
            let text = object.get("text").and_then(Value::as_str).is_some_and(|text| !text.trim().is_empty() && text.chars().count() <= MESSAGE_MAX_CHARS);
            if root && model && text { Ok(()) } else { Err(Refusal(REQUEST_INVALID)) }
        }
        "remotePcs.resend" | "remotePcs.discard" => {
            let object = exact_object(request, &["pcId", "commandId"], &[], REQUEST_INVALID)?;
            if !object.get("pcId").and_then(Value::as_str).is_some_and(is_pc_id) {
                return Err(Refusal(PC_ID_INVALID));
            }
            if object.get("commandId").and_then(Value::as_str).is_some_and(is_command_id) { Ok(()) } else { Err(Refusal(REQUEST_INVALID)) }
        }
        "remotePcs.rename" => {
            let object = exact_object(request, &["pcId", "name"], &[], REQUEST_INVALID)?;
            if !object.get("pcId").and_then(Value::as_str).is_some_and(is_pc_id) {
                return Err(Refusal(PC_ID_INVALID));
            }
            match object.get("name").and_then(Value::as_str) {
                Some(name) if is_pc_name(name) => Ok(()),
                _ => Err(Refusal(PC_NAME_INVALID)),
            }
        }
        _ => Err(Refusal(REQUEST_INVALID)),
    }
}

fn validate_object(path: &str, object: &Map<String, Value>) -> bool {
    let ok = object.get("ok") == Some(&Value::Bool(true));
    match path {
        "remotePcs.list" => {
            ok && has_exact_keys(object, &["ok", "enabled", "pcs"], &[])
                && object.get("enabled").is_some_and(Value::is_boolean)
                && object.get("pcs").and_then(Value::as_array).is_some_and(|pcs| {
                    pcs.iter().all(is_pc_row)
                        // Off means nothing is listed, whatever is on disk.
                        && (object.get("enabled") == Some(&Value::Bool(true)) || pcs.is_empty())
                })
                || !ok && is_failure(object, &[])
        }
        "remotePcs.connect" => {
            ok && has_exact_keys(object, &["ok", "pc"], &[]) && object.get("pc").is_some_and(is_pc_row)
                || !ok && is_failure(object, CONNECT_ERRORS)
        }
        "remotePcs.check" => {
            ok && has_exact_keys(object, &["ok", "pc"], &[]) && object.get("pc").is_some_and(|pc| pc.is_null() || is_pc_row(pc))
                || !ok && is_failure(object, PC_ERRORS)
        }
        "remotePcs.rename" => ok && has_exact_keys(object, &["ok"], &[]) || !ok && is_failure(object, PC_ERRORS),
        "remotePcs.forget" => {
            ok && has_exact_keys(object, &["ok", "confirmed"], &[]) && object.get("confirmed").is_some_and(Value::is_boolean)
                || !ok && is_failure(object, PC_ERRORS)
        }
        "remotePcs.readConversations" => {
            ok && has_exact_keys(object, &["ok", "workspaces", "conversations", "readAt"], &[])
                && object.get("workspaces").and_then(Value::as_array).is_some_and(|rows| rows.len() <= MAX_CONVERSATIONS && rows.iter().all(is_workspace))
                && object
                    .get("conversations")
                    .and_then(Value::as_array)
                    .is_some_and(|rows| rows.len() <= MAX_CONVERSATIONS && rows.iter().all(is_conversation))
                && is_time(object.get("readAt"))
                || !ok && is_failure(object, PC_ERRORS)
        }
        "remotePcs.send" | "remotePcs.resend" => is_write_result(object),
        "remotePcs.stop" | "remotePcs.answerApproval" | "remotePcs.answerQuestion" => {
            object.get("ok").is_some_and(Value::is_boolean) && is_write_result(object)
        }
        "remotePcs.discard" => ok && has_exact_keys(object, &["ok"], &[]) || !ok && is_failure(object, PC_ERRORS),
        "remotePcs.startRun" => is_start_result(object),
        "remotePcs.pendingCommands" => {
            ok && has_exact_keys(object, &["ok", "commands"], &[])
                && object.get("commands").and_then(Value::as_array).is_some_and(|commands| {
                    commands.len() <= MAX_PENDING_ROWS
                        && commands.iter().all(|command| {
                            command.as_object().is_some_and(|command| {
                                has_exact_keys(command, &["commandId", "kind"], &[])
                                    && command.get("commandId").and_then(Value::as_str).is_some_and(is_command_id)
                                    && command.get("kind").and_then(Value::as_str).is_some_and(|kind| COMMAND_KINDS.contains(&kind))
                            })
                        })
                })
                || !ok && is_failure(object, PC_ERRORS)
        }
        "remotePcs.followRun" => {
            ok && has_exact_keys(object, &["ok", "runId", "answer", "approval", "question", "ended"], &[])
                && is_run_id(object.get("runId"))
                && is_text(object.get("answer"), ANSWER_MAX_CHARS)
                && object.get("approval").is_some_and(|approval| approval.is_null() || is_approval(approval))
                && object.get("question").is_some_and(|question| question.is_null() || is_question(question))
                && object.get("ended").is_some_and(|ended| ended.is_null() || ended.as_str().is_some_and(|end| RUN_ENDS.contains(&end)))
                || !ok && is_failure(object, &["pc_unknown", "pc_not_connected", "pc_read_failed", "pc_store_failed", "pc_run_unknown"])
        }
        _ => false,
    }
}

pub fn validate_response(path: &str, response: &Value) -> Checked<()> {
    match response.as_object() {
        Some(object) if validate_object(path, object) => Ok(()),
        _ => Err(Refusal(RESULT_INVALID)),
    }
}

pub fn dispatch<A: RemotePcsAuthority>(authority: &A, path: &str, request: &Value) -> Value {
    if let Err(refusal) = validate_request(path, request) {
        return refusal.to_value();
    }
    let response = authority.invoke(path, request);
    match validate_response(path, &response) {
        Ok(()) => response,
        Err(refusal) => refusal.to_value(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Stub(Value);
    impl RemotePcsAuthority for Stub {
        fn invoke(&self, _path: &str, _request: &Value) -> Value {
            self.0.clone()
        }
    }

    const ID: &str = "0123456789abcdef";

    fn corpus() -> Value {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/remote-pcs-result-parity.json");
        serde_json::from_str(&std::fs::read_to_string(path).expect("corpus")).expect("corpus json")
    }

    #[test]
    fn the_adapter_covers_fifteen_methods() {
        assert_eq!(PATHS.len(), 15);
        let mut sorted = PATHS.to_vec();
        sorted.sort_unstable();
        assert_eq!(sorted, PATHS, "kept in order");
    }

    #[test]
    fn writes_take_exact_requests_and_answer_with_their_command() {
        assert!(validate_request("remotePcs.send", &json!({ "pcId": ID, "conversationId": "c1", "text": "Fix it" })).is_ok());
        assert!(validate_request("remotePcs.send", &json!({ "pcId": ID, "conversationId": "c1", "text": "  " })).is_err());
        assert!(validate_request("remotePcs.send", &json!({ "pcId": ID, "conversationId": "c1", "text": "x", "workspaceRoot": "C:\\x" })).is_err(), "no path crosses");
        assert!(validate_request("remotePcs.stop", &json!({ "pcId": ID, "runId": "run_1" })).is_ok());
        assert!(validate_request("remotePcs.stop", &json!({ "pcId": ID, "runId": "../x" })).is_err());
        assert!(validate_request("remotePcs.answerApproval", &json!({ "pcId": ID, "runId": "run_1", "approvalId": "ap_1", "decision": "allowOnce" })).is_ok());
        assert!(validate_request("remotePcs.answerApproval", &json!({ "pcId": ID, "runId": "run_1", "approvalId": "ap_1", "decision": "allow-once" })).is_err());
        assert!(validate_request("remotePcs.answerQuestion", &json!({ "pcId": ID, "runId": "run_1", "requestId": "q_1", "answers": { "q": { "selectedOptionIds": ["a"] } } })).is_ok());
        assert!(validate_request("remotePcs.answerQuestion", &json!({ "pcId": ID, "runId": "run_1", "requestId": "q_1", "answers": {} })).is_err());
        assert!(validate_request("remotePcs.resend", &json!({ "pcId": ID, "commandId": "cmd_0123456789" })).is_ok());
        assert!(validate_request("remotePcs.discard", &json!({ "pcId": ID, "commandId": "short" })).is_err());
        let ok = json!({ "ok": true, "commandId": "cmd_0123456789", "replayed": false, "runId": "run_1" });
        assert!(validate_response("remotePcs.send", &ok).is_ok());
        assert!(validate_response("remotePcs.send", &json!({ "ok": false, "error": "pc_command_unsent", "commandId": "cmd_0123456789" })).is_ok());
        assert!(validate_response("remotePcs.send", &json!({ "ok": false, "error": "pc_command_unsent" })).is_err(), "a pending Send names its command");
        assert!(validate_response("remotePcs.send", &json!({ "ok": false, "error": "pc_command_refused", "commandId": "cmd_0123456789", "body": {} })).is_err());
        assert!(validate_response("remotePcs.stop", &json!({ "ok": false, "error": "upstream_status" })).is_err());
    }

    #[test]
    fn requests_are_exact() {
        assert!(validate_request("remotePcs.list", &Value::Null).is_ok());
        assert!(validate_request("remotePcs.list", &json!({ "x": 1 })).is_err());
        assert!(validate_request("remotePcs.connect", &json!({ "key": "cva-pair:abc" })).is_ok());
        assert_eq!(validate_request("remotePcs.connect", &json!({ "key": "  " })), Err(Refusal(PC_KEY_INVALID)));
        assert_eq!(
            validate_request("remotePcs.connect", &json!({ "key": "x".repeat(PAIRING_KEY_MAX_CHARS + 1) })),
            Err(Refusal(PC_KEY_INVALID))
        );
        assert!(validate_request("remotePcs.check", &json!({ "pcId": ID })).is_ok());
        assert_eq!(validate_request("remotePcs.check", &json!({ "pcId": "dev_0123456789abcdef" })), Err(Refusal(PC_ID_INVALID)));
        assert_eq!(validate_request("remotePcs.forget", &json!({ "pcId": ID.to_uppercase() })), Err(Refusal(PC_ID_INVALID)));
        assert!(validate_request("remotePcs.rename", &json!({ "pcId": ID, "name": "Birou" })).is_ok());
        assert_eq!(validate_request("remotePcs.rename", &json!({ "pcId": ID, "name": " Birou" })), Err(Refusal(PC_NAME_INVALID)));
        assert_eq!(validate_request("remotePcs.rename", &json!({ "pcId": ID, "name": "a\u{202E}b" })), Err(Refusal(PC_NAME_INVALID)));
        assert!(validate_request("remotePcs.readConversations", &json!({ "pcId": ID, "extra": true })).is_err());
    }

    #[test]
    fn a_secret_endpoint_or_code_never_passes_on_the_way_out() {
        let leaks = [
            json!({ "ok": true, "enabled": true, "pcs": [{ "id": ID, "name": "Birou", "state": "connected", "route": "home", "deviceSecret": "x" }] }),
            json!({ "ok": true, "enabled": true, "pcs": [{ "id": ID, "name": "Birou", "state": "connected", "route": "https://192.168.1.2:8443" }] }),
            json!({ "ok": true, "enabled": true, "pcs": [{ "id": "dev_0123456789abcdef", "name": "Birou", "state": "removed" }] }),
            json!({ "ok": false, "error": "device_pending_approval" }),
            json!({ "ok": true, "enabled": false, "pcs": [{ "id": ID, "name": "Birou", "state": "removed" }] }),
        ];
        for leak in leaks {
            assert_eq!(dispatch(&Stub(leak.clone()), "remotePcs.list", &Value::Null), json!({ "ok": false, "error": RESULT_INVALID }), "{leak}");
        }
    }

    #[test]
    fn the_shared_corpus_agrees_with_typescript() {
        let corpus = corpus();
        for (key, path, expected) in [
            ("validListResults", "remotePcs.list", true),
            ("invalidListResults", "remotePcs.list", false),
            ("validConnectResults", "remotePcs.connect", true),
            ("invalidConnectResults", "remotePcs.connect", false),
            ("validCheckResults", "remotePcs.check", true),
            ("invalidCheckResults", "remotePcs.check", false),
            ("validConversationResults", "remotePcs.readConversations", true),
            ("invalidConversationResults", "remotePcs.readConversations", false),
            ("validWriteResults", "remotePcs.send", true),
            ("invalidWriteResults", "remotePcs.send", false),
            ("validFollowResults", "remotePcs.followRun", true),
            ("invalidFollowResults", "remotePcs.followRun", false),
            ("validForgetResults", "remotePcs.forget", true),
            ("invalidForgetResults", "remotePcs.forget", false),
            ("validStartResults", "remotePcs.startRun", true),
            ("invalidStartResults", "remotePcs.startRun", false),
            ("validPendingResults", "remotePcs.pendingCommands", true),
            ("invalidPendingResults", "remotePcs.pendingCommands", false),
        ] {
            for value in corpus[key].as_array().unwrap_or_else(|| panic!("{key}")) {
                assert_eq!(validate_response(path, value).is_ok(), expected, "{key}: {value}");
            }
        }
        for (key, path, expected) in [
            ("validRenameRequests", "remotePcs.rename", true),
            ("invalidRenameRequests", "remotePcs.rename", false),
            ("validConnectRequests", "remotePcs.connect", true),
            ("invalidConnectRequests", "remotePcs.connect", false),
            ("validSendRequests", "remotePcs.send", true),
            ("invalidSendRequests", "remotePcs.send", false),
            ("validStartRequests", "remotePcs.startRun", true),
            ("invalidStartRequests", "remotePcs.startRun", false),
            ("validAnswerQuestionRequests", "remotePcs.answerQuestion", true),
            ("invalidAnswerQuestionRequests", "remotePcs.answerQuestion", false),
        ] {
            for value in corpus[key].as_array().unwrap_or_else(|| panic!("{key}")) {
                assert_eq!(validate_request(path, value).is_ok(), expected, "{key}: {value}");
            }
        }
    }
}
