//! T410's one-shot barrier after the coordinator's conversation is durable.
//! The app does not kill itself. The installed fixture owns that process handle.
use serde::Deserialize;
use serde_json::json;
use std::{fs::File, io::Read, time::Duration};

const ARM: &str = "CODEVALANCHE_PLAYLIST_T410_ARM_V1";
const HELD: &str = "CODEVALANCHE_PLAYLIST_T410_HELD_V1";
const RESULT: &str = "MISSION_FIXTURE_QUESTION_ANSWERED";
const PHASE: &str = "chat_posted_before_receipt";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Arm {
    schema: String,
    run_id: String,
    pid: u32,
    workspace_id: String,
    coordinator_conversation_id: String,
    worker_conversation_id: String,
    worker_run_id: String,
}

fn valid_id(id: &str, prefix: &str) -> bool {
    id.starts_with(prefix)
        && id.len() > prefix.len()
        && id.len() <= 200
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

pub(crate) fn after_chat_post(
    workspace: &str,
    coordinator: &str,
    message_id: &str,
    body: &str,
) -> Result<(), String> {
    let Some(mode) = super::current().filter(|mode| {
        mode.mission_scenario.as_deref() == Some("T410") && matches!(mode.lane, Some(3 | 4))
    }) else {
        return Ok(());
    };
    if !super::mission_fixture_active() {
        return Ok(());
    }
    let Some((header, RESULT)) = body.split_once("\n\n") else {
        return Ok(());
    };
    let directory = mode
        .root
        .join("control/missions-cli")
        .join(&mode.run_id)
        .join("T410");
    let arm_path = directory.join("hold-after-chat.json");
    let receipt = directory.join("held-after-chat.json");
    super::paths::inspect(&arm_path, false)?;
    super::paths::inspect(&receipt, false)?;
    if receipt.exists() {
        return Ok(());
    }

    let invalid = || "playlist_t410_arm_invalid".to_owned();
    let file = match File::open(&arm_path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(invalid()),
    };
    if !file.metadata().map_err(|_| invalid())?.is_file() {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    file.take(4_097)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid())?;
    if bytes.len() > 4_096 {
        return Err(invalid());
    }
    let arm: Arm = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    if arm.schema != ARM
        || arm.run_id != mode.run_id
        || !valid_id(&arm.workspace_id, "cws_")
        || !valid_id(&arm.coordinator_conversation_id, "cwc_")
        || !valid_id(&arm.worker_conversation_id, "cwc_")
        || !valid_id(&arm.worker_run_id, "run_missions_")
    {
        return Err(invalid());
    }
    if arm.pid != std::process::id()
        || arm.workspace_id != workspace
        || arm.coordinator_conversation_id != coordinator
        || !header.ends_with(&format!(
            " ({}), run {}:",
            arm.worker_conversation_id, arm.worker_run_id
        ))
    {
        return Ok(());
    }
    let Some(suffix) = message_id.strip_prefix("agent-coordination:missions:") else {
        return Err(invalid());
    };
    if suffix.len() != 32 || !suffix.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(invalid());
    }

    let body = json!({ "schema": HELD, "phase": PHASE, "runId": mode.run_id, "pid": arm.pid,
        "workspaceId": workspace, "coordinatorConversationId": coordinator,
        "workerConversationId": arm.worker_conversation_id, "workerRunId": arm.worker_run_id,
        "messageId": message_id });
    let encoded =
        serde_json::to_vec(&body).map_err(|_| "playlist_t410_receipt_failed".to_owned())?;
    codevalanche_projects::fs::write_atomic(
        &receipt,
        codevalanche_projects::fs::private_stream(|file| Ok(file.write_all(&encoded)?)),
    )
    .map_err(|_| "playlist_t410_receipt_failed".to_owned())?;

    // A missing test driver cannot hold the QA poll forever. A replay sees
    // the existing conversation row and does not enter this barrier again.
    std::thread::sleep(Duration::from_secs(45));
    Err("playlist_t410_barrier_expired".into())
}
