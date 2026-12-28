//! `GET /agent/runs` (the scoped run history) and `GET /agent/running` over
//! the native store, ported from the retained Node routes
//! (`runs/route.ts` + `_runHistory.ts`, `running/route.ts`).
//!
//! Both lists are bound to what this tenant owns before any projection: a run
//! is listed only when its starting event authorizes for the caller. Exact
//! UTF-16 legacy strings stay in the store's shadow table and are written back
//! by the same encoder every other run read uses.
use super::{automation_origins, edge, history, history_running, running_read::KeptRuns, service::{reply, RunsService}};
use crate::{
    http::{response::AgentResponse, AgentRequest, RequestLease},
    kernel::WireEvent,
    projection::{array, js_trim, text},
    AgentContext, AgentError, AgentResult,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[path = "history_attachment_delivery.rs"]
mod attachment_delivery;
#[path = "listing_observation.rs"]
mod observation;
pub use observation::{RunningWorkFrame, RunningWorkObservation};

pub(super) mod history_contract;
pub(super) mod live_contract;
pub(super) mod running_contract;

pub const RUNS_PATH: &str = "/api/codevalanche-desktop/agent/runs";
pub const RUNNING_PATH: &str = "/api/codevalanche-desktop/agent/running";
const NO_STORE: &str = "no-store, max-age=0";

fn terminal(events: &[WireEvent]) -> bool {
    events.iter().any(|e| crate::kernel::EventKind::of(&e.value).is_some_and(crate::kernel::EventKind::ends_run))
}

/// The run's attested start: its first event, which must be `run.started`.
///
/// Node reads the first `run.started` even behind a legacy preamble; the
/// native single-run authorization binds only a run whose FIRST event is its
/// start, so a run with a preamble is never listed here rather than listed
/// without a decision.
/// The run-trace line a list answer leaves when it took a second or more:
/// what each step cost, so the next slow answer names its cause.
fn slow_list_trace(total: std::time::Duration, mut phases: serde_json::Map<String, Value>, runs: usize) -> Option<Value> {
    if total < std::time::Duration::from_secs(1) {
        return None;
    }
    phases.insert("totalMs".into(), json!(total.as_millis() as u64));
    phases.insert("runs".into(), json!(runs));
    Some(Value::Object(phases))
}

#[cfg(test)]
#[test]
fn a_list_answer_leaves_its_step_costs_only_when_it_was_slow() {
    let mut phases = serde_json::Map::new();
    phases.insert("refresh".into(), json!(9_000));
    assert_eq!(slow_list_trace(std::time::Duration::from_millis(999), phases.clone(), 3), None);
    let details = slow_list_trace(std::time::Duration::from_millis(10_150), phases, 1041).unwrap();
    assert_eq!(details, json!({"refresh": 9000, "totalMs": 10150, "runs": 1041}));
}

fn attested_start(events: &[WireEvent]) -> Option<&Value> {
    let first = &events.first()?.value;
    (first["kind"] == "run.started").then_some(first)
}

fn start_root(start: &Value) -> Option<String> {
    root_of_ref(start["payload"]["workspace"]["rootRef"].as_str()?)
}

/// A `local:<folder>` root reference, as the history compares roots.
fn root_of_ref(root_ref: &str) -> Option<String> {
    let root = js_trim(root_ref.strip_prefix("local:")?);
    history::normalize_root((!root.is_empty()).then_some(root))
}

/// What the store's index already knows about a run, without its events: enough to decide
/// whether a history request has to look at it at all.
struct ListedRun {
    id: String,
    /// The project folder of its `run.started`, normalized as the request's filter is.
    root: Option<String>,
    /// When it started (the timestamp of its `run.started`).
    started_ms: Option<i64>,
}

/// The runs one history request has to look at (28 Nov 2026).
///
/// Maintainer's installed app, one `GET /agent/runs`: +887 MB in 26 s, on a 485 MB journal. The route
/// copied every run's whole projection only to learn its id, then read the events of every run of
/// the PROFILE that had changed since the last request (all of them, the first time), and only
/// afterwards dropped the runs of other projects. The project is known from the index before any
/// event is read, so the other projects' runs are left out here, first. `limit` keeps the newest
/// runs only (by start; a run with no start time counts as oldest); without it the answer is every
/// run of the project, as before.
fn history_scope(listed: Vec<ListedRun>, filter: Option<&str>, limit: Option<usize>) -> Vec<String> {
    let mut kept: Vec<ListedRun> = listed
        .into_iter()
        .filter(|run| filter.is_none() || run.root.as_deref() == filter)
        .collect();
    if let Some(limit) = limit {
        if kept.len() > limit {
            kept.sort_by(|a, b| b.started_ms.cmp(&a.started_ms));
            kept.truncate(limit);
        }
    }
    kept.into_iter().map(|run| run.id).collect()
}

#[cfg(test)]
#[test]
fn a_history_request_looks_only_at_its_own_project_and_at_no_more_runs_than_asked() {
    let run = |id: &str, root: Option<&str>, started: Option<i64>| ListedRun {
        id: id.into(),
        root: root.map(str::to_owned),
        started_ms: started,
    };
    let listed = || vec![
        run("a_old", Some("c:/work/a"), Some(100)),
        run("b_one", Some("c:/work/b"), Some(200)),
        run("a_new", Some("c:/work/a"), Some(300)),
        run("no_start", None, None),
        run("a_mid", Some("c:/work/a"), Some(250)),
    ];
    // The other project's runs and a run with no known folder are never read.
    assert_eq!(history_scope(listed(), Some("c:/work/a"), None), ["a_old", "a_new", "a_mid"], "index order, as before");
    // Without a project the answer is every listed run, as before.
    assert_eq!(history_scope(listed(), None, None).len(), 5);
    // A limit keeps the newest by start.
    assert_eq!(history_scope(listed(), Some("c:/work/a"), Some(2)), ["a_new", "a_mid"]);
    assert_eq!(history_scope(listed(), None, Some(4)), ["a_new", "a_mid", "b_one", "a_old"], "no start time counts as oldest");
    assert_eq!(history_scope(listed(), Some("c:/work/a"), Some(10)), ["a_old", "a_new", "a_mid"], "a limit larger than the list changes nothing");
    assert!(history_scope(listed(), Some("c:/work/none"), Some(2)).is_empty());
}

#[cfg(test)]
#[test]
fn a_root_reference_is_compared_as_the_filter_is() {
    assert_eq!(root_of_ref("local:C:\\Work\\A\\"), history::normalize_root(Some("c:/work/a")));
    assert_eq!(root_of_ref("local:  "), None);
    assert_eq!(root_of_ref("remote:whatever"), None);
    let start = json!({"payload": {"workspace": {"rootRef": "local:C:/Work/A"}}});
    assert_eq!(start_root(&start), root_of_ref("local:C:/Work/A"), "the start event and the index give the same folder");
}

/// What the run history keeps per run between requests: valid while the
/// run's event count is `count`.
struct HistoryRun {
    count: u64,
    /// The store's `history_epoch` when these facts were worked out. After a rewrite of the
    /// journal's past they stay in memory, as they always did, but are not written to disk.
    epoch: u64,
    start: Option<WireEvent>,
    terminal: bool,
    row: AgentResult<Value>,
}

/// What one journal's run history keeps between requests.
#[derive(Default)]
struct HistoryKept {
    runs: std::collections::HashMap<String, HistoryRun>,
    /// Whether the rows kept on disk by the process before this one were asked for.
    asked_disk: bool,
    /// How many runs were read from the journal so far (a run read twice counts twice).
    read_from_journal: u64,
    /// A run that ended was read and its row is not on disk yet; a request that failed after
    /// reading it leaves this for the next one.
    unwritten: bool,
    /// How many times the kept rows were written to disk so far.
    written_to_disk: u64,
}

/// A text that stands for an exact UTF-16 string lives only as long as its process
/// (`projection_legacy_strings`): a run whose facts carry one is never kept on disk.
const PROCESS_ONLY_TEXT: &str = "fn3-opaque-";

/// The facts of an ended run as they are kept on disk (28 Nov 2026). `None`: not kept, read
/// from the journal at the next start: a run still open (it will change), a row that failed,
/// facts that carry a process-only text.
fn kept_facts(run: &HistoryRun) -> Option<Value> {
    if !run.terminal {
        return None;
    }
    let row = run.row.as_ref().ok()?;
    let facts = json!({"start": run.start.as_ref().map(|event| &event.value), "row": row});
    (!serde_json::to_string(&facts).ok()?.contains(PROCESS_ONLY_TEXT)).then_some(facts)
}

/// A kept run, back from disk. Only what `kept_facts` writes is accepted.
fn run_from_kept(
    count: u64,
    epoch: u64,
    facts: &Value,
    shadows: &std::sync::Arc<crate::projection_legacy_strings::ShadowStrings>,
) -> Option<HistoryRun> {
    let start = match &facts["start"] {
        Value::Null => None,
        start @ Value::Object(_) => Some(WireEvent::new(start.clone(), shadows.clone())),
        _ => return None,
    };
    let row = facts.get("row")?.clone();
    Some(HistoryRun { count, epoch, start, terminal: true, row: Ok(row) })
}

#[cfg(test)]
#[test]
fn an_ended_run_goes_to_disk_and_comes_back_the_same_and_an_open_one_is_not_kept() {
    let shadows = std::sync::Arc::new(crate::projection_legacy_strings::ShadowStrings::default());
    let start = json!({"runId": "run_a", "kind": "run.started", "payload": {"workspace": {"rootRef": "local:C:/Work/A"}}});
    let row = json!({"item": {"runId": "run_a", "title": "a title"}, "workspaceRoot": "c:/work/a"});
    let ended = |start: Option<Value>, row: AgentResult<Value>| HistoryRun {
        count: 7,
        epoch: 3,
        start: start.map(|value| WireEvent::new(value, shadows.clone())),
        terminal: true,
        row,
    };
    let facts = kept_facts(&ended(Some(start.clone()), Ok(row.clone()))).expect("an ended run is kept");
    let back = run_from_kept(7, 3, &serde_json::from_str(&facts.to_string()).unwrap(), &shadows).expect("and comes back");
    assert_eq!((back.count, back.epoch, back.terminal), (7, 3, true));
    assert_eq!(back.start.map(|event| event.value), Some(start.clone()));
    assert_eq!(back.row.unwrap(), row);
    // A run with no attested start and a row that says "not listed" are kept as they are.
    let facts = kept_facts(&ended(None, Ok(Value::Null))).unwrap();
    let back = run_from_kept(7, 3, &facts, &shadows).unwrap();
    assert!(back.start.is_none() && back.row.unwrap().is_null());
    // Not kept: a run still open, a row that failed, a text only this process can read.
    let mut open = ended(Some(start.clone()), Ok(row.clone()));
    open.terminal = false;
    assert!(kept_facts(&open).is_none());
    assert!(kept_facts(&ended(Some(start.clone()), Err(AgentError::new(500, "row_failed", "row_failed")))).is_none());
    assert!(kept_facts(&ended(Some(start), Ok(json!({"item": {"title": "\u{001f}fn3-opaque-00ff"}})))).is_none());
    // Not accepted back: anything `kept_facts` does not write.
    assert!(run_from_kept(7, 3, &json!({"start": "run.started", "row": {}}), &shadows).is_none());
    assert!(run_from_kept(7, 3, &json!({"start": null}), &shadows).is_none());
}

/// One cache per journal: a run's committed events never change while its
/// count does not.
fn history_cache(store: &crate::RuntimeStore) -> std::sync::MutexGuard<'static, HistoryKept> {
    use std::sync::{Mutex, OnceLock};
    type Caches = Mutex<std::collections::HashMap<std::path::PathBuf, &'static Mutex<HistoryKept>>>;
    static CACHES: OnceLock<Caches> = OnceLock::new();
    let cache = *CACHES
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .entry(store.journal_root().to_owned())
        .or_insert_with(|| Box::leak(Box::default()));
    cache.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Only an ended run is kept on disk (it never changes again), so the file is written when a run
/// that ended was read, not on every event of a run at work. Facts worked out before the
/// journal's past was last rewritten (a compaction, expired archive details) are left out: the
/// next start reads those runs from the journal. A write that fails costs the next start its
/// speed and nothing else.
fn keep_ended_runs(store: &crate::RuntimeStore) {
    let mut cache = history_cache(store);
    if !std::mem::take(&mut cache.unwritten) {
        return;
    }
    let epoch = store.history_epoch();
    let rows = cache
        .runs
        .iter()
        .filter(|(_, run)| run.epoch == epoch)
        .filter_map(|(id, run)| Some((id.clone(), run.count, kept_facts(run)?)))
        .collect();
    cache.written_to_disk += 1;
    let _ = store.save_history_rows(epoch, rows);
}

fn not_authorized(error: &AgentError) -> bool {
    error.status == 403
        || error.status == 404
        || matches!(
            error.code.as_str(),
            "codevalanche_agent_run_caller_required"
                | "codevalanche_agent_run_workspace_root_mismatch"
                | "codevalanche_agent_run_workspace_not_authorized"
        )
}

fn raw_json(status: u16, raw: String, headers: &[(&str, &str)]) -> AgentResponse {
    let mut map = BTreeMap::from([("content-type".to_owned(), "application/json".to_owned())]);
    for (key, value) in headers {
        map.insert((*key).to_owned(), (*value).to_owned());
    }
    AgentResponse {
        status,
        headers: map,
        body: raw.into_bytes(),
    }
}

struct RunningWorkRead {
    payload: Value,
    shadows: Option<std::sync::Arc<crate::projection_legacy_strings::ShadowStrings>>,
}

impl RunningWorkRead {
    fn stringify(&self, value: &Value) -> String {
        stringify_running(value, self.shadows.as_deref())
    }

    fn etag(&self) -> String {
        history::running_etag(&self.payload, &|value| self.stringify(value))
    }
}

fn stringify_running(value: &Value, shadows: Option<&crate::projection_legacy_strings::ShadowStrings>) -> String {
    match shadows {
        Some(shadows) => crate::projection_legacy_strings::encode(value, shadows),
        None => codevalanche_projects::fs::json_stringify(value, false),
    }
}

impl RunsService {
    /// The two list routes and the start POST (`start.rs`). `None` for every
    /// other path.
    pub(super) fn dispatch_list(
        &self,
        ctx: &AgentContext,
        request: &AgentRequest,
        lease: &dyn RequestLease,
    ) -> Option<AgentResponse> {
        let path = request.path.as_str();
        if path != RUNS_PATH && path != RUNNING_PATH {
            return None;
        }
        let route = crate::http::routes::route_for(path)?;
        if request.method == "OPTIONS" {
            let mut response = AgentResponse {
                status: 204,
                headers: Default::default(),
                body: vec![],
            };
            response
                .headers
                .insert("allow".into(), route.definition.allowed_methods().join(", "));
            return Some(response);
        }
        if route.definition.action(&request.method).is_none() {
            return Some(AgentResponse {
                status: 405,
                headers: Default::default(),
                body: vec![],
            });
        }
        let head = request.method == "HEAD";
        let method = if head { "GET" } else { request.method.as_str() };
        if method == "POST" && path == RUNS_PATH {
            return match self.start(ctx, request, lease) {
                Ok(answer) => answer,
                Err(error) => Some(super::start::start_failure(error)),
            };
        }
        if method != "GET" {
            return None;
        }
        let answer = lease.assert_current().and_then(|_| {
            if path == RUNS_PATH {
                self.history_list(ctx, request).map(Some)
            } else {
                self.running_list(ctx, request)
            }
        });
        let mut response = match answer {
            Ok(None) => return None,
            Ok(Some(response)) => response,
            Err(error) => reply(500, json!({"ok":false,"error":error.message,"runs":[]}), true),
        };
        if head {
            response.body.clear();
        }
        Some(response)
    }

    /// `buildCodevalancheDesktopScopedRunHistory` and its route envelope.
    fn history_list(&self, ctx: &AgentContext, request: &AgentRequest) -> AgentResult<AgentResponse> {
        let query: serde_json::Map<String, Value> = request
            .query
            .iter()
            .map(|(k, v)| (k.clone(), Value::String(v.clone())))
            .collect();
        let query = Value::Object(query);
        let parsed = edge::schema(history_contract::QUERY, &query, history_contract::INVALID_QUERY, None, &[]);
        if parsed["ok"] != true {
            return Ok(history_contract::invalid_query(&parsed["body"]));
        }
        Ok(self.history_list_page(ctx, &query).unwrap_or_else(history_contract::failure))
    }

    fn history_list_page(&self, ctx: &AgentContext, query: &Value) -> AgentResult<AgentResponse> {
        let workspace_root = query["workspaceRoot"].as_str();
        let capability = query["capabilityId"].as_str();
        let filter = history::normalize_root(workspace_root);
        let store = &self.runtime.store;
        // Owner, 9 Nov 2026 (1.1.41: 10 s with nothing to say why): a slow
        // answer leaves one run-trace line with what each step cost.
        let began = std::time::Instant::now();
        let read_before = history_cache(store).read_from_journal;
        let mut phases = serde_json::Map::new();
        let mut mark = |name: &str, at: &mut std::time::Instant| {
            phases.insert(name.to_owned(), json!(at.elapsed().as_millis() as u64));
            *at = std::time::Instant::now();
        };
        let mut at = began;
        // Owner, 8 Nov 2026 (1.1.36 slow, 4 GB): this route read every run's
        // events on every conversation open, one walk of the whole journal
        // per run once histories stopped being pinned. Each run is now read
        // once per change of its event count, in one walk for all that
        // changed, and its start, end and row are kept (a few MB); the
        // decisions below are the same, from the same events.
        // 28 Nov 2026: the ids, folders and start times are read borrowed from the index (no
        // projection is copied), and the runs of other projects are left out before anything is
        // read from the journal. `limit` (optional) keeps the newest runs only.
        let limit = query["limit"].as_str().and_then(|text| text.parse::<usize>().ok()).filter(|limit| *limit > 0);
        let mut listed = Vec::new();
        store.for_each_listed_run_header(|state| {
            if let Some(id) = state["runId"].as_str() {
                listed.push(ListedRun {
                    id: id.to_owned(),
                    root: state["workspace"]["rootRef"].as_str().and_then(root_of_ref),
                    started_ms: state["startedAt"].as_str().and_then(crate::journal_compaction::parse_iso),
                });
            }
        })?;
        let ids: Vec<String> = history_scope(listed, filter.as_deref(), limit);
        let refresh = |ids: &mut dyn Iterator<Item = &String>| -> AgentResult<()> {
            let mut cache = history_cache(store);
            // 28 Nov 2026 (Maintainer's PC: the first request of every start read the whole journal,
            // 10 to 26 s and up to +887 MB): what the process before this one kept on disk is
            // asked for once. The journal vouches for each kept run; a run it does not vouch
            // for, and any run whose count moved, is read from the journal below, as before.
            let epoch = store.history_epoch();
            if !cache.asked_disk {
                // `Err`: the journal is still being verified and cannot vouch yet; asked again
                // at the next request.
                if let Ok(kept) = store.load_history_rows() {
                    cache.asked_disk = true;
                    if let Some(kept) = kept {
                        let shadows = store.wire_shadows()?;
                        for (id, count, facts) in kept {
                            if cache.runs.contains_key(&id) {
                                continue;
                            }
                            if let Some(run) = run_from_kept(count, epoch, &facts, &shadows) {
                                cache.runs.insert(id, run);
                            }
                        }
                    }
                }
            }
            let mut stale = std::collections::HashSet::new();
            for id in ids {
                if cache.runs.get(id).map(|run| run.count) != Some(store.head_sequence(id)?) {
                    stale.insert(id.clone());
                }
            }
            if stale.is_empty() {
                return Ok(());
            }
            cache.read_from_journal += stale.len() as u64;
            // Each run is folded into its few kept facts as soon as it is
            // read; its events are dropped before the next run's arrive.
            let folded = store.fold_runs_for_wire(&stale, |_, events| {
                let start = attested_start(&events).map(|_| events[0].clone());
                let ended = terminal(&events);
                let count = events.len() as u64;
                let values: Vec<Value> = events.into_iter().map(|e| e.value).collect();
                let row = history::row(&values);
                (HistoryRun { count, epoch: 0, start, terminal: ended, row }, attachment_delivery::receipt_events(values))
            })?;
            for (run_id, (mut run, receipt_events)) in folded {
                // Signature verification acquires the store lock used by the fold itself.
                if let (Ok(row), Some(events)) = (&mut run.row, receipt_events) {
                    if let Some(references) = attachment_delivery::confirmed_references(
                        &run_id, events, &|signed| store.verify_accepted_attachment_manifest(signed),
                    ) {
                        row["item"]["confirmedAttachments"] = references;
                    }
                }
                cache.unwritten |= run.terminal;
                run.epoch = epoch;
                cache.runs.insert(run_id, run);
            }
            Ok(())
        };
        mark("list", &mut at);
        refresh(&mut ids.iter())?;
        mark("refresh", &mut at);
        let mut admitted: Vec<(String, bool)> = vec![];
        let candidates: Vec<(String, crate::kernel::WireEvent, bool)> = {
            let cache = history_cache(store);
            ids.into_iter()
                .filter_map(|id| {
                    let run = cache.runs.get(&id)?;
                    let start = run.start.clone()?;
                    (filter.is_none() || start_root(&start.value) == filter).then(|| (id, start, run.terminal))
                })
                .collect()
        };
        let asked: Vec<(&str, &crate::kernel::WireEvent)> = candidates.iter().map(|(id, start, _)| (id.as_str(), start)).collect();
        let answers = self.runtime.authorize_run_starts(ctx, &asked);
        for ((id, _, ended), answer) in candidates.iter().zip(answers) {
            match answer {
                Ok(()) => admitted.push((id.clone(), *ended)),
                Err(error) if not_authorized(&error) => continue,
                Err(error) => return Err(error),
            }
        }
        mark("authorize", &mut at);
        // Recovery first, only for this tenant's admitted non-terminal runs.
        for (id, terminal) in &admitted {
            if !terminal {
                self.runtime.reconcile(ctx, id)?;
            }
        }
        mark("reconcile", &mut at);
        refresh(&mut admitted.iter().filter(|(_, terminal)| !terminal).map(|(id, _)| id))?;
        mark("refreshOpen", &mut at);
        // Once per request, after both reads: the whole file is signed and written again each time.
        keep_ended_runs(store);
        mark("keep", &mut at);
        let mut rows = vec![];
        let shadows = (!admitted.is_empty()).then(|| store.wire_shadows()).transpose()?;
        for (id, _) in &admitted {
            let row = match history_cache(store).runs.get(id) {
                Some(run) => run.row.clone()?,
                None => continue,
            };
            if !row.is_null() && history::matches_filters(&row, workspace_root, capability) {
                rows.push(row["item"].clone());
            }
        }
        rows.sort_by(history::compare);
        let response = history_contract::page(&rows, shadows.as_deref());
        mark("rows", &mut at);
        // How many runs this answer read from the journal: 0 or a few after a start that found
        // its kept rows, every run of the project after one that did not.
        let read_now = history_cache(store).read_from_journal;
        phases.insert("readFromJournal".into(), json!(read_now.saturating_sub(read_before)));
        if let Some(details) = slow_list_trace(began.elapsed(), phases, admitted.len()) {
            crate::runtime::run_trace::trace("runtime-store", "history_list.slow", details);
        }
        Ok(response)
    }

    /// For the restart test: how many runs this journal's history read from the journal so far.
    #[doc(hidden)]
    pub fn history_runs_read_from_journal(&self) -> u64 {
        history_cache(&self.runtime.store).read_from_journal
    }

    /// For the tests: how many times this journal's kept rows were written to disk so far.
    #[doc(hidden)]
    pub fn history_rows_written_to_disk(&self) -> u64 {
        history_cache(&self.runtime.store).written_to_disk
    }

    /// For the restart test: what a process that just started knows about the history, which
    /// is nothing in memory; the file on disk stays.
    #[doc(hidden)]
    pub fn forget_history_kept_in_memory(&self) {
        let mut cache = history_cache(&self.runtime.store);
        let (read_from_journal, written_to_disk) = (cache.read_from_journal, cache.written_to_disk);
        *cache = HistoryKept { read_from_journal, written_to_disk, ..Default::default() };
    }

    fn worker_active(&self, id: &str) -> bool {
        // `isRunWorkerActive`: a worker of this process, or a durable lease that
        // is live or cannot be told ("cannot tell" folds into true).
        self.runtime.run_worker_active(id)
    }

    /// `GET /agent/running`.
    ///
    /// Rows with a workspace root are labelled from that project's automation
    /// run ledger (`readAutomationOriginsForRoots`), read natively from the
    /// project's metadata storage root (see `automation_origins`).
    fn running_list(&self, ctx: &AgentContext, request: &AgentRequest) -> AgentResult<Option<AgentResponse>> {
        let running = match self.read_running_work(ctx, false) {
            Ok(running) => running,
            Err(error) => return Ok(Some(running_contract::respond_running_failure(&error.message))),
        };
        let etag = running.etag();
        let if_none_match = request
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("if-none-match"))
            .map(|(_, v)| v.as_str());
        Ok(Some(running_contract::respond_running(
            &running.payload,
            &etag,
            if_none_match,
            |value| running.stringify(value),
        )))
    }

    fn read_running_work(&self, ctx: &AgentContext, observation: bool) -> AgentResult<RunningWorkRead> {
        // THE ONE STARTUP RECONCILIATION OF THIS PROCESS (see
        // `runtime::startup_reconciliation`): awaited only when it is already
        // running or starts here because the latch is set; never the latch.
        {
            use crate::runtime::startup_reconciliation as startup;
            let env = std::env::var(startup::ENV).ok();
            self.runtime.schedule_startup_reconciliation(
                env.as_deref(),
                startup::CEILING_MS,
                startup::Options { sweep_worker_leases: true, ..Default::default() },
            );
        }
        let store = &self.runtime.store;
        let now_ms = self.runtime.clock.unix_ms() as i64;
        // 28 Nov 2026: the window asks this every 5 s, and each time every run's whole
        // projection was copied to learn the ids. The reply recovery (once per owner) lists the
        // runs itself when it is due; here only the ids are read.
        self.runtime.recover_finished_run_replies_at_startup(ctx, None);
        let ids = store.listed_run_ids()?;
        // A finished run is never a candidate: its summary says so without
        // reading its history (owner, 8 Nov 2026: this read every run).
        let ended: std::collections::HashSet<String> = store
            .run_summary_scopes()?
            .iter()
            .filter(|summary| summary["terminal"] == true)
            .filter_map(|summary| summary["runId"].as_str().map(str::to_owned))
            .collect();
        // Only what was committed since the last read of each run (22 Dec 2026: eight agents at
        // work on long turns cost 0.66 s a read, and it is asked again on every change).
        let mut kept = KeptRuns::of(store);
        let open = kept.read(store, ids.iter().map(String::as_str).filter(|id| !ended.contains(*id)))?;
        let (mut candidates, others): (Vec<_>, Vec<_>) = open.into_iter().partition(|(_, run)| {
            !observation || run.start().is_some_and(|start| observation::matches_session(ctx, start))
        });
        kept.keep(others);
        let shadows = candidates.last().map(|(_, run)| run.shadows().clone());
        let starts: BTreeMap<String, Option<String>> = candidates
            .iter()
            .map(|(id, run)| {
                (id.clone(), run.start().map(|start| text(&start["payload"]["workspace"]["id"]).to_owned()))
            })
            .collect();
        // `resolveCodevalancheRunningWorkSnapshot` asks each run's lease once.
        let answers = std::cell::RefCell::new(BTreeMap::<String, bool>::new());
        let probe = |id: &str| {
            if let Some(known) = answers.borrow().get(id) {
                return *known;
            }
            let active = self.worker_active(id);
            answers.borrow_mut().insert(id.to_owned(), active);
            active
        };
        let journal_verified = !candidates.is_empty() && store.last_committed_head().is_ok();
        let snapshot = history_running::running_from_candidates(
            &mut candidates, ids.len(), now_ms, history::STALE_AFTER_MS, &probe, journal_verified,
        )?;
        kept.keep(candidates);
        drop(kept);
        let mut items = vec![];
        for item in array(&snapshot["items"]) {
            let id = text(&item["runId"]);
            if !starts.get(id).is_some_and(Option::is_some) {
                continue;
            }
            match self.runtime.authorize_run(ctx, id) {
                Ok(()) => items.push(item.clone()),
                Err(error) if not_authorized(&error) => continue,
                Err(error) => return Err(error),
            }
        }
        // Read-only history can still supply the display row. Only a verified
        // journal can supply a revision for the approval on that row.
        if items.iter().any(|item| item.get("attentionRevision").is_some())
            && !store.runtime_truth().is_ok_and(|truth| truth["verification"]["verified"] == true)
        {
            for item in items.iter_mut().filter_map(Value::as_object_mut) {
                item.remove("attentionRevision");
            }
        }
        // The automation join, over the visible rows only. Each row is read
        // through the workspace its attested `run.started` names (the same one
        // its authorization just resolved), at that workspace's metadata
        // storage root: the project root, or the registry sidecar of an
        // adopted folder, exactly where Node's ledger resolves it. The ledger
        // is keyed by (workspace, root), never by the folder alone: several
        // projects may share a folder and each keeps its own ledger (ui-1141).
        let scope_of = |item: &Value| -> Option<String> {
            let root = item["workspaceRoot"].as_str().filter(|root| !root.is_empty())?;
            let workspace = starts.get(text(&item["runId"]))?.as_ref()?;
            Some(format!("{workspace}\0{root}"))
        };
        let scopes: Vec<Option<String>> = items.iter().map(scope_of).collect();
        let read_ledger = |scope: &str| -> Result<Vec<automation_origins::AutomationRun>, automation_origins::LedgerUnreadable> {
            let (id, root) = scope.split_once('\0').ok_or(automation_origins::LedgerUnreadable)?;
            match self.automation_ledgers.ledger_path(ctx, id, root)? {
                Some(path) => automation_origins::read_ledger(&path),
                None => Ok(vec![]),
            }
        };
        let roots: Vec<Option<&str>> = scopes.iter().map(Option::as_deref).collect();
        let origins = automation_origins::origins_for_roots(&roots, &read_ledger);
        automation_origins::apply(&mut items, &origins);
        // H97: candidates past the inactivity bound go to the one
        // settlement of this process for this tenant, without waiting.
        {
            use crate::runtime::{abandoned_settlement, startup_reconciliation as startup};
            let stale = items
                .iter()
                .filter(|item| item["liveness"] == "stale")
                .filter_map(|item| item["runId"].as_str().map(str::to_owned))
                .collect();
            let env = std::env::var(startup::ENV).ok();
            self.runtime.offer_abandoned_run_settlement(
                ctx,
                stale,
                env.as_deref(),
                startup::CEILING_MS,
                abandoned_settlement::Options::default(),
            );
        }
        // An interruption recorded by startup remains visible for recovery
        // without keeping the turn live. Settlement still uses age and lease.
        if observation {
            for item in items.iter_mut().filter(|item| item["status"] == "interrupted") {
                item["liveness"] = json!("stale");
                item["rescuedByWorkerLease"] = json!(false);
            }
        }
        let live = items.iter().filter(|i| i["liveness"] == "live").count();
        let stale = items.iter().filter(|i| i["liveness"] == "stale").count();
        let payload = running_contract::running_payload(
            snapshot["serverNowMs"].as_i64().unwrap_or(now_ms),
            snapshot["staleAfterMs"].as_i64().unwrap_or(history::STALE_AFTER_MS),
            &items,
            live,
            stale,
            snapshot["scanned"]["runs"].as_u64().unwrap_or(ids.len() as u64),
            snapshot["scanned"]["replayed"].as_u64().unwrap_or(0),
        );
        Ok(RunningWorkRead { payload, shadows })
    }
}
