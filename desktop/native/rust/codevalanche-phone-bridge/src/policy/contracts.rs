//! The companion protocol validators the Node bridge took from
//! `desktop/bridge/generated/companionValidators.js` (generated from
//! `companionProtocol.schema.json`), restated for exactly the fields the
//! route policy checks. JSON Schema lengths there count UTF-16 units and the
//! patterns carry no `u` flag, so these do the same.

use super::js::{charset, is_ascii_alnum, is_control, is_js_space, utf16_len};
use serde_json::Value;

pub const COMPANION_BRIDGE_PROTOCOL_VERSION: i64 = 1;
pub const COMPANION_ATTACHMENT_COUNT_LIMIT: usize = 8;
pub const COMPANION_MODEL_CHOICE_FIELDS: [&str; 5] = ["connectionId", "driverId", "modelId", "harnessId", "harnessConnectionId"];
pub const COMPANION_RECOVERY_DECISIONS: [&str; 4] = ["continue", "verify", "repeat", "stop"];
pub const COMPANION_NATIVE_PERMISSION_CONTRACT_IDS: [&str; 4] = ["claude-code", "codex", "zcode", "gemini-cli"];
pub const COMPANION_NATIVE_APPROVAL_SCOPES: [&str; 5] = ["fs.write", "remote.execute", "terminal.exec", "network", "plugin.execute"];
pub const COMPANION_HARNESS_IDS: [&str; 6] = ["claude-code", "codex", "deepseek-harness", "grok", "gemini-cli", "zcode"];
pub const COMPANION_VOICE_PREFERENCES: [&str; 3] = ["local", "auto", "provider"];

fn word(c: char) -> bool {
    is_ascii_alnum(c) || c == '_' || c == '-'
}

/// `^[A-Za-z0-9_-]{1,128}$`
pub fn run_id(value: &str) -> bool {
    charset(value, 1, 128, word)
}
/// `^[A-Za-z0-9:_./-]{1,256}$`
pub fn opaque_id(value: &str) -> bool {
    charset(value, 1, 256, |c| word(c) || c == ':' || c == '.' || c == '/')
}
/// `^[A-Za-z0-9_-]{1,160}$`
pub fn approval_id(value: &str) -> bool {
    charset(value, 1, 160, word)
}
/// `^[A-Za-z0-9:_.-]{1,128}$`
pub fn workspace_id(value: &str) -> bool {
    charset(value, 1, 128, |c| word(c) || c == ':' || c == '.')
}
/// `^[A-Za-z0-9:_.@-]{1,128}$`
pub fn connection_id(value: &str) -> bool {
    charset(value, 1, 128, |c| word(c) || c == ':' || c == '.' || c == '@')
}
/// `^[a-z0-9-]{1,64}$`
pub fn driver_id(value: &str) -> bool {
    charset(value, 1, 64, |c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}
/// `^[a-z-]{1,32}$`
pub fn reasoning_effort(value: &str) -> bool {
    charset(value, 1, 32, |c| c.is_ascii_lowercase() || c == '-')
}
/// `^[A-Za-z0-9_-]{1,96}$` (attachment batch and attachment ids).
pub fn attachment_batch_id(value: &str) -> bool {
    charset(value, 1, 96, word)
}

/// Lot G — G3 (SEC-01): `^(?:[A-Za-z]:[\\/]|/(?![\\/]))`, 1..=1024 units. A
/// network share, a device path, a drive-relative or relative path is refused.
pub fn workspace_root(value: &str) -> bool {
    let len = utf16_len(value);
    if !(1..=1024).contains(&len) {
        return false;
    }
    let mut chars = value.chars();
    match (chars.next(), chars.next(), chars.next()) {
        (Some(drive), Some(':'), Some(separator)) if drive.is_ascii_alphabetic() && (separator == '\\' || separator == '/') => true,
        (Some('/'), next, _) => !matches!(next, Some('/') | Some('\\')),
        _ => false,
    }
}

pub fn harness_id(value: &str) -> bool {
    COMPANION_HARNESS_IDS.contains(&value)
}
pub fn native_permission_contract_id(value: &str) -> bool {
    COMPANION_NATIVE_PERMISSION_CONTRACT_IDS.contains(&value)
}
pub fn native_approval_scope(value: &str) -> bool {
    COMPANION_NATIVE_APPROVAL_SCOPES.contains(&value)
}
pub fn recovery_decision(value: &str) -> bool {
    COMPANION_RECOVERY_DECISIONS.contains(&value)
}
pub fn voice_preference(value: &Value) -> bool {
    value.as_str().is_some_and(|v| COMPANION_VOICE_PREFERENCES.contains(&v))
}

/// `^[^\s\u0000-\u001f\u007f](?:[^\u0000-\u001f\u007f]*[^\s\u0000-\u001f\u007f])?$`
/// with a UTF-16 length of `1..=max`: no control characters, no space at either end.
pub fn native_text(value: &str, max: usize) -> bool {
    let len = utf16_len(value);
    if len < 1 || len > max || value.chars().any(is_control) {
        return false;
    }
    let first = value.chars().next();
    let last = value.chars().next_back();
    !first.is_some_and(is_js_space) && !last.is_some_and(is_js_space)
}

/// `CompanionNativePermissionIdentity`: `{contractId, value, ...}`.
pub fn native_permission_identity(value: &Value) -> bool {
    let Some(object) = value.as_object() else { return false };
    object.get("contractId").and_then(Value::as_str).is_some_and(native_permission_contract_id)
        && object.get("value").and_then(Value::as_str).is_some_and(|v| native_text(v, 128))
}

/// `CompanionRunStartInput.prompt`: 1..=80 000 UTF-16 units.
pub fn run_start_prompt(value: &str) -> bool {
    (1..=80_000).contains(&utf16_len(value))
}

/// `CompanionSteerRequest.message`: 1..=80 000 units containing a non-space.
pub fn steer_message(value: &Value) -> bool {
    value.as_str().is_some_and(|v| (1..=80_000).contains(&utf16_len(v)) && v.chars().any(|c| !is_js_space(c)))
}

/// `CompanionAttachmentRequest.fileName`: 1..=240 units.
pub fn attachment_file_name(value: &str) -> bool {
    (1..=240).contains(&utf16_len(value))
}
/// `CompanionAttachmentRequest.mimeType`: 1..=160 units.
pub fn attachment_mime_type(value: &str) -> bool {
    (1..=160).contains(&utf16_len(value))
}
/// `CompanionAttachmentRequest.contentBase64`: at least one unit.
pub fn attachment_content(value: &str) -> bool {
    !value.is_empty()
}
/// `CompanionRunCancelRequest.reason`: at most 500 units.
pub fn cancel_reason(value: &str) -> bool {
    utf16_len(value) <= 500
}
/// `CompanionQuestionAnswer.selectedOptionIds`: at most 16 approval-shaped ids.
pub fn question_selected_option_ids(value: &Value) -> bool {
    value.as_array().is_some_and(|ids| ids.len() <= 16 && ids.iter().all(|id| id.as_str().is_some_and(approval_id)))
}
/// `CompanionQuestionAnswer.freeText`: at most 4000 units.
pub fn question_free_text(value: &Value) -> bool {
    value.as_str().is_some_and(|v| utf16_len(v) <= 4000)
}
/// `CompanionRecoveryRequest.displayPrompt`: 1..=200 units, no control characters.
pub fn recovery_display_prompt(value: &str) -> bool {
    (1..=200).contains(&utf16_len(value)) && !value.chars().any(is_control)
}
/// `CompanionVoiceTranscribeDuration`: a number in 300..=30000.
pub fn voice_duration(value: &Value) -> bool {
    value.as_f64().is_some_and(|ms| (300.0..=30_000.0).contains(&ms))
}
/// `CompanionVoiceTranscribeAudio`: `^[A-Za-z0-9+/]+={0,2}$`, 1..=1 281 000 units.
pub fn voice_audio(value: &Value) -> bool {
    let Some(text) = value.as_str() else { return false };
    if text.is_empty() || text.len() > 1_281_000 {
        return false;
    }
    let body = text.trim_end_matches('=');
    let padding = text.len() - body.len();
    padding <= 2 && !body.is_empty() && body.chars().all(|c| is_ascii_alnum(c) || c == '+' || c == '/')
}

/// `CompanionConversationUpdateRequest` field validators, by field.
pub fn conversation_update_field(field: &str, value: &Value) -> bool {
    match field {
        "title" => value.as_str().is_some_and(|v| (1..=120).contains(&utf16_len(v))),
        "pinned" | "archived" | "read" => value.is_boolean(),
        "modelId" => value.is_null() || value.as_str().is_some_and(|v| charset(v, 1, 160, |c| word(c) || c == ':' || c == '.' || c == '/')),
        "reasoningEffort" => value.is_null() || value.as_str().is_some_and(reasoning_effort),
        "permissionMode" => value.is_null() || value.as_str().is_some_and(|v| native_text(v, 128)),
        _ => false,
    }
}

/// `CompanionArchivedConversationsQuery.cursor`: `^[A-Za-z0-9_-]{1,1024}$`.
pub fn archived_cursor(value: &str) -> bool {
    charset(value, 1, 1024, word)
}

/// `CompanionHarnessCommandsQuery` field validators, by field.
pub fn harness_binding_field(field: &str, value: &str) -> bool {
    match field {
        "workspaceRoot" => workspace_root(value),
        "driverId" => driver_id(value),
        "harnessId" => harness_id(value),
        "connectionId" | "modelConnectionId" => connection_id(value),
        "nativeAccountRef" => native_text(value, 512),
        "harnessVersion" => native_text(value, 128),
        _ => false,
    }
}

/// `CompanionHarnessCommandExpandRequest.command`: `^[^\s/\\\u0000-\u001f\u007f]{1,128}$`.
pub fn harness_command(value: &Value) -> bool {
    value.as_str().is_some_and(|v| charset(v, 1, 128, |c| !is_js_space(c) && c != '/' && c != '\\' && !is_control(c)))
}
/// `sourceId`: `^[a-f0-9]{64}$`.
pub fn harness_command_source_id(value: &Value) -> bool {
    value.as_str().is_some_and(is_sha256_hex)
}
/// `arguments`: a string of at most 65 536 units.
pub fn harness_command_arguments(value: &Value) -> bool {
    value.as_str().is_some_and(|v| utf16_len(v) <= 65_536)
}

/// `CompanionPromptQueuePayload.body`: 1..=80 000 units.
pub fn prompt_queue_body(value: &Value) -> bool {
    value.as_str().is_some_and(|v| (1..=80_000).contains(&utf16_len(v)))
}
/// `CompanionPromptQueuePayload.displayBody`: at most 80 000 units.
pub fn prompt_queue_display_body(value: &Value) -> bool {
    value.as_str().is_some_and(|v| utf16_len(v) <= 80_000)
}

/// `^[a-f0-9]{64}$`
pub fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
