//! L3: the journal housekeeping Node's `instrumentation.ts` started at boot,
//! which it stands down from once this process composes the native run
//! runtime (`CODEVALANCHE_NATIVE_AGENT_RUNTIME_OWNER=rust`).
//!
//! - The run step trace (`<userData>/logs/run-trace.log`,
//!   `codevalancheDesktopRunTrace.ts`): the runtime's lines go here.
//! - #171 parked Claude work (`claudeCliParkedWorkLedger.ts`): the process's
//!   one ledger, and its settlement right after the boot, never behind the
//!   Studio ("a resumed run that parks the same session would overwrite the
//!   record before it was settled").
//! - L3b, the journal's archive compaction (`codevalancheDesktopJournalCompactionSchedule.ts`):
//!   Node never prepares a journal this process owns, so it never plans one.
//! - L3b, the shell's own beat: the prompt-queue wake and the resume sweep of
//!   every local tenant, at the cadence of Node's background beat, which stops
//!   sending the wake once this process owns the journal; L4a, the agent wake-ups' beat attach
//!   (`agents_tools_wake::attach`).
use codevalanche_agent_runtime::{
    actors::parked::{self, NativeParkedLedger, ParkedTrace, ProcessLiveness},
    journal_compaction::{self, schedule},
    runtime::{background_resume, run_trace, NativeRuntime},
    AgentResult, RealClock, RuntimeStore,
};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};

/// `CODEVALANCHE_RUN_TRACE_LOG_RELATIVE_PATH`.
pub fn run_trace_path(values: &BTreeMap<String, String>) -> Option<PathBuf> {
    Some(super::agents_owners_quota::user_data(values)?.join("logs").join("run-trace.log"))
}

/// `process.kill(pid, 0)`: alive, or alive but not ours (EPERM); a process
/// that cannot be told keeps its record.
struct OsLiveness;
impl ProcessLiveness for OsLiveness {
    fn alive(&self, pid: u32) -> AgentResult<bool> {
        codevalanche_projects::recovery::process_alive(pid).ok_or_else(|| {
            codevalanche_agent_runtime::AgentError::new(503, "process_liveness_unknown", "process_liveness_unknown")
        })
    }
}
struct RunTrace;
impl ParkedTrace for RunTrace {
    fn trace(&self, run_id: &str, step: &str, details: Value) {
        run_trace::trace(run_id, step, details);
    }
}

/// The ledger this process's parked Claude children write to.
pub fn parked_ledger(values: &BTreeMap<String, String>) -> Option<Arc<NativeParkedLedger>> {
    let profile = super::agents_owners_quota::user_data(values)?;
    NativeParkedLedger::new(
        profile,
        std::process::id(),
        uuid::Uuid::new_v4().to_string(),
        Arc::new(RealClock),
        Arc::new(OsLiveness),
        Arc::new(RunTrace),
    )
    .ok()
    .map(Arc::new)
}

/// Called once the runtime has composed: installs the trace sink and the
/// parked ledger, then settles the records of processes that are gone on its
/// own thread.
pub fn start(values: &BTreeMap<String, String>) {
    if let Some(path) = run_trace_path(values) {
        run_trace::install(Arc::new(move |line: &str| {
            // Tracing must never become the failure it exists to explain.
            let _ = crate::server_error_journal::append_rotating(&path, line);
        }));
    }
    let Some(ledger) = parked_ledger(values) else {
        crate::logging::boot_event("native.fn3-parked-work", "unavailable", None);
        return;
    };
    parked::install_process_ledger(ledger.clone());
    let _ = std::thread::Builder::new().name("fn3-parked-settlement".into()).spawn(move || {
        let outcome = ledger.sweep();
        crate::logging::boot_event(
            "native.fn3-parked-work",
            if outcome.is_ok() { "ok" } else { "unavailable" },
            Some(serde_json::json!({ "dropped": outcome.as_ref().ok() })),
        );
    });
}

/// Called with the composed runtime: the compaction timer and the beat's
/// state (the beat itself starts once the shell's wake exists).
pub fn start_journal(
    values: &BTreeMap<String, String>,
    composed: &super::agents::ComposedRuntime,
    jar: Option<&Arc<crate::proxy::cookies::SessionCookieJar>>,
) {
    start_journal_compaction(&composed.runtime.store);
    let env: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let base = crate::native_route_extensions::agents::base_context(&env).map(|mut base| {
        base.authorization = Some(super::agents::runtime_tier(composed).authorization);
        base
    });
    if let Some(base) = &base {
        forget_deleted_chats_later(&composed.runtime.store, base.clone(), FORGET_DELETED_AFTER);
    }
    let _ = BEAT.set(Beat {
        runtime: composed.runtime.clone(),
        session: jar.map(|jar| super::shared::LiveSession::new(jar.clone(), values)),
        base,
        enabled: values.get("CODEVALANCHE_DESKTOP_BACKGROUND_SCHEDULER").map(|v| v.trim()) != Some("0"),
        tenants: scheduler_identity(values),
        user_data: super::agents_owners_quota::user_data(values),
    });
}

/// After the boot window: long enough for the app to settle first.
const FORGET_DELETED_AFTER: Duration = Duration::from_secs(60);

/// Delete chat is permanent (Maintainer, 24 Nov 2026): once per start, every chat
/// a tombstone names, in every local account, is named in the journal's
/// forgotten list, so the chats deleted before the journal could forget them
/// lose their text too. The compaction timer then does the work. The same
/// tombstones name what a deleted chat left outside its messages (its unsent
/// draft, the Claude Code home the app kept for it) and the record the AI
/// tool itself kept of it: those go here too.
fn forget_deleted_chats_later(store: &Arc<RuntimeStore>, base: codevalanche_projects::ProjectsContext, delay: Duration) -> Option<std::thread::JoinHandle<()>> {
    let store = Arc::downgrade(store);
    std::thread::Builder::new()
        .name("journal-forget-deleted".into())
        .spawn(move || {
            std::thread::sleep(delay);
            // The first copies for Undo made for a message that was never sent.
            let _ = codevalanche_fs_journal::turn::discard_unused_preparations(&base.profile_dir);
            let Some(store) = store.upgrade() else { return };
            let accounts = background_resume::scheduler_tenants(&base.storage_root)
                .into_iter()
                .map(|tenant| {
                    let mut projects = base.clone();
                    projects.tenant_id = tenant;
                    projects
                })
                .collect();
            forget_deleted_chats(&store, accounts);
        })
        .ok()
}

/// Remove project (Maintainer, 24 Nov 2026): the project's data folder is gone and
/// the ids of its chats are in the profile. After `delay` (its stopped runs
/// have written their last event by then) the account's deleted chats are
/// handled as at a start, so the journal's text and the AI tools' session
/// files of that project's chats do not wait for the next one.
pub(super) fn forget_deleted_chats_soon(mut account: codevalanche_projects::ProjectsContext, delay: Duration) -> Option<std::thread::JoinHandle<()>> {
    let store = Arc::downgrade(&super::agents::composed_journal()?);
    account.now = super::agents_automations::now_iso();
    std::thread::Builder::new()
        .name("journal-forget-project".into())
        .spawn(move || {
            std::thread::sleep(delay);
            let Some(store) = store.upgrade() else { return };
            forget_deleted_chats(&store, vec![account]);
        })
        .ok()
}

/// The deleted chats of the given accounts, everywhere outside their own
/// project folder: what they left in the profile, the AI tools' own session
/// files and rows, and their runs' text in the agent journal. "Deleted" is
/// every chat a tombstone names and every chat of a project in
/// `registry::deleted_project_chats`.
///
/// Public for a maintenance tool that removes projects the routes cannot see
/// (with the app closed): for each project it calls
/// `registry::remember_project_chats(ctx, id, <project>/.creator)`, deletes
/// the project's folder, then calls this once with one context per account
/// (`tenant_id` set, `profile_dir`, `home_dir` and `storage_root` of the
/// profile) and the journal's store. A project that still has its manifest
/// is not treated as deleted.
pub fn forget_deleted_chats(store: &RuntimeStore, accounts: Vec<codevalanche_projects::ProjectsContext>) {
    // Each deleted chat under the project it was deleted from: a chat id
    // alone is not a chat (every project has one called `default`).
    let mut chats = BTreeMap::<String, std::collections::BTreeSet<String>>::new();
    let (mut drafts, mut local_sessions, mut left_for_later) = (0, 0, 0);
    // Deleted projects whose chats' session files are all gone: once the
    // journal has their runs by name too, they leave the profile's list.
    let mut settled = Vec::new();
    for mut projects in accounts {
        projects.now = super::agents_automations::now_iso();
        let ctx = codevalanche_conversations::Context::new(projects);
        let deleted = codevalanche_conversations::archive::deletion::deleted_by_project(&ctx);
        for (project, ids) in &deleted {
            chats.entry(project.clone()).or_default().extend(ids.iter().cloned());
        }
        let swept = codevalanche_conversations::archive::elsewhere::sweep(&ctx);
        drafts += swept.drafts;
        local_sessions += swept.local_sessions;
        left_for_later += swept.left_for_later;
        let copies = super::fn4_conversation_mutation::forget_cli_copies(&ctx, &deleted);
        if copies.left_for_later == 0 {
            let gone = codevalanche_projects::registry::deleted_project_chats(&ctx.projects);
            settled.extend(gone.into_keys().filter(|project| deleted.contains_key(project)).map(|project| (ctx.projects.clone(), project)));
        }
    }
    if drafts + local_sessions + left_for_later > 0 {
        crate::logging::info("Leftovers of deleted chats erased", Some(serde_json::json!({ "drafts": drafts, "localSessions": local_sessions, "leftForLater": left_for_later })));
    }
    match store.forget_conversations(&chats) {
        Ok(runs) => {
            // The journal keeps the runs by name from here on: the projects'
            // chat ids are not needed any more.
            for (projects, project) in &settled {
                let _ = codevalanche_projects::registry::forget_deleted_project(projects, project);
            }
            if runs > 0 {
                crate::logging::info("Deleted chats named for the journal to forget", Some(serde_json::json!({ "chats": chats.values().map(std::collections::BTreeSet::len).sum::<usize>(), "runs": runs })));
                if let Err(error) = store.forget_now(super::fn4_conversation_mutation::FORGET_PASSES) {
                    crate::logging::warn("Journal pass for chats deleted earlier failed; the hourly pass retries.", Some(serde_json::json!({ "code": error.code })));
                }
            }
        }
        Err(error) => crate::logging::warn("Deleted chats not named in the journal.", Some(serde_json::json!({ "code": error.code }))),
    }
}

/// `scheduleCodevalancheDesktopJournalCompaction` over the owned journal, after
/// #182's retirement of a committed backup a killed pass left.
pub fn start_journal_compaction(store: &Arc<RuntimeStore>) {
    let started = Instant::now();
    let root = store.journal_root().to_owned();
    let _ = std::thread::Builder::new().name("fn3-journal-backups".into()).spawn(move || {
        let removed = journal_compaction::retire_committed_backups(&root);
        if removed > 0 {
            crate::logging::info("Journal compaction backups retired", Some(serde_json::json!({ "removed": removed })));
        }
    });
    let spawned = schedule::spawn(
        Arc::downgrade(store),
        schedule::SCHEDULE,
        Arc::new(move || started.elapsed() < background_resume::STARTUP_WINDOW),
        Arc::new(|warn, message, line| {
            if warn {
                crate::logging::warn(message, Some(line))
            } else {
                crate::logging::info(message, Some(line))
            }
        }),
    );
    crate::logging::boot_event("native.fn3-journal-compaction", if spawned.is_ok() { "ok" } else { "unavailable" }, None);
}

/// `CODEVALANCHE_DESKTOP_BACKGROUND_INITIAL_DELAY_MS` and `..._BEAT_INTERVAL_MS`.
pub const BEAT_INITIAL_DELAY: Duration = Duration::from_millis(15_000);
pub const BEAT_INTERVAL: Duration = Duration::from_millis(60_000);

struct Beat {
    runtime: Arc<NativeRuntime>,
    session: Option<super::shared::LiveSession>,
    base: Option<codevalanche_projects::ProjectsContext>,
    enabled: bool,
    tenants: bool,
    /// The profile whose wake-up store the beat re-arms.
    user_data: Option<std::path::PathBuf>,
}
static BEAT: OnceLock<Beat> = OnceLock::new();

/// `readCodevalancheDesktopSchedulerIdentityRefusal(env) === null`: the tenant
/// passes run as the scheduler identity in local-owner mode only.
pub fn scheduler_identity(values: &BTreeMap<String, String>) -> bool {
    values.get("CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH").map(String::as_str) != Some("1")
        && values
            .get("CODEVALANCHE_DESKTOP_SCHEDULER_IDENTITY")
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("local-owner"))
}

/// Only suppress the timer's wake on proof of emptiness. A missing owner,
/// unreadable ledger or ambiguous row needs the normal authenticated route.
/// A process-local work index alone cannot prove emptiness after a restart.
fn queue_needs_wake(
    base: Option<&codevalanche_projects::ProjectsContext>,
    owner: Option<(String, String)>,
) -> bool {
    use codevalanche_agent_runtime::workspace::queue_ledger_files as files;
    let (Some(base), Some((tenant_id, owner_id))) = (base, owner) else { return true };
    if tenant_id.is_empty() || owner_id.is_empty() {
        return true;
    }
    let ctx = codevalanche_projects::ProjectsContext { tenant_id, owner_id, ..base.clone() };
    codevalanche_projects::registry::prompt_queue_may_need_wake(&ctx, |directory| {
        files::work_hint(directory, None).map_or(true, |hint| {
            hint.is_some_and(|h| h.unattributed || h.conversations.iter().any(|(_, may_hold)| *may_hold))
        })
    }).unwrap_or(true)
}

/// One beat: the prompt-queue wake with the shell's current session, then,
/// as the scheduler identity, the resume sweep of every local tenant.
/// Returns the tenants swept.
pub fn beat_once(
    runtime: &Arc<NativeRuntime>,
    base: Option<&codevalanche_projects::ProjectsContext>,
    tenants: bool,
    owner: Option<(String, String)>,
    wake: &dyn Fn(),
) -> Vec<String> {
    if queue_needs_wake(base, owner) {
        wake();
    }
    match base {
        Some(base) if tenants => runtime
            .sweep_scheduler_tenants(base)
            .into_iter()
            .map(|(tenant, report)| {
                // A sweep that met a paused run says what it did with it, so a
                // run that never resumes can be explained from the log alone.
                // The QA lanes log every sweep.
                if report.candidates > 0 || report.refusal.is_some() || crate::playlist_mode::current().is_some() {
                    crate::logging::info(
                        "background resume sweep",
                        Some(serde_json::json!({ "tenant": tenant, "report": report.to_json() })),
                    );
                }
                tenant
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// "Reia singură" (Maintainer, 16 Nov 2026): one pass of the runtime's
/// restart-resume over the process's parked ledger, as the beat's tenants
/// (local-owner mode only, like the resume sweep). Each conversation whose
/// background work the app's restart stopped gets one turn that tells its
/// agent what stopped; the Missions engine vetoes agents the owner or the
/// Coordinator stopped, closed or deleted. A turn the app's closing cut in
/// the middle (the run reconciled `interrupted` at this start) gets the same
/// one turn, with the engine's veto for that run. Returns what it did.
pub fn restart_resume_once(
    runtime: &Arc<NativeRuntime>,
    base: Option<&codevalanche_projects::ProjectsContext>,
    tenants: bool,
) -> Vec<codevalanche_agent_runtime::runtime::restart_resume::ResumeOutcome> {
    let (Some(base), true, Some(ledger)) = (base, tenants, parked::process_ledger()) else {
        return Vec::new();
    };
    let tenant_ids = background_resume::scheduler_tenants(&base.storage_root);
    let scope = codevalanche_agent_runtime::runtime::restart_resume::ResumeScope {
        base,
        tenants: &tenant_ids,
        veto: &super::missions::veto_restart_resume,
        // A turn the app's closing cut in the middle is resumed the same way.
        interrupted_veto: Some(&super::missions::veto_interrupted_restart_resume),
    };
    let outcomes = runtime.resume_work_stopped_by_restart(&ledger, &scope).unwrap_or_default();
    for outcome in outcomes.iter().filter(|o| o.outcome != "deferred") {
        crate::logging::info(
            "restart resume",
            Some(serde_json::json!({"outcome": outcome.outcome, "runId": outcome.run_id})),
        );
    }
    outcomes
}

/// Starts the beat on its own thread, once, when the runtime composed and
/// `CODEVALANCHE_DESKTOP_BACKGROUND_SCHEDULER` is not "0".
pub fn start_beat(wake: Arc<dyn Fn() + Send + Sync>) -> bool {
    crate::proxy::slow_answers::start_boot_memory_samples();
    if let Some(beat) = BEAT.get() {
        crate::logging::info(
            "background beat",
            Some(serde_json::json!({
                "enabled": beat.enabled,
                "resumeSweep": beat.tenants && beat.base.is_some(),
            })),
        );
    }
    let Some(beat) = BEAT.get().filter(|beat| beat.enabled) else { return false };
    std::thread::Builder::new()
        .name("fn3-shell-beat".into())
        .spawn(move || {
            std::thread::sleep(BEAT_INITIAL_DELAY);
            loop {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let owner = beat.session.as_ref().and_then(super::shared::LiveSession::local_owner);
                    beat_once(&beat.runtime, beat.base.as_ref(), beat.tenants, owner, &*wake)
                }));
                // "Reia singură": background work the restart stopped is
                // picked up by its agent, once, without the owner writing.
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    restart_resume_once(&beat.runtime, beat.base.as_ref(), beat.tenants)
                }));
                // `attachCodevalancheWakeBeatSession`: the beat's owner may
                // deliver the agent's wake-ups, and saved ones are re-armed.
                if let Some(base) = beat.base.as_ref() {
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        super::agents_tools_wake::attach(beat.user_data.as_deref(), base)
                    }));
                }
                // FN-7 L7a: the automation tick and archive pass Node's beat ran.
                let _ = std::panic::catch_unwind(super::agents_automations::beat_once);
                // Missions v2: the watchdog keeps running if its poll thread died.
                let _ = std::panic::catch_unwind(super::missions::beat_once);
                std::thread::sleep(BEAT_INTERVAL);
            }
        })
        .is_ok()
}

#[cfg(test)]
#[path = "agents_upkeep_tests.rs"]
mod tests;
