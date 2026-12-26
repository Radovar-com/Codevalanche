//! One durable owner/index per canonical journal path. Admission and publication
//! are serialized; the writer's committed acknowledgment is the publication boundary.
use crate::{kernel, projection::*, AgentError, AgentResult};
use codevalanche_agent_durable_writer::{Admission, WriterClient};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard, OnceLock, Weak},
    time::Duration,
};
#[path = "store_catalog.rs"]
mod catalog;
#[path = "store_window.rs"]
mod window;
pub use window::RunWindow;
#[path = "store_live.rs"]
mod live;
#[path = "store_opening_cost.rs"]
mod opening_cost;
#[path = "store_send_prompts.rs"]
mod send_prompts;
use send_prompts::{studio_send_scope, SendPromptIndex};
#[path = "store_snapshot.rs"]
mod snapshot;
#[path = "store_details.rs"]
mod details;
#[cfg(test)]
#[path = "store_snapshot_tests.rs"]
mod state_snapshot_tests;
#[cfg(test)]
#[path = "store_private_history_tests.rs"]
mod private_history_tests;
#[path = "store_history_rows.rs"]
mod history_rows;
#[path = "store_compaction_head.rs"]
mod compaction_head;
#[path = "store_staged_replay.rs"]
mod staged_replay;
pub(crate) use staged_replay::{Published, StagedReplay, Swapped, VerifiedSwap, CHECK_CANCELLED};
#[path = "store_group.rs"]
mod group;
pub(crate) use group::{groupable, MAX_GROUP as MAX_STORE_GROUP};
#[path = "store_run_alerts.rs"]
mod run_alerts;
pub use run_alerts::RunAlert;
#[path = "store_confirmed_runs.rs"]
pub(crate) mod confirmed_runs;
#[derive(Clone)]
pub struct JournalConfig {
    pub root_dir: PathBuf,
    pub owner_id: String,
    pub external_key: Option<PathBuf>,
    pub created_at: String,
}
struct RunIndex {
    events: Vec<Value>,
    event_count: usize,
    history_loaded: bool,
    summary: Value,
    projection: kernel::WireProjection,
    details: Option<details::Details>,
    validation: kernel::ValidationState,
    policy_opaque: bool,
    /// L6a: a Projects control stream (`project-control:<sha256>`), never a run.
    control: bool,
    /// This run's entry in the last snapshot, while it still matches.
    snapshot_part: Option<snapshot::CachedPart>,
}
struct Index {
    runs: Vec<(String, RunIndex)>,
    positions: HashMap<String, usize>,
    /// Includes control streams. Counts only events folded into this index.
    total_events: u64,
    ids: HashMap<String, u64>,
    unavailable: Option<AgentError>,
    closing: bool,
    /// Last checkpoint attempt, including a refused cache. Avoid retrying a
    /// persistent cache failure after every single durable append.
    snapshot_at: u64,
    // Compaction can replace the index without changing the event count.
    snapshot_order: u64,
    snapshot_status: &'static str,
    snapshot_metrics: snapshot::Metrics,
    /// When this process last began a periodic snapshot; see `MIN_SPACING`.
    snapshot_begun: Option<std::time::Instant>,
    migrate_on_verification: bool,
    send_prompts: Option<SendPromptIndex>,
}
pub struct RuntimeStore {
    config: JournalConfig,
    pub(crate) expiry_check: Mutex<Option<crate::journal_compaction::ExpiryCheck>>,
    /// SHA-256 of the old-format state cache this owner restored from, kept
    /// for the one v3 upgrade after the journal verifies (`upgrade_verified_snapshot`).
    opened_old_cache: Mutex<Option<[u8; 32]>>,
    writer: Option<WriterClient>,
    index: Mutex<Index>,
    legacy: crate::store_archive::LegacyReader,
    opening_truth: Value,
    /// The runs this process found when it opened the journal. A history
    /// rewrite (compaction, expiry) moves index positions but never renames
    /// a run, so these ids stay proof for the whole session.
    opening_runs: std::collections::HashSet<String>,
    /// Speed audit item 4 (2026-11-08): what each step of this opening cost.
    opening_cost: Value,
    live: Mutex<live::LiveOriginals>,
    /// Each run's first committed event, once read (`first_events_for_wire`).
    first_events: Mutex<HashMap<String, Value>>,
    /// See `history_epoch` (`store_history_rows.rs`).
    history_epoch: std::sync::atomic::AtomicU64,
    confirmed_runs: confirmed_runs::ConfirmedRunsWake,
    alerts: run_alerts::RunAlerts,
    pub(crate) run_wakes: crate::sse::wake::RunWakes,
    /// What the active-agents list read of each run.
    pub(crate) run_reads: crate::http::runs::running_read::RunReads,
    /// What the handoff history found in ended runs.
    pub(crate) handoff_facts: crate::runtime::plan_stores::handoff_facts::HandoffFacts,
}
static OWNERS: OnceLock<Mutex<HashMap<PathBuf, Weak<RuntimeStore>>>> = OnceLock::new();
impl RuntimeStore {
    /// Whether the run was already in the journal when this process opened
    /// it (a previous process admitted it), even after a history rewrite.
    pub(crate) fn run_predates_open(&self, id: &str) -> AgentResult<bool> {
        Ok(self.opening_runs.contains(id))
    }

    /// Desktop live streams only. Canonical state, public reads and authority
    /// retain the committed masked record; a failed overlay falls back to it.
    pub(crate) fn encode_live_event(&self, event: &kernel::WireEvent) -> String {
        if event.value["kind"] == "run.started" && event.value["payload"].get("studioSendV1").is_some() {
            let mut value = event.value.clone();
            kernel::remove_private_studio_send(&mut value);
            return kernel::WireEvent::new(value, event.shadows.clone()).json_stringify();
        }
        let canonical = event.json_stringify();
        self.live
            .lock()
            .ok()
            .and_then(|mut live| {
                live.encode(
                    &event.value,
                    &canonical,
                    crate::RuntimeClock::unix_ms(&crate::RealClock),
                )
            })
            .unwrap_or(canonical)
    }
    /// What each step of this store's opening cost, in fixed numbers only:
    /// the boot record prints it so a slow start names its step.
    pub fn opening_cost(&self) -> Value {
        self.opening_cost.clone()
    }
    /// The opening verification carried by the canonical owner, matching the
    /// desktop runtime's cached deps. This is not fresh filesystem verification.
    pub fn runtime_truth(&self) -> AgentResult<Value> {
        // Verification diagnostics remain observable after a background failure;
        // ordinary reads and every authority API still pass through lock().
        let index = self.index.lock().map_err(|_| unknown())?;
        if let Some(error) = &index.unavailable {
            return Err(error.clone());
        }
        let mut truth = self.opening_truth.clone();
        // Fixed codes only: cache diagnostics never carry event content, paths,
        // signatures, identifiers or the underlying filesystem error text.
        truth["snapshotCache"] = json!({"state": index.snapshot_status,
            "rawBytes":index.snapshot_metrics.raw_bytes,
            "compressedBytes":index.snapshot_metrics.compressed_bytes});
        if let Some(writer) = &self.writer {
            use codevalanche_agent_durable_writer::VerificationStatus;
            match writer.verification_status() {
                VerificationStatus::Verified => {
                    writer.last_committed_head().map_err(AgentError::from)?;
                    truth["truthMode"] = json!("durable");
                    truth["verification"]["verified"] = json!(true);
                    truth["verification"]["state"] = json!("clean");
                    truth["verification"]["reason"] = Value::Null;
                    truth["verification"]["verifiedCount"] =
                        truth["verification"]["totalCount"].clone();
                }
                status => {
                    truth["truthMode"] = json!("invalid-for-mutation");
                    truth["verification"]["verified"] = json!(false);
                    truth["verification"]["verifiedCount"] = json!(0);
                    let (state, reason) = match status {
                        VerificationStatus::Pending => {
                            ("pending", "journal_full_verification_pending".to_owned())
                        }
                        VerificationStatus::Running => {
                            ("verifying", "journal_full_verification_pending".to_owned())
                        }
                        VerificationStatus::Failed(reason) => ("failed", reason),
                        VerificationStatus::Cancelled => {
                            ("cancelled", "journal_verification_cancelled".to_owned())
                        }
                        VerificationStatus::Verified => unreachable!(),
                    };
                    truth["verification"]["state"] = json!(state);
                    truth["verification"]["reason"] = json!(reason);
                }
            }
        }
        Ok(truth)
    }
    pub fn start_background_verification(&self) -> Result<(), String> {
        self.writer
            .as_ref()
            .map_or(Ok(()), |writer| writer.start_full_verification())
    }
    /// What runs once when the started background verification settles; `true` when the journal
    /// verified. For the boot timeline and for telling the window to read again.
    pub fn on_background_verification_settled(self: &Arc<Self>, hook: impl FnOnce(bool) + Send + 'static) {
        if let Some(writer) = &self.writer {
            let migrate = self.index.lock().ok()
                .filter(|index| index.migrate_on_verification)
                .map(|_| Arc::downgrade(self));
            writer.on_verification_settled(move |status| {
                let verified = matches!(status, codevalanche_agent_durable_writer::VerificationStatus::Verified);
                hook(verified);
                // This callback can run on the writer. Never ask it synchronously
                // for a snapshot ticket here or keep the owner alive until boot.
                if let Some(owner) = migrate.filter(|_| verified) {
                    let _ = std::thread::Builder::new().name("journal-snapshot-upgrade".into()).spawn(move || {
                        if let Some(store) = owner.upgrade() {
                            store.upgrade_verified_snapshot();
                        }
                    });
                }
            });
        }
    }
    pub fn cancel_background_verification(&self) {
        if let Some(writer) = &self.writer {
            writer.cancel_verification();
        }
    }
    pub fn sign_accepted_attachment_manifest(&self, checkpoint: &Value) -> AgentResult<Value> {
        let _index = self.lock()?;
        if self.writer.is_none() {
            return Err(AgentError::new(
                503,
                "attachment_manifest_signed_journal_required",
                "attachment_manifest_signed_journal_required",
            ));
        }
        self.require_verified()?;
        self.legacy
            .attachment_authority()?
            .sign_accepted_attachment_manifest(checkpoint)
            .map_err(AgentError::from)
    }
    pub fn verify_accepted_attachment_manifest(&self, signed: &Value) -> bool {
        let Ok(_index) = self.lock() else {
            return false;
        };
        self.require_verified().is_ok()
            && self.writer.is_some()
            && self
                .legacy
                .attachment_authority()
                .is_ok_and(|authority| authority.verify_accepted_attachment_manifest(signed))
    }
    /// Canonical storage identity for sibling native receipts and worker leases.
    pub fn journal_root(&self) -> &std::path::Path {
        &self.config.root_dir
    }
    pub fn owner_id(&self) -> &str {
        &self.config.owner_id
    }
    /// A scheduling hint for an already checked generation. Full walks still authorize rewrites.
    pub(crate) fn unchanged_terminal_eligibility(&self, head: &Value, terminal: &HashMap<String, u64>, cutoff: i64) -> AgentResult<bool> {
        let index = self.lock()?;
        let current = self.writer.as_ref().ok_or_else(unsigned_mutation)?.last_committed_head()?;
        if current.document() != head || head["eventCount"] != snapshot::event_count(&index) {
            return Ok(false);
        }
        let mut matched = 0;
        for (id, run) in &index.runs {
            if run.summary["terminal"] != true { continue; }
            match terminal.get(id) {
                Some(&revision) if revision == run.event_count as u64 => matched += 1,
                // Compare newly finished runs again on every changed-head tick until they age in.
                None if run.summary["lastTs"].as_str().and_then(crate::journal_compaction::parse_iso)
                    .is_some_and(|at| at > cutoff) => {}
                _ => return Ok(false),
            }
        }
        Ok(matched == terminal.len())
    }
    pub(crate) fn archive_facts(&self,stamp:&str)->Option<crate::journal_compaction::walk::ArchiveFacts> {
        self.legacy.archive_facts(stamp)
    }
    pub(crate) fn remember_archive_facts(&self,facts:crate::journal_compaction::walk::ArchiveFacts) {
        self.legacy.remember_archive_facts(facts)
    }
    pub(crate) fn release_archive_facts(&self) {
        self.legacy.release_archive_facts()
    }
    pub fn open(config: JournalConfig) -> AgentResult<Arc<Self>> {
        Self::open_inner(config, false)
    }
    /// Explicit desktop cache path. The caller owns the first-visible-frame
    /// gate and starts full verification; this constructor may return Pending.
    /// Headless consumers retain the eager verified `open` contract.
    pub fn open_for_desktop(config: JournalConfig) -> AgentResult<Arc<Self>> {
        Self::open_inner(config, true)
    }
    fn open_inner(mut config: JournalConfig, provisional: bool) -> AgentResult<Arc<Self>> {
        if !config.root_dir.is_absolute() {
            return Err(AgentError::new(
                400,
                "journal_open_invalid",
                "Journal root must be absolute.",
            ));
        }
        let owners = OWNERS.get_or_init(|| Mutex::new(HashMap::new()));
        let mut owners = owners.lock().map_err(|_| unknown())?;
        // Existing paths identify aliases before any second owner is opened.
        if config.root_dir.exists() {
            codevalanche_projects::fs::assert_physical_directory(&config.root_dir)?;
            config.root_dir = config.root_dir.canonicalize()?;
            if let Some(owner) = owners.get(&config.root_dir).and_then(Weak::upgrade) {
                if owner.config.owner_id != config.owner_id
                    || owner.config.external_key != config.external_key
                {
                    return Err(AgentError::new(
                        409,
                        "journal_owner_mismatch",
                        "Journal already has a different native owner.",
                    ));
                }
                {
                    let _index = owner.lock()?;
                    // An alias never upgrades a provisional owner by assertion.
                    // A generic caller cannot start work ahead of the frame gate.
                    if !provisional && owner.writer.is_some() {
                        owner.require_verified()?;
                    }
                }
                return Ok(owner);
            }
        }
        let opening = std::time::Instant::now();
        let mut cost = opening_cost::Steps::default();
        let mut legacy = crate::store_archive::LegacyReader::new();
        let mut retained_snapshot = false;
        let mut opened_old_cache = None;
        let (writer, index) = if let Some(events) = read_unsigned(&config.root_dir, &legacy)? {
            cost.path = "unsigned";
            let index = cost.step(
                |cost| &mut cost.restore_ms,
                || build_index(events, &legacy.shadows()?),
            )?;
            (None, index)
        } else {
            let (writer, events, payload) = if provisional {
                let candidate = cost.step(
                    |cost| &mut cost.read_ms,
                    || snapshot::read_candidate_with_digest(&config.root_dir),
                ).map(|(envelope, digest)| {
                    opened_old_cache = digest;
                    envelope
                });
                cost.step(
                    |cost| &mut cost.open_ms,
                    || {
                        WriterClient::open_with_state_snapshot(
                            &config.root_dir,
                            &config.created_at,
                            &config.owner_id,
                            config.external_key.as_deref(),
                            Box::new(legacy.clone()),
                            candidate,
                        )
                    },
                )
                .map_err(AgentError::from)?
            } else {
                let (writer, events) = cost
                    .step(
                        |cost| &mut cost.open_ms,
                        || {
                            WriterClient::open_with_legacy_replay(
                                &config.root_dir,
                                &config.created_at,
                                &config.owner_id,
                                config.external_key.as_deref(),
                                Box::new(legacy.clone()),
                            )
                        },
                    )
                    .map_err(AgentError::from)?;
                (writer, events, None)
            };
            cost.path = if payload.is_some() {
                "snapshot"
            } else {
                "replay"
            };
            cost.tail_events = events.len();
            if payload.is_none() {
                // The journal did not accept that cache: nothing was opened from it.
                opened_old_cache = None;
            }
            let restored = match payload {
                Some(payload) => cost
                    .step(
                        |cost| &mut cost.restore_ms,
                        || snapshot::restore(&payload, &legacy),
                    )
                    .and_then(|mut index| {
                        cost.step(
                            |cost| &mut cost.tail_ms,
                            || replay_tail(&mut index, events, &legacy.shadows()?),
                        )?;
                        if snapshot::event_count(&index)
                            != writer.opening_head()["eventCount"]
                                .as_u64()
                                .ok_or_else(unknown)?
                        {
                            return Err(unknown());
                        }
                        Ok(index)
                    }),
                None => {
                    // Inspect the cache before constructing the replay index so
                    // the restored and replayed projections need not coexist.
                    let cached = if provisional {
                        None
                    } else {
                        snapshot::current_metrics(&config.root_dir, &writer, &mut cost)
                    };
                    let replayed = cost.step(
                        |cost| &mut cost.restore_ms,
                        || build_index(events, &legacy.shadows()?)
                            .and_then(|index| if provisional { defer_replayed_details(index) } else { Ok(index) }),
                    );
                    replayed.map(|mut index| {
                        if let Some(metrics) = cached {
                            index.snapshot_at = snapshot::event_count(&index);
                            index.snapshot_status = "loaded";
                            index.snapshot_metrics = metrics;
                            retained_snapshot = true;
                        }
                        index
                    })
                }
            };
            match restored {
                Ok(index) => (Some(writer), index),
                Err(_) => {
                    opened_old_cache = None;
                    cost.path = "rebuilt";
                    let rebuilding = std::time::Instant::now();
                    // A cache that cannot be rehydrated is never an authority.
                    // Drop the provisional owner and reconstruct with a fresh string table.
                    drop(writer);
                    legacy = crate::store_archive::LegacyReader::new();
                    let (writer, events) = WriterClient::open_with_legacy_replay(
                        &config.root_dir,
                        &config.created_at,
                        &config.owner_id,
                        config.external_key.as_deref(),
                        Box::new(legacy.clone()),
                    )
                    .map_err(AgentError::from)?;
                    let mut index = build_index(events, &legacy.shadows()?)?;
                    if provisional {
                        index = defer_replayed_details(index)?;
                    }
                    cost.rebuild_ms = Some(opening_cost::millis(rebuilding.elapsed()));
                    (Some(writer), index)
                }
            }
        };
        let opening_cost = cost.finish(opening.elapsed(), &index.snapshot_metrics);
        config.root_dir = config.root_dir.canonicalize()?;
        let signed = writer.is_some();
        let count = match &writer {
            Some(writer) => writer.opening_head()["eventCount"]
                .as_u64()
                .ok_or_else(unknown)?,
            None => snapshot::event_count(&index),
        };
        let opening_truth = json!({
            "truthMode":if signed {"durable"} else {"invalid-for-mutation"},
            "eventLogRootConfigured":true,
            "verification":{
                "mode":if signed {"local_hmac_sha256"} else {"legacy_unsigned"},
                "verified":signed,
                "state":if signed {"clean"} else {"legacy-unsigned"},
                "verifiedCount":count,"totalCount":count,
                "reason":if signed {Value::Null} else {json!("legacy_unsigned_event_log")}
            }
        });
        let runtime = Arc::new(Self {
            expiry_check: Mutex::new(None),
            opened_old_cache: Mutex::new(opened_old_cache),
            config,
            writer,
            opening_runs: index.runs.iter().map(|(id, _)| id.clone()).collect(),
            index: Mutex::new(index),
            legacy,
            opening_truth,
            opening_cost,
            live: Mutex::new(live::LiveOriginals::default()),
            first_events: Mutex::new(HashMap::new()),
            history_epoch: std::sync::atomic::AtomicU64::new(0),
            confirmed_runs: Default::default(),
            alerts: Default::default(),
            run_wakes: Default::default(),
            run_reads: Default::default(),
            handoff_facts: Default::default(),
        });
        // Cache failures do not turn an acknowledged journal into a failed open.
        // Periodic appends retry; the next opening can always rebuild in full.
        if !retained_snapshot {
            if let Ok(mut index) = runtime.index.lock() {
                if runtime.persist_state_snapshot(&mut index).is_err()
                    && provisional
                    && index.snapshot_status == "write_failed"
                {
                    // A profile left by 1.1.85/1.1.85.1 with an old-format cache that no longer
                    // matches its kept `before-v3` original refuses every v3 write (by design).
                    // Write the old format as before `defer_replayed_details`, so the next
                    // start restores from the cache instead of replaying the whole log again.
                    let resident = index.runs.iter_mut().try_for_each(|(_, run)| run.make_resident());
                    if resident.is_ok() {
                        let _ = runtime.persist_state_snapshot(&mut index);
                    }
                }
            }
        }
        owners.retain(|_, v| v.strong_count() > 0);
        owners.insert(runtime.config.root_dir.clone(), Arc::downgrade(&runtime));
        Ok(runtime)
    }
    /// L3b: the archive compaction of this journal (`journal_compaction`).
    pub fn compact_journal(
        &self,
        options: crate::journal_compaction::CompactionOptions,
    ) -> AgentResult<crate::journal_compaction::CompactionResult> {
        crate::journal_compaction::compact(self, options)
            .map_err(|reason| AgentError::new(500, "journal_compaction_failed", reason))
    }
    /// Delete chat: the passes that empty the deleted chats' runs, one after
    /// another while each moves the work on (an archive job left half done
    /// resumes first), at most `max_passes`. Stops at the first refusal; the
    /// hourly pass and its brake (`forget.rs`) take over from there.
    pub fn forget_now(&self, max_passes: usize) -> AgentResult<Vec<crate::journal_compaction::CompactionResult>> {
        let mut passes = Vec::new();
        while passes.len() < max_passes && crate::journal_compaction::forget::force_hint(self.journal_root()) {
            let r = self.compact_journal(Default::default())?;
            let progress = r.outcome == "committed"
                || (r.outcome, r.reason.as_str()) == ("aborted", "archive_checkpoint_recovered")
                || (r.outcome, r.reason.as_str()) == ("deferred", "archive_checkpoint_saved");
            passes.push(r);
            if !progress {
                break;
            }
        }
        Ok(passes)
    }
    /// Delete chat is permanent (Maintainer, 24 Nov 2026): the deleted
    /// conversation's runs are named in the signed forgotten list
    /// (`journal_compaction::forget`). The next compaction pass empties their
    /// text in the journal and its archives. Answers how many runs were newly
    /// named.
    ///
    /// A CHAT IS A PROJECT AND A CHAT ID, never the id alone (24 Nov 2026).
    /// Every project has a chat called `default`, and an imported chat can
    /// carry the same id in two projects. Named by id alone, deleting one
    /// project's `default` chat emptied the runs of every project's.
    pub fn forget_conversation(&self, workspace_id: &str, conversation_id: &str) -> AgentResult<usize> {
        self.forget_conversations(&std::collections::BTreeMap::from([(
            workspace_id.to_owned(),
            std::collections::BTreeSet::from([conversation_id.to_owned()]),
        )]))
    }
    /// `forget_conversation` for many chats in one look at the journal, each
    /// under the project it was deleted from: the chats deleted before this
    /// existed are named this way, once per start.
    ///
    /// A run is named when its own first event says that project and that
    /// chat (`workspace`, or `nativeRunBinding`). A run whose first event
    /// names no project is never named. A run another named run started
    /// (`parentRunId`, `retryOfRunId`) is named with it only when it has no
    /// chat of its own: an agent the Coordinator started works in its own
    /// chat, and that chat is not the one being deleted.
    pub fn forget_conversations(
        &self,
        chats: &std::collections::BTreeMap<String, std::collections::BTreeSet<String>>,
    ) -> AgentResult<usize> {
        let text = |v: &Value| v.as_str().filter(|s| !s.is_empty()).map(str::to_owned);
        let named = |project: &Value, chat: &Value| match (text(project), text(chat)) {
            (Some(project), Some(chat)) => chats.get(&project).is_some_and(|ids| ids.contains(&chat)),
            _ => false,
        };
        if chats.iter().all(|(project, ids)| project.is_empty() || ids.iter().all(String::is_empty)) {
            return Ok(0);
        }
        let firsts = self.first_events_for_wire()?;
        let mut runs: std::collections::BTreeSet<String> = firsts
            .iter()
            .filter(|(_, first)| {
                let p = &first.value["payload"];
                named(&p["workspace"]["id"], &p["workspace"]["conversationId"])
                    || named(&p["nativeRunBinding"]["workspaceId"], &p["nativeRunBinding"]["conversationId"])
            })
            .map(|(id, _)| id.clone())
            .collect();
        loop {
            let before = runs.len();
            for (id, first) in &firsts {
                let p = &first.value["payload"];
                let own_chat = text(&p["workspace"]["conversationId"]).or_else(|| text(&p["nativeRunBinding"]["conversationId"]));
                if own_chat.is_none()
                    && ["parentRunId", "retryOfRunId"].iter().any(|k| p[*k].as_str().is_some_and(|parent| runs.contains(parent)))
                {
                    runs.insert(id.clone());
                }
            }
            if runs.len() == before {
                break;
            }
        }
        if runs.is_empty() {
            return Ok(0);
        }
        let root = self.journal_root().to_owned();
        self.compaction_exclusive(move |journal| {
            crate::journal_compaction::forget::add(&root, &journal.record_verifier(), runs)
        })
        .and_then(|added| added)
        .map_err(|reason| AgentError::new(500, "journal_forget_failed", reason))
    }
    /// Work between two appends on the writer's thread; no index change.
    pub(crate) fn compaction_exclusive<R: Send + 'static>(
        &self,
        work: impl FnOnce(&mut codevalanche_agent_durable_writer::Journal) -> R + Send + 'static,
    ) -> Result<R, String> {
        let writer = self.writer.as_ref().ok_or("unsigned_or_empty")?;
        writer.exclusive(work)
    }
    /// Fixture swaps have no staged projection.
    #[cfg(test)]
    pub(crate) fn compaction_swap<R: Send + 'static>(
        &self,
        work: impl FnOnce(&mut codevalanche_agent_durable_writer::Journal) -> (R, bool) + Send + 'static,
    ) -> Result<(R, Option<Result<(), String>>), String> {
        let (answer, published) = self.publish_swap(move |journal| {
            let (answer, changed) = work(journal);
            (answer, if changed { Swapped::Unverified } else { Swapped::No })
        })?;
        Ok((answer, published.map(|published| self.finish_published(published))))
    }
    #[cfg(test)]
    pub(crate) fn finish_published(&self, published: Published) -> Result<(), String> {
        match published {
            Published::Walked(verdict) => verdict,
            Published::Check(check) => self.check_live(check),
        }
    }

    /// The writer owns the swap. When it knows the new files (`Verified`) it
    /// goes on from them at once and the caller verifies them in full after
    /// this returns, while people read and send. Otherwise the writer rebuilds
    /// as it walks them, and no reads or appends cross that boundary.
    pub(crate) fn publish_swap<R: Send + 'static>(
        &self,
        work: impl FnOnce(&mut codevalanche_agent_durable_writer::Journal) -> (R, Swapped) + Send + 'static,
    ) -> Result<(R, Option<Published>), String> {
        enum Outcome {
            Adopted(StagedReplay, staged_replay::LiveCheck),
            Rebuilt(AgentResult<Index>),
        }
        let mut index = self.lock().map_err(|e| e.message)?;
        let writer = self.writer.as_ref().ok_or("unsigned_or_empty")?;
        // Owner, 8 Nov 2026 (1.1.36 at 4 GB): the rebuild folded a Vec of
        // every event (3.2 GB peak, 2.9 GB kept on a copy of the owner's
        // journal). It now folds the walk as it reads, and only histories that
        // were held before stay held; the rest stay on disk, as after a
        // snapshot open, and load whole on demand.
        let held = staged_replay::histories(&index);
        let shadows = self.legacy.shadows().map_err(|e| e.message)?;
        // n10 H2.4: a rebuild drops the old index before starting. A swap
        // that did not change any files, one whose new files the writer goes
        // on from, or a writer that never ran `work`, gives it back. Nobody
        // reads the empty stand-in while this guard is held, and if neither
        // comes back (a rebuild that panicked) it stays unavailable: fail closed.
        let mut stand_in = build_index(Vec::new(), &shadows).map_err(|e| e.message)?;
        stand_in.unavailable = Some(unknown());
        let parked = Arc::new(Mutex::new(Some(std::mem::replace(&mut *index, stand_in))));
        let inside = parked.clone();
        let live = shadows.clone();
        let swapped = writer.exclusive(move |journal| {
            let (answer, swapped) = work(journal);
            let verified = match swapped {
                Swapped::No => return (answer, None),
                Swapped::Unverified => None,
                Swapped::Verified(verified) => Some(verified),
            };
            let mut parked = inside.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let adopted = verified.zip(parked.as_ref()).and_then(|(verified, index)| verified.adopt(index, journal));
            if let Some((staged, check)) = adopted {
                return (answer, Some(Outcome::Adopted(staged, check)));
            }
            drop(parked.take());
            let rebuilt = codevalanche_fs_journal::io_scope::Scope::phase("writer.verification", || build_index_streaming(journal, &shadows, &held));
            (answer, Some(Outcome::Rebuilt(rebuilt)))
        });
        if let Some(old) = parked.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take() {
            *index = old;
        }
        let (answer, outcome) = swapped?;
        let Some(outcome) = outcome else { return Ok((answer, None)) };
        let mut before = Vec::new();
        let published = match outcome {
            Outcome::Adopted(staged, check) => {
                before = staged.publish(&mut index, &live);
                self.forget_rewritten();
                Published::Check(check)
            }
            Outcome::Rebuilt(Ok(rebuilt)) => {
                *index = rebuilt;
                self.forget_rewritten();
                let _ = self.persist_state_snapshot(&mut index);
                Published::Walked(Ok(()))
            }
            Outcome::Rebuilt(Err(error)) => {
                index.unavailable = Some(unknown());
                Published::Walked(Err(error.message))
            }
        };
        drop(index);
        drop(before);
        self.confirmed_runs.rewritten();
        self.run_wakes.changed_store();
        Ok((answer, Some(published)))
    }
    fn forget_rewritten(&self) {
        // A rewrite may have masked a first event: read it anew.
        self.first_events.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clear();
        // The run-history rows were worked out from the events as they were.
        self.forget_history_rows();
    }
    /// The decoding the writer's walk uses for each raw line.
    pub(crate) fn decode_journal_line(&self, raw: &str) -> Result<Value, String> {
        self.legacy.decode_raw(raw).map_err(|e| e.message)
    }
    fn lock(&self) -> AgentResult<MutexGuard<'_, Index>> {
        let guard = self.index.lock().map_err(|_| unknown())?;
        if guard.closing {
            return Err(unknown());
        }
        if let Some(writer) = &self.writer {
            use codevalanche_agent_durable_writer::VerificationStatus;
            if matches!(
                writer.verification_status(),
                VerificationStatus::Failed(_) | VerificationStatus::Cancelled
            ) {
                return Err(unknown());
            }
        }
        if let Some(error) = &guard.unavailable {
            return Err(error.clone());
        }
        Ok(guard)
    }
    pub fn read_run(&self, id: &str) -> AgentResult<Vec<Value>> {
        Ok(self.read_checked_run(id)?.into_iter().map(|event| event.value).collect())
    }

    // One owned snapshot. Only the wire API accepts opaque legacy strings.
    // Check every row, including those unrelated to the decision at hand.
    pub(crate) fn read_checked_run(&self, id: &str) -> AgentResult<Vec<kernel::WireEvent>> {
        Self::check_events(self.read_run_for_wire(id)?)
    }

    fn check_events(events: Vec<kernel::WireEvent>) -> AgentResult<Vec<kernel::WireEvent>> {
        for event in &events {
            event.check_json_value()?;
        }
        Ok(events)
    }

    /// Read facts from a verified, already loaded canonical start without
    /// copying its payload. The callback must not reenter the store.
    pub(crate) fn with_resident_run_start<T>(
        &self,
        id: &str,
        read: impl FnOnce(&Value) -> T,
    ) -> AgentResult<Option<T>> {
        let index = self.lock()?;
        let Some(&position) = index.positions.get(id) else {
            return Ok(None);
        };
        let run = &index.runs[position].1;
        if !run.history_loaded
            || run.control
            || !self.writer.as_ref().is_some_and(|writer| {
                matches!(
                    writer.verification_status(),
                    codevalanche_agent_durable_writer::VerificationStatus::Verified
                )
            })
        {
            return Ok(None);
        }
        let Some(start) = run.events.first() else {
            return Ok(None);
        };
        // A legacy handle in any later row can make read_run refuse, even
        // when the admission itself contains only scalar Unicode.
        if start["seq"] != 1 || start["kind"] != "run.started" || !self.legacy.shadows()?.is_empty() {
            return Ok(None);
        }
        Ok(Some(read(start)))
    }

    /// State and sequence from the same committed index entry. An unloaded
    /// history still takes the existing verified historical read path.
    pub(crate) fn read_run_projection(
        &self,
        id: &str,
    ) -> AgentResult<Option<(kernel::WireProjection, Option<u64>)>> {
        {
            let index = self.lock()?;
            let Some(&position) = index.positions.get(id) else {
                return Ok(None);
            };
            let run = &index.runs[position].1;
            if run.history_loaded && !run.control {
                let Some(last) = run.events.last() else {
                    return Ok(None);
                };
                let mut projection = run.complete()?.into_owned();
                projection.shadows = self.legacy.shadows()?;
                return Ok(Some((projection, last["seq"].as_u64())));
            }
        }
        let events = self.read_run_for_wire(id)?;
        let Some(last) = events.last() else {
            return Ok(None);
        };
        Ok(Some((
            kernel::replay_wire_events(&events)?,
            last.value["seq"].as_u64(),
        )))
    }
    pub fn read_run_for_wire(&self, id: &str) -> AgentResult<Vec<kernel::WireEvent>> {
        let mut index = self.lock()?;
        self.hydrate_history(&mut index, id)?;
        let shadows = self.legacy.shadows()?;
        Ok(index
            .positions
            .get(id)
            .map(|i| {
                index.runs[*i]
                    .1
                    .events
                    .iter()
                    .map(|event| kernel::WireEvent::new(event.clone(), shadows.clone()))
                    .collect()
            })
            .unwrap_or_default())
    }
    /// Every committed event, runs in first-seen order (retired runs too, as
    /// Node's `listImmutable()`); for the checkpoint receipts.
    pub fn list_all_events_for_wire(&self) -> AgentResult<Vec<kernel::WireEvent>> {
        self.list_events_for_wire_where(|_, _| true)
    }
    /// The committed events of the runs `select` picks from each run's
    /// summary (`run_summary_scopes`) and whether it is a control stream, runs
    /// in first-seen order. Owner, 8 Nov 2026 (1.1.36 at 4 GB): history that
    /// is not held is read for this answer only, never kept in the index, and
    /// only for the picked runs.
    pub fn list_events_for_wire_where(
        &self,
        select: impl Fn(&Value, bool) -> bool,
    ) -> AgentResult<Vec<kernel::WireEvent>> {
        let index = self.lock()?;
        let shadows = self.legacy.shadows()?;
        let picked = index.runs.iter().filter(|(_, run)| select(&run.summary, run.control)).collect::<Vec<_>>();
        let unloaded = picked
            .iter()
            .filter(|(_, run)| !run.history_loaded)
            .map(|(id, _)| id.clone())
            .collect::<std::collections::HashSet<_>>();
        let mut histories = HashMap::<String, Vec<Value>>::new();
        if !unloaded.is_empty() {
            self.require_verified()?;
            let writer = self.writer.as_ref().ok_or_else(unsigned_mutation)?;
            let events = writer
                .exclusive(move |journal| journal.verified_events_of(&unloaded))
                .map_err(AgentError::from)?
                .map_err(AgentError::from)?;
            for event in events {
                let run_id = event["runId"].as_str().ok_or_else(unknown)?.to_owned();
                histories.entry(run_id).or_default().push(event);
            }
        }
        let mut wire = Vec::new();
        for (id, run) in picked {
            if run.history_loaded {
                wire.extend(run.events.iter().map(|event| kernel::WireEvent::new(event.clone(), shadows.clone())));
                continue;
            }
            let events = histories.remove(id).unwrap_or_default();
            if events.len() != run.event_count {
                return Err(unknown());
            }
            wire.extend(events.into_iter().map(|event| kernel::WireEvent::new(event, shadows.clone())));
        }
        Ok(wire)
    }
    /// Each named run's committed events, folded by `fold` into what the
    /// caller keeps, in one verified read for the runs whose history is not
    /// held. A run is handed over as soon as its last event is read and its
    /// events are dropped right after, so the read holds only the runs still
    /// being read, never the whole journal. A name the store does not know is
    /// left out. Owner, 9 Nov 2026 (1.1.37 still 2.9 GB): collecting every
    /// run's events first made the first history read peak at ~2.4 GB, and
    /// Windows kept that memory.
    pub fn fold_runs_for_wire<T: Send + 'static>(
        &self,
        ids: &std::collections::HashSet<String>,
        fold: impl Fn(&str, Vec<kernel::WireEvent>) -> T + Send + 'static,
    ) -> AgentResult<HashMap<String, T>> {
        let index = self.lock()?;
        let shadows = self.legacy.shadows()?;
        let mut answer = HashMap::new();
        let mut expected = HashMap::<String, usize>::new();
        for id in ids {
            let Some(run) = index.positions.get(id).map(|i| &index.runs[*i].1) else {
                continue;
            };
            if run.history_loaded {
                let events = run.events.iter().map(|e| kernel::WireEvent::new(e.clone(), shadows.clone())).collect();
                answer.insert(id.clone(), fold(id, events));
            } else if run.event_count == 0 {
                answer.insert(id.clone(), fold(id, Vec::new()));
            } else {
                expected.insert(id.clone(), run.event_count);
            }
        }
        // Owner, 9 Nov 2026 (1.1.40): the first list after a restart folded
        // every run while holding the store, 18.8 s in which no agent, list or
        // read could move. The counts are fixed now; a run that moves on while
        // it is read is folded at the count asked for, and asked again later.
        drop(index);
        if expected.is_empty() {
            return Ok(answer);
        }
        self.require_verified()?;
        let writer = self.writer.as_ref().ok_or_else(unsigned_mutation)?;
        // Lines a complete walk already authenticated are read on this
        // thread, so appends do not wait behind the read either.
        let asked: std::collections::HashSet<String> = expected.keys().cloned().collect();
        let plan = writer
            .exclusive(move |journal| journal.line_plan(&asked))
            .map_err(AgentError::from)?
            .map_err(AgentError::from)?;
        if let Some(plan) = plan {
            let generation = plan.generation;
            if let Some((done, firsts)) = self.fold_planned(&plan, &expected, &shadows, &fold)? {
                let holds = writer
                    .exclusive(move |journal| journal.line_plan_holds(generation))
                    .map_err(AgentError::from)?
                    .map_err(AgentError::from)?;
                if holds {
                    self.first_events.lock().unwrap_or_else(std::sync::PoisonError::into_inner).extend(firsts);
                    answer.extend(done);
                    return Ok(answer);
                }
            }
        }
        let walked = writer
            .exclusive(move |journal| {
                let mut open = HashMap::<String, Vec<Value>>::new();
                let mut done = HashMap::<String, T>::new();
                let mut firsts = HashMap::<String, Value>::new();
                let overflow = false;
                let walk = journal.verified_events_each(&mut |event| {
                    let Some(id) = event["runId"].as_str() else {
                        return Ok(());
                    };
                    let Some(&count) = expected.get(id) else {
                        return Ok(());
                    };
                    if done.contains_key(id) {
                        // Appended after the counts were fixed.
                        return Ok(());
                    }
                    let id = id.to_owned();
                    let buffer = open.entry(id.clone()).or_default();
                    buffer.push(event);
                    if buffer.len() == count {
                        let events = open.remove(&id).unwrap_or_default();
                        if let Some(first) = events.first() {
                            firsts.insert(id.clone(), first.clone());
                        }
                        let wire = events.into_iter().map(|e| kernel::WireEvent::new(e, shadows.clone())).collect();
                        // The fold runs on the writer's thread: a panic in
                        // it must not take the writer down with it.
                        let folded = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| fold(&id, wire)))
                            .map_err(|_| "run_history_fold_panicked")?;
                        done.insert(id, folded);
                    }
                    Ok(())
                });
                walk.map(|()| (done, firsts, overflow || !open.is_empty(), expected.len()))
            })
            .map_err(AgentError::from)?
            .map_err(AgentError::from)?;
        let (done, firsts, mismatch, wanted) = walked;
        if mismatch || done.len() != wanted {
            return Err(unknown());
        }
        // The first events seen on the way are kept for `first_events_for_wire`.
        self.first_events.lock().unwrap_or_else(std::sync::PoisonError::into_inner).extend(firsts);
        answer.extend(done);
        Ok(answer)
    }
    /// `fold_runs_for_wire` over the lines a complete walk authenticated:
    /// `None` when a run's lines are not all there, and the caller walks.
    #[allow(clippy::type_complexity)]
    fn fold_planned<T>(
        &self,
        plan: &codevalanche_agent_durable_writer::LinePlan,
        expected: &HashMap<String, usize>,
        shadows: &Arc<crate::projection_legacy_strings::ShadowStrings>,
        fold: &impl Fn(&str, Vec<kernel::WireEvent>) -> T,
    ) -> AgentResult<Option<(HashMap<String, T>, HashMap<String, Value>)>> {
        use std::io::{Read, Seek, SeekFrom};
        let mut file = std::fs::File::open(&plan.path).map_err(|_| unknown())?;
        let mut open = HashMap::<String, Vec<Value>>::new();
        let mut done = HashMap::<String, T>::new();
        let mut firsts = HashMap::<String, Value>::new();
        let mut bytes = Vec::new();
        for &(offset, length) in &plan.lines {
            file.seek(SeekFrom::Start(offset)).map_err(|_| unknown())?;
            bytes.resize(length as usize, 0);
            file.read_exact(&mut bytes).map_err(|_| unknown())?;
            let Ok(line) = std::str::from_utf8(&bytes) else { return Ok(None) };
            if !line.ends_with('\n') {
                return Ok(None);
            }
            let event = self.legacy.decode_raw(line)?;
            let Some(id) = event["runId"].as_str() else { return Ok(None) };
            let Some(&count) = expected.get(id) else { return Ok(None) };
            if done.contains_key(id) {
                continue;
            }
            let id = id.to_owned();
            let buffer = open.entry(id.clone()).or_default();
            buffer.push(event);
            if buffer.len() == count {
                let events = open.remove(&id).unwrap_or_default();
                if let Some(first) = events.first() {
                    firsts.insert(id.clone(), first.clone());
                }
                let wire = events.into_iter().map(|e| kernel::WireEvent::new(e, shadows.clone())).collect();
                done.insert(id.clone(), fold(&id, wire));
            }
        }
        if !open.is_empty() || done.len() != expected.len() {
            return Ok(None);
        }
        Ok(Some((done, firsts)))
    }
    /// The string table every wire read of this store encodes with.
    pub fn wire_shadows(&self) -> AgentResult<Arc<crate::projection_legacy_strings::ShadowStrings>> {
        self.legacy.shadows()
    }
    /// Restore archived output on demand; ordinary replay deliberately uses live stubs.
    pub fn read_run_full(&self, id: &str) -> AgentResult<Vec<Value>> {
        let events = Self::check_events(self.read_run_full_for_wire(id)?)?;
        Ok(events.into_iter().map(|event| event.value).collect())
    }
    pub fn read_run_full_for_wire(&self, id: &str) -> AgentResult<Vec<kernel::WireEvent>> {
        self.read_run_history_with_expiry(id).map(|(events, _)| events)
    }
    pub(crate) fn read_run_history_with_expiry(&self, id: &str) -> AgentResult<(Vec<kernel::WireEvent>, bool)> {
        let events = {
            let mut index = self.lock()?;
            self.hydrate_history(&mut index, id)?;
            index
                .positions
                .get(id)
                .map(|i| index.runs[*i].1.events.clone())
                .unwrap_or_default()
        };
        // Only runs with a terminal record can have archived output. Live
        // conversations must not scan unrelated archives on every steps read.
        let archived_possible = events
            .iter()
            .rev()
            .any(|e| crate::kernel::EventKind::of(e).is_some_and(crate::kernel::EventKind::ends_run));
        let (restored, details_expired) = if archived_possible {
            self.legacy.restore(id, &events)?
        } else {
            (events, false)
        };
        let shadows = self.legacy.shadows()?;
        let wire = restored
            .into_iter()
            .map(|event| kernel::WireEvent::new(event, shadows.clone()))
            .collect();
        Ok((wire, details_expired))
    }
    pub fn allocate_id(&self, prefix: &str) -> AgentResult<String> {
        if self.writer.is_none() {
            return Err(unsigned_mutation());
        }
        let mut index = self.lock()?;
        self.require_verified()?;
        let prefix = normalize_prefix(prefix);
        let current = index.ids.get(&prefix).copied().unwrap_or(0);
        let next = current
            .checked_add(1)
            .filter(|n| *n <= 9_007_199_254_740_991)
            .ok_or_else(|| {
                AgentError::new(
                    409,
                    "durable_id_counter_overflow",
                    "Durable ID counter exhausted.",
                )
            })?;
        index.ids.insert(prefix.clone(), next);
        let id = format!("{prefix}_{next}");
        Ok(if prefix == "run" {
            format!("{id}_{}", nonce())
        } else {
            id
        })
    }
    pub fn append(&self, id: &str, kind: &str, payload: &Value, at: &str) -> AgentResult<Value> {
        let writer = self.writer.as_ref().ok_or_else(unsigned_mutation)?;
        if crate::projection_legacy_strings::contains_shadows(
            payload,
            self.legacy.shadows()?.as_ref(),
        ) {
            return Err(AgentError::new(
                409,
                "legacy_shadow_input_refused",
                "Opaque legacy handles cannot be supplied as new input.",
            ));
        }
        if !valid_id(id) {
            return Err(AgentError::new(400, "run_id_invalid", "Invalid run ID."));
        }
        if !kernel::KINDS.contains(&kind) {
            return Err(AgentError::new(
                409,
                "run_state_degraded",
                format!("run_state_degraded:unknown_event_kind:{kind}:1"),
            ));
        }
        let mut index = self.lock()?;
        self.require_verified()?;
        if index_run_is_control(&index, id) == Some(true) {
            return Err(AgentError::new(400, "run_id_invalid", "Invalid run ID."));
        }
        let position = index.positions.get(id).copied();
        let run = position.map(|i| &index.runs[i].1);
        if let Some(run) = run {
            if run.policy_opaque {
                return Err(AgentError::new(
                    409,
                    "legacy_string_policy_unrepresentable",
                    "Legacy identity or policy strings require read-only wire access.",
                ));
            }
            kernel::assert_mutation_allowed(run.projection.logic_view())?;
        }
        let count = run.map(|r| r.event_count).unwrap_or(0);
        // Bug 7 (5 Dec 2026): the journal refuses an event over 1 MiB and the
        // refusal fails the run. Every harness's evidence (Claude, Codex,
        // OpenCode, Pi, ZCode, ACP, Muse, Gemini, DeepSeek…) passes here, so an
        // oversized frame is fitted once, for all of them, before the writer.
        let mut event = json!({"v":1,"runId":id,"seq":count+1,"ts":at,"kind":kind,"payloadV":1,"payload":payload});
        if kind == "evidence.added"
            && codevalanche_agent_durable_writer::evidence_fit::over_payload_budget(payload)
            && !codevalanche_agent_durable_writer::event_size_fits(&event)
        {
            codevalanche_agent_durable_writer::evidence_fit::fit_evidence_payload(&mut event["payload"]);
        }
        let verdict = if let Some(i) = position {
            index.runs[i].1.validation.trial(&event)
        } else {
            kernel::ValidationState::new().trial(&event)
        };
        ensure_valid(&verdict, false)?;
        kernel::validate_projection_event(&event)?;
        // A refusal must leave a deferred row and any outstanding snapshot
        // header paired. Decode before submitting, publish only after commit.
        let restored = match position.map(|i| &index.runs[i].1) {
            Some(r) if r.details.is_some() => Some(r.complete()?.into_owned()),
            _ => None,
        };
        // Backpressure is explicitly unsubmitted and is the only retryable admission result.
        let committed = loop {
            match writer.append(event.clone(), at.into()) {
                Admission::Admitted(ticket) => break ticket.wait_event(),
                Admission::Backpressure => {
                    writer.wait_ready(Duration::from_millis(20));
                }
                Admission::Refused(reason) => break Err(format!("durable_writer_{reason}")),
            }
        };
        let committed = match committed {
            Ok(event) => event,
            Err(error) => {
                let refusal = AgentError::from(error.clone());
                if ![
                    "run_lease_held",
                    "run_lease_expired_requires_takeover",
                    "run_lease_takeover_grant_mismatch",
                    "durable_writer_event_too_large",
                ]
                .contains(&error.as_str())
                {
                    index.unavailable = Some(unknown());
                    self.run_wakes.changed_store();
                }
                return Err(refusal);
            }
        };
        // Only now fold the exact committed masked event into canonical state.
        // An unexpected failure leaves the owner unavailable, never a mutable
        // partially advanced projection or validation cursor.
        if let Some(i) = position {
            let run = &mut index.runs[i].1;
            if let Some(projection) = restored {
                run.projection = projection;
                run.details = None;
                run.snapshot_part = None;
            }
            run.validation.advance(&committed);
            let applied = ensure_valid(&run.validation.verdict(), false)
                .and_then(|_| kernel::apply_projection(&mut run.projection, &committed));
            if let Err(error) = applied {
                index.unavailable = Some(unknown());
                self.run_wakes.changed_store();
                return Err(error);
            }
            run.events.push(committed.clone());
            run.event_count += 1;
            snapshot::fold_summary(&mut run.summary, &committed);
        } else {
            let mut validation = kernel::ValidationState::new();
            validation.advance(&committed);
            let mut projection = kernel::empty_projection();
            let applied = ensure_valid(&validation.verdict(), false)
                .and_then(|_| kernel::apply_projection(&mut projection, &committed));
            if let Err(error) = applied {
                index.unavailable = Some(unknown());
                self.run_wakes.changed_store();
                return Err(error);
            }
            let i = index.runs.len();
            index.positions.insert(id.into(), i);
            index.runs.push((
                id.into(),
                RunIndex {
                    events: vec![committed.clone()],
                    event_count: 1,
                    history_loaded: true,
                    summary: snapshot::initial_summary(&committed),
                    details: None,
                    projection,
                    validation,
                    policy_opaque: false,
                    control: false,
                    snapshot_part: None,
                },
            ));
        }
        if kind == "run.started" {
            if let (Some(pending), Some(scope)) = (index.send_prompts.as_mut(), studio_send_scope(&committed["payload"])) {
                pending.entry(scope).or_default().push(id.to_owned());
            }
        }
        index.total_events = index.total_events.saturating_add(1);
        fold_ids(&mut index.ids, &committed);
        let snapshot = self.maybe_snapshot(&mut index);
        if let Ok(mut live) = self.live.lock() {
            live.remember(
                &event,
                &committed,
                crate::RuntimeClock::unix_ms(&crate::RealClock),
            );
        }
        self.confirmed_runs.folded(kind);
        drop(index);
        self.run_wakes.notify_run(id);
        if let Some(snapshot) = snapshot {
            self.finish_state_snapshot(snapshot);
        }
        self.alerts.committed(kind, &committed);
        Ok(committed)
    }
}
fn index_run_is_control(index: &Index, id: &str) -> Option<bool> {
    index.positions.get(id).map(|i| index.runs[*i].1.control)
}
#[path = "store_projects.rs"]
mod projects;
fn unsigned_mutation() -> AgentError {
    AgentError::new(
        409,
        "invalid-for-mutation",
        "codevalanche_agent_event_log_not_clean:legacy-unsigned:unknown:unsigned_history",
    )
}
fn read_unsigned(
    root: &std::path::Path,
    legacy: &crate::store_archive::LegacyReader,
) -> AgentResult<Option<Vec<Value>>> {
    if !root.exists() {
        return Ok(None);
    }
    let manifest = codevalanche_projects::fs::checked_path(root, "manifest.json", false)?;
    let event_path = codevalanche_projects::fs::checked_path(root, "events.jsonl", false)?;
    let audit = codevalanche_projects::fs::checked_path(root, "events.audit.jsonl", false)?;
    let head = codevalanche_projects::fs::checked_path(root, "events.head.json", false)?;
    let is_legacy = if manifest.exists() {
        let m = codevalanche_projects::fs::read_json(&manifest)?;
        m["schemaVersion"] == 1 && m["storageEngine"] == "jsonl" && !truthy(&m["audit"])
    } else {
        event_path.is_file() && !audit.exists() && !head.exists()
    };
    if !is_legacy {
        return Ok(None);
    }
    if codevalanche_agent_durable_writer::Journal::anchor_for_root(root)
        .map_err(AgentError::from)?
        .exists()
    {
        return Err(AgentError::new(
            409,
            "codevalanche_agent_event_log_legacy_manifest_conflicts_anchor",
            "Unsigned journal conflicts with a signed anchor.",
        ));
    }
    use std::io::BufRead;
    let mut events = Vec::new();
    for (line_number, line) in std::io::BufReader::new(std::fs::File::open(event_path)?)
        .lines()
        .enumerate()
    {
        let line = line?;
        if line.is_empty() {
            continue;
        }
        let e = legacy.decode_raw(&line).map_err(|_| {
            AgentError::new(
                409,
                "invalid_codevalanche_agent_event_jsonl_line",
                format!(
                    "invalid_codevalanche_agent_event_jsonl_line:{}",
                    line_number + 1
                ),
            )
        })?;
        events.push(e);
    }
    Ok(Some(events))
}
fn unknown() -> AgentError {
    AgentError::new(
        503,
        "runtime_truth_unknown",
        "Native durable journal truth is unknown; reopen and verify before mutation.",
    )
}
fn event_policy_opaque(
    event: &Value,
    shadows: &crate::projection_legacy_strings::ShadowStrings,
) -> bool {
    use crate::projection_legacy_strings::contains_shadows;
    if ["v", "runId", "seq", "ts", "kind", "payloadV"]
        .iter()
        .any(|key| {
            event
                .get(*key)
                .is_some_and(|v| contains_shadows(v, shadows))
        })
    {
        return true;
    }
    if event["kind"] == "run.started" {
        return [
            "actor",
            "workspace",
            "engine",
            "permissionMode",
            "permissionSnapshot",
            "fullAccessAuthority",
            "retryOfRunId",
            "parentRunId",
            "correlationId",
            "runtimeContractVersion",
        ]
        .iter()
        .any(|key| {
            event["payload"]
                .get(*key)
                .is_some_and(|v| contains_shadows(v, shadows))
        });
    }
    let kind = text(&event["kind"]);
    if kind == "run.checkpointed" {
        return false;
    }
    let mut policy = event["payload"].clone();
    if let Some(p) = policy.as_object_mut() {
        match kind {
            "tool.stdout" | "tool.stderr" => {
                p.shift_remove("chunk");
            }
            "evidence.added" => {
                p.shift_remove("content");
                p.shift_remove("line");
            }
            "budget.updated" => {
                p.shift_remove("message");
            }
            _ => {}
        }
    }
    contains_shadows(&policy, shadows)
}
fn ensure_valid(verdict: &Value, allow_future: bool) -> AgentResult<()> {
    let errors: Vec<Value> = array(&verdict["errors"])
        .iter()
        .filter(|e| !allow_future || !text(e).starts_with("unsupported_payload_version:"))
        .cloned()
        .collect();
    if errors.is_empty() {
        return Ok(());
    }
    let mut e = AgentError::new(
        409,
        "invalid_codevalanche_agent_event_log",
        format!(
            "invalid_codevalanche_agent_event_log:{}",
            errors.iter().map(js_string).collect::<Vec<_>>().join(",")
        ),
    );
    e.details = Some(json!({"errors":errors}));
    Err(e)
}
fn normalize_prefix(prefix: &str) -> String {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new("[^A-Za-z0-9_]+").unwrap());
    let normalized = re.replace_all(js_trim(prefix), "_");
    let normalized = normalized.trim_matches('_');
    if normalized
        .as_bytes()
        .first()
        .is_some_and(|b| b.is_ascii_alphabetic())
    {
        normalized.into()
    } else {
        "id".into()
    }
}
fn nonce() -> String {
    use rand::RngCore;
    let mut b = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut b);
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    let s = b.iter().map(|b| format!("{b:02x}")).collect::<String>();
    format!(
        "{}-{}-{}-{}-{}",
        &s[..8],
        &s[8..12],
        &s[12..16],
        &s[16..20],
        &s[20..]
    )
}
/// The index `open` builds from the writer's verified replay; a compaction
/// swap rebuilds it the same way from the walk of the swapped journal.
fn build_index(
    events: Vec<Value>,
    shadows: &Arc<crate::projection_legacy_strings::ShadowStrings>,
) -> AgentResult<Index> {
    let mut index = Index {
        runs: Vec::new(),
        positions: HashMap::new(),
        total_events: 0,
        ids: HashMap::new(),
        unavailable: None,
        closing: false,
        snapshot_at: 0,
        snapshot_order: 0,
        snapshot_status: "not_attempted",
        snapshot_metrics: snapshot::Metrics::default(),
        snapshot_begun: None,
        migrate_on_verification: false,
        send_prompts: None,
    };
    replay_tail(&mut index, events, shadows)?;
    Ok(index)
}
/// A full desktop replay at opening keeps terminal runs' details in the same compact
/// form a snapshot or staged replay holds them in, so the cache it writes is
/// the v3 one. An old-format cache written here replaced a v3 file, no longer
/// matched the kept `before-v3` original, and every later v3 write was then
/// refused (1.1.85.2 archive probe, Defect 2).
fn defer_replayed_details(mut index: Index) -> AgentResult<Index> {
    for (_, run) in &mut index.runs {
        if !run.control && run.summary["terminal"] == true {
            run.defer_details()?;
        }
    }
    Ok(index)
}
/// `build_index` over a verified walk, folding each event as it is read;
/// a run outside `held` keeps its projection but not its history.
fn build_index_streaming(
    journal: &mut codevalanche_agent_durable_writer::Journal,
    shadows: &Arc<crate::projection_legacy_strings::ShadowStrings>,
    held: &std::collections::HashSet<String>,
) -> AgentResult<Index> {
    let mut index = build_index(Vec::new(), shadows)?;
    let mut failed = None;
    let walked = journal.verified_events_each(&mut |event| match staged_replay::fold_line(&mut index, shadows, held, event) {
        Ok(_) => Ok(()),
        Err(error) => {
            failed = Some(error);
            Err("journal_replay_failed".into())
        }
    });
    if let Some(error) = failed {
        return Err(error);
    }
    walked.map_err(|reason| AgentError::new(503, "journal_unavailable", reason))?;
    replay_end(&mut index);
    Ok(index)
}
fn replay_tail(
    index: &mut Index,
    events: Vec<Value>,
    shadows: &Arc<crate::projection_legacy_strings::ShadowStrings>,
) -> AgentResult<()> {
    replay_begin(index, shadows);
    for event in events {
        replay_one(index, event, shadows)?;
    }
    replay_end(index);
    Ok(())
}
fn replay_begin(index: &mut Index, shadows: &Arc<crate::projection_legacy_strings::ShadowStrings>) {
    for (_, run) in &mut index.runs {
        run.projection.shadows = shadows.clone();
    }
}
#[cfg(test)]
thread_local! {
    pub(crate) static REPLAYED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
/// One event folded into the index; answers the position of its run.
fn replay_one(
    index: &mut Index,
    event: Value,
    shadows: &Arc<crate::projection_legacy_strings::ShadowStrings>,
) -> AgentResult<usize> {
    #[cfg(test)]
    REPLAYED.with(|n| n.set(n.get() + 1));
    {
        let policy_opaque = event_policy_opaque(&event, shadows);
        let id = event["runId"]
            .as_str()
            .filter(|id| valid_id(id) || kernel::is_project_stream(id))
            .ok_or_else(|| {
                AgentError::new(
                    409,
                    "invalid_codevalanche_agent_event_log",
                    "Invalid journal run ID.",
                )
            })?
            .to_owned();
        let run = match index.positions.get(&id).copied() {
            Some(i) => &mut index.runs[i].1,
            None => {
                let control = kernel::is_project_stream(&id)
                    || projects::is_control_kind(text(&event["kind"]));
                index.positions.insert(id.clone(), index.runs.len());
                index.runs.push((
                    id,
                    RunIndex {
                        events: Vec::new(),
                        event_count: 0,
                        history_loaded: true,
                        summary: snapshot::initial_summary(&event),
                        details: None,
                        projection: kernel::projection_with_shadows(shadows.clone()),
                        validation: kernel::ValidationState::new(),
                        policy_opaque: false,
                        control,
                        snapshot_part: None,
                    },
                ));
                &mut index.runs.last_mut().unwrap().1
            }
        };
        if !run.control {
            let first = run.event_count == 0;
            let kind = text(&event["kind"]);
            if event["v"] != 1
                || event["seq"].as_u64() != Some(run.event_count as u64 + 1)
                || !truthy(&event["ts"])
                || (first && kind != "run.started")
                || (!first && kind == "run.started")
                || (!first && run.summary["terminal"] == true)
            {
                return Err(AgentError::new(
                    409,
                    "invalid_codevalanche_agent_event_log",
                    "Corrupt event envelope/sequence in forward-version journal.",
                ));
            }
        }
        run.validation.advance(&event);
        if !run.control {
            run.make_resident()?;
            run.policy_opaque |= policy_opaque;
            kernel::apply_projection(&mut run.projection, &event)?;
        }
        run.event_count += 1;
        snapshot::fold_summary(&mut run.summary, &event);
        index.total_events = index.total_events.saturating_add(1);
        fold_ids(&mut index.ids, &event);
        let position = index.positions[text(&event["runId"])];
        index.runs[position].1.events.push(event);
        Ok(position)
    }
}
fn replay_end(index: &mut Index) {
    for (_, run) in index.runs.iter_mut().filter(|(_, run)| !run.control) {
        // Forward events are readable but make all later domain decisions unknowable.
        // Check the envelope/sequence independently; do not apply today's payload
        // lifecycle assumptions to a version this build deliberately did not reduce.
        // Cache the legacy policy verdict once. New input cannot contain an
        // interned handle, and display-only fields never grant authority.
        run.policy_opaque |= run.projection.assert_policy_known().is_err();
    }
}
pub(crate) fn record_id(ids: &mut HashMap<String, u64>, s: &str) {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re=RE.get_or_init(||regex::Regex::new(r"(?i)^([A-Za-z][A-Za-z0-9_]*?)_(\d+)(?:_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})?$").unwrap());
    if let Some(c) = re.captures(s) {
        if let Ok(n) = c[2].parse::<u64>() {
            if n > 0 && n <= 9_007_199_254_740_991 {
                let value = ids.entry(c[1].into()).or_default();
                *value = (*value).max(n);
            }
        }
    }
}
pub(crate) fn fold_ids(ids: &mut HashMap<String, u64>, e: &Value) {
    record_id(ids, text(&e["runId"]));
    fn visit(ids: &mut HashMap<String, u64>, v: &Value) {
        match v {
            Value::String(s) => record_id(ids, s),
            Value::Array(a) => {
                for v in a {
                    visit(ids, v);
                }
            }
            Value::Object(o) => {
                for v in o.values() {
                    visit(ids, v);
                }
            }
            _ => {}
        }
    }
    visit(ids, &e["payload"]);
}

// The store's own tests (moved out on 28 Nov 2026 to keep this file under its size ceiling).
#[cfg(test)]
#[path = "store_core_tests.rs"]
mod core_tests;
#[cfg(test)]
#[path = "store_evidence_fit_tests.rs"]
mod evidence_fit_tests;
