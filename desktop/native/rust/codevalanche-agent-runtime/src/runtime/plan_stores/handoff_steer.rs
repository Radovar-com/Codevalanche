//! Accepted Steer in the handoff history (`readAcceptedHistory`'s receipt
//! block): a runless transcript row whose exact text comes only from the
//! signed, authorized receipt store, including an accepted receipt whose
//! transcript projection is still pending.
use crate::{AgentError, AgentResult};
use codevalanche_agent_control::{
    canonical_json,
    steer::{
        run_key, validate_intent, validate_scope, ReceiptAuthority, ReceiptPersistence,
        ReceiptTransaction,
    },
};
// The agent gave the message back unread.
use codevalanche_claude_adapter::STEER_WITHDRAWN_FORMAT;
use serde_json::{json, Value};
use std::{path::Path, sync::Mutex};

/// `CODEVALANCHE_HARNESS_STEER_DELIVERED_FORMAT`.
pub const STEER_DELIVERED_FORMAT: &str = "codevalanche.harness_steer_delivered.v1";
const PAGE_SIZE: usize = 32;
const PAGE_BYTES: usize = 1_048_576;

/// The authenticated session's owner over the conversation.
pub struct SteerOwner {
    pub tenant_id: String,
    pub user_id: String,
    pub workspace_id: String,
    pub conversation_id: String,
}

/// The owning run's verified facts, as `readAcceptedHistory` collected them.
pub struct RunMeta {
    /// `{ harnessId, connectionId, driverId }`.
    pub destination: Value,
    /// Contents of the run's `external_agent.run` artifact evidence.
    pub native_steer_evidence: Vec<String>,
    pub native_session_key: Option<String>,
    pub redacted_session_id: Option<String>,
}

fn fail(code: &str) -> AgentError {
    AgentError::new(500, code, code)
}
fn hex64(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `createSteerReceiptStore(...).listAccepted(scope, after)` over the store at
/// `<root>/steer-receipts-v1`: one page of accepted receipts (each re-ACKed
/// under the run lock) and the next cursor. `scope` has no `intentId`.
pub fn read_page(
    root: &Path,
    receipts: &mut dyn ReceiptPersistence,
    scope: &Value,
    after: Option<&str>,
) -> AgentResult<(Vec<Value>, Option<String>)> {
    if after.is_some_and(|a| !hex64(a)) {
        return Err(fail("steer_cursor_invalid"));
    }
    let mut listed = scope.clone();
    listed["intentId"] = json!("list");
    validate_intent(&listed, "list", None)?;
    let run = run_key(scope);
    let store = root.join("steer-receipts-v1");
    let dir = store.join(&run);
    for folder in [&store, &dir] {
        if let Err(error) = std::fs::create_dir(folder) {
            if error.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(error.into());
            }
        }
        let meta = std::fs::symlink_metadata(folder)?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Err(fail("steer_store_directory_invalid"));
        }
    }
    let mut names: Vec<String> = std::fs::read_dir(&dir)?
        .filter_map(Result::ok)
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| {
            n.strip_suffix(".json").is_some_and(hex64)
                && after.is_none_or(|a| n.as_str() > format!("{a}.json").as_str())
        })
        .collect();
    names.sort();
    let mut accepted = vec![];
    let mut bytes = 0usize;
    let mut scanned: Option<String> = after.map(str::to_owned);
    for name in names.iter().take(PAGE_SIZE) {
        let intent = &name[..64];
        let budget_open = scanned.as_deref() == after;
        let used = bytes;
        let output = receipts.transaction(&run, intent, &mut |existing, _| {
            let Some(receipt) = existing else {
                return Ok(ReceiptTransaction {
                    commit: None,
                    output: Value::Null,
                });
            };
            let size = receipt["message"].as_str().unwrap_or("").len();
            if used + size > PAGE_BYTES && !budget_open {
                return Ok(ReceiptTransaction {
                    commit: None,
                    output: json!({"stop":true}),
                });
            }
            // List is an authority-bearing read too: re-ACK the signed record.
            let commit = (receipt["phase"] == "accepted").then(|| receipt.clone());
            Ok(ReceiptTransaction {
                commit,
                output: receipt,
            })
        })?;
        if output.is_null() {
            continue;
        }
        if output["stop"] == true {
            break;
        }
        scanned = output["key"].as_str().map(str::to_owned);
        bytes += output["message"].as_str().unwrap_or("").len();
        if output["phase"] == "accepted" {
            accepted.push(output);
        }
    }
    let next = scanned.filter(|s| {
        names
            .iter()
            .any(|n| n.as_str() > format!("{s}.json").as_str())
    });
    Ok((accepted, next))
}

/// `matchCodevalancheSteerHistorySession`: the native session key the run's
/// verified evidence binds to this accepted receipt, never acceptance itself.
pub fn match_session(contents: &[String], receipt: &Value) -> AgentResult<Option<String>> {
    let native = &receipt["native"];
    if receipt["phase"] != "accepted" || !native.is_object() {
        return Ok(None);
    }
    let source = if native["harnessId"] == "codex" {
        "codex_cli"
    } else {
        "claude_cli"
    };
    let mut found: Option<String> = None;
    for content in contents {
        let Ok(frame) = serde_json::from_str::<Value>(content) else {
            continue;
        };
        let provenance = &frame["provenance"];
        if frame["format"] != STEER_DELIVERED_FORMAT
            || frame.get("runId") != receipt["scope"].get("runId")
            || frame.get("messageId") != receipt["scope"].get("intentId")
            || !provenance.is_object()
        {
            continue;
        }
        if validate_scope(&provenance["scope"]).is_err()
            || canonical_json(&provenance["scope"]) != canonical_json(&receipt["scope"])
        {
            continue;
        }
        let key = provenance["nativeSessionKey"].as_str();
        if provenance.get("intentKey") != receipt.get("key")
            || provenance.get("bodySha256") != receipt.get("bodySha256")
            || frame["source"] != source
            || !key.is_some_and(hex64)
            || found.as_deref().is_some_and(|f| Some(f) != key)
        {
            return Err(fail("steer_handoff_native_binding_mismatch"));
        }
        found = key.map(str::to_owned);
    }
    Ok(found)
}

/// `readCodevalancheSteerHistoryReceiptPage`: one page of a run's accepted
/// receipts. `scope` is `Omit<SteerScope, "intentId">` including `runId`.
pub trait SteerReceipts {
    fn list_accepted(
        &self,
        scope: &Value,
        after: Option<&str>,
    ) -> AgentResult<(Vec<Value>, Option<String>)>;
}

/// The runtime's signed receipt authority (`NativeServices::receipts`) over
/// the journal root it was opened at: `listAccepted` under its run lock.
pub struct ReceiptPages<'a, P: ReceiptPersistence> {
    pub root: &'a Path,
    pub authority: &'a Mutex<ReceiptAuthority<P>>,
}
impl<P: ReceiptPersistence> SteerReceipts for ReceiptPages<'_, P> {
    fn list_accepted(
        &self,
        scope: &Value,
        after: Option<&str>,
    ) -> AgentResult<(Vec<Value>, Option<String>)> {
        let mut authority = self
            .authority
            .lock()
            .map_err(|_| fail("steer_store_poisoned"))?;
        read_page(self.root, &mut authority.persistence, scope, after)
    }
}

/// The accepted-steer history messages for the conversation's verified runs,
/// in `runs` order. Call only when `<root>/steer-receipts-v1` exists.
pub fn steer_messages(
    store: &dyn SteerReceipts,
    owner: &SteerOwner,
    runs: &[(String, RunMeta)],
) -> AgentResult<Vec<Value>> {
    let mut messages = vec![];
    for (run_id, meta) in runs {
        let scope = json!({"tenantId":owner.tenant_id,"userId":owner.user_id,"workspaceId":owner.workspace_id,
            "conversationId":owner.conversation_id,"runId":run_id});
        // A message given back at Stop was never said to the agent: it is in the queue.
        let withdrawn: Vec<String> = meta
            .native_steer_evidence
            .iter()
            .filter(|content| content.contains(STEER_WITHDRAWN_FORMAT))
            .filter_map(|content| serde_json::from_str::<Value>(content).ok())
            .filter(|record| record["format"] == STEER_WITHDRAWN_FORMAT && record["runId"] == run_id.as_str())
            .filter_map(|record| record["messageId"].as_str().map(str::to_owned))
            .collect();
        let mut cursor: Option<String> = None;
        let mut cursors = std::collections::HashSet::new();
        loop {
            let (page, next) = store.list_accepted(&scope, cursor.as_deref())?;
            for receipt in page {
                let s = &receipt["scope"];
                let native = &receipt["native"];
                if receipt["phase"] != "accepted"
                    || !native.is_object()
                    || s["tenantId"] != owner.tenant_id.as_str()
                    || s["userId"] != owner.user_id.as_str()
                    || s["runId"] != run_id.as_str()
                    || s["workspaceId"] != owner.workspace_id.as_str()
                    || s["conversationId"] != owner.conversation_id.as_str()
                    || native.get("harnessId") != meta.destination.get("harnessId")
                {
                    return Err(fail("steer_handoff_native_binding_mismatch"));
                }
                if s["intentId"].as_str().is_some_and(|id| withdrawn.iter().any(|w| w == id)) {
                    continue;
                }
                // The exact message's native proof survives a lost original tool
                // result. Legacy receipts use the owning run's verified session.
                let session = match_session(&meta.native_steer_evidence, &receipt)?
                    .or_else(|| meta.native_session_key.clone());
                messages.push(json!({
                    "id": format!("desktop-run-steer:{run_id}:{}", s["intentId"].as_str().unwrap_or("")),
                    "runId": run_id, "role": "user", "source": "steer",
                    "body": receipt["message"], "createdAt": native["acceptedAt"],
                    "destination": meta.destination, "nativeAccepted": true,
                    "nativeSessionKey": session, "nativeSessionId": meta.redacted_session_id,
                }));
            }
            cursor = next;
            match &cursor {
                None => break,
                Some(c) if !cursors.insert(c.clone()) => {
                    return Err(fail("steer_handoff_cursor_invalid"))
                }
                Some(_) => {}
            }
        }
    }
    Ok(messages)
}

#[cfg(test)]
#[path = "handoff_steer_tests.rs"]
mod tests;
