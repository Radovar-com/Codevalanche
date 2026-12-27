//! The "Calculatoare" authority (several PCs, part 4, 18 Dec 2026): a thin
//! adapter between the fourteen `remotePcs.*` commands and the client crate
//! `codevalanche-remote-pc`. It owns no protocol: pairing, signing, the pinned
//! socket, liveness and the secret store are the crate's.
//!
//! What it adds:
//! * the `remotePcs` switch, read on every call (off: `list` answers
//!   `enabled: false` with no rows, everything else `feature_disabled`);
//! * a small runtime for the crate's async calls (the shim runs this on a
//!   blocking worker, never on the UI thread);
//! * the refresh pace of `list`: a PC is asked again only when its turn comes
//!   (4 s while connected or waiting, then 5 s doubling to 60 s while it does
//!   not answer), so a list shown in two places costs one read per PC;
//! * the shapes the renderer may see: rows without secrets, ids or codes, and
//!   remote conversations reduced to titles and message text (memory only);
//! * part 5: one command id per user action, minted here; where a message
//!   goes (the other PC's folder, workspace and model for that conversation,
//!   from the catalog it read last), so no path crosses the renderer; the
//!   followed runs (`RunFollow`) and the open approval's scope, so an answer
//!   names only the approval.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use codevalanche_remote_pc::key::KeyRefusal;
use codevalanche_remote_pc::store::{OsCryptVault, PcStoreFailure};
use codevalanche_remote_pc::{
    new_command_id, PcApprovalVerdict, CommandKind, PcConnectFailure, Need, PcPresence, PcView, PcReadFailure, PlacementCause, RemotePcs, RunEnd, RunFollow,
    NewPcRun, PlacementTarget as PlaceTarget, PcWriteFailure, WriteReply,
};
mod connect_view;
mod receipts;
use serde_json::{json, Map, Value};

use crate::commands::remote_pcs::{
    CANNOT_RUN_ERROR, COMMAND_ERRORS, RUN_UNKNOWN,
    ANSWER_ID_MAX, APPROVAL_COMMAND_MAX, CARD_TITLE_MAX, DESCRIPTION_MAX, HEADER_MAX, LABEL_MAX, MAX_CONVERSATIONS, MAX_MESSAGES,
    OPTIONS_MAX, PROMPT_MAX, QUESTIONS_MAX, UNWORDED,
};

/// The pace a PC is asked at while it answers (Connected lasts 15 s).
const ANSWERING_PACE: Duration = Duration::from_secs(4);
const SILENT_PACE_FIRST: Duration = Duration::from_secs(5);
const SILENT_PACE_MAX: Duration = Duration::from_secs(60);
/// A display name longer than this is cut (the rename rule's own bound).
const NAME_MAX_CHARS: usize = 64;
const LABEL_MAX_CHARS: usize = 120;
/// How long one `followRun` waits on the other PC for something new.
const FOLLOW_WAIT: Duration = Duration::from_secs(8);

/// Where a message in one of the other PC's conversations goes.
#[derive(Clone, Debug, PartialEq)]
struct PlacementTarget {
    workspace_root: String,
    workspace_id: String,
    model_id: String,
    reasoning_effort: Option<String>,
}

/// Whether the switch is on; the shell reads `feature_flags`, tests decide.
pub type SwitchReader = Arc<dyn Fn() -> bool + Send + Sync>;

/// Capture only the profile. No host configuration, session or bridge
/// listener is passed to the client: this PC as a client of other PCs works
/// whatever this PC's own listener does.
pub(super) fn register(authorities: &crate::host_bridge::HostAuthorities, profile: PathBuf) {
    let client = OnceLock::new();
    authorities.register(
        crate::host_bridge::HostGroup::RemotePcs,
        Arc::new(move |path, request| {
            let client = client.get_or_init(|| RemotePcsAuthority::for_shell(profile.clone()));
            client.invoke(path, request)
        }),
    );
}

pub struct RemotePcsAuthority {
    user_data_path: PathBuf,
    own_name: fn() -> String,
    enabled: SwitchReader,
    pcs: OnceLock<Arc<RemotePcs>>,
    runtime: OnceLock<tokio::runtime::Runtime>,
    pace: Mutex<HashMap<String, (Instant, Duration)>>,
    /// Per PC: conversation id → where a message goes (from the last catalog).
    targets: Mutex<HashMap<String, HashMap<String, PlacementTarget>>>,
    /// `pc/run` → the run followed so far.
    follows: Mutex<HashMap<String, RunFollow>>,
    /// This PC's own HostLoadSnapshot for "Automatic".
    this_pc_load: ThisPcLoad,
}

/// This PC's own load could not be read (no fresh snapshot in time).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LoadUnreadable;

/// This PC's own load (a HostLoadSnapshot) at Send time, for "Automatic".
pub trait ThisPcLoadSource: Send + Sync {
    fn read(&self) -> Result<Value, LoadUnreadable>;
}

/// The shell's one host-load sampler, read under a short placement lease
/// only while a run is being placed (`crate::host_load::placement_snapshot`).
pub struct ShellHostLoad;

impl ThisPcLoadSource for ShellHostLoad {
    fn read(&self) -> Result<Value, LoadUnreadable> {
        crate::host_load::placement_snapshot()
            .and_then(|snapshot| serde_json::to_value(snapshot).ok())
            .ok_or(LoadUnreadable)
    }
}

pub type ThisPcLoad = Arc<dyn ThisPcLoadSource>;

/// "Automatic" when this PC's own load could not be read: nothing can be
/// compared, so the run stays here and says so (or that there is no other
/// PC to compare with).
fn kept_here_reason(another_connected: bool) -> &'static str {
    if another_connected { "keptHere" } else { "noOtherPc" }
}

fn reason_word(reason: PlacementCause) -> &'static str {
    match reason {
        PlacementCause::LeastBusy => "leastBusy",
        PlacementCause::ThisPcLeastBusy => "thisPcLeastBusy",
        PlacementCause::ThisPcWithinTie => "thisPcWithinTie",
        PlacementCause::OthersBusyOrOffline => "othersBusyOrOffline",
        PlacementCause::NoOtherPc => "noOtherPc",
    }
}

fn cannot_run(name: &str, why: &str) -> Value {
    json!({ "ok": false, "error": CANNOT_RUN_ERROR, "name": name, "why": why })
}

/// The other PC's workspace for the same project (`repoKey`), as `(rootDir, id)`.
fn same_project(options: &Value, repo_key: &str) -> Option<(String, Option<String>)> {
    options.get("workspaces")?.as_array()?.iter().find_map(|workspace| {
        if workspace.get("repoKey").and_then(Value::as_str) != Some(repo_key) {
            return None;
        }
        let root = workspace.get("rootDir").and_then(Value::as_str).filter(|root| !root.trim().is_empty())?;
        Some((root.to_owned(), workspace.get("id").and_then(Value::as_str).map(str::to_owned)))
    })
}

fn has_model(models: &Value, model_id: &str) -> bool {
    let list = models.get("models").and_then(Value::as_array).or_else(|| models.as_array());
    list.is_some_and(|models| models.iter().any(|model| model.get("id").and_then(Value::as_str) == Some(model_id)))
}

/// The conversation a new run started in: from the runs list when it names
/// it, else the newest one in that workspace whose user message is the prompt.
pub fn started_conversation(catalog_conversations: &Value, runs: &Value, run_id: &str, workspace_id: Option<&str>, prompt: &str) -> Option<String> {
    let named = runs
        .get("runs")
        .and_then(Value::as_array)
        .and_then(|runs| runs.iter().find(|run| run.get("runId").and_then(Value::as_str) == Some(run_id)))
        .and_then(|run| run.get("conversationId").and_then(Value::as_str))
        .map(str::to_owned);
    if named.is_some() {
        return named;
    }
    let rows = catalog_conversations.get("conversations")?.as_array()?;
    rows.iter()
        .filter(|row| workspace_id.is_none_or(|id| row.get("workspaceId").and_then(Value::as_str) == Some(id)))
        .filter(|row| {
            row.get("messages").and_then(Value::as_array).is_some_and(|messages| {
                messages.iter().any(|message| {
                    message.get("role").and_then(Value::as_str) == Some("user") && message.get("body").and_then(Value::as_str).map(str::trim) == Some(prompt.trim())
                })
            })
        })
        .max_by(|a, b| {
            let at = |row: &Value| row.get("updatedAt").and_then(Value::as_str).unwrap_or_default().to_owned();
            at(a).cmp(&at(b))
        })
        .and_then(|row| row.get("id").and_then(Value::as_str))
        .map(str::to_owned)
}

fn follow_key(pc: &str, run: &str) -> String {
    format!("{pc}/{run}")
}

/// Conversation id → where a message goes, from `/companion/options`.
fn targets_of(options: &Value) -> HashMap<String, PlacementTarget> {
    let text = |value: Option<&Value>| value.and_then(Value::as_str).map(str::to_owned).filter(|text| !text.is_empty());
    let roots: HashMap<String, String> = options
        .get("workspaces")
        .and_then(Value::as_array)
        .map(|rows| rows.iter().filter_map(|row| Some((text(row.get("id"))?, text(row.get("rootDir"))?))).collect())
        .unwrap_or_default();
    options
        .get("conversations")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|row| {
                    let id = text(row.get("id"))?;
                    let workspace_id = text(row.get("workspaceId"))?;
                    let workspace_root = roots.get(&workspace_id)?.clone();
                    let model_id = text(row.get("modelId"))?;
                    Some((id, PlacementTarget { workspace_root, workspace_id, model_id, reasoning_effort: text(row.get("reasoningEffort")) }))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The open approval as the card shows it: what it is about, never a folder.
pub fn reduce_approval(payload: &Value) -> Option<Value> {
    let approval_id = payload.get("approvalId").and_then(Value::as_str).filter(|id| codevalanche_phone_bridge::policy::contracts::approval_id(id))?;
    let native = payload.get("nativeRequest");
    let mut approval = json!({ "approvalId": approval_id, "allowAlways": native.and_then(|native| native.get("allowAlways")).is_some_and(Value::is_object) });
    if let Some(title) = native.and_then(|native| native.get("title")).and_then(Value::as_str).map(|title| cut(title, CARD_TITLE_MAX)).filter(|title| !title.is_empty()) {
        approval["title"] = Value::String(title);
    }
    if let Some(command) = native.and_then(|native| native.get("commandPreview")).and_then(Value::as_str).map(|command| cut(command, APPROVAL_COMMAND_MAX)).filter(|command| !command.is_empty()) {
        approval["command"] = Value::String(command);
    }
    Some(approval)
}

/// The open question as the card shows it.
pub fn reduce_question(payload: &Value) -> Option<Value> {
    let request_id = payload.get("requestId").and_then(Value::as_str).filter(|id| codevalanche_phone_bridge::policy::contracts::approval_id(id))?;
    let text = |value: Option<&Value>, max: usize| value.and_then(Value::as_str).map(|text| cut(text, max));
    let questions: Vec<Value> = payload
        .get("questions")
        .and_then(Value::as_array)?
        .iter()
        .filter_map(|item| {
            let id = text(item.get("id"), ANSWER_ID_MAX).filter(|id| !id.is_empty())?;
            let prompt = text(item.get("prompt"), PROMPT_MAX)?;
            let options: Vec<Value> = item
                .get("options")
                .and_then(Value::as_array)
                .map(|options| {
                    options
                        .iter()
                        .filter_map(|option| {
                            let mut row = json!({ "id": text(option.get("id"), ANSWER_ID_MAX).filter(|id| !id.is_empty())?, "label": text(option.get("label"), LABEL_MAX)? });
                            if let Some(description) = text(option.get("description"), DESCRIPTION_MAX).filter(|text| !text.is_empty()) {
                                row["description"] = Value::String(description);
                            }
                            Some(row)
                        })
                        .take(OPTIONS_MAX)
                        .collect()
                })
                .unwrap_or_default();
            let mut question = json!({
                "id": id,
                "prompt": prompt,
                "multiSelect": item.get("multiSelect").and_then(Value::as_bool).unwrap_or(false),
                "allowOther": item.get("allowOther").and_then(Value::as_bool).unwrap_or(false),
                "options": options,
            });
            if let Some(header) = text(item.get("header"), HEADER_MAX).filter(|text| !text.is_empty()) {
                question["header"] = Value::String(header);
            }
            // Asked without words: the card here words it in this person's language.
            if item.get("promptCode").and_then(Value::as_str) == Some(UNWORDED) {
                question["promptCode"] = json!(UNWORDED);
            }
            Some(question)
        })
        .take(QUESTIONS_MAX)
        .collect();
    (!questions.is_empty()).then(|| json!({ "requestId": request_id, "questions": questions }))
}

/// What `followRun` answers for a followed run.
pub fn follow_view(follow: &RunFollow) -> Value {
    let ended = follow.ended.map(|end| match end {
        RunEnd::Finished => receipts::PcEnd::Finished,
        RunEnd::Failed => receipts::PcEnd::Failed,
        RunEnd::Cancelled => receipts::PcEnd::Cancelled,
    });
    let answer = follow.answer.chars().take(crate::commands::remote_pcs::ANSWER_MAX_CHARS).collect();
    json!(receipts::PcFollow {
        ok: true,
        run_id: follow.run_id.clone(),
        answer,
        approval: follow.approval.as_ref().and_then(reduce_approval),
        question: follow.question.as_ref().and_then(reduce_question),
        ended,
    })
}

/// A write's answer for the renderer: the command id, and the run a Send started.
fn write_result(command_id: &str, result: Option<Result<WriteReply, PcWriteFailure>>) -> Value {
    match result {
        Some(Ok(reply)) if reply.ok() => {
            let run_id = reply.run_id()
                .filter(|run| codevalanche_phone_bridge::policy::contracts::run_id(run))
                .map(|run| run.to_owned());
            json!(receipts::PcSent {
                ok: true, command_id: command_id.to_owned(), replayed: reply.replayed, run_id,
            })
        }
        Some(Ok(_)) => json!(receipts::PcUnsent {
            ok: false, error: receipts::PcWriteFault::PcCommandRefused, command_id: command_id.to_owned(),
        }),
        Some(Err(PcWriteFailure::Unsent)) => json!(receipts::PcUnsent {
            ok: false, error: receipts::PcWriteFault::PcCommandUnsent, command_id: command_id.to_owned(),
        }),
        Some(Err(PcWriteFailure::UnknownPc)) => refusal("pc_unknown"),
        Some(Err(PcWriteFailure::NotConnected)) => refusal("pc_not_connected"),
        Some(Err(PcWriteFailure::Invalid)) => refusal("pc_command_invalid"),
        Some(Err(PcWriteFailure::Store(_))) | None => refusal("pc_store_failed"),
    }
}

fn kind_word(kind: CommandKind) -> &'static str {
    match kind {
        CommandKind::Send => "send",
        CommandKind::Stop => "stop",
        CommandKind::Approval => "approval",
        CommandKind::Question => "question",
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn refusal(error: &str) -> Value {
    json!({ "ok": false, "error": error })
}

fn cut(text: &str, max: usize) -> String {
    text.trim().chars().take(max).collect()
}

/// The load chip's numbers from a HostLoadSnapshot v1; `None` for anything else.
pub fn load_summary(snapshot: &Value, received_at: u64) -> Option<Value> {
    let overall = snapshot.pointer("/pressure/overall")?.as_str().filter(|level| matches!(*level, "none" | "elevated" | "severe"))?;
    let cpu = snapshot.pointer("/cpu/usedPercent")?.as_f64().filter(|value| value.is_finite())?.clamp(0.0, 100.0);
    let available = snapshot.pointer("/memory/availableBytes")?.as_f64().filter(|value| value.is_finite() && *value >= 0.0)?;
    let total = snapshot.pointer("/memory/totalBytes")?.as_f64().filter(|value| value.is_finite() && *value >= 0.0)?;
    let mut load = json!({
        "overall": overall,
        "cpuPercent": (cpu * 10.0).round() / 10.0,
        "memoryAvailableBytes": available.round(),
        "memoryTotalBytes": total.round(),
        "receivedAt": received_at,
    });
    if let Some(label) = snapshot.pointer("/heaviest/0/label").and_then(Value::as_str).map(|label| cut(label, LABEL_MAX_CHARS)).filter(|label| !label.is_empty()) {
        load["heaviest"] = Value::String(label);
    }
    Some(load)
}

/// One row as the renderer may see it.
pub fn row(view: &PcView, load: Option<Value>) -> Value {
    json!(display_row(view, load))
}

fn display_row(view: &PcView, load: Option<Value>) -> receipts::PairedPcDisplay {
    use receipts::PairedPcReach;
    let state = match &view.state {
        PcPresence::WaitingForApproval { match_number } => PairedPcReach::WaitingForApproval {
            match_number: (match_number.len() == 4 && match_number.bytes().all(|byte| byte.is_ascii_digit()))
                .then(|| match_number.clone()),
        },
        PcPresence::Connected { route } => PairedPcReach::Connected {
            route: match route {
                codevalanche_remote_pc::PcRoute::Home => "home",
                codevalanche_remote_pc::PcRoute::Internet => "internet",
            },
        },
        PcPresence::Reconnecting { lost_at } => PairedPcReach::Reconnecting { lost_at: *lost_at },
        PcPresence::Offline { last_seen_at } => PairedPcReach::Offline { last_seen_at: *last_seen_at },
        PcPresence::Revoked => PairedPcReach::Removed,
        PcPresence::NotApproved => PairedPcReach::NotApproved,
        PcPresence::UpdateHost => PairedPcReach::UpdateHost,
        PcPresence::ClockSkew => PairedPcReach::ClockSkew,
        PcPresence::TurnedOffOnHost => PairedPcReach::TurnedOffOnHost,
    };
    let show_load = matches!(&state, PairedPcReach::Connected { .. } | PairedPcReach::Reconnecting { .. } | PairedPcReach::Offline { .. });
    receipts::PairedPcDisplay {
        id: view.id.clone(), name: cut(&view.name, NAME_MAX_CHARS),
        state, load: load.filter(|_| show_load),
    }
}

pub fn connect_error(error: PcConnectFailure) -> &'static str {
    match error {
        PcConnectFailure::Key(KeyRefusal::Expired) => "pc_key_expired",
        PcConnectFailure::Key(KeyRefusal::VersionUnsupported) => "pc_key_version",
        PcConnectFailure::Key(_) => "pc_key_invalid",
        PcConnectFailure::Unreachable => "pc_unreachable",
        PcConnectFailure::WrongPc => "pc_wrong_identity",
        PcConnectFailure::KeyRefused => "pc_key_refused",
        PcConnectFailure::UpdateHost => "pc_update_host",
        PcConnectFailure::TurnedOffOnHost => "pc_turned_off_on_host",
        PcConnectFailure::HostRefused => "pc_host_refused",
        PcConnectFailure::Store(_) => "pc_store_failed",
    }
}

fn read_error(error: PcReadFailure) -> &'static str {
    match error {
        PcReadFailure::UnknownPc => "pc_unknown",
        PcReadFailure::NotConnected => "pc_not_connected",
        PcReadFailure::HostError => "pc_read_failed",
        PcReadFailure::Store(_) => "pc_store_failed",
    }
}

fn store_result(result: Result<(), PcStoreFailure>) -> Value {
    match result {
        Ok(()) => json!(receipts::PcChanged { ok: true }),
        Err(_) => refusal("pc_store_failed"),
    }
}

/// The other PC's `/companion/options`, reduced to what a read-only view
/// shows: workspace names, conversation titles, user and assistant text.
/// Folders, models, permission modes and everything else stay behind.
fn conversation_rows(options: &Value) -> (Vec<receipts::PcWorkspace>, Vec<receipts::PcConversation>) {
    let text = |value: Option<&Value>| value.and_then(Value::as_str).map(str::to_owned);
    let workspaces = options
        .get("workspaces")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|workspace| {
                    let id = text(workspace.get("id"))?;
                    let named = text(workspace.get("name")).filter(|name| !name.trim().is_empty());
                    // A project without a name is called by its folder's last part.
                    let folder = text(workspace.get("rootDir")).and_then(|root| {
                        root.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().map(str::to_owned)
                    });
                    Some(receipts::PcWorkspace { id: cut(&id, 256), name: cut(&named.or(folder).unwrap_or_default(), 256) })
                })
                .take(MAX_CONVERSATIONS)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let conversations = options
        .get("conversations")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|conversation| {
                    let id = text(conversation.get("id")).filter(|id| id.chars().count() <= 256)?;
                    let workspace_id = text(conversation.get("workspaceId")).filter(|id| id.chars().count() <= 256)?;
                    let title = cut(&text(conversation.get("title")).unwrap_or_default(), 1_024);
                    let messages = conversation
                        .get("messages")
                        .and_then(Value::as_array)
                        .map(|messages| {
                            messages
                                .iter()
                                .filter_map(|message| {
                                    let role = match message.get("role")?.as_str()? {
                                        "user" => receipts::PcRole::User,
                                        "assistant" => receipts::PcRole::Assistant,
                                        _ => return None,
                                    };
                                    let id = text(message.get("id")).filter(|id| id.chars().count() <= 256)?;
                                    let body = text(message.get("body"))?;
                                    Some(receipts::PcMessage { id, role, body })
                                })
                                .take(MAX_MESSAGES)
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default();
                    let updated_at = text(conversation.get("updatedAt")).filter(|at| at.chars().count() <= 64);
                    Some(receipts::PcConversation { id, workspace_id, title, messages, updated_at })
                })
                .take(MAX_CONVERSATIONS)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    (workspaces, conversations)
}

#[cfg(test)]
fn reduce_conversations(options: &Value) -> (Vec<Value>, Vec<Value>) {
    let (workspaces, conversations) = conversation_rows(options);
    (workspaces.iter().map(|row| json!(row)).collect(), conversations.iter().map(|row| json!(row)).collect())
}

impl RemotePcsAuthority {
    pub fn new(user_data_path: PathBuf, own_name: fn() -> String, enabled: SwitchReader) -> Self {
        Self {
            user_data_path,
            own_name,
            enabled,
            pcs: OnceLock::new(),
            runtime: OnceLock::new(),
            pace: Mutex::new(HashMap::new()),
            targets: Mutex::new(HashMap::new()),
            follows: Mutex::new(HashMap::new()),
            this_pc_load: Arc::new(ShellHostLoad),
        }
    }

    /// The shell's authority: the real switch and this computer's name.
    fn for_shell(user_data_path: PathBuf) -> Self {
        let own_name = || codevalanche_phone_bridge::pairing::computer_host_name().unwrap_or_else(|| "Codevalanche".to_owned());
        let flag_root = user_data_path.clone();
        Self::new(user_data_path, own_name, Arc::new(move || crate::feature_flags::is_remote_pcs_enabled(&flag_root)))
    }

    /// Plug in this PC's load sampler for "Automatic".
    pub fn with_this_pc_load(mut self, load: ThisPcLoad) -> Self {
        self.this_pc_load = load;
        self
    }

    fn pcs(&self) -> Arc<RemotePcs> {
        self.pcs
            .get_or_init(|| {
                let vault = Box::new(OsCryptVault::new(&self.user_data_path));
                Arc::new(RemotePcs::open(&self.user_data_path, vault, &(self.own_name)()))
            })
            .clone()
    }

    fn block_on<F: std::future::Future>(&self, future: F) -> Option<F::Output> {
        if self.runtime.get().is_none() {
            let built = tokio::runtime::Builder::new_multi_thread().worker_threads(2).thread_name("remote-pcs").enable_all().build().ok()?;
            let _ = self.runtime.set(built);
        }
        Some(self.runtime.get()?.block_on(future))
    }

    fn load_of(&self, pcs: &RemotePcs, id: &str) -> Option<Value> {
        pcs.last_load(id).and_then(|(snapshot, received_at)| load_summary(&snapshot, received_at))
    }

    fn due(&self, id: &str, now: Instant) -> bool {
        lock(&self.pace).get(id).is_none_or(|(next, _)| *next <= now)
    }

    fn paced(&self, id: &str, answering: bool, now: Instant) {
        let mut pace = lock(&self.pace);
        let step = if answering {
            ANSWERING_PACE
        } else {
            pace.get(id).map(|(_, step)| (*step * 2).clamp(SILENT_PACE_FIRST, SILENT_PACE_MAX)).unwrap_or(SILENT_PACE_FIRST)
        };
        pace.insert(id.to_owned(), (now + step, if answering { Duration::ZERO } else { step }));
    }

    /// Ask every PC whose turn it is, all at once; then answer from memory.
    fn list(&self) -> Value {
        let pcs = self.pcs();
        // Pending removals are never live rows. Keep polling them after restart.
        let now = Instant::now();
        let removals = pcs.pending_removals().unwrap_or_default().into_iter()
            .filter(|id| self.due(id, now)).collect::<Vec<_>>();
        // An unreadable list is an error, never "no computers".
        let Ok(views) = pcs.try_list() else { return refusal("host_authority_unavailable") };
        let due: Vec<PcView> = views
            .into_iter()
            .filter(|view| !matches!(view.state, PcPresence::Revoked | PcPresence::NotApproved | PcPresence::UpdateHost))
            .filter(|view| self.due(&view.id, now))
            .collect();
        if !due.is_empty() || !removals.is_empty() {
            let reader = pcs.clone();
            let answered = self.block_on(async move {
                let mut tasks = tokio::task::JoinSet::new();
                for id in removals {
                    let pcs = reader.clone();
                    tasks.spawn(async move {
                        let done = pcs.retry_removal(&id).await.unwrap_or(false);
                        (id, done)
                    });
                }
                for view in due {
                    let pcs = reader.clone();
                    tasks.spawn(async move {
                        if matches!(view.state, PcPresence::WaitingForApproval { .. }) {
                            let _ = pcs.check(&view.id).await;
                        } else {
                            let _ = pcs.read_load(&view.id).await;
                        }
                        let answering = matches!(pcs.get(&view.id).map(|view| view.state), Some(PcPresence::Connected { .. } | PcPresence::WaitingForApproval { .. }));
                        (view.id, answering)
                    });
                }
                let mut answered = Vec::new();
                while let Some(Ok(outcome)) = tasks.join_next().await {
                    answered.push(outcome);
                }
                answered
            });
            for (id, answering) in answered.unwrap_or_default() {
                self.paced(&id, answering, Instant::now());
            }
        }
        let Ok(views) = pcs.try_list() else { return refusal("host_authority_unavailable") };
        let rows = views.iter().map(|view| display_row(view, self.load_of(&pcs, &view.id))).collect();
        json!(receipts::PcList { ok: true, enabled: true, pcs: rows })
    }

    pub fn invoke(&self, path: &str, request: &Value) -> Value {
        let enabled = (self.enabled)();
        if !enabled {
            return if path == "remotePcs.list" { json!(receipts::PcList { ok: true, enabled: false, pcs: Vec::new() }) } else { refusal("feature_disabled") };
        }
        let pc_id = request.get("pcId").and_then(Value::as_str).unwrap_or_default().to_owned();
        match path {
            "remotePcs.list" => self.list(),
            "remotePcs.connect" => {
                let key = request.get("key").and_then(Value::as_str).unwrap_or_default().to_owned();
                let pcs = self.pcs();
                match self.block_on(async move { pcs.connect_with_key(&key).await }) {
                    Some(Ok(view)) => {
                        self.paced(&view.id, true, Instant::now());
                        json!(connect_view::PcConnected { ok: true, pc: display_row(&view, None) })
                    }
                    Some(Err(error)) => refusal(connect_error(error)),
                    None => refusal("pc_store_failed"),
                }
            }
            "remotePcs.check" => {
                let pcs = self.pcs();
                let id = pc_id.clone();
                let view = self.block_on(async move { pcs.check(&id).await }).flatten();
                if let Some(view) = &view {
                    let answering = matches!(view.state, PcPresence::Connected { .. } | PcPresence::WaitingForApproval { .. });
                    self.paced(&view.id, answering, Instant::now());
                }
                let pcs = self.pcs();
                json!(receipts::PcChecked {
                    ok: true, pc: view.map(|view| display_row(&view, self.load_of(&pcs, &pc_id))),
                })
            }
            "remotePcs.rename" => {
                let name = request.get("name").and_then(Value::as_str).unwrap_or_default();
                let pcs = self.pcs();
                if pcs.get(&pc_id).is_none() {
                    return refusal("pc_unknown");
                }
                store_result(pcs.rename(&pc_id, name))
            }
            "remotePcs.forget" => {
                lock(&self.pace).remove(&pc_id);
                lock(&self.targets).remove(&pc_id);
                lock(&self.follows).retain(|key, _| !key.starts_with(&format!("{pc_id}/")));
                // The other PC is told to forget this one (up to 3 s); this PC
                // blocks access immediately and retries only the removal.
                let pcs = self.pcs();
                let id = pc_id.clone();
                match self.block_on(async move { pcs.forget_remote(&id).await }) {
                    Some(Ok(confirmed)) => json!(receipts::PcForgotten { ok: true, confirmed }),
                    _ => refusal("pc_store_failed"),
                }
            }
            "remotePcs.readConversations" => {
                let pcs = self.pcs();
                let id = pc_id.clone();
                match self.block_on(async move { pcs.read_catalog(&id).await }) {
                    Some(Ok(catalog)) => {
                        self.paced(&pc_id, true, Instant::now());
                        lock(&self.targets).insert(pc_id.clone(), targets_of(&catalog.conversations));
                        let (workspaces, conversations) = conversation_rows(&catalog.conversations);
                        json!(receipts::PcConversations { ok: true, workspaces, conversations, read_at: catalog.read_at })
                    }
                    Some(Err(error)) => refusal(read_error(error)),
                    None => refusal("pc_read_failed"),
                }
            }
            "remotePcs.send" => self.send(&pc_id, request),
            "remotePcs.stop" => {
                let run = text_of(request, "runId");
                let command_id = new_command_id();
                let pcs = self.pcs();
                let (pc, id) = (pc_id.clone(), command_id.clone());
                write_result(&command_id, self.block_on(async move { pcs.stop_run(&pc, &run, &id).await }))
            }
            "remotePcs.answerApproval" => self.answer_approval(&pc_id, request),
            "remotePcs.answerQuestion" => {
                let (run, request_id) = (text_of(request, "runId"), text_of(request, "requestId"));
                let answers = request.get("answers").cloned().unwrap_or(Value::Null);
                let command_id = new_command_id();
                let pcs = self.pcs();
                let (pc, id, run_for_call, asked) = (pc_id.clone(), command_id.clone(), run.clone(), request_id.clone());
                let result = write_result(&command_id, self.block_on(async move { pcs.answer_question(&pc, &run_for_call, &asked, answers, &id).await }));
                if result["ok"] == Value::Bool(true) {
                    if let Some(follow) = lock(&self.follows).get_mut(&follow_key(&pc_id, &run)) {
                        follow.settle_question(&json!(request_id));
                    }
                }
                result
            }
            "remotePcs.followRun" => self.follow(&pc_id, &text_of(request, "runId")),
            "remotePcs.startRun" => self.start_elsewhere(request),
            "remotePcs.pendingCommands" => {
                let commands = self
                    .pcs()
                    .pending_commands(&pc_id)
                    .into_iter()
                    .take(crate::commands::remote_pcs::MAX_PENDING_ROWS)
                    .map(|command| receipts::PcWaitingCommand {
                        command_id: command.command_id,
                        kind: kind_word(command.kind),
                    })
                    .collect();
                json!(receipts::PcPending { ok: true, commands })
            }
            "remotePcs.resend" => {
                let command_id = text_of(request, "commandId");
                let pcs = self.pcs();
                let known = pcs.pending_commands(&pc_id).iter().any(|command| command.command_id == command_id);
                if !known {
                    return refusal(if pcs.get(&pc_id).is_none() { "pc_unknown" } else { "pc_command_invalid" });
                }
                let (pc, id) = (pc_id.clone(), command_id.clone());
                let result = write_result(&command_id, self.block_on(async move { pcs.resend(&pc, &id).await }));
                self.start_following(&pc_id, &result);
                result
            }
            "remotePcs.discard" => {
                let command_id = text_of(request, "commandId");
                let pcs = self.pcs();
                if pcs.pending_commands(&pc_id).iter().any(|command| command.command_id == command_id) {
                    pcs.drop_pending(&command_id);
                }
                json!(receipts::PcChanged { ok: true })
            }
            _ => refusal("remote_pcs_request_invalid"),
        }
    }

    fn target(&self, pc: &str, conversation: &str) -> Option<PlacementTarget> {
        lock(&self.targets).get(pc).and_then(|targets| targets.get(conversation)).cloned()
    }

    /// A message in one of the other PC's conversations: its folder, workspace
    /// and model come from the catalog (read again if this one is not in it).
    fn send(&self, pc_id: &str, request: &Value) -> Value {
        let conversation = text_of(request, "conversationId");
        let text = text_of(request, "text");
        let pcs = self.pcs();
        if pcs.get(pc_id).is_none() {
            return refusal("pc_unknown");
        }
        let target = match self.target(pc_id, &conversation) {
            Some(target) => Some(target),
            None => {
                let (reader, id) = (pcs.clone(), pc_id.to_owned());
                if let Some(Ok(catalog)) = self.block_on(async move { reader.read_catalog(&id).await }) {
                    lock(&self.targets).insert(pc_id.to_owned(), targets_of(&catalog.conversations));
                }
                self.target(pc_id, &conversation)
            }
        };
        let Some(target) = target else { return refusal("pc_conversation_unknown") };
        let run = NewPcRun {
            workspace_root: target.workspace_root,
            prompt: text,
            model_id: target.model_id,
            workspace_id: Some(target.workspace_id),
            conversation_id: Some(conversation),
            reasoning_effort: target.reasoning_effort,
            model_choice: None,
        };
        let command_id = new_command_id();
        let (pc, id) = (pc_id.to_owned(), command_id.clone());
        let result = write_result(&command_id, self.block_on(async move { pcs.start_run(&pc, &run, &id).await }));
        self.start_following(pc_id, &result);
        result
    }

    /// A NEW conversation's first run on another PC: the one the user chose,
    /// or the one "Automatic" picks. With "Automatic" choosing this PC, the
    /// answer says so and the renderer sends here as usual.
    fn start_elsewhere(&self, request: &Value) -> Value {
        let target = text_of(request, "target");
        let (root, model_id, prompt) = (text_of(request, "projectRoot"), text_of(request, "modelId"), text_of(request, "text"));
        let repo_key = codevalanche_repo_key::repo_key(Path::new(&root));
        let pcs = self.pcs();
        let (pc_id, name, workspace_root, workspace_id, reason) = if target == "auto" {
            let need = Need { repo_key, model_id: model_id.clone() };
            let this_load = match self.this_pc_load.read() {
                Ok(load) => load,
                Err(LoadUnreadable) => {
                    let another = pcs.list().iter().any(|view| matches!(view.state, PcPresence::Connected { .. }));
                    return json!(receipts::PcLocalStart { ok: true, ran_on: receipts::LocalPlace::Here, reason: kept_here_reason(another) });
                }
            };
            let (placer, own_name) = (pcs.clone(), (self.own_name)());
            let Some(choice) = self.block_on(async move { placer.place_run(&own_name, Some(this_load), &need).await }) else {
                return refusal("pc_store_failed");
            };
            match choice.target {
                PlaceTarget::ThisPc => return json!(receipts::PcLocalStart { ok: true, ran_on: receipts::LocalPlace::Here, reason: reason_word(choice.reason) }),
                PlaceTarget::OtherPc { id, name, workspace_root, workspace_id } => (id, name, workspace_root, workspace_id, reason_word(choice.reason)),
            }
        } else {
            let Some(view) = pcs.get(&target) else { return refusal("pc_unknown") };
            let name = cut(&view.name, 128);
            if !matches!(view.state, PcPresence::Connected { .. }) {
                return cannot_run(&name, "notConnected");
            }
            let (reader, id) = (pcs.clone(), target.clone());
            let read = self.block_on(async move {
                tokio::time::timeout(codevalanche_remote_pc::placement::PLACEMENT_BUDGET * 2, reader.read_projects(&id)).await
            });
            let Some(Ok(Ok((options, models)))) = read else { return cannot_run(&name, "noFreshLoad") };
            let Some((workspace_root, workspace_id)) = repo_key.as_deref().and_then(|key| same_project(&options, key)) else {
                return cannot_run(&name, "noProject");
            };
            if !has_model(&models, &model_id) {
                return cannot_run(&name, "noModel");
            }
            (target.clone(), name, workspace_root, workspace_id, "chosen")
        };
        let name = cut(&name, 128);
        let run = NewPcRun {
            workspace_root,
            prompt: prompt.clone(),
            model_id,
            workspace_id: workspace_id.clone(),
            conversation_id: None,
            reasoning_effort: None,
            model_choice: None,
        };
        let command_id = new_command_id();
        let (starter, pc, id) = (pcs.clone(), pc_id.clone(), command_id.clone());
        let result = write_result(&command_id, self.block_on(async move { starter.start_run(&pc, &run, &id).await }));
        match result.get("error").and_then(Value::as_str) {
            // A first run is not resent: whether it started shows in that PC's conversations.
            Some(error) if COMMAND_ERRORS.contains(&error) => {
                pcs.drop_pending(&command_id);
                return json!({ "ok": false, "error": error, "name": name });
            }
            Some(_) => return result,
            None => {}
        }
        let Some(run_id) = result.get("runId").and_then(Value::as_str).map(str::to_owned) else {
            return refusal("pc_command_refused");
        };
        lock(&self.follows).insert(follow_key(&pc_id, &run_id), RunFollow::new(&run_id));
        let mut conversation_id = None;
        let (reader, id) = (pcs.clone(), pc_id.clone());
        if let Some(Ok(catalog)) = self.block_on(async move { reader.read_catalog(&id).await }) {
            lock(&self.targets).insert(pc_id.clone(), targets_of(&catalog.conversations));
            if let Some(conversation) = started_conversation(&catalog.conversations, &catalog.runs, &run_id, workspace_id.as_deref(), &prompt) {
                conversation_id = Some(cut(&conversation, 256));
            }
        }
        json!(receipts::PcRemoteStart {
            ok: true,
            ran_on: receipts::RemotePlace::There,
            reason,
            pc_id,
            name,
            command_id,
            run_id,
            conversation_id,
        })
    }

    fn start_following(&self, pc_id: &str, result: &Value) {
        if let Some(run) = result.get("runId").and_then(Value::as_str) {
            lock(&self.follows).entry(follow_key(pc_id, run)).or_insert_with(|| RunFollow::new(run));
        }
    }

    /// The approval is answered with the scope its request named, which the
    /// shell read from the run's own events; the renderer names only the id.
    fn answer_approval(&self, pc_id: &str, request: &Value) -> Value {
        let (run, approval_id) = (text_of(request, "runId"), text_of(request, "approvalId"));
        let key = follow_key(pc_id, &run);
        let scope = lock(&self.follows).get(&key).and_then(|follow| {
            let approval = follow.approval.as_ref()?;
            (approval.get("approvalId").and_then(Value::as_str) == Some(approval_id.as_str()))
                .then(|| approval.get("scope").and_then(Value::as_str).map(str::to_owned))
                .flatten()
        });
        let Some(scope) = scope else { return refusal(RUN_UNKNOWN) };
        let decision = match request.get("decision").and_then(Value::as_str) {
            Some("allowAlways") => PcApprovalVerdict::AllowAlways,
            Some("deny") => PcApprovalVerdict::Deny,
            _ => PcApprovalVerdict::AllowOnce,
        };
        let command_id = new_command_id();
        let pcs = self.pcs();
        let (pc, id, run_for_call, asked) = (pc_id.to_owned(), command_id.clone(), run.clone(), approval_id.clone());
        let result = write_result(&command_id, self.block_on(async move { pcs.answer_approval(&pc, &run_for_call, &asked, &scope, decision, &id).await }));
        if result["ok"] == Value::Bool(true) {
            if let Some(follow) = lock(&self.follows).get_mut(&key) {
                follow.settle_approval(&json!(approval_id));
            }
        }
        result
    }

    /// The next page of a run's events, waiting a moment for something new.
    fn follow(&self, pc_id: &str, run: &str) -> Value {
        let key = follow_key(pc_id, run);
        let mut follow = lock(&self.follows).get(&key).cloned().unwrap_or_else(|| RunFollow::new(run));
        if follow.ended.is_none() {
            let pcs = self.pcs();
            let pc = pc_id.to_owned();
            let (read, after) = match self.block_on(async move {
                let outcome = pcs.follow_run(&pc, &mut follow, FOLLOW_WAIT).await;
                (outcome, follow)
            }) {
                Some(pair) => pair,
                None => return refusal("pc_read_failed"),
            };
            follow = after;
            if let Err(error) = read {
                return refusal(read_error(error));
            }
        }
        let view = follow_view(&follow);
        lock(&self.follows).insert(key, follow);
        view
    }
}

fn text_of(request: &Value, key: &str) -> String {
    request.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}

#[cfg(test)]
mod tests;
