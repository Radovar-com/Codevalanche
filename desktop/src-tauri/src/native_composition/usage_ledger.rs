//! The local usage ledger's writer: one line for each answer, with the tokens
//! its agent counted itself (Settings > Usage & Stats reads them back through
//! the native host's `ai_usage`). It took the place of Node's writer, which
//! went away with Node's agent routes on 4 Nov 2026 and left the page empty.
//!
//! * Only counts an agent reported are written. An answer whose agent reports
//!   none is a line without counts (`unavailable`), never one that says 0.
//! * One launch of a run is one entry, whatever is told about it later (its
//!   end told twice, the tokens of a stopped turn that come after the Stop):
//!   the line's id comes from the run, and the reader keeps the latest line.
//! * Lines are written on a thread of their own, after the answer. Nothing
//!   leaves the computer.
use super::agents_owners_computer::iso;
use codevalanche_agent_runtime::actors::{ActorOutcome, ActorResult};
use codevalanche_agent_runtime::ports::ModelChoice;
use codevalanche_agent_runtime::runtime::{NativeToolRequest, RunScope};
use codevalanche_fs_journal::atomic;
use codevalanche_projects::ProjectsContext;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, OnceLock};

/// Names this writer in each line. The page counts from its first line on.
pub const RECORDER: &str = "codevalanche-native-usage/v1";
/// The ledger's closed list of providers, without the ones it cannot name
/// (an older version reads the same file and refuses a name it does not know).
const PROVIDERS: [&str; 15] = [
    "openai", "gemini", "anthropic", "grok", "zai", "zai-plan", "moonshot", "meta", "deepseek", "codex", "anthropic-cli",
    "creator-local", "lmstudio", "openai-compatible-local", "openai-compatible-cloud",
];
/// The lines remembered so that the same news is not written again.
const REMEMBERED: usize = 256;

/// The ledger of one profile; its thread starts with the first answer.
pub struct UsageLedger {
    root: PathBuf,
    writer: OnceLock<Option<mpsc::Sender<Entry>>>,
}
impl UsageLedger {
    /// The ledger in the folder the Usage page reads (`native_live_state`).
    pub fn from_values(values: &BTreeMap<String, String>) -> Option<Self> {
        crate::native_live_state::usage_ledger_root(values).map(|root| Self { root, writer: OnceLock::new() })
    }
}

struct Entry {
    event: Value,
    projects: ProjectsContext,
}

/// Files what `result` says about the tokens of this launch of the run.
pub fn record(ledger: Option<&UsageLedger>, projects: &ProjectsContext, scope: &RunScope, request: &NativeToolRequest, choice: &ModelChoice, result: &ActorResult) {
    let Some(ledger) = ledger else { return };
    let Some(event) = event(scope, request, choice, result, super::agents_owners_computer::now_ms()) else { return };
    if let Some(writer) = ledger.writer.get_or_init(|| writer(Ledger::new(ledger.root.clone()))) {
        let _ = writer.send(Entry { event, projects: projects.clone() });
    }
}

fn writer(mut ledger: Ledger) -> Option<mpsc::Sender<Entry>> {
    let (sender, receiver) = mpsc::channel::<Entry>();
    std::thread::Builder::new()
        .name("usage-ledger".into())
        .spawn(move || {
            for Entry { mut event, projects } in receiver {
                let name = event["context"]["workspaceId"]
                    .as_str()
                    .and_then(|id| projects.manifest(id).ok())
                    .and_then(|manifest| manifest["name"].as_str().map(str::trim).filter(|name| !name.is_empty()).map(str::to_owned));
                if let Some(name) = name {
                    event["context"]["projectNameSnapshot"] = json!(name);
                }
                if let Err(error) = ledger.write(event) {
                    crate::logging::warn("usage-ledger", Some(json!({ "error": error.to_string() })));
                }
            }
        })
        .ok()?;
    Some(sender)
}

/// The ledger line of one launch of a run; `None` when there is nothing to
/// count (no answer began, or only the session was named so far).
fn event(scope: &RunScope, request: &NativeToolRequest, choice: &ModelChoice, result: &ActorResult, at_ms: i64) -> Option<Value> {
    // Claude Code counts the helpers it started apart from the conversation.
    let counted = result.usage.as_ref().and_then(|usage| codevalanche_missions::usage::normalize(usage.get("withHelpers").unwrap_or(usage)));
    let status = match (&result.outcome, &counted) {
        (ActorOutcome::Observed | ActorOutcome::Failed(_), None) => return None,
        (_, None) => "unavailable",
        (ActorOutcome::Completed, _) => "complete",
        // `Observed` with tokens is a stopped turn's count, told after its Stop.
        (ActorOutcome::Stopped | ActorOutcome::Observed, _) => "partial_aborted",
        (ActorOutcome::Failed(_), _) => "failed",
    };
    let (input, output, cache_read, cache_write, total) = counted.unwrap_or((None, None, None, None, 0));
    let reasoning = result.usage.as_ref().filter(|_| counted.is_some())
        .and_then(|usage| ["reasoningOutputTokens", "reasoning_output_tokens"].iter().find_map(|key| usage[*key].as_f64()))
        .map(|count| count as u64);
    let driver = choice.driver_id.as_str();
    let model = request.input["selectedModelId"].as_str().map(str::trim).filter(|model| !model.is_empty())
        .or(Some(choice.model_id.trim()).filter(|model| !model.is_empty()))
        .unwrap_or("unknown");
    let id = launch_id(request);
    Some(json!({
        "schemaVersion": 2,
        "id": id,
        "idempotencyKey": id,
        "eventType": "usage",
        "createdAt": iso(at_ms),
        "tenantId": scope.tenant_id,
        "userId": scope.actor_id,
        "surface": "codevalanche_external_agent",
        "provider": if PROVIDERS.contains(&driver) { driver } else { "unknown" },
        "modelId": model,
        "providerRequestId": null,
        "usageStatus": status,
        "usageSource": if counted.is_some() { "worker_reported" } else { "unavailable" },
        "billableStatus": "unknown",
        "tokenCompleteness": match (counted.is_some(), input.is_some() && output.is_some()) {
            (false, _) => "none",
            (true, true) => "complete",
            (true, false) => "total_only",
        },
        "inputTokens": input.unwrap_or(0),
        "outputTokens": output.unwrap_or(0),
        "totalTokens": total,
        "cachedInputTokens": cache_read,
        "cacheCreationInputTokens": cache_write,
        "reasoningOutputTokens": reasoning,
        "imageUnits": 0,
        "documentPages": 0,
        "context": {
            "workspaceId": scope.workspace_id,
            "conversationId": scope.conversation_id,
            "runId": request.run_id,
            "turnId": request.run_id,
            "invocationIndex": 0,
        },
        "metadata": {
            "recorderVersion": RECORDER,
            // The agent, also when the ledger has no provider name for it.
            "requestIdAnchor": format!("worker:{driver}:{}", request.run_id),
            "identitySource": "session_context",
        },
    }))
}

/// One launch of a run's agent. The same run is launched again after its
/// question is answered or its limit resets, and that launch has its own tokens.
fn launch_id(request: &NativeToolRequest) -> String {
    let again = json!([request.user_question_resume, request.quota_replay.as_ref().map(|replay| &replay.checkpoint)]);
    let digest = Sha256::digest(format!("{}\0{}\0{again}", request.run_id, request.tool_call_id).as_bytes());
    format!("aiu_native_{}", digest.iter().take(16).map(|byte| format!("{byte:02x}")).collect::<String>())
}

struct Ledger {
    root: PathBuf,
    /// What each recent launch was last written as.
    written: HashMap<String, Value>,
}
impl Ledger {
    fn new(root: PathBuf) -> Self {
        Self { root, written: HashMap::new() }
    }
    fn write(&mut self, mut event: Value) -> std::io::Result<()> {
        let invalid = |what| std::io::Error::new(std::io::ErrorKind::InvalidInput, what);
        let id = event["id"].as_str().unwrap_or_default().to_owned();
        if let Some(before) = self.written.get(&id) {
            event["createdAt"] = before["createdAt"].clone();
            // The run's end told again, or without what was already counted.
            if event == *before || (event["usageStatus"] == "unavailable" && before["usageStatus"] != "unavailable") {
                return Ok(());
            }
        }
        let tenant = event["tenantId"].as_str().filter(|tenant| is_segment(tenant)).ok_or_else(|| invalid("tenant"))?;
        let month = event["createdAt"].as_str().and_then(|at| at.get(..7)).ok_or_else(|| invalid("time"))?;
        let folder = self.root.join("tenants").join(tenant);
        std::fs::create_dir_all(&folder)?;
        append(&folder.join(format!("ai-usage-{month}.jsonl")), &event.to_string())?;
        if self.written.len() >= REMEMBERED {
            self.written.clear();
        }
        self.written.insert(id, event);
        Ok(())
    }
}

/// The reader's own rule for a tenant's folder name (`ai_usage::tenant_path`).
fn is_segment(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.chars().any(|c| "/\\:*?\"<>|".contains(c))
}

/// Adds one whole line. A line cut short by a crash is ended or taken out
/// first: in the middle of the file it would stop every later read.
fn append(path: &Path, line: &str) -> std::io::Result<()> {
    let mut lead = "";
    if let Ok(mut file) = std::fs::File::open(path) {
        let length = file.metadata()?.len();
        let mut last = [0];
        if length > 0 {
            file.seek(SeekFrom::Start(length - 1))?;
            file.read_exact(&mut last)?;
        }
        if length > 0 && last != *b"\n" {
            let mut bytes = Vec::new();
            file.seek(SeekFrom::Start(0))?;
            file.read_to_end(&mut bytes)?;
            let start = bytes.iter().rposition(|byte| *byte == b'\n').map_or(0, |at| at + 1);
            if serde_json::from_slice::<Value>(&bytes[start..]).is_ok() {
                lead = "\n";
            } else {
                drop(file);
                atomic::open_with_options(path, |options| {
                    options.write(true);
                })?
                .set_len(start as u64)?;
            }
        }
    }
    let mut file = atomic::open_append(path)?;
    file.write_all(format!("{lead}{line}\n").as_bytes())?;
    file.sync_data()
}

#[cfg(test)]
#[path = "usage_ledger_tests.rs"]
pub(crate) mod tests;
