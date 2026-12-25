mod apps;
mod manual_snapshot;
mod t3;
pub mod autosync;
pub mod claude;
pub mod codex;
pub mod cursor;
pub mod http;
pub mod raw;
pub mod sink;
pub mod sources;
pub mod state;
mod zcode;

use crate::{Context, Error, Result};
use codevalanche_conversation_import::{
    engine::{self, ImportProvenance, ImportRecord, ImportRun, ImportState, SyncResult},
    read_export_counted,
};
use serde::Serialize;
pub use sources::SourceRoots;
use state::{failure, StateStore};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
};
// A callback retains its admitted actor, live authorizer and Host stop flag.
// The flag identity separates a replacement Host from its retired predecessor.
type RuntimeKey = (PathBuf, String, String, usize);
static SYNC: OnceLock<Mutex<HashMap<RuntimeKey, autosync::Autosync>>> = OnceLock::new();

/// None defers a source while its owner is being resolved. Some(false) retires this attempt.
pub type AutosyncGuard = Arc<dyn Fn(&Context) -> Option<bool> + Send + Sync>;

/// Native HTTP passes an already authenticated, host-owned Context and roots.
/// Raw JSON strings preserve JsString across the final response boundary.
#[derive(Clone)]
pub struct ImportService {
    pub ctx: Context,
    pub roots: SourceRoots,
    pub store: StateStore,
    clock: Option<Arc<dyn Fn() -> String + Send + Sync>>,
    stop_flag: Option<Arc<AtomicBool>>,
    pub(crate) autosync_guard: Option<AutosyncGuard>,
}
impl ImportService {
    pub fn new(ctx: Context, roots: SourceRoots) -> Self {
        let store = StateStore::new(&ctx.projects.profile_dir);
        Self {
            ctx,
            roots,
            store,
            clock: None,
            stop_flag: None,
            autosync_guard: None,
        }
    }
    /// Production services may outlive the authenticated request which made them.
    /// Refresh the trusted operation context; `new` keeps an injected fixed clock.
    pub fn new_live(ctx: Context, roots: SourceRoots) -> Self {
        Self::new(ctx, roots).with_clock(Arc::new(|| {
            chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        }))
    }
    pub fn with_clock(mut self, clock: Arc<dyn Fn() -> String + Send + Sync>) -> Self {
        self.clock = Some(clock);
        self
    }
    /// Bind this service to its Host lifetime before issuing it to consumers.
    pub fn with_stop_flag(mut self, stop_flag: Arc<AtomicBool>) -> Self {
        self.stop_flag = Some(stop_flag);
        self
    }
    fn is_stopped(&self) -> bool {
        self.stop_flag
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Acquire))
    }
    fn check_live(&self) -> Result<()> {
        if self.is_stopped() {
            Err(Error::new(
                503,
                "native_host_stopped",
                "Native conversation services have stopped.",
            ))
        } else {
            Ok(())
        }
    }
    fn operation_context(&self) -> Context {
        match &self.clock {
            Some(clock) => self.ctx.with_now(clock()),
            None => self.ctx.clone(),
        }
    }
    pub fn from_context(ctx: &Context) -> Self {
        Self::new(
            ctx.clone(),
            SourceRoots::from_host(&ctx.projects.home_dir, &ctx.projects.profile_dir),
        )
    }
    fn next_id(&self) -> String {
        format!("cir_{}", self.ctx.next_id())
    }
    fn finish_run_identity(&self, state: &mut ImportState, run: &mut ImportRun) {
        // TS allocates the run id after native storage has finished allocating
        // its durable identities. The existing engine owns all state changes.
        run.id = self.next_id();
        if let Some(saved) = state.history.first_mut() {
            *saved = run.clone();
        }
    }
    pub fn runtime(&self) -> autosync::Autosync {
        let mut services = SYNC
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        services
            .entry((
                self.store.path.clone(),
                self.ctx.projects.tenant_id.clone(),
                self.ctx.projects.owner_id.clone(),
                self.stop_flag
                    .as_ref()
                    .map_or(0, |flag| Arc::as_ptr(flag) as usize),
            ))
            .or_insert_with(|| {
                let service = self.clone();
                autosync::Autosync::with_epoch(
                    self.roots.clone(),
                    Arc::new(move |source, epoch| {
                        let _ = service.run_at_epoch(Some(source), "autosync", Some(epoch));
                    }),
                )
            })
            .clone()
    }
    pub fn ensure_started(&self, catch_up: bool) -> &'static str {
        self.ensure_started_with_epoch(catch_up, None)
    }
    pub(crate) fn ensure_started_guarded(
        &self,
        catch_up: bool,
        epoch: &autosync::BootEpoch,
    ) -> &'static str {
        self.ensure_started_with_epoch(catch_up, Some(epoch))
    }
    fn ensure_started_with_epoch(
        &self,
        catch_up: bool,
        epoch: Option<&autosync::BootEpoch>,
    ) -> &'static str {
        if self.is_stopped() {
            return "stopped";
        }
        let runtime = self.runtime();
        if runtime.health().running {
            return "already-running";
        }
        if !self.store.load().autosync.enabled {
            return "disabled";
        }
        self.store
            .transaction_optional(|state| {
                let result = if runtime.health().running {
                    "already-running"
                } else if !state.autosync.enabled {
                    "disabled"
                } else if match epoch {
                    Some(epoch) => runtime.start_if_current_when_live(
                        catch_up,
                        epoch,
                        self.stop_flag.as_deref(),
                    ),
                    None => runtime.start_when_live(catch_up, self.stop_flag.as_deref()),
                } {
                    "started"
                } else if epoch.is_some() || self.is_stopped() {
                    "stopped"
                } else {
                    "already-running"
                };
                Ok((result, false))
            })
            .unwrap_or("disabled")
    }
    pub fn schedule_at_boot(&self, interactive: Arc<AtomicBool>) -> bool {
        if self.is_stopped() {
            return false;
        }
        let service = self.clone();
        self.runtime().schedule_at_boot(
            interactive,
            Arc::new(move |epoch| {
                service.ensure_started_guarded(true, &epoch);
            }),
        )
    }
    pub fn detections(&self) -> Result<String> {
        self.settings_detections(None)
    }
    fn settings_detections(&self, view: Option<&str>) -> Result<String> {
        self.check_live()?;
        #[derive(Serialize)]
        struct Response {
            ok: bool,
            sources: Vec<sources::Detection>,
            #[serde(rename = "manualT3", skip_serializing_if = "Option::is_none")]
            manual_t3: Option<bool>,
        }
        if view == Some("t3-code") {
            return self.t3_preview();
        }
        if view == Some("zcode") {
            return encode(&Response {
                ok: true,
                sources: vec![self.zcode_preview()],
                manual_t3: None,
            });
        }
        self.ensure_started(false);
        let mut sources = sources::SOURCE_IDS
            .iter()
            .map(|id| self.roots.detect(id))
            .collect();
        if view == Some("settings") {
            self.discover_apps(&mut sources);
        }
        let manual_t3 = (view == Some("settings") && self.t3_db().is_some()).then_some(true);
        encode(&Response { ok: true, sources, manual_t3 })
    }
    pub fn status(&self) -> Result<String> {
        self.check_live()?;
        self.ensure_started(false);
        let state = self.store.load();
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Response<'a> {
            ok: bool,
            autosync: &'a engine::AutosyncState,
            sync: autosync::Health,
            sources: &'a indexmap::IndexMap<String, engine::SourceState>,
            mapped_conversation_count: usize,
            released_conversation_count: usize,
            history: &'a [ImportRun],
        }
        encode(&Response {
            ok: true,
            autosync: &state.autosync,
            sync: self.runtime().health(),
            sources: &state.sources,
            mapped_conversation_count: state.conversations.values().flat_map(ImportRecord::copies).count(),
            released_conversation_count: state
                .conversations
                .values()
                .flat_map(ImportRecord::copies)
                .map(|r| r.released_conversation_ids.as_ref().map_or(0, Vec::len))
                .sum(),
            history: &state.history,
        })
    }
    pub fn set_autosync(&self, enabled: bool) -> Result<String> {
        self.check_live()?;
        let runtime = self.runtime();
        let autosync = self.store.transaction_then(
            |state| {
                let now = self.operation_context().now()?;
                state.autosync = engine::AutosyncState {
                    enabled,
                    updated_at: Some(now),
                };
                Ok((state.autosync.clone(), true))
            },
            |_| {
                if enabled {
                    if runtime.health().running {
                        if !self.is_stopped() {
                            runtime.retry();
                        }
                    } else {
                        runtime.start_when_live(true, self.stop_flag.as_deref());
                    }
                } else {
                    // The switch belongs to the store. Retire every generation
                    // for this profile, including boot callbacks not yet running.
                    let siblings: Vec<_> = SYNC.get_or_init(Default::default)
                        .lock().unwrap_or_else(|e| e.into_inner())
                        .iter()
                        .filter(|(key, _)| key.0 == self.store.path)
                        .map(|(_, service)| service.clone())
                        .collect();
                    for sibling in siblings {
                        sibling.stop();
                    }
                }
                Ok(())
            },
        )?;
        #[derive(Serialize)]
        struct Response {
            ok: bool,
            autosync: engine::AutosyncState,
        }
        encode(&Response { ok: true, autosync })
    }
    pub fn run(&self, source: Option<&str>, mode: &str) -> Result<Vec<ImportRun>> {
        self.run_at_epoch(source, mode, None)
    }
    fn run_at_epoch(
        &self,
        source: Option<&str>,
        mode: &str,
        epoch: Option<&autosync::BootEpoch>,
    ) -> Result<Vec<ImportRun>> {
        self.check_live()?;
        let stale = || {
            if mode != "autosync" { return false; }
            if self.is_stopped() || epoch.is_some_and(|token| !self.runtime().epoch_is_current(token)) {
                return true;
            }
            let Some(guard) = &self.autosync_guard else { return false };
            match guard(&self.ctx) {
                Some(current) => !current,
                None => {
                    if let Some(id) = source { self.runtime().schedule(id); }
                    true
                }
            }
        };
        self.store.transaction_optional(|state| {
            // A watcher can wait behind a profile switch or a stop.
            if stale() {
                return Ok((Vec::new(), false));
            }
            let mut runs = Vec::new();
            for id in sources::SCAN_SOURCE_IDS {
                if source.is_some_and(|s| s != id) {
                    continue;
                }
                let ctx = self.operation_context();
                let now = ctx.now()?;
                let mut sink = sink::NativeImportSink::new(&ctx);
                let detection = self.roots.detect(id);
                if !detection.installed || !detection.available {
                    if source.is_none() {
                        continue;
                    }
                    let outcome = engine::ImportOutcome {
                        errors: vec![detection
                            .unavailable_reason
                            .unwrap_or_else(|| {
                                if detection.installed {
                                    "Source unavailable.".into()
                                } else {
                                    "Not detected on this PC.".into()
                                }
                            })
                            .into()],
                        ..Default::default()
                    };
                    let run = engine::build_run_summary(id, mode, &now, &self.next_id(), &outcome);
                    engine::record_import_run(state, run.clone());
                    runs.push(run);
                    continue;
                }
                let looked = state.sources.get(id).cloned();
                let (rows, unread, unreadable, oversized) = match self.roots.scan(id, engine::source_since_ms(state, id)) {
                    Ok(mut scan) => {
                        if id == "claude-code" && !scan.rows.is_empty() {
                            let owned = crate::archive::cli_copies::bound_claude_sessions(
                                &ctx.projects.profile_dir,
                            );
                            scan.rows.retain(|row| {
                                !owned.contains(&row.external_id.to_utf8_lossy())
                                    || state.conversations.contains_key(
                                        &codevalanche_conversation_import::conversation_key(id, &row.external_id),
                                    )
                            });
                        }
                        (Ok(scan.rows), scan.unread, scan.unreadable, scan.oversized)
                    }
                    Err(error) => (Err(error), None, 0, 0),
                };
                // The actor can also change while reading the source.
                if stale() {
                    let save = !runs.is_empty();
                    return Ok((runs, save));
                }
                let mut run = engine::run_source(
                    state,
                    id,
                    mode,
                    rows.as_ref().map(|r| r.as_slice()).map_err(Clone::clone),
                    &mut sink,
                    &now,
                    "",
                );
                let left_out = unreadable + oversized;
                run.conversations_skipped = (left_out > 0).then_some(left_out);
                if unread.is_some() || unreadable > 0 {
                    // What could be read is in; the next run looks again from the same moment.
                    match looked {
                        Some(looked) => state.sources.insert(id.into(), looked),
                        None => state.sources.shift_remove(id),
                    };
                }
                if let Some(error) = unread {
                    run.error.get_or_insert_with(|| error.into());
                    if let Some(kept) = state.history.first_mut() {
                        kept.error.clone_from(&run.error);
                    }
                }
                self.finish_run_identity(state, &mut run);
                runs.push(run);
            }
            Ok((runs, true))
        })
    }
    pub fn run_response(&self, source: Option<&str>) -> Result<String> {
        self.manual_response(source, false, None)
    }
    fn manual_response(
        &self,
        source: Option<&str>,
        include_zcode: bool,
        t3: Option<Vec<codevalanche_conversation_import::ExternalConversation>>,
    ) -> Result<String> {
        self.check_live()?;
        self.ensure_started(false);
        #[derive(Serialize)]
        struct Response {
            ok: bool,
            runs: Vec<ImportRun>,
        }
        let mut runs = if matches!(source, Some("zcode" | "t3-code")) {
            Vec::new()
        } else {
            self.run(source, "manual")?
        };
        // Never add manual archives to SCAN_SOURCE_IDS (boot, watchers and sync).
        let zcode = (source == Some("zcode") || (source.is_none() && include_zcode))
            .then(|| self.zcode_rows());
        for (id, rows) in [("zcode", zcode), ("t3-code", t3.map(Ok))] {
            let Some(rows) = rows else { continue };
            runs.push(self.store.transaction(|state| {
                let ctx = self.operation_context();
                let mut sink = sink::NativeImportSink::new(&ctx);
                let mut run = engine::run_source(
                    state,
                    id,
                    "manual",
                    rows.as_deref().map_err(Clone::clone),
                    &mut sink,
                    &ctx.now()?,
                    "",
                );
                self.finish_run_identity(state, &mut run);
                Ok(run)
            })?);
        }
        encode(&Response { ok: true, runs })
    }
    pub fn import_file(&self, path: &Path) -> Result<ImportRun> {
        self.check_live()?;
        validate_export_name(path)?;
        let real = regular_export(path)?;
        validate_export_name(&real)?;
        // Validate the complete JSON/ZIP reader result before any state or sink mutation.
        let (rows, skipped) = read_export_counted(&real).map_err(|e| failure(&e.to_string()))?;
        self.store.transaction(|state| {
            let ctx = self.operation_context();
            let mut sink = sink::NativeImportSink::new(&ctx);
            let mut run = engine::import_file_source(
                state,
                "chatgpt-export",
                "manual",
                &rows,
                &mut sink,
                &ctx.now()?,
                "",
            )
            .map_err(|e| failure(&e))?;
            run.conversations_skipped = (skipped > 0).then_some(skipped);
            self.finish_run_identity(state, &mut run);
            Ok(run)
        })
    }
    pub fn file_response(&self, path: &Path) -> Result<String> {
        #[derive(Serialize)]
        struct Response {
            ok: bool,
            run: ImportRun,
        }
        encode(&Response {
            ok: true,
            run: self.import_file(path)?,
        })
    }
    pub fn provenance(
        &self,
        wid: &str,
        cid: &str,
        check: bool,
    ) -> Result<Option<ImportProvenance>> {
        self.check_live()?;
        let ctx = self.operation_context();
        let state = self.store.load();
        let record = find_record(&state, wid, cid);
        if record.is_some() {
            ctx.workspace(wid, "workspace.read")?;
        }
        let supports =
            record.is_some_and(|r| sources::SCAN_SOURCE_IDS.contains(&r.source_id.as_str()));
        let upstream = if check && supports {
            record.filter(|r| r.conversation_id == cid).and_then(|r| {
                self.roots
                    .find(&r.source_id, &r.external_id, r.source_path.as_ref())
            })
        } else {
            None
        };
        let mut sink = sink::NativeImportSink::new(&ctx);
        engine::resolve_provenance(&state, wid, cid, &mut sink, upstream.as_ref(), supports)
            .map_err(|e| failure(&e))
    }
    pub fn provenance_response(&self, wid: &str, cid: &str, check: bool) -> Result<String> {
        #[derive(Serialize)]
        struct Response {
            ok: bool,
            provenance: Option<ImportProvenance>,
        }
        encode(&Response {
            ok: true,
            provenance: self.provenance(wid, cid, check)?,
        })
    }
    pub fn sync(&self, wid: &str, cid: &str) -> Result<SyncResult> {
        self.check_live()?;
        self.store.transaction_optional(|state| {
            let ctx = self.operation_context();
            let record = find_record(state, wid, cid).cloned();
            let tracking = record.as_ref().is_some_and(|r| r.conversation_id == cid);
            if tracking {
                ctx.workspace(wid, "workspace.edit")?;
            }
            let supports = record
                .as_ref()
                .is_some_and(|r| sources::SCAN_SOURCE_IDS.contains(&r.source_id.as_str()));
            let upstream = match record.as_ref().filter(|_| supports && tracking) {
                Some(r) => match self.roots.find_or_unread(
                    &r.source_id,
                    &r.external_id,
                    r.source_path.as_ref(),
                ) {
                    Ok(upstream) => upstream,
                    // Not "no longer exists": the app says it could not read it.
                    Err(_) => {
                        let result = SyncResult {
                            outcome: "source_unavailable".into(),
                            tracking_conversation_id: cid.into(),
                            ..Default::default()
                        };
                        return Ok((result, false));
                    }
                },
                None => None,
            };
            let mut sink = sink::NativeImportSink::new(&ctx);
            let result = engine::force_sync(
                state,
                wid,
                cid,
                supports,
                upstream.as_ref(),
                &mut sink,
                &ctx.now()?,
                "",
            )
            .map_err(|e| failure(&e))?;
            if matches!(result.outcome.as_str(), "fast_forwarded" | "forked") {
                if let Some(run) = state.history.first_mut() {
                    run.id = self.next_id();
                }
            }
            let save = !matches!(
                result.outcome.as_str(),
                "not_imported" | "released" | "source_unavailable"
            );
            Ok((result, save))
        })
    }
    pub fn sync_response(&self, wid: &str, cid: &str) -> Result<String> {
        #[derive(Serialize)]
        struct Response {
            ok: bool,
            result: SyncResult,
        }
        encode(&Response {
            ok: true,
            result: self.sync(wid, cid)?,
        })
    }
}
fn find_record<'a>(state: &'a ImportState, wid: &str, cid: &str) -> Option<&'a ImportRecord> {
    state
        .conversations
        .values()
        .flat_map(ImportRecord::copies)
        .find(|r| r.workspace_id == wid && r.is_or_was(cid))
}
pub(crate) fn encode<T: Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|e| failure(&e.to_string()))
}
fn validate_export_name(path: &Path) -> Result<()> {
    if !path.is_absolute() {
        return Err(Error::new(
            400,
            "",
            "Provide an absolute path to the export file.",
        ));
    }
    let base = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    if base != "conversations.json" && !base.ends_with(".zip") {
        return Err(Error::new(
            400,
            "",
            "Expected conversations.json or the ChatGPT export .zip.",
        ));
    }
    Ok(())
}
fn regular_export(path: &Path) -> Result<PathBuf> {
    codevalanche_conversation_import::reader::resolve_regular_file(path).map_err(|e| {
        Error::new(
            if e.to_string() == "Export file not found." {
                404
            } else {
                400
            },
            "",
            e.to_string(),
        )
    })
}
