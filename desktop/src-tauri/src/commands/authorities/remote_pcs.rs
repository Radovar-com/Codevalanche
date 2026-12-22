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
use codevalanche_remote_pc::store::{OsCryptVault, StoreError};
use codevalanche_remote_pc::{
    new_command_id, ApprovalDecision, CommandKind, ConnectError, Need, PcState, PcView, ReadError, Reason, RemotePcs, RunEnd, RunFollow,
    RunRequest, Target as PlaceTarget, WriteError, WriteReply,
};
use serde_json::{json, Map, Value};

use crate::commands::remote_pcs::{MAX_CONVERSATIONS, MAX_MESSAGES};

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
struct Target {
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
    targets: Mutex<HashMap<String, HashMap<String, Target>>>,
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

fn reason_word(reason: Reason) -> &'static str {
    match reason {
        Reason::LeastBusy => "leastBusy",
        Reason::ThisPcLeastBusy => "thisPcLeastBusy",
        Reason::ThisPcWithinTie => "thisPcWithinTie",
        Reason::OthersBusyOrOffline => "othersBusyOrOffline",
        Reason::NoOtherPc => "noOtherPc",
    }
}

fn cannot_run(name: &str, why: &str) -> Value {
    json!({ "ok": false, "error": "pc_cannot_run", "name": name, "why": why })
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
fn targets_of(options: &Value) -> HashMap<String, Target> {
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
                    Some((id, Target { workspace_root, workspace_id, model_id, reasoning_effort: text(row.get("reasoningEffort")) }))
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
    if let Some(title) = native.and_then(|native| native.get("title")).and_then(Value::as_str).map(|title| cut(title, 500)).filter(|title| !title.is_empty()) {
        approval["title"] = Value::String(title);
    }
    if let Some(command) = native.and_then(|native| native.get("commandPreview")).and_then(Value::as_str).map(|command| cut(command, 4_000)).filter(|command| !command.is_empty()) {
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
            let id = text(item.get("id"), 160).filter(|id| !id.is_empty())?;
            let prompt = text(item.get("prompt"), 4_000)?;
            let options: Vec<Value> = item
                .get("options")
                .and_then(Value::as_array)
                .map(|options| {
                    options
                        .iter()
                        .filter_map(|option| {
                            let mut row = json!({ "id": text(option.get("id"), 160).filter(|id| !id.is_empty())?, "label": text(option.get("label"), 500)? });
                            if let Some(description) = text(option.get("description"), 2_000).filter(|text| !text.is_empty()) {
                                row["description"] = Value::String(description);
                            }
                            Some(row)
                        })
                        .take(50)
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
            if let Some(header) = text(item.get("header"), 200).filter(|text| !text.is_empty()) {
                question["header"] = Value::String(header);
            }
            Some(question)
        })
        .take(20)
        .collect();
    (!questions.is_empty()).then(|| json!({ "requestId": request_id, "questions": questions }))
}

/// What `followRun` answers for a followed run.
pub fn follow_view(follow: &RunFollow) -> Value {
    let ended = follow.ended.map(|end| match end {
        RunEnd::Finished => "finished",
        RunEnd::Failed => "failed",
        RunEnd::Cancelled => "cancelled",
    });
    let answer: String = follow.answer.chars().take(crate::commands::remote_pcs::ANSWER_MAX_CHARS).collect();
    json!({
        "ok": true,
        "runId": follow.run_id,
        "answer": answer,
        "approval": follow.approval.as_ref().and_then(reduce_approval),
        "question": follow.question.as_ref().and_then(reduce_question),
        "ended": ended,
    })
}

/// A write's answer for the renderer: the command id, and the run a Send started.
fn write_result(command_id: &str, result: Option<Result<WriteReply, WriteError>>) -> Value {
    match result {
        Some(Ok(reply)) if reply.ok() => {
            let mut answer = json!({ "ok": true, "commandId": command_id, "replayed": reply.replayed });
            if let Some(run) = reply.run_id().filter(|run| codevalanche_phone_bridge::policy::contracts::run_id(run)) {
                answer["runId"] = Value::String(run.to_owned());
            }
            answer
        }
        Some(Ok(_)) => json!({ "ok": false, "error": "pc_command_refused", "commandId": command_id }),
        Some(Err(WriteError::Unsent)) => json!({ "ok": false, "error": "pc_command_unsent", "commandId": command_id }),
        Some(Err(WriteError::UnknownPc)) => refusal("pc_unknown"),
        Some(Err(WriteError::NotConnected)) => refusal("pc_not_connected"),
        Some(Err(WriteError::Invalid)) => refusal("pc_command_invalid"),
        Some(Err(WriteError::Store(_))) | None => refusal("pc_store_failed"),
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
    let mut row = Map::new();
    row.insert("id".into(), Value::String(view.id.clone()));
    row.insert("name".into(), Value::String(cut(&view.name, NAME_MAX_CHARS)));
    let (state, with_load) = match &view.state {
        PcState::WaitingForApproval { match_number } => {
            if match_number.len() == 4 && match_number.bytes().all(|byte| byte.is_ascii_digit()) {
                row.insert("matchNumber".into(), Value::String(match_number.clone()));
            }
            ("waitingForApproval", false)
        }
        PcState::Connected { route } => {
            let route = match route {
                codevalanche_remote_pc::Route::Home => "home",
                codevalanche_remote_pc::Route::Internet => "internet",
            };
            row.insert("route".into(), Value::String(route.into()));
            ("connected", true)
        }
        PcState::Reconnecting { lost_at } => {
            row.insert("lostAt".into(), json!(lost_at));
            ("reconnecting", true)
        }
        PcState::Offline { last_seen_at } => {
            row.insert("lastSeenAt".into(), json!(last_seen_at));
            ("offline", true)
        }
        PcState::Revoked => ("removed", false),
        PcState::NotApproved => ("notApproved", false),
        PcState::UpdateHost => ("updateHost", false),
        PcState::ClockSkew => ("clockSkew", false),
        PcState::TurnedOffOnHost => ("turnedOffOnHost", false),
    };
    row.insert("state".into(), Value::String(state.into()));
    if let Some(load) = load.filter(|_| with_load) {
        row.insert("load".into(), load);
    }
    Value::Object(row)
}

pub fn connect_error(error: ConnectError) -> &'static str {
    match error {
        ConnectError::Key(KeyRefusal::Expired) => "pc_key_expired",
        ConnectError::Key(KeyRefusal::VersionUnsupported) => "pc_key_version",
        ConnectError::Key(_) => "pc_key_invalid",
        ConnectError::Unreachable => "pc_unreachable",
        ConnectError::WrongPc => "pc_wrong_identity",
        ConnectError::KeyRefused => "pc_key_refused",
        ConnectError::UpdateHost => "pc_update_host",
        ConnectError::TurnedOffOnHost => "pc_turned_off_on_host",
        ConnectError::HostRefused => "pc_host_refused",
        ConnectError::Store(_) => "pc_store_failed",
    }
}

fn read_error(error: ReadError) -> &'static str {
    match error {
        ReadError::UnknownPc => "pc_unknown",
        ReadError::NotConnected => "pc_not_connected",
        ReadError::HostError => "pc_read_failed",
        ReadError::Store(_) => "pc_store_failed",
    }
}

fn store_result(result: Result<(), StoreError>) -> Value {
    match result {
        Ok(()) => json!({ "ok": true }),
        Err(_) => refusal("pc_store_failed"),
    }
}

/// The other PC's `/companion/options`, reduced to what a read-only view
/// shows: workspace names, conversation titles, user and assistant text.
/// Folders, models, permission modes and everything else stay behind.
pub fn reduce_conversations(options: &Value) -> (Vec<Value>, Vec<Value>) {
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
                    Some(json!({ "id": cut(&id, 256), "name": cut(&named.or(folder).unwrap_or_default(), 256) }))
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
                                    let role = message.get("role").and_then(Value::as_str).filter(|role| matches!(*role, "user" | "assistant"))?;
                                    let id = text(message.get("id")).filter(|id| id.chars().count() <= 256)?;
                                    let body = text(message.get("body"))?;
                                    Some(json!({ "id": id, "role": role, "body": body }))
                                })
                                .take(MAX_MESSAGES)
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default();
                    let mut row = json!({ "id": id, "workspaceId": workspace_id, "title": title, "messages": messages });
                    if let Some(updated_at) = text(conversation.get("updatedAt")).filter(|at| at.chars().count() <= 64) {
                        row["updatedAt"] = Value::String(updated_at);
                    }
                    Some(row)
                })
                .take(MAX_CONVERSATIONS)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    (workspaces, conversations)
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
        let due: Vec<PcView> = pcs
            .list()
            .into_iter()
            .filter(|view| !matches!(view.state, PcState::Revoked | PcState::NotApproved | PcState::UpdateHost))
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
                        if matches!(view.state, PcState::WaitingForApproval { .. }) {
                            let _ = pcs.check(&view.id).await;
                        } else {
                            let _ = pcs.read_load(&view.id).await;
                        }
                        let answering = matches!(pcs.get(&view.id).map(|view| view.state), Some(PcState::Connected { .. } | PcState::WaitingForApproval { .. }));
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
        let rows: Vec<Value> = pcs.list().iter().map(|view| row(view, self.load_of(&pcs, &view.id))).collect();
        json!({ "ok": true, "enabled": true, "pcs": rows })
    }

    pub fn invoke(&self, path: &str, request: &Value) -> Value {
        let enabled = (self.enabled)();
        if !enabled {
            return if path == "remotePcs.list" { json!({ "ok": true, "enabled": false, "pcs": [] }) } else { refusal("feature_disabled") };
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
                        json!({ "ok": true, "pc": row(&view, None) })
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
                    let answering = matches!(view.state, PcState::Connected { .. } | PcState::WaitingForApproval { .. });
                    self.paced(&view.id, answering, Instant::now());
                }
                let pcs = self.pcs();
                json!({ "ok": true, "pc": view.map(|view| row(&view, self.load_of(&pcs, &pc_id))) })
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
                    Some(Ok(confirmed)) => json!({ "ok": true, "confirmed": confirmed }),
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
                        let (workspaces, conversations) = reduce_conversations(&catalog.conversations);
                        json!({ "ok": true, "workspaces": workspaces, "conversations": conversations, "readAt": catalog.read_at })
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
                let (pc, id, run_for_call) = (pc_id.clone(), command_id.clone(), run.clone());
                let result = write_result(&command_id, self.block_on(async move { pcs.answer_question(&pc, &run_for_call, &request_id, answers, &id).await }));
                if result["ok"] == Value::Bool(true) {
                    if let Some(follow) = lock(&self.follows).get_mut(&follow_key(&pc_id, &run)) {
                        follow.question = None;
                    }
                }
                result
            }
            "remotePcs.followRun" => self.follow(&pc_id, &text_of(request, "runId")),
            "remotePcs.startRun" => self.start_elsewhere(request),
            "remotePcs.pendingCommands" => {
                let commands: Vec<Value> = self
                    .pcs()
                    .pending_commands(&pc_id)
                    .into_iter()
                    .take(100)
                    .map(|command| json!({ "commandId": command.command_id, "kind": kind_word(command.kind) }))
                    .collect();
                json!({ "ok": true, "commands": commands })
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
                json!({ "ok": true })
            }
            _ => refusal("remote_pcs_request_invalid"),
        }
    }

    fn target(&self, pc: &str, conversation: &str) -> Option<Target> {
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
        let run = RunRequest {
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
                    let another = pcs.list().iter().any(|view| matches!(view.state, PcState::Connected { .. }));
                    return json!({ "ok": true, "ranOn": "thisPc", "reason": kept_here_reason(another) });
                }
            };
            let (placer, own_name) = (pcs.clone(), (self.own_name)());
            let Some(choice) = self.block_on(async move { placer.place_run(&own_name, Some(this_load), &need).await }) else {
                return refusal("pc_store_failed");
            };
            match choice.target {
                PlaceTarget::ThisPc => return json!({ "ok": true, "ranOn": "thisPc", "reason": reason_word(choice.reason) }),
                PlaceTarget::OtherPc { id, name, workspace_root, workspace_id } => (id, name, workspace_root, workspace_id, reason_word(choice.reason)),
            }
        } else {
            let Some(view) = pcs.get(&target) else { return refusal("pc_unknown") };
            let name = cut(&view.name, 128);
            if !matches!(view.state, PcState::Connected { .. }) {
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
        let run = RunRequest {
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
            Some(error @ ("pc_command_unsent" | "pc_command_refused")) => {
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
        let mut answer = json!({ "ok": true, "ranOn": "otherPc", "reason": reason, "pcId": pc_id, "name": name, "commandId": command_id, "runId": run_id });
        let (reader, id) = (pcs.clone(), pc_id.clone());
        if let Some(Ok(catalog)) = self.block_on(async move { reader.read_catalog(&id).await }) {
            lock(&self.targets).insert(pc_id.clone(), targets_of(&catalog.conversations));
            if let Some(conversation) = started_conversation(&catalog.conversations, &catalog.runs, &run_id, workspace_id.as_deref(), &prompt) {
                answer["conversationId"] = Value::String(cut(&conversation, 256));
            }
        }
        answer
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
        let Some(scope) = scope else { return refusal("pc_run_unknown") };
        let decision = match request.get("decision").and_then(Value::as_str) {
            Some("allowAlways") => ApprovalDecision::AllowAlways,
            Some("deny") => ApprovalDecision::Deny,
            _ => ApprovalDecision::AllowOnce,
        };
        let command_id = new_command_id();
        let pcs = self.pcs();
        let (pc, id, run_for_call) = (pc_id.to_owned(), command_id.clone(), run.clone());
        let result = write_result(&command_id, self.block_on(async move { pcs.answer_approval(&pc, &run_for_call, &approval_id, &scope, decision, &id).await }));
        if result["ok"] == Value::Bool(true) {
            if let Some(follow) = lock(&self.follows).get_mut(&key) {
                follow.approval = None;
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
mod tests {
    use super::*;
    use crate::commands::remote_pcs::{dispatch, validate_response, RemotePcsAuthority as Door};

    struct Shim<'a>(&'a RemotePcsAuthority);
    impl Door for Shim<'_> {
        fn invoke(&self, path: &str, request: &Value) -> Value {
            self.0.invoke(path, request)
        }
    }

    fn authority(enabled: bool) -> (tempfile::TempDir, RemotePcsAuthority) {
        let root = tempfile::tempdir().expect("tempdir");
        let authority = RemotePcsAuthority::new(root.path().to_path_buf(), || "Acasa".into(), Arc::new(move || enabled));
        (root, authority)
    }

    const ID: &str = "0123456789abcdef";

    #[test]
    fn switched_off_lists_nothing_and_refuses_everything_else() {
        let (_root, mut authority) = authority(false);
        authority.own_name = || panic!("disabled client looked up this PC's name");
        let shim = Shim(&authority);
        assert_eq!(dispatch(&shim, "remotePcs.list", &Value::Null), json!({ "ok": true, "enabled": false, "pcs": [] }));
        for (path, request) in [
            ("remotePcs.connect", json!({ "key": "cva-pair:eyJ2IjozfQ" })),
            ("remotePcs.check", json!({ "pcId": ID })),
            ("remotePcs.rename", json!({ "pcId": ID, "name": "Birou" })),
            ("remotePcs.forget", json!({ "pcId": ID })),
            ("remotePcs.readConversations", json!({ "pcId": ID })),
            ("remotePcs.send", json!({ "pcId": ID, "conversationId": "c1", "text": "hi" })),
            ("remotePcs.stop", json!({ "pcId": ID, "runId": "run_1" })),
            ("remotePcs.followRun", json!({ "pcId": ID, "runId": "run_1" })),
            ("remotePcs.pendingCommands", json!({ "pcId": ID })),
        ] {
            assert_eq!(dispatch(&shim, path, &request), json!({ "ok": false, "error": "feature_disabled" }), "{path}");
        }
        assert!(authority.pcs.get().is_none());
        assert!(authority.runtime.get().is_none());
        // Nothing was opened on disk while off.
        assert!(!_root.path().join("remote-pcs").exists());
    }

    #[test]
    fn remote_pcs_shell_list_completes_an_offline_withdrawal_after_restart() {
        use crate::commands::authorities::mobile_bridge::rust_host;
        let server = tempfile::tempdir().unwrap();
        let root = server.path();
        crate::feature_flags::test_seam::set_remote_pcs(root, true);
        std::fs::write(
            crate::feature_flags::feature_flags_path(root),
            br#"{"schema":"codevalanche.feature-flags@1","flags":{"phoneCompanion":false}}"#,
        ).unwrap();
        assert!(crate::feature_flags::is_remote_pcs_enabled(root));
        // The shell's PC listener (on demand), without the public relay.
        let mut host = rust_host::rust_bridge_factory_with_kinds(
            Arc::new(rust_host::InProcessEngineFactory),
            None,
            Arc::new(rust_host::ProfileDeviceKinds::new(root)),
        )().unwrap();
        let cert = codevalanche_bridge_tls::CertificateStore::open(&root.join("bridge-tls")).unwrap().ensure().unwrap();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let start = json!({
            "target": "http://127.0.0.1:9", "launchToken": "synthetic", "port": port,
            "registryPath": root.join("mobile-bridge").join("devices.json"),
            "tls": { "certPemPath": cert.cert_pem_path, "keyPemPath": cert.key_pem_path, "spkiSha256": cert.spki_sha256_base64 }
        });
        let mut call = |method: &str, body| host.call(method, body, Duration::from_secs(10)).unwrap();
        let state = call("start", start.clone());
        assert_eq!(state["status"], "ready");
        assert_eq!(state["boundHost"], "127.0.0.1");
        let (profile, client) = authority(true);
        let key = call("openPairing", Value::Null)["pairingKey"].clone();
        assert_eq!(call("getState", Value::Null)["boundHost"], "0.0.0.0", "a key opens the home network");
        let paired = dispatch(&Shim(&client), "remotePcs.connect", &json!({ "key": key }));
        assert_eq!(paired["pc"]["state"], "waitingForApproval");
        let listed = call("listDevices", Value::Null);
        assert!(paired["pc"]["matchNumber"].is_string());
        assert_eq!(paired["pc"]["matchNumber"], listed["devices"][0]["matchNumber"]);
        let pc = json!({ "pcId": paired["pc"]["id"] });
        call("stop", Value::Null);
        let removed = dispatch(&Shim(&client), "remotePcs.forget", &pc);
        assert_eq!(removed, json!({ "ok": true, "confirmed": false }));
        drop(client);
        // The waiting PC is still on record: the listener comes back on the LAN.
        assert_eq!(call("start", start)["boundHost"], "0.0.0.0");
        assert_eq!(call("listDevices", Value::Null)["devices"].as_array().unwrap().len(), 1);
        let reopened = RemotePcsAuthority::new(profile.path().to_path_buf(), || "Acasa".into(), Arc::new(|| true));
        assert_eq!(dispatch(&Shim(&reopened), "remotePcs.list", &Value::Null)["pcs"], json!([]));
        assert_eq!(call("listDevices", Value::Null)["devices"], json!([]));
        assert!(reopened.pcs().pending_removals().unwrap().is_empty());
        // Its own removal took the last PC: back to this computer only.
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while call("getState", Value::Null)["boundHost"] != "127.0.0.1" && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
        }
        assert_eq!(call("getState", Value::Null)["boundHost"], "127.0.0.1");
        call("stop", Value::Null);
        crate::feature_flags::test_seam::set_remote_pcs(root, false);
    }

    #[test]
    fn switched_on_with_nothing_paired_lists_an_empty_set() {
        let (_root, authority) = authority(true);
        assert_eq!(dispatch(&Shim(&authority), "remotePcs.list", &Value::Null), json!({ "ok": true, "enabled": true, "pcs": [] }));
    }

    #[test]
    fn a_pasted_line_that_is_not_a_key_is_one_closed_word() {
        let (_root, authority) = authority(true);
        let shim = Shim(&authority);
        assert_eq!(dispatch(&shim, "remotePcs.connect", &json!({ "key": "hello" })), json!({ "ok": false, "error": "pc_key_invalid" }));
        assert_eq!(dispatch(&shim, "remotePcs.rename", &json!({ "pcId": ID, "name": "Birou" })), json!({ "ok": false, "error": "pc_unknown" }));
        assert_eq!(dispatch(&shim, "remotePcs.readConversations", &json!({ "pcId": ID })), json!({ "ok": false, "error": "pc_unknown" }));
        assert_eq!(dispatch(&shim, "remotePcs.check", &json!({ "pcId": ID })), json!({ "ok": true, "pc": null }));
        assert_eq!(dispatch(&shim, "remotePcs.forget", &json!({ "pcId": ID })), json!({ "ok": true, "confirmed": false }));
    }

    #[test]
    fn every_state_becomes_a_row_the_contract_accepts_and_nothing_more() {
        let load = load_summary(
            &json!({ "v": 1, "pressure": { "overall": "severe" }, "cpu": { "usedPercent": 97.26 },
                "memory": { "availableBytes": 1.5e9, "totalBytes": 1.6e10 }, "heaviest": [{ "label": "  Build the app  ", "conversationId": "c1" }] }),
            42,
        );
        assert_eq!(load, Some(json!({ "overall": "severe", "cpuPercent": 97.3, "memoryAvailableBytes": 1.5e9, "memoryTotalBytes": 1.6e10, "receivedAt": 42, "heaviest": "Build the app" })));
        assert_eq!(load_summary(&json!({ "pressure": { "overall": "high" } }), 1), None);
        let states = [
            PcState::WaitingForApproval { match_number: "4821".into() },
            PcState::WaitingForApproval { match_number: String::new() },
            PcState::Connected { route: codevalanche_remote_pc::Route::Home },
            PcState::Connected { route: codevalanche_remote_pc::Route::Internet },
            PcState::Reconnecting { lost_at: 5 },
            PcState::Offline { last_seen_at: None },
            PcState::Offline { last_seen_at: Some(9) },
            PcState::Revoked,
            PcState::NotApproved,
            PcState::UpdateHost,
            PcState::ClockSkew,
            PcState::TurnedOffOnHost,
        ];
        let rows: Vec<Value> = states
            .into_iter()
            .map(|state| row(&PcView { id: ID.into(), name: "x".repeat(80), state }, load.clone()))
            .collect();
        assert_eq!(rows[0]["matchNumber"], "4821");
        assert!(rows[1].get("matchNumber").is_none(), "no number is made up");
        assert_eq!(rows[2]["load"]["overall"], "severe");
        assert_eq!(rows[2]["route"], "home");
        assert_eq!(rows[3]["route"], "internet", "away from home the row says so");
        assert!(rows[7].get("load").is_none(), "a removed PC shows no load");
        assert_eq!(rows[7]["state"], "removed");
        assert_eq!(rows[0]["name"].as_str().map(|name| name.chars().count()), Some(64));
        assert!(validate_response("remotePcs.list", &json!({ "ok": true, "enabled": true, "pcs": rows })).is_ok());
    }

    #[test]
    fn remote_conversations_keep_only_titles_and_text() {
        let options = json!({
            "ok": true,
            "workspaces": [{ "id": "w1", "rootDir": "C:\\Work\\creator", "name": "" }, { "id": "w2", "rootDir": "/home/a/x", "name": "Proiect" }],
            "conversations": [
                { "id": "c1", "workspaceId": "w1", "title": "Fix", "modelId": "codex:gpt-5", "permissionMode": "default", "updatedAt": "2026-12-18T09:00:00Z",
                  "messages": [{ "id": "m1", "role": "user", "body": "hi" }, { "id": "m2", "role": "tool", "body": "ls" }, { "id": "m3", "role": "assistant", "body": "ok" }] },
                { "workspaceId": "w1", "title": "no id" }
            ],
            "defaults": { "modelId": "codex:gpt-5" }
        });
        let (workspaces, conversations) = reduce_conversations(&options);
        assert_eq!(workspaces, vec![json!({ "id": "w1", "name": "creator" }), json!({ "id": "w2", "name": "Proiect" })]);
        assert_eq!(conversations.len(), 1);
        assert_eq!(conversations[0], json!({ "id": "c1", "workspaceId": "w1", "title": "Fix", "updatedAt": "2026-12-18T09:00:00Z",
            "messages": [{ "id": "m1", "role": "user", "body": "hi" }, { "id": "m3", "role": "assistant", "body": "ok" }] }));
        let answer = json!({ "ok": true, "workspaces": workspaces, "conversations": conversations, "readAt": 1 });
        assert!(validate_response("remotePcs.readConversations", &answer).is_ok());
    }

    #[test]
    fn the_pace_doubles_while_a_pc_is_silent_and_resets_when_it_answers() {
        let (_root, authority) = authority(true);
        let start = Instant::now();
        assert!(authority.due(ID, start));
        authority.paced(ID, false, start);
        assert!(!authority.due(ID, start + Duration::from_secs(4)));
        assert!(authority.due(ID, start + Duration::from_secs(5)));
        authority.paced(ID, false, start);
        assert!(!authority.due(ID, start + Duration::from_secs(9)));
        authority.paced(ID, true, start);
        assert!(authority.due(ID, start + ANSWERING_PACE));
    }

    #[test]
    fn a_message_goes_where_the_catalog_says_and_no_path_crosses() {
        let options = json!({
            "workspaces": [{ "id": "w1", "name": "Creator", "rootDir": "D:\\Proiecte\\Creator" }],
            "conversations": [
                { "id": "c1", "workspaceId": "w1", "modelId": "gpt-5", "reasoningEffort": "high", "title": "Fix" },
                { "id": "c2", "workspaceId": "w9", "modelId": "gpt-5", "title": "Orphan" },
                { "id": "c3", "workspaceId": "w1", "title": "No model" },
            ],
        });
        let targets = targets_of(&options);
        assert_eq!(targets.len(), 1, "only a conversation with a folder and a model can take a message");
        assert_eq!(
            targets["c1"],
            Target { workspace_root: "D:\\Proiecte\\Creator".into(), workspace_id: "w1".into(), model_id: "gpt-5".into(), reasoning_effort: Some("high".into()) }
        );
    }

    #[test]
    fn writes_to_an_unknown_pc_or_run_are_one_closed_word() {
        let (_root, authority) = authority(true);
        let shim = Shim(&authority);
        assert_eq!(dispatch(&shim, "remotePcs.send", &json!({ "pcId": ID, "conversationId": "c1", "text": "hi" })), json!({ "ok": false, "error": "pc_unknown" }));
        // No approval was read for this run, so there is no scope to answer with.
        assert_eq!(
            dispatch(&shim, "remotePcs.answerApproval", &json!({ "pcId": ID, "runId": "run_1", "approvalId": "ap_1", "decision": "allowOnce" })),
            json!({ "ok": false, "error": "pc_run_unknown" })
        );
        assert_eq!(dispatch(&shim, "remotePcs.pendingCommands", &json!({ "pcId": ID })), json!({ "ok": true, "commands": [] }));
        assert_eq!(dispatch(&shim, "remotePcs.resend", &json!({ "pcId": ID, "commandId": "cmd_0123456789" })), json!({ "ok": false, "error": "pc_unknown" }));
        assert_eq!(dispatch(&shim, "remotePcs.discard", &json!({ "pcId": ID, "commandId": "cmd_0123456789" })), json!({ "ok": true }));
        let stop = dispatch(&shim, "remotePcs.stop", &json!({ "pcId": ID, "runId": "run_1" }));
        assert_eq!(stop, json!({ "ok": false, "error": "pc_unknown" }));
    }

    #[test]
    fn remove_answers_whether_the_other_pc_confirmed_in_a_shape_the_contract_takes() {
        let (_root, authority) = authority(true);
        let answer = dispatch(&Shim(&authority), "remotePcs.forget", &json!({ "pcId": ID }));
        // Nobody to tell: not confirmed, and nothing else crosses.
        assert_eq!(answer, json!({ "ok": true, "confirmed": false }));
        assert!(validate_response("remotePcs.forget", &answer).is_ok());
    }

    struct Measured;
    impl ThisPcLoadSource for Measured {
        fn read(&self) -> Result<Value, LoadUnreadable> {
            Ok(json!({ "v": 1, "pressure": { "overall": "none" } }))
        }
    }

    struct Unreadable;
    impl ThisPcLoadSource for Unreadable {
        fn read(&self) -> Result<Value, LoadUnreadable> {
            Err(LoadUnreadable)
        }
    }

    #[test]
    fn the_shell_source_reads_this_pcs_real_load() {
        let _shared = crate::host_load::shared_sampler_test_guard();
        let load = ShellHostLoad.read().expect("a fresh snapshot of this PC");
        assert_eq!(load["v"], 1);
        assert!(load["sampledAt"].is_i64() || load["sampled_at"].is_i64(), "{load}");
        crate::host_load::service().unwatch(crate::host_load::PLACEMENT_WATCHER);
    }

    #[test]
    fn automatic_compares_with_this_pcs_load_and_keeps_the_run_here_only_when_it_cannot_be_read() {
        let (root, authority) = authority(true);
        let request = json!({ "target": "auto", "projectRoot": root.path().to_string_lossy(), "modelId": "gpt-5", "text": "Fix it" });
        // A genuinely failed read: kept here, said plainly.
        assert_eq!(kept_here_reason(true), "keptHere");
        assert_eq!(kept_here_reason(false), "noOtherPc");
        let authority = authority.with_this_pc_load(Arc::new(Unreadable));
        assert_eq!(dispatch(&Shim(&authority), "remotePcs.startRun", &request), json!({ "ok": true, "ranOn": "thisPc", "reason": "noOtherPc" }));
        assert!(validate_response("remotePcs.startRun", &json!({ "ok": true, "ranOn": "thisPc", "reason": "keptHere" })).is_ok());
        // A measured load goes through placement (no other PC here: noOtherPc).
        let authority = authority.with_this_pc_load(Arc::new(Measured));
        assert_eq!(dispatch(&Shim(&authority), "remotePcs.startRun", &request), json!({ "ok": true, "ranOn": "thisPc", "reason": "noOtherPc" }));
    }

    #[test]
    fn automatic_with_no_other_pc_runs_here_and_says_why() {
        let (root, authority) = authority(true);
        let shim = Shim(&authority);
        let request = json!({ "target": "auto", "projectRoot": root.path().to_string_lossy(), "modelId": "gpt-5", "text": "Fix it" });
        let answer = dispatch(&shim, "remotePcs.startRun", &request);
        assert_eq!(answer, json!({ "ok": true, "ranOn": "thisPc", "reason": "noOtherPc" }));
        // A chosen PC that is not paired is one closed word.
        let chosen = dispatch(&shim, "remotePcs.startRun", &json!({ "target": ID, "projectRoot": "C:\\x", "modelId": "gpt-5", "text": "Fix it" }));
        assert_eq!(chosen, json!({ "ok": false, "error": "pc_unknown" }));
        assert!(validate_response("remotePcs.startRun", &answer).is_ok());
    }

    #[test]
    fn the_other_pc_runs_it_only_in_the_same_project_with_the_same_model() {
        let options = json!({ "workspaces": [
            { "id": "w1", "rootDir": "D:\\studio", "repoKey": "k1" },
            { "id": "w2", "rootDir": "D:\\other", "repoKey": "k2" },
        ] });
        assert_eq!(same_project(&options, "k1"), Some(("D:\\studio".to_owned(), Some("w1".to_owned()))));
        assert_eq!(same_project(&options, "k9"), None);
        assert!(has_model(&json!({ "models": [{ "id": "gpt-5" }] }), "gpt-5"));
        assert!(!has_model(&json!({ "models": [{ "id": "gpt-5" }] }), "qwen"));
        let cannot = cannot_run("Laptop", "noModel");
        assert!(validate_response("remotePcs.startRun", &cannot).is_ok());
    }

    #[test]
    fn a_new_run_is_found_in_its_conversation() {
        let conversations = json!({ "conversations": [
            { "id": "old", "workspaceId": "w1", "updatedAt": "2026-12-18T09:00:00Z", "messages": [{ "role": "user", "body": "Fix it" }] },
            { "id": "new", "workspaceId": "w1", "updatedAt": "2026-12-18T10:00:00Z", "messages": [{ "role": "user", "body": "Fix it " }] },
            { "id": "else", "workspaceId": "w2", "updatedAt": "2026-12-18T11:00:00Z", "messages": [{ "role": "user", "body": "Fix it" }] },
        ] });
        assert_eq!(started_conversation(&conversations, &Value::Null, "run_1", Some("w1"), "Fix it").as_deref(), Some("new"));
        let runs = json!({ "runs": [{ "runId": "run_1", "conversationId": "named" }] });
        assert_eq!(started_conversation(&conversations, &runs, "run_1", Some("w1"), "Fix it").as_deref(), Some("named"));
        assert_eq!(started_conversation(&conversations, &Value::Null, "run_1", Some("w3"), "Fix it"), None);
    }

    #[test]
    fn a_write_reply_keeps_its_command_and_a_pending_send_says_so() {
        let done = WriteReply { status: 202, body: json!({ "ok": true, "runId": "run_7", "workspaceRoot": "C:\\x" }), replayed: true };
        let answer = write_result("cmd_0123456789", Some(Ok(done)));
        assert_eq!(answer, json!({ "ok": true, "commandId": "cmd_0123456789", "replayed": true, "runId": "run_7" }));
        assert!(validate_response("remotePcs.send", &answer).is_ok());
        let refused = WriteReply { status: 409, body: json!({ "ok": false, "error": "run_busy" }), replayed: false };
        assert_eq!(write_result("cmd_0123456789", Some(Ok(refused))), json!({ "ok": false, "error": "pc_command_refused", "commandId": "cmd_0123456789" }));
        let unsent = write_result("cmd_0123456789", Some(Err(WriteError::Unsent)));
        assert_eq!(unsent, json!({ "ok": false, "error": "pc_command_unsent", "commandId": "cmd_0123456789" }));
        assert!(validate_response("remotePcs.send", &unsent).is_ok());
        assert_eq!(write_result("cmd_0123456789", Some(Err(WriteError::NotConnected))), json!({ "ok": false, "error": "pc_not_connected" }));
    }

    #[test]
    fn the_followed_run_shows_the_answer_and_cards_without_folders() {
        let mut follow = RunFollow::new("run_1");
        follow.answer = "Done.".into();
        follow.approval = Some(json!({
            "approvalId": "ap_1", "scope": "terminal.exec",
            "nativeRequest": { "title": "Run tests", "commandPreview": "npm test", "cwd": "D:\\Proiecte", "allowAlways": { "label": "x" } },
        }));
        follow.question = Some(json!({
            "requestId": "q_1", "toolCallId": "t1",
            "questions": [{ "id": "q", "prompt": "Which?", "multiSelect": false, "allowOther": true, "options": [{ "id": "a", "label": "A", "extra": 1 }] }],
        }));
        let view = follow_view(&follow);
        assert_eq!(view["approval"], json!({ "approvalId": "ap_1", "allowAlways": true, "title": "Run tests", "command": "npm test" }));
        assert_eq!(view["question"], json!({ "requestId": "q_1", "questions": [{ "id": "q", "prompt": "Which?", "multiSelect": false, "allowOther": true, "options": [{ "id": "a", "label": "A" }] }] }));
        assert!(validate_response("remotePcs.followRun", &view).is_ok(), "{view}");
        follow.ended = Some(RunEnd::Cancelled);
        follow.approval = None;
        follow.question = None;
        let ended = follow_view(&follow);
        assert_eq!(ended["ended"], json!("cancelled"));
        assert!(validate_response("remotePcs.followRun", &ended).is_ok());
    }
}
