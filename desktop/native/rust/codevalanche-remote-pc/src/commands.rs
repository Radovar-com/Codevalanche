//! Writes to another PC: send a message (start a
//! run), Stop, answer an approval, answer a question. The same routes and
//! bodies the phone uses, each with a `commandId`.
//!
//! One command id per user action: the id is minted once
//! ([`new_command_id`]) and reused on every retry, each retry signed again.
//! The other PC's engine runs a command once per id and answers a resend from
//! its receipt (`x-codevalanche-command-replayed: 1`, home network only: the
//! relay carries three response headers). A definitive 2xx or 4xx answer
//! ends the command. Stop and answers retry by themselves for a moment; a
//! Send never resends on its own: when its fate is unknown it stays pending
//! until the user decides. Only Send/Stop ids and kinds survive restart.
//! Without the original body or proof of a durable host receipt, a recovered
//! command is visible but cannot be replayed.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use codevalanche_phone_bridge::policy::js::encode_component;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::client::{RemotePcs, Sent};
use crate::store::{Approval, PcRecord, PcStoreFailure};
use crate::transport::PcReply;
use crate::PcReadFailure;

/// Pauses between the automatic retries of a Stop or an answer.
const RETRY_PAUSES: [Duration; 2] = [Duration::from_millis(250), Duration::from_millis(1000)];

/// A fresh id for one user action (`^[A-Za-z0-9_-]{8,128}$`).
pub fn new_command_id() -> String {
    format!("cmd_{}", codevalanche_phone_bridge::relay::crypto::random_uuid().replace('-', ""))
}

fn valid_command_id(id: &str) -> bool {
    (8..=128).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// What to start on the other PC (the phone's run-start body).
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NewPcRun {
    /// The project folder ON THE OTHER PC, as its catalog names it.
    pub workspace_root: String,
    pub prompt: String,
    pub model_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    /// The other PC's own saved choice for `model_id` (connection, driver,
    /// harness, model) from its model list. Its engine refuses a run that
    /// names a model without one (`model_choice_required`); filled in by
    /// [`RemotePcs::start_run`] when left out.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_choice: Option<Value>,
}

/// The saved choice the other PC's model list gives `model_id`. A
/// conversation may name the model by its driver (`anthropic-cli:x`) where
/// the list names it by its family (`claude:x`): the same model when the
/// choice's driver and model match. Exactly one match, else none.
pub fn model_choice_for(models: &Value, model_id: &str) -> Option<Value> {
    let rows = models.get("models").and_then(Value::as_array).or_else(|| models.as_array())?;
    let choice = |row: &Value| row.get("modelChoice").filter(|choice| choice.is_object()).cloned();
    if let Some(row) = rows.iter().find(|row| row.get("id").and_then(Value::as_str) == Some(model_id)) {
        return choice(row);
    }
    let (prefix, name) = model_id.split_once(':')?;
    let driver = if prefix == "claude" { "anthropic-cli" } else { prefix };
    let mut matches = rows.iter().filter_map(choice).filter(|choice| {
        choice.get("driverId").and_then(Value::as_str) == Some(driver) && choice.get("modelId").and_then(Value::as_str) == Some(name)
    });
    let first = matches.next()?;
    matches.next().is_none().then_some(first)
}

/// An approval answer (the decision word is in the route).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PcApprovalVerdict {
    AllowOnce,
    AllowSession,
    AllowAlways,
    Deny,
}

impl PcApprovalVerdict {
    fn word(self) -> &'static str {
        match self {
            PcApprovalVerdict::AllowOnce => "allow-once",
            PcApprovalVerdict::AllowSession => "allow-session",
            PcApprovalVerdict::AllowAlways => "allow-always",
            PcApprovalVerdict::Deny => "deny",
        }
    }
}

/// Which action a pending command is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CommandKind {
    Send,
    Stop,
    Approval,
    Question,
}

impl CommandKind {
    fn track_on_restart(self) -> bool {
        matches!(self, Self::Send | Self::Stop)
    }
}

/// The other PC's definitive answer to a command.
#[derive(Clone, Debug, PartialEq)]
pub struct WriteReply {
    pub status: u16,
    pub body: Value,
    /// Answered from the other PC's receipt: the command had already run.
    pub replayed: bool,
}

impl WriteReply {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status) && self.body.get("ok") != Some(&Value::Bool(false))
    }
    /// The run a Send started (also on a detached 202).
    pub fn run_id(&self) -> Option<&str> {
        self.body.get("runId").and_then(Value::as_str)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PcWriteFailure {
    UnknownPc,
    /// Not allowed (yet), removed, or reconnecting: nothing was sent.
    NotConnected,
    /// The command id is not `[A-Za-z0-9_-]{8,128}`, or a run id is malformed.
    Invalid,
    /// No definitive answer. A recovered id remains unresolved and cannot
    /// be submitted again after the original request is lost.
    Unsent,
    Store(PcStoreFailure),
}

struct PendingWrite {
    pc: String,
    device: String,
    kind: CommandKind,
    // Path and body exist for this process only. None means unknown outcome.
    request: Option<(String, String)>,
}

/// A pending command, as the UI lists it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingCommand {
    pub command_id: String,
    pub kind: CommandKind,
}

#[derive(Default)]
pub(crate) struct PendingWrites(Mutex<HashMap<String, Arc<PendingWrite>>>);

impl PendingWrites {
    pub(crate) fn restore(&self, pc: &PcRecord) {
        if pc.revoked || pc.removal_pending || pc.approval != Approval::Approved {
            return;
        }
        let mut entries = self.lock();
        for marker in &pc.unresolved {
            if valid_command_id(&marker.command_id) && marker.kind.track_on_restart() {
                entries.insert(marker.command_id.clone(), Arc::new(PendingWrite {
                    pc: pc.bridge_id.clone(), device: pc.device_id.clone(), kind: marker.kind, request: None,
                }));
            }
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<PendingWrite>>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn path_word(value: &str) -> Result<String, PcWriteFailure> {
    if !codevalanche_phone_bridge::policy::contracts::run_id(value) {
        return Err(PcWriteFailure::Invalid);
    }
    Ok(encode_component(value))
}

fn stop_path(run_id: &str) -> Result<String, PcWriteFailure> {
    Ok(format!("/companion/runs/{}/cancel", path_word(run_id)?))
}

/// The body with `commandId` added.
fn with_command(body: Value, command_id: &str) -> String {
    let mut body = body;
    if let Some(object) = body.as_object_mut() {
        object.insert("commandId".into(), json!(command_id));
    }
    body.to_string()
}

impl RemotePcs {
    /// Send a message: start a run on `pc`. Sent once; see [`PcWriteFailure::Unsent`].
    pub async fn start_run(&self, pc: &str, request: &NewPcRun, command_id: &str) -> Result<WriteReply, PcWriteFailure> {
        let mut request = request.clone();
        if request.model_choice.is_none() {
            // A read before the write: when it fails the run goes as before
            // and the other PC says why it cannot start it.
            if let Ok((Some(reply), _)) = self.signed_get(pc, "/companion/models").await {
                if reply.status == 200 {
                    request.model_choice = model_choice_for(&reply.json(), &request.model_id);
                }
            }
        }
        let body = serde_json::to_value(&request).map_err(|_| PcWriteFailure::Invalid)?;
        self.command(pc, command_id, CommandKind::Send, "/companion/runs".into(), with_command(body, command_id)).await
    }

    /// Stop a run on `pc`.
    pub async fn stop_run(&self, pc: &str, run_id: &str, command_id: &str) -> Result<WriteReply, PcWriteFailure> {
        let reply = self.command(pc, command_id, CommandKind::Stop, stop_path(run_id)?, with_command(json!({}), command_id)).await?;
        if reply.ok() {
            self.settle_stops(pc, run_id);
        }
        Ok(reply)
    }

    /// The run is known to have been stopped or to have ended: an earlier
    /// Stop of it whose answer was lost has nothing left to confirm.
    pub(crate) fn settle_stops(&self, pc: &str, run_id: &str) {
        let Ok(path) = stop_path(run_id) else { return };
        let stops = |write: &PendingWrite| write.pc == pc && write.kind == CommandKind::Stop && write.request.as_ref().is_some_and(|(to, _)| *to == path);
        let settled: Vec<(String, Arc<PendingWrite>)> =
            self.pending.lock().iter().filter(|(_, write)| stops(write)).map(|(id, write)| (id.clone(), Arc::clone(write))).collect();
        for (id, write) in &settled {
            self.finish(id, Some(write));
        }
    }

    /// Answer an approval the run on `pc` asked for. `scope` is the one the
    /// request named (`approval.requested`).
    pub async fn answer_approval(&self, pc: &str, run_id: &str, approval_id: &str, scope: &str, decision: PcApprovalVerdict, command_id: &str) -> Result<WriteReply, PcWriteFailure> {
        let path = format!("/companion/runs/{}/approvals/{}", path_word(run_id)?, decision.word());
        let body = json!({ "approvalId": approval_id, "scope": scope });
        self.command(pc, command_id, CommandKind::Approval, path, with_command(body, command_id)).await
    }

    /// Answer the agent's question: `answers` is `{questionId: {selectedOptionIds?, freeText?}}`.
    pub async fn answer_question(&self, pc: &str, run_id: &str, request_id: &str, answers: Value, command_id: &str) -> Result<WriteReply, PcWriteFailure> {
        let path = format!("/companion/runs/{}/question", path_word(run_id)?);
        let body = json!({ "requestId": request_id, "answers": answers });
        self.command(pc, command_id, CommandKind::Question, path, with_command(body, command_id)).await
    }

    /// Commands still waiting for a definitive answer from `pc`.
    pub fn pending_commands(&self, pc: &str) -> Vec<PendingCommand> {
        let mut pending: Vec<PendingCommand> = self
            .pending
            .lock()
            .iter()
            .filter(|(_, write)| write.pc == pc)
            .map(|(id, write)| PendingCommand { command_id: id.clone(), kind: write.kind })
            .collect();
        pending.sort_by(|a, b| a.command_id.cmp(&b.command_id));
        pending
    }

    /// Only a live request can be sent again. An id recovered after a crash
    /// cannot prove that the engine still has a receipt for its first attempt.
    pub async fn resend(&self, pc: &str, command_id: &str) -> Result<WriteReply, PcWriteFailure> {
        let write = self.pending.lock().get(command_id).filter(|write| write.pc == pc).cloned().ok_or(PcWriteFailure::UnknownPc)?;
        self.attempt(pc, command_id, &write, true).await
    }

    pub(crate) fn forget_pending(&self, pc: &str) {
        self.pending.lock().retain(|_, write| write.pc != pc);
    }

    /// Drop a pending command (the user gave up on it).
    pub fn drop_pending(&self, command_id: &str) {
        self.finish(command_id, None);
    }

    fn finish(&self, command_id: &str, expected: Option<&Arc<PendingWrite>>) {
        self.edit_command_record(|store| {
            let mut pending = self.pending.lock();
            let Some(write) = pending.get_mut(command_id) else { return };
            if expected.is_some_and(|old| !Arc::ptr_eq(old, write)) {
                return; // A late reply cannot settle a replacement command.
            }
            if write.kind.track_on_restart() {
                let cleared = store.find(&write.pc).ok().flatten().is_some_and(|mut record| {
                    if record.device_id != write.device { return true; }
                    record.unresolved.retain(|marker| marker.command_id != command_id);
                    store.update_unresolved(&record).is_ok()
                });
                if !cleared {
                    // After a cleanup failure only the uncertainty marker may remain.
                    *write = Arc::new(PendingWrite {
                        pc: write.pc.clone(), device: write.device.clone(), kind: write.kind, request: None,
                    });
                    return;
                }
            }
            pending.remove(command_id);
        });
    }

    async fn command(&self, pc: &str, command_id: &str, kind: CommandKind, path: String, body: String) -> Result<WriteReply, PcWriteFailure> {
        if !valid_command_id(command_id) {
            return Err(PcWriteFailure::Invalid);
        }
        // Commit the marker before sending. A crash before a reply can leave
        // uncertainty, never permission to recreate an action from its id.
        let write = self.edit_command_record(|store| {
            let mut record = store.find(pc).map_err(PcWriteFailure::Store)?.ok_or(PcWriteFailure::UnknownPc)?;
            if record.revoked || record.removal_pending || record.approval != Approval::Approved {
                return Err(PcWriteFailure::NotConnected);
            }
            let mut pending = self.pending.lock();
            if let Some(old) = pending.get(command_id) {
                return Err(if old.pc == pc && old.kind == kind { PcWriteFailure::Unsent } else { PcWriteFailure::Invalid });
            }
            if record.unresolved.iter().any(|marker| marker.command_id == command_id) {
                return Err(PcWriteFailure::Unsent);
            }
            if kind.track_on_restart() {
                record.unresolved.push(PendingCommand { command_id: command_id.to_owned(), kind });
                store.update_unresolved(&record).map_err(PcWriteFailure::Store)?;
            }
            let write = Arc::new(PendingWrite {
                pc: pc.to_owned(), device: record.device_id, kind, request: Some((path, body)),
            });
            pending.insert(command_id.to_owned(), write.clone());
            Ok(write)
        })?;
        let mut result = self.attempt(pc, command_id, &write, kind != CommandKind::Send).await;
        if kind != CommandKind::Send {
            for pause in RETRY_PAUSES {
                if result != Err(PcWriteFailure::Unsent) {
                    break;
                }
                tokio::time::sleep(pause).await;
                result = self.attempt(pc, command_id, &write, true).await;
            }
        }
        result
    }

    /// One signed attempt. A definitive answer (2xx, 4xx) clears the pending entry.
    async fn attempt(&self, pc: &str, command_id: &str, write: &Arc<PendingWrite>, may_resend: bool) -> Result<WriteReply, PcWriteFailure> {
        let (path, body) = write.request.as_ref().ok_or(PcWriteFailure::Unsent)?;
        if !self.pending.lock().get(command_id).is_some_and(|active| Arc::ptr_eq(active, write)) {
            return Err(PcWriteFailure::NotConnected);
        }
        let (sent, _) = self.signed_request(pc, "POST", path, body, may_resend).await.map_err(|error| match error {
            PcReadFailure::UnknownPc => PcWriteFailure::UnknownPc,
            PcReadFailure::Store(error) => PcWriteFailure::Store(error),
            _ => PcWriteFailure::NotConnected,
        })?;
        match sent {
            Sent::Answered(reply, _) => self.settle(pc, command_id, write, reply),
            Sent::Unreachable | Sent::Unknown => Err(PcWriteFailure::Unsent),
            Sent::Revoked | Sent::Ended => {
                self.finish(command_id, Some(write));
                Err(PcWriteFailure::NotConnected)
            }
        }
    }

    fn settle(&self, pc: &str, command_id: &str, write: &Arc<PendingWrite>, reply: PcReply) -> Result<WriteReply, PcWriteFailure> {
        // Waiting for Allow, removed or skewed: the state says it; nothing ran.
        if !matches!(self.get(pc).map(|view| view.state), Some(crate::PcPresence::Connected { .. })) {
            if reply.status == 401 || reply.status == 403 {
                self.finish(command_id, Some(write));
            }
            return Err(PcWriteFailure::NotConnected);
        }
        if reply.status >= 500 {
            return Err(PcWriteFailure::Unsent);
        }
        self.finish(command_id, Some(write));
        Ok(WriteReply { status: reply.status, replayed: reply.replayed(), body: reply.json() })
    }
}

#[cfg(test)]
mod model_choice_tests {
    use super::model_choice_for;
    use serde_json::json;

    fn models() -> serde_json::Value {
        json!({ "models": [
            { "id": "claude:claude-haiku-4-5", "modelChoice": { "connectionId": "c1", "driverId": "anthropic-cli", "harnessId": "claude-code", "modelId": "claude-haiku-4-5" } },
            { "id": "codex:gpt-5", "modelChoice": { "connectionId": "c2", "driverId": "codex", "harnessId": "codex", "modelId": "gpt-5" } },
            { "id": "local:x" }
        ] })
    }

    #[test]
    fn the_other_pcs_saved_choice_is_found_by_id_or_by_driver_and_model() {
        assert_eq!(model_choice_for(&models(), "codex:gpt-5").unwrap()["connectionId"], "c2");
        // A conversation names the Claude model by its driver.
        assert_eq!(model_choice_for(&models(), "anthropic-cli:claude-haiku-4-5").unwrap()["harnessId"], "claude-code");
        assert_eq!(model_choice_for(&models(), "claude:claude-haiku-4-5").unwrap()["connectionId"], "c1");
        assert!(model_choice_for(&models(), "local:x").is_none(), "no saved choice: none invented");
        assert!(model_choice_for(&models(), "codex:other").is_none());
        assert!(model_choice_for(&json!({}), "codex:gpt-5").is_none());
    }

    #[test]
    fn two_matching_choices_name_none() {
        let twice = json!({ "models": [
            { "id": "a:m", "modelChoice": { "driverId": "codex", "modelId": "m" } },
            { "id": "b:m", "modelChoice": { "driverId": "codex", "modelId": "m" } }
        ] });
        assert!(model_choice_for(&twice, "codex:m").is_none());
    }
}
