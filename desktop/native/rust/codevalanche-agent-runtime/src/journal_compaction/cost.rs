//! Counts successful transfers at the file boundary, including writer commands.
//! The durable transaction carries totals. Detailed offsets live only in tests.
use super::{expiry_checkpoint as checkpoint, CResult};
use codevalanche_agent_durable_writer::RecordVerifier;
use codevalanche_fs_journal::io_scope::{Observer, Scope};
use serde_json::{json, Value};
use std::cell::RefCell;
#[path = "mirror_window.rs"]
pub(super) mod mirror;
#[path = "restart_budget.rs"]
mod restart_budget;
#[path = "cost_ranges.rs"]
mod ranges;
use ranges::{add_range, input_document, ranges_from, window, Ranges};
use restart_budget::{intent_tag, Balance, Book};

thread_local! { static CURRENT: RefCell<Option<Arc<Cost>>> = const { RefCell::new(None) }; }

fn current() -> CResult<Arc<Cost>> {
    CURRENT
        .with_borrow(Clone::clone)
        .ok_or_else(|| "compaction_cost_scope_missing".into())
}

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Instant,
};

#[derive(Copy, Clone, Default, PartialEq)]
struct Bytes {
    read: u64,
    written: u64,
}
/// Fixed headroom a forgetting pass adds, for the control documents of a
/// journal too small for any ratio to cover them.
const FORGET_HEADROOM: u64 = 4 * 1024 * 1024;
/// The pass's I/O ceilings for `d` confirmed input bytes: 3x read, 1.5x write;
/// while forgetting a deleted chat, 8x read and 4x write plus headroom: a
/// deletion the person asked for is not refused by a background budget; the
/// backup and the verified rewrite keep it safe.
///
/// Ș1 (28 Nov 2026): the live rewrite gets 5x read and 2x write plus the
/// same headroom. That is its proven worst case: the walk (d), the backup
/// copy and its readback (2E), the staged and replayed retained journal (2R)
/// and the audit twice (2A), with R <= E <= d and E + A = d. Under 3x a
/// journal whose retained history exceeds half its audit could never finish
/// (`read_budget_infeasible` forever). The archive phase keeps 3x / 1.5x.
pub(super) fn caps_for(d: u64, forgetting: bool, live: bool) -> (u64, u64) {
    if forgetting {
        (d.saturating_mul(8).saturating_add(FORGET_HEADROOM), d.saturating_mul(4).saturating_add(FORGET_HEADROOM))
    } else if live {
        live_caps(d)
    } else {
        normal_caps(d)
    }
}
/// The archive phase's ceilings, and the line a live pass may not cross
/// before it hands the archives to the next pass.
pub(super) fn normal_caps(d: u64) -> (u64, u64) {
    (d.saturating_mul(3), d.saturating_add(d / 2))
}
#[cfg(test)]
thread_local! {
    /// Tests of the refusal machinery (holds, debits, independent archives)
    /// put the live pass back on the archive ratio so their small fixtures
    /// still reach a refusal; the machinery is the same above 5x.
    pub(super) static NARROW_LIVE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}
/// The live rewrite's ceilings (see `caps_for`).
pub(super) fn live_caps(d: u64) -> (u64, u64) {
    #[cfg(test)]
    if NARROW_LIVE.with(|n| n.get()) {
        return normal_caps(d);
    }
    (d.saturating_mul(5).saturating_add(FORGET_HEADROOM), d.saturating_mul(2).saturating_add(FORGET_HEADROOM))
}
/// `caps_for` under the current pass.
pub(super) fn caps(d: u64) -> CResult<(u64, u64)> {
    let c = current()?;
    let c = c.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    Ok(caps_for(d, c.forgetting, c.live))
}
/// True when this live pass spent more than the archive phase may start
/// from: the archives then follow on the next pass, with their own budget.
pub(super) fn spent_beyond_archive_start() -> CResult<bool> {
    let c = current()?;
    let c = c.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    // An independent archive job (`start_independent_archive`) already left
    // the live allowance behind; it has no live spend to compare.
    if !c.live || c.forgetting || c.prior_live_job.is_some() || c.confirmed_bytes == 0 {
        return Ok(false);
    }
    let (r, w) = normal_caps(c.confirmed_bytes);
    let used = c.used();
    Ok(used.read.saturating_add(c.held_lock_bytes) > r || used.written > w)
}
impl Bytes {
    fn add(&mut self, write: bool, n: u64) {
        if write {
            self.written += n;
        } else {
            self.read += n;
        }
    }
    fn json(self) -> Value {
        json!({"readBytes":self.read,"writtenBytes":self.written})
    }
}

#[derive(Default)]
struct Counts {
    /// A deleted chat's runs still hold text (`forget`): its rewrite may
    /// write the journal twice, which no ordinary allowance permits.
    forgetting: bool,
    total: Bytes,
    previous: Bytes,
    unconfirmed: Bytes,
    quantum: Option<Bytes>,
    bootstrap: Option<Bytes>,
    book: Option<Book>,
    mirror: Option<mirror::Window>,
    live: bool,
    live_hold: bool,
    replay_prepared: bool,
    legacy_live_debit: bool,
    prior_live_job:Option<Value>,
    held_generation:Option<(String,u64)>,
    control_credit: u64,
    tick: u64,
    input: Option<Value>,
    checkpoint: Option<Value>,
    pending: Option<(Value, RecordVerifier)>,
    roles: BTreeMap<String, Bytes>,
    aliases: HashMap<String, String>,
    checkpoint_reserve: u64,
    limit: Option<Bytes>,
    declared: BTreeMap<String, Vec<(u64, u64)>>,
    covered: BTreeMap<String, Vec<(u64, u64)>>,
    confirmed_bytes: u64,
    closing: Bytes,
    lock_reads: HashMap<String, u64>,
    held_lock_bytes: u64,
    categories: BTreeMap<String, Bytes>,
    phases: BTreeMap<String, Bytes>,
    files: BTreeMap<String, Bytes>,
    operations: BTreeMap<String, u64>,
    intervals: BTreeMap<String, Vec<(u64, u64)>>,
    replaced: HashSet<String>,
    #[cfg(test)]
    transfers: Vec<Value>,
}

pub(super) struct Cost {
    root: PathBuf,
    sources: HashMap<String, u64>,
    anchor: Option<PathBuf>,
    before: BTreeMap<String, u64>,
    pub before_bytes: u64,
    started: Instant,
    #[cfg(windows)]
    process: Option<[u64; 3]>,
    counts: Mutex<Counts>,
}

fn category(id: &str) -> &'static str {
    if id.starts_with("events.archive-expiry.") {
        return "checkpoint";
    }
    if id.starts_with("backups/") {
        return "backup";
    }
    if id.ends_with(".lock") || id.contains(".abandoned-") {
        return "locks";
    }
    if id.contains(".tmp") || id.contains(".compacting-") || id.contains(".restoring-") || id.contains(".creator-tmp-")
    {
        return "temporary";
    }
    if id.ends_with(".jsonl.gz") {
        return "gzip";
    }
    if id.ends_with(".index.json") {
        return "index";
    }
    if id.contains("leases/") {
        return "leases";
    }
    match id {
        "events.jsonl" => "journal",
        "events.audit.jsonl" => "audit",
        "manifest.json" => "manifest",
        "events.state-snapshot.json" | "events.history-rows.json" => "snapshot",
        "events.archive-ledger.json" => "ledger",
        "anchor" => "anchor",
        "events.head.json" => "head",
        "events.archive-expiry.json" | "events.compaction.json" => "checkpoint",
        "events.compaction-state.json" | "events.compaction-cost.json" => "state",
        "events.audit.key" => "signatures",
        _ => "other",
    }
}

// The capability filesystem can return Windows verbatim paths for a file
// also opened by its ordinary absolute name. Resolve both to one logical ID
// without reopening the file (which might already have been renamed).
fn normal(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let path = path.to_string_lossy();
        if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        if let Some(local) = path.strip_prefix(r"\\?\") {
            return PathBuf::from(local);
        }
    }
    path.to_owned()
}

fn file_id(root: &Path, anchor: Option<&Path>, path: &Path) -> String {
    let path = normal(path);
    if let Ok(relative) = path.strip_prefix(root) {
        return relative.to_string_lossy().replace('\\', "/");
    }
    if Some(path.as_path()) == anchor {
        return "anchor".into();
    }
    format!("external/{}", path.file_name().unwrap_or_default().to_string_lossy())
}

#[cfg(windows)]
fn process() -> Option<[u64; 3]> {
    use windows_sys::Win32::{
        Foundation::FILETIME,
        System::Threading::{GetCurrentProcess, GetProcessIoCounters, GetProcessTimes, IO_COUNTERS},
    };
    let mut times = [FILETIME::default(); 4];
    let [created, exited, kernel, user] = &mut times;
    let mut io = IO_COUNTERS::default();
    let handle = unsafe { GetCurrentProcess() };
    if unsafe { GetProcessTimes(handle, created, exited, kernel, user) } == 0
        || unsafe { GetProcessIoCounters(handle, &mut io) } == 0
    {
        return None;
    }
    let ticks = |t: &FILETIME| (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime);
    Some([ticks(kernel) + ticks(user), io.ReadTransferCount, io.WriteTransferCount])
}

impl Cost {
    pub fn begin(root: &Path) -> io::Result<Arc<Self>> {
        let started = Instant::now();
        #[cfg(windows)]
        let process = process();
        let anchor = if root.try_exists()? {
            Some(normal(
                &codevalanche_agent_durable_writer::Journal::anchor_for_root(root).map_err(io::Error::other)?,
            ))
        } else {
            None
        };
        let root = normal(root);
        let forgetting = super::forget::pending_hint(&root);
        let mut sources = HashMap::new();
        let mut before = BTreeMap::new();
        let before_bytes = super::inventory(&root, |path, size| {
            let id = file_id(&root, anchor.as_deref(), path);
            let kind = category(&id);
            *before.entry(kind.to_owned()).or_default() += size;
            sources.insert(id, size);
        })?;
        Ok(Arc::new(Self {
            root,
            anchor,
            sources,
            before,
            before_bytes,
            started,
            #[cfg(windows)]
            process,
            counts: Mutex::new(Counts { forgetting, ..Default::default() }),
        }))
    }
    pub fn run<T>(self: &Arc<Self>, f: impl FnOnce() -> T) -> T {
        struct Restore(Option<Arc<Cost>>);
        impl Drop for Restore {
            fn drop(&mut self) {
                let previous=self.0.take();
                let nested=CURRENT.with_borrow(|active|active.as_ref().zip(previous.as_ref()).is_some_and(|(a,b)|Arc::ptr_eq(a,b)));
                if let Some(active)=CURRENT.with(|v|v.replace(previous)) {
                    if !nested {
                        if let Some(book)=&mut active.counts.lock().unwrap_or_else(|e|e.into_inner()).book {book.release();}
                    }
                }
            }
        }
        let _restore = Restore(CURRENT.with(|v| v.replace(Some(self.clone()))));
        Scope::run(Some(Scope::new(self.clone(), "planning")), f)
    }
    fn id(&self, path: &Path) -> String {
        file_id(&self.root, self.anchor.as_deref(), path)
    }

    pub fn logged_receipt(&self, line: &Value) -> Value {
        let mut receipt = self.receipt();
        let saw_journal = receipt["confirmedInput"]["intervals"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|r| r["fileId"] == "events.jsonl"));
        let idle = !saw_journal
            && matches!(
                line["reason"].as_str(),
                Some(
                    "startup_window"
                        | "over_budget_nothing_more_allowed"
                        | "archive_eligibility_unchanged"
                        | "recently_checked"
                        | "write_budget_infeasible"
                        | "read_budget_infeasible"
                        | "already_running"
                )
            );
        if idle {
            receipt["plannedInput"] = receipt["input"].take();
            receipt["input"] = input_document(&Ranges::new(), "idle", Vec::new());
            receipt["limits"] = json!({"readBytes":0,"writtenBytes":0,"checkpointReserveBytes":0});
            receipt["idle"] = json!(true);
        }
        #[cfg(not(test))]
        for field in ["input","confirmedInput","plannedInput"] {
            if let Some(input)=receipt.get_mut(field).and_then(Value::as_object_mut) {
                input.shift_remove("intervals");
            }
        }
        receipt
    }
    pub fn receipt(&self) -> Value {
        let mut after = BTreeMap::<String, u64>::new();
        let after_bytes = super::inventory(&self.root, |path, size| {
            *after.entry(category(&self.id(path)).to_owned()).or_default() += size;
        })
        .ok();
        let counts = self.counts.lock().unwrap_or_else(|p| p.into_inner());
        let totals = |map: &BTreeMap<String, Bytes>| {
            map.iter()
                .map(|(k, v)| (k.clone(), v.json()))
                .collect::<serde_json::Map<_, _>>()
        };
        let balance=counts.book.as_ref().map(|b|b.balance);
        // Recovery can finish from the signed ledger alone even when the
        // range-bearing cursor is corrupt. Report the signed denominator
        // explicitly and keep this tick's physical intervals independently.
        let input=counts.input.clone().unwrap_or_else(||match balance {
            Some(b)=>json!({"generation":"recovery","uniqueBytes":b.input,"intervals":[],"rangeEvidence":"signed_count_only","transformSourceFileIds":[]}),
            None=>input_document(&counts.intervals,"unsliced",Vec::new()),
        });
        let d=input["uniqueBytes"].as_u64().unwrap_or(0);
        let cumulative = Bytes {
            read: counts.previous.read + counts.total.read,
            written: counts.previous.written + counts.total.written,
        };
        let observed = if counts.limit.is_some() {
            &counts.covered
        } else {
            &counts.intervals
        };
        let count_only=balance.filter(|b|counts.input.is_none() && b.recovery_input != Some(0));
        let coverage = if let Some(b)=count_only {
            json!({"generation":"recovery","uniqueBytes":b.covered,"intervals":[],
                "transformSourceFileIds":[],"rangeEvidence":"signed_count_only"})
        } else if counts.input.is_none() && balance.is_none() && counts.limit.is_none() {
            // Unsliced work declares exactly the physical intervals it observed.
            input.clone()
        } else {
            input_document(observed, input["generation"].as_str().unwrap_or(""), Vec::new())
        };
        let covered = coverage["uniqueBytes"].as_u64().unwrap_or(0);
        let mut io = json!({"byCategory":totals(&counts.categories),"byPhase":totals(&counts.phases),"byFile":totals(&counts.files),
            "byRole":totals(&counts.roles),"unconfirmedUpperBound":counts.unconfirmed.json(),"conservativeCumulative":counts.used().json(),"closingReserve":counts.closing.json(),"total":counts.total.json(),"cumulative":cumulative.json(),"operations":counts.operations});
        if let Some(job)=&counts.prior_live_job {io["priorLiveJob"]=job.clone();}
        if let Some(b)=balance {
            if b.recovery_input == Some(0) {
                let limits = b.limit();
                io["recoveryJob"] = json!({"declaredBytes":b.input,"readLimit":limits.read,"writeLimit":limits.written});
            }
            io["priorCostKnown"]=json!(!b.legacy);
            io["restartAdmission"]=json!({"plannedBytes":b.input,"confirmedInputBytes":b.covered,
                "metadataCommits":counts.book.as_ref().map_or(0,|book|book.commits)});
        }
        #[cfg(test)]
        {
            let mut transfers = counts.transfers.clone();
            for t in &mut transfers {
                t["tick"] = json!(counts.tick.max(1));
            }
            io["transfers"] = json!(transfers);
        }
        let mut telemetry = json!({"wallMs":self.started.elapsed().as_millis() as u64,"cpuMs":null,"readBytes":null,"writtenBytes":null});
        #[cfg(windows)]
        if let Some((a, b)) = self.process.zip(process()) {
            telemetry["cpuMs"] = json!((b[0] - a[0]) / 10_000);
            telemetry["readBytes"] = json!(b[1] - a[1]);
            telemetry["writtenBytes"] = json!(b[2] - a[2]);
        }
        let limits = caps_for(d, counts.forgetting, counts.live);
        let confirmed = if covered == d { limits } else { caps_for(covered, counts.forgetting, counts.live) };
        json!({"input":input,"confirmedInput":coverage,"checkpoint":counts.checkpoint,"io":io,
            "coverageComplete":count_only.is_none() && d==covered,"confirmedLimits":{"readBytes":confirmed.0,"writtenBytes":confirmed.1},
            "limits":{"readBytes":limits.0,"writtenBytes":limits.1,"checkpointReserveBytes":counts.checkpoint_reserve},
            "inventory":{"beforeBytes":self.before_bytes,"afterBytes":after_bytes,"byCategory":{"before":self.before,"after":after}},
            "process":telemetry})
    }
}

/// The writer already holds the committed head in memory. Install a limit
/// before the scheduler reads a pacing document or writes a lock token.
pub(super) fn start_live(head: &Value) -> CResult<()> {
    let cost = current()?;
    let mut c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    let mut ranges = Ranges::new();
    let mut controls = 0;
    for id in ["manifest.json", "events.head.json", "anchor"] {
        if let Some(&len) = cost.sources.get(id) {
            add_range(ranges.entry(id.into()).or_default(), 0, len);
            controls += len;
        }
    }
    if let Some(&len) = cost.sources.get(super::ledger::LEDGER) {
        add_range(ranges.entry(super::ledger::LEDGER.into()).or_default(), 0, len);
    }
    for (id, field) in [("events.jsonl", "eventsBytes"), ("events.audit.jsonl", "auditBytes")] {
        let len = head[field].as_u64().ok_or("invalid_committed_cost_head")?;
        if cost.sources.get(id).copied().unwrap_or(0) < len {
            return Err("compaction_cost_source_changed".into());
        }
        add_range(ranges.entry(id.into()).or_default(), 0, len);
    }
    let generation = head["mac"].as_str().ok_or("invalid_committed_cost_head")?;
    let input = input_document(&ranges, generation, Vec::new());
    c.control_credit = controls;
    c.live = true;
    c.set_limit(&input)?;
    c.input = Some(input);
    Ok(())
}

pub(super) fn confirm_live(head: &Value) -> CResult<bool> {
    let cost = current()?;
    {
        let c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
        if let Some(input) = &c.input {
            return Ok(c.live && input["generation"] == head["mac"]);
        }
    }
    start_live(head)?;
    Ok(true)
}

/// Before the first payload transfer on re-entry, acquire the metadata-only
/// gate and charge the last owner's high water mark. Even a crash while
/// opening WORK or taking the existing PID lock is now distinguishable.
pub(super) fn bootstrap_resume(root: &Path, signer: &RecordVerifier) -> CResult<()> {
    let cost = current()?;
    let mut book = Book::open(root, signer)?;
    if !book.exists() {
        // Pre-balance intents have no independent measurement of lost work.
        // Bound this recovery separately and settle only its signed ledger.
        // A new-format intent is never eligible for this migration.
        book.save(Balance {
            input: cost.before_bytes,
            legacy: true,
            ..Default::default()
        })
        .map_err(|e| e.to_string())?;
    }
    book.enter_recovery()?;
    let b = book.balance;
    let hard = b.admission();
    let mut c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    // A restart inherits the authenticated job, not the current hint on disk.
    if !b.legacy { c.forgetting = b.forgetting; }
    c.previous = b.confirmed;
    c.unconfirmed = Bytes {
        read: b.upper.read - b.confirmed.read,
        written: b.upper.written - b.confirmed.written,
    };
    c.bootstrap = Some(Bytes {
        read: hard.read.saturating_sub(b.upper.read),
        written: hard.written.saturating_sub(b.upper.written),
    });
    c.book = Some(book);
    Ok(())
}

#[cfg(test)]
pub(super) fn durable_balance_for_test(root: &Path, signer: &RecordVerifier) -> CResult<Value> {
    let book = Book::open(root, signer)?;
    let b = book.balance;
    Ok(json!({"declared":b.input,"confirmed":b.covered,
        "confirmedRead":b.confirmed.read,"confirmedWrite":b.confirmed.written,
        "upperRead":b.upper.read,"upperWrite":b.upper.written}))
}

pub(super) fn legacy_resume() -> CResult<bool> {
    let cost = current()?;
    let c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    Ok(c.book.as_ref().is_some_and(|b| b.balance.legacy))
}

/// Recover legacy cost evidence when it survived. Older checkpoints cannot
/// attest to bootstrap attempts made by older binaries, so keep that visible.
pub(super) fn adopt_legacy(root: &Path, signer: &RecordVerifier, intent: &Value) -> CResult<()> {
    let cost = current()?;
    if cost
        .counts
        .lock()
        .map_err(|_| "compaction_cost_poisoned")?
        .book
        .as_ref()
        .is_none_or(|b| !b.balance.legacy || b.balance.publishing)
    {
        return Ok(());
    }
    let cursor = match checkpoint::read(root, checkpoint::CURSOR, signer) {
        Ok(v) if &v["intent"] == intent => Some(v),
        Ok(_) => None,
        Err(e)
            if matches!(
                e.as_str(),
                "archive_checkpoint_invalid" | "archive_checkpoint_size_limit"
            ) =>
        {
            None
        }
        Err(e) => return Err(e),
    };
    let ticket = match checkpoint::ticket(root, signer) {
        Ok(t) => t.filter(|v| &v["intent"] == intent),
        Err(e) if e == "archive_work_ticket_invalid" => None,
        Err(e) => return Err(e),
    };
    let mut c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    let mut b = c.book.as_ref().unwrap().balance;
    let mut prior = Bytes::default();
    let mut uncertain = Bytes::default();
    if let Some(v) = &cursor {
        if let (Some(d), Ok(read), Ok(written), Some(r), Some(w)) = (
            v["budget"]["input"]["uniqueBytes"].as_u64(),
            hex_field(&v["confirmed"]["readBytes"]),
            hex_field(&v["confirmed"]["writtenBytes"]),
            v["budget"]["unconfirmed"]["readBytes"].as_u64(),
            v["budget"]["unconfirmed"]["writtenBytes"].as_u64(),
        ) {
            b.input = d;
            prior = Bytes { read, written };
            uncertain = Bytes {
                read: r,
                written: w,
            };
        }
    }
    if let Some(t) = ticket.filter(|t| {
        cursor
            .as_ref()
            .is_none_or(|v| t["tick"].as_u64() > v["budget"]["tick"].as_u64())
    }) {
        if let (Ok(hard), Ok(read), Ok(written), Ok(r), Ok(w)) = (
            hex_field(&t["hardRead"]),
            hex_field(&t["read"]),
            hex_field(&t["written"]),
            hex_field(&t["readUpper"]),
            hex_field(&t["writeUpper"]),
        ) {
            if r >= read && w >= written {
                b.input = hard / 3;
                prior = Bytes { read, written };
                uncertain = Bytes {
                    read: r - read,
                    written: w - written,
                };
            }
        }
    }
    let mut after = c.used();
    after.read = after
        .read
        .saturating_add(prior.read)
        .saturating_add(uncertain.read);
    after.written = after
        .written
        .saturating_add(prior.written)
        .saturating_add(uncertain.written);
    let hard = b.limit();
    if after.read.saturating_add(c.held_lock_bytes) > hard.read || after.written > hard.written {
        return Err("compaction_io_budget_exhausted".into());
    }
    c.previous.read += prior.read;
    c.previous.written += prior.written;
    c.unconfirmed.read += uncertain.read;
    c.unconfirmed.written += uncertain.written;
    b.confirmed = Bytes {
        read: c.previous.read + c.total.read,
        written: c.previous.written + c.total.written,
    };
    b.upper = after;
    b.publishing = true;
    c.book
        .as_mut()
        .unwrap()
        .save(b)
        .map_err(|e| e.to_string())?;
    c.bootstrap = Some(Bytes {
        read: hard.read - (after.read - c.total.read),
        written: hard.written - (after.written - c.total.written),
    });
    Ok(())
}

pub(super) fn check_intent(intent: &Value) -> CResult<()> {
    let cost = current()?;
    let c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    let b = c
        .book
        .as_ref()
        .ok_or("archive_restart_balance_missing")?
        .balance;
    if !b.legacy && b.intent != intent_tag(intent)? {
        return Err("archive_restart_intent_mismatch".into());
    }
    Ok(())
}

pub(super) fn begin_expiry(root: &Path, signer: &RecordVerifier, intent: &Value) -> CResult<()> {
    let cost = current()?;
    let mut book = Book::open(root, signer)?;
    // A crash between deleting the finished intent and deleting its balance
    // can leave the previous empty entry. The compaction lock fences reuse.
    book.clear()?;
    book.balance.intent = intent_tag(intent)?;
    let mut c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    book.balance.forgetting = c.forgetting;
    c.book = Some(book);
    c.save_balance(None, None)
}

impl Counts {
    fn save_balance(&mut self, recovery_input: Option<u64>, reservation: Option<Bytes>) -> CResult<()> {
        let input = self
            .input
            .as_ref()
            .and_then(|v| v["uniqueBytes"].as_u64())
            .ok_or("compaction_cost_input_missing")?;
        let confirmed = Bytes {
            read: self.previous.read + self.total.read,
            written: self.previous.written + self.total.written,
        };
        let previous = self.book.as_ref()
            .ok_or("archive_restart_balance_missing")?.balance;
        let balance = Balance {
            intent: previous.intent,
            forgetting: previous.forgetting,
            confirmed,
            upper: reservation.unwrap_or_else(|| self.used()),
            input,
            covered: self.confirmed_bytes,
            publishing: recovery_input.is_some(),
            recovery_input,
            legacy: false,
        };
        self.book
            .as_mut()
            .ok_or("archive_restart_balance_missing")?
            .save(balance)
            .map_err(|e| e.to_string())
    }
}

pub(super) fn publishing() -> CResult<bool> {
    let cost = current()?;
    let c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    Ok(c.book.as_ref().is_some_and(|b| b.balance.publishing))
}

pub(super) fn unpublished_recovery() -> CResult<Option<u128>> {
    let cost = current()?;
    let c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    Ok(c.book.as_ref().map(|book| book.balance)
        .filter(|b| !b.publishing && !b.forgetting && !b.legacy && b.recovery_input == Some(0))
        .map(|b| b.intent))
}

pub(super) fn finish_expiry() -> CResult<()> {
    let cost = current()?;
    let mut c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    if let Some(book) = &mut c.book {
        book.clear()?;
    }
    Ok(())
}

/// The signed v1 index fixes the original range of every compressed input.
/// Scratch and destination names never enter the denominator, including at restart.
pub(super) fn archive_input(sources: &[(i64, usize, (PathBuf, Value, u64), String)], generation: &str, deletion: bool) -> CResult<()> {
    let cost = current()?;
    let mut c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    for (_, _, _, id) in sources {
        let target = super::archive::paths(&cost.root, id);
        for path in [target.archive, target.index] {
            c.replaced.insert(cost.id(&path));
        }
    }
    if !c.live {
        if let Some(input) = &c.input {
            if input["generation"] != generation {
                return Err("archive_checkpoint_generation_changed".into());
            }
            return Ok(());
        }
    }
    c.live = false;
    c.forgetting &= deletion;
    c.control_credit = 0;
    let mut ranges = c.intervals.clone();
    let mut streams = Vec::new();
    for (_, _, (path, index, _), _) in sources {
        let id = cost.id(path);
        let size = index["bytes"].as_u64().ok_or("archive_size_invalid")?;
        // An archive created by the live swap in this same job is an output.
        if c.replaced.contains(&id) || cost.sources.get(&id) != Some(&size) {
            continue;
        }
        add_range(ranges.entry(id.clone()).or_default(), 0, size);
        streams.push(id);
    }
    let input = input_document(&ranges, generation, streams);
    c.set_limit(&input)?;
    c.input = Some(input);
    Ok(())
}

impl Counts {
    fn used(&self) -> Bytes {
        Bytes {
            read: self
                .previous
                .read
                .saturating_add(self.total.read)
                .saturating_add(self.unconfirmed.read),
            written: self
                .previous
                .written
                .saturating_add(self.total.written)
                .saturating_add(self.unconfirmed.written),
        }
    }
    fn set_limit(&mut self, input: &Value) -> CResult<()> {
        let d = input["uniqueBytes"].as_u64().ok_or("compaction_cost_input_missing")?;
        self.install_limit(d, ranges_from(&input["intervals"])?)
    }
    fn install_limit(&mut self, d: u64, declared: Ranges) -> CResult<()> {
        let (read, written) = caps_for(d, self.forgetting, self.live);
        let limit = Bytes { read, written };
        let used = self.used();
        self.declared = declared;
        (self.covered, self.confirmed_bytes) = ranges::intersection(&self.intervals, &self.declared);
        self.limit = Some(limit);
        if used.read.saturating_add(self.held_lock_bytes) > limit.read || used.written > limit.written {
            return Err("compaction_io_budget_exhausted".into());
        }
        Ok(())
    }
    fn reserve_close(&mut self, read: u64, written: u64) -> CResult<()> {
        let Some(limit) = self.limit else {
            return Err("compaction_cost_input_missing".into());
        };
        let used = self.used();
        if used.read.saturating_add(self.held_lock_bytes).saturating_add(read) > limit.read
            || used.written.saturating_add(written) > limit.written
        {
            return Err("compaction_io_budget_exhausted".into());
        }
        self.closing = Bytes { read, written };
        self.checkpoint_reserve = self.checkpoint_reserve.max(written);
        Ok(())
    }
}
/// A distinct retirement job can use only pre-existing archive and control
/// inputs. The exhausted live reservation stays signed on disk and is exposed
/// separately. This transition is legal only before any content transfer.
pub(super) fn start_independent_archive()->CResult<()> {
    let meter=current()?;
    let mut c=meter.counts.lock().map_err(|_|"compaction_cost_poisoned")?;
    if !c.live_hold || c.total!=Bytes::default() || c.held_lock_bytes!=0 {return Err("archive_job_boundary_invalid".into());}
    c.prior_live_job=Some(json!({"generation":c.input.as_ref().map(|v|&v["generation"]),
        "originalBytes":c.held_generation.as_ref().map(|v|v.1),"confirmed":c.previous.json(),
        "unconfirmedUpperBound":c.unconfirmed.json(),"conservativeCumulative":c.used().json()}));
    c.previous=Bytes::default();
    c.unconfirmed=Bytes::default();
    c.held_generation=None;
    c.live_hold=false;
    c.legacy_live_debit=false;
    c.intervals.clear();
    let mut ranges=Ranges::new();
    for (id,len) in &meter.sources {
        if ["manifest.json","events.head.json","anchor",super::ledger::LEDGER].contains(&id.as_str())
            || id.starts_with("archive/") && (id.ends_with(".index.json") || id.ends_with(".jsonl.gz")) {
            add_range(ranges.entry(id.clone()).or_default(),0,*len);
        }
    }
    let input=input_document(&ranges,"archive-admission",Vec::new());
    c.set_limit(&input)?;
    c.input=Some(input);
    Ok(())
}

pub(super) fn planned_live_bytes()->CResult<u64> {
    let meter=current()?;
    let c=meter.counts.lock().map_err(|_|"compaction_cost_poisoned")?;
    c.input.as_ref().and_then(|v|v["uniqueBytes"].as_u64()).ok_or("compaction_cost_input_missing".into())
}

pub(super) fn held_generation()->CResult<Option<String>> {
    Ok(current()?.counts.lock().map_err(|_|"compaction_cost_poisoned")?.held_generation.as_ref().map(|v|v.0.clone()))
}

pub(super) fn held_live_job()->CResult<bool> {
    Ok(current()?.counts.lock().map_err(|_|"compaction_cost_poisoned")?.live_hold)
}

pub(super) fn live_checkpoint(legacy:bool)->CResult<(u64,u64,u64,bool)> {
    let meter=current()?;
    let mut c=meter.counts.lock().map_err(|_|"compaction_cost_poisoned")?;
    c.live_hold=true;
    c.legacy_live_debit|=legacy;
    let d=c.input.as_ref().and_then(|input|input["uniqueBytes"].as_u64()).ok_or("compaction_cost_input_missing")?;
    if c.held_generation.is_none() {
        let generation=c.input.as_ref().and_then(|input|input["generation"].as_str()).ok_or("compaction_cost_input_missing")?.to_owned();
        c.legacy_live_debit |= c.confirmed_bytes != d;
        c.held_generation=Some((generation,d));
    }
    let used = c.used();
    Ok((c.held_generation.as_ref().unwrap().1,used.read,used.written,c.legacy_live_debit))
}

/// Split one live allowance, never issue a second one. Only small jobs fit
/// two complete walks plus their controls in the original headroom. Once
/// the backup has been read back, cap *every* remaining transfer, including
/// the writer's publication, before persisting the signed upper bound.
pub(super) fn reserve_replay() -> CResult<Option<(u64, u64, u64)>> {
    let meter = current()?;
    let mut c = meter.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    let d = c.confirmed_bytes;
    if c.live_hold || !c.live || c.forgetting || d == 0 || d > FORGET_HEADROOM / 10
        || c.input.as_ref().and_then(|v| v["uniqueBytes"].as_u64()) != Some(d) {
        return Ok(None);
    }
    let Some(limit) = c.limit else { return Ok(None) };
    let slice = Bytes { read: limit.read / 2, written: limit.written / 2 };
    let used = c.used();
    if used.read.saturating_add(c.held_lock_bytes).saturating_add(d * 5) > slice.read
        || used.written.saturating_add(d * 2) > slice.written {
        return Ok(None);
    }
    c.limit = Some(slice);
    Ok(Some((d, slice.read, slice.written)))
}

pub(super) fn replay_prepared() -> CResult<bool> {
    Ok(current()?.counts.lock().map_err(|_| "compaction_cost_poisoned")?.replay_prepared)
}

pub(super) fn restore_live_debit(d:u64,r:u64,w:u64,mode:u64,stable:bool,ledger_stable:bool)->CResult<bool> {
    let meter=current()?;
    let mut c=meter.counts.lock().map_err(|_|"compaction_cost_poisoned")?;
    let input=c.input.clone().ok_or("compaction_cost_input_missing")?;
    let current_d=input["uniqueBytes"].as_u64().ok_or("compaction_cost_input_missing")?;
    c.live_hold=true;
    c.held_generation=Some((input["generation"].as_str().ok_or("compaction_cost_input_missing")?.to_owned(),d));
    if mode != 0 {
        c.unconfirmed=Bytes{read:r,written:w};
        c.legacy_live_debit=true;
        if mode == mirror::MODE {
            // The marker is issued only after full coverage of this exact
            // source. As for measured debits, restore that coverage only on
            // matching files. The retry still walks and authenticates them.
            if !stable || !ledger_stable || d != current_d || d == 0
                || c.unconfirmed != mirror::upper(d) {
                return Ok(false);
            }
            for (file, ranges) in c.declared.clone() {
                for (a, b) in ranges {
                    add_range(c.intervals.entry(file.clone()).or_default(), a, b);
                }
            }
            c.set_limit(&input)?;
            c.replay_prepared = true;
            return Ok(true);
        }
        // A retry receives no coverage for bytes from another process.
        // Debit its whole reserved slice and reauthenticate the source.
        let (reads, writes) = live_caps(d);
        c.replay_prepared = mode == super::cost_pacing::RESERVED_REPLAY && stable && ledger_stable
            && d == current_d && r == reads / 2 && w == writes / 2;
        return Ok(c.replay_prepared);
    }
    c.previous=Bytes{read:r,written:w};
    let (cap_r,cap_w)=live_caps(d.min(current_d));
    if !stable || r>=cap_r || w>=cap_w {return Ok(false);}
    // Only the exact original journal, audit and head controls earn historical
    // coverage. A replacement ledger earns credit when it is physically read.
    for (file,ranges) in c.declared.clone() {
        if file!=super::ledger::LEDGER || ledger_stable {for (a,b) in ranges {add_range(c.intervals.entry(file.clone()).or_default(),a,b);}}
    }
    c.set_limit(&input)?;
    let usable=c.confirmed_bytes.min(d);
    let (cap_r,cap_w)=live_caps(usable);
    Ok(r.saturating_add(4096)<cap_r && w.saturating_add(2048)<cap_w)
}

pub(super) fn live_debit()->CResult<(u64,u64,u64,u64)> {
    let meter=current()?;
    let c=meter.counts.lock().map_err(|_|"compaction_cost_poisoned")?;
    let used = c.used();
    Ok((c.confirmed_bytes,used.read,used.written,c.held_lock_bytes))
}
pub(super) fn live_allowance() -> CResult<(u64, u64, u64)> {
    let cost = current()?;
    let c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    let d = c.confirmed_bytes;
    let limit = c
        .limit
        .ok_or("compaction_cost_input_missing")?
        .written
        .min(caps_for(d, c.forgetting, c.live).1);
    Ok((d, limit, c.used().written))
}
pub(super) fn handle() -> CResult<Arc<Cost>> {
    current()
}
impl Cost {
    pub(super) fn arm_expiry_publication(&self, recovery_input:u64)->CResult<()> {
        let mut c=self.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
        c.save_balance(Some(recovery_input),None)
    }
    pub(super) fn cover_publication(&self, read: u64, write: u64) -> CResult<()> {
        let mut c = self.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
        let Some(cap) = c.limit else {
            return Err("compaction_cost_input_missing".into());
        };
        let d = c.confirmed_bytes;
        let (cap_r, cap_w) = caps_for(d, c.forgetting, c.live);
        let rr = cap
            .read
            .min(cap_r)
            .min(c.quantum.map_or(u64::MAX, |q| q.read));
        let ww = cap
            .written
            .min(cap_w)
            .min(c.quantum.map_or(u64::MAX, |q| q.written));
        let used = c.used();
        if used.read.saturating_add(c.held_lock_bytes).saturating_add(read) > rr
            || used.written.saturating_add(write) > ww
        {
            #[cfg(test)]
            println!("m12_close_refusal {}", json!({"operation":"cover_publication","confirmedInput":d,
                "read":used.read,"written":used.written,"heldLockRead":c.held_lock_bytes,
                "closingRead":read,"closingWrite":write,"readCap":rr,"writeCap":ww}));
            return Err("compaction_io_budget_exhausted".into());
        }
        c.reserve_close(read, write)
    }
}

pub(super) fn reserve_close(read: u64, written: u64) -> CResult<()> {
    current()?
        .counts
        .lock()
        .map_err(|_| "compaction_cost_poisoned")?
        .reserve_close(read, written)
}

pub(super) fn frontier(
    generation: &str,
    file: &str,
    offset: u64,
    staged: &str,
    staged_bytes: u64,
    status: &str,
) -> CResult<Value> {
    let cost = current()?;
    let mut c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    let cp = json!({"sourceGeneration":generation,"sourceFileId":file,"sourceOffset":offset,
        "stagedGeneration":staged,"stagedBytes":staged_bytes,"status":status});
    c.checkpoint = Some(cp.clone());
    let coverage = input_document(&c.covered, generation, Vec::new());
    let mut budget=json!({"input":c.input,"covered":coverage["intervals"],"unconfirmed":c.unconfirmed.json(),"tick":c.tick.max(1),"checkpoint":cp});
    if let Some(prior)=&c.prior_live_job {budget["priorLiveJob"]=prior.clone();}
    Ok(budget)
}

/// Keep the cursor unpublished until all content I/O of this tick, including
/// ownership verification of the compaction lock, has actually completed.
pub(super) fn prepare_cursor(payload: Value, signer: &RecordVerifier) -> CResult<()> {
    let envelope = checkpoint::envelope(checkpoint::CURSOR, &payload, signer)?;
    let mut sizing = envelope.clone();
    sizing["confirmed"] = json!({"readBytes":"0000000000000000","writtenBytes":"0000000000000000"});
    let size = checkpoint::signed_bytes(sizing, signer)?.len() as u64;
    let cost = current()?;
    let mut c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    let close_reads = c.closing.read;
    c.reserve_close(close_reads, size)?;
    c.pending = Some((envelope, signer.clone()));
    Ok(())
}

fn hex_field(value: &Value) -> CResult<u64> {
    let s = value
        .as_str()
        .filter(|s| s.len() == 16)
        .ok_or("archive_checkpoint_cost_invalid")?;
    u64::from_str_radix(s, 16).map_err(|_| "archive_checkpoint_cost_invalid".into())
}

pub(super) fn restore(cursor: &Value) -> CResult<()> {
    let budget = &cursor["budget"];
    let input = &budget["input"];
    let cp = &budget["checkpoint"];
    let tick = budget["tick"]
        .as_u64()
        .ok_or("archive_checkpoint_cost_invalid")?;
    let d = input["uniqueBytes"].as_u64().ok_or("archive_checkpoint_cost_invalid")?;
    if cp["sourceGeneration"] != input["generation"] {
        return Err("archive_checkpoint_cost_invalid".into());
    }
    let previous = Bytes {
        read: hex_field(&cursor["confirmed"]["readBytes"])?,
        written: hex_field(&cursor["confirmed"]["writtenBytes"])?,
    };
    let cost = current()?;
    let mut c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    let next_tick = tick
        .checked_add(1)
        .ok_or("archive_checkpoint_cost_invalid")?;
    let cursor_uncertain = Bytes {
        read: budget["unconfirmed"]["readBytes"]
            .as_u64()
            .ok_or("archive_checkpoint_cost_invalid")?,
        written: budget["unconfirmed"]["writtenBytes"]
            .as_u64()
            .ok_or("archive_checkpoint_cost_invalid")?,
    };
    let b = c
        .book
        .as_ref()
        .ok_or("archive_restart_balance_missing")?
        .balance;
    if b.input != d
        || previous.read.saturating_add(cursor_uncertain.read) > b.upper.read
        || previous.written.saturating_add(cursor_uncertain.written) > b.upper.written
    {
        return Err("archive_checkpoint_cost_invalid".into());
    }
    let coverage = ranges_from(&budget["covered"])?;
    let declared = ranges_from(&input["intervals"])?;
    c.input = Some(input.clone());
    // Documentary only. The signed prior-live history can never add input
    // ranges or satisfy a debit on the independent archive's balance.
    c.prior_live_job=budget.get("priorLiveJob").cloned();
    c.checkpoint = Some(cp.clone());
    c.tick = next_tick;
    for (id, ranges) in coverage {
        let observed = c.intervals.entry(id).or_default();
        for (a, b) in ranges {
            add_range(observed, a, b);
        }
    }
    c.install_limit(d, declared)?;
    c.bootstrap = None;
    Ok(())
}

pub(super) fn recover_ticket(ticket: &Value, cursor: &Value) -> CResult<()> {
    let cost = current()?;
    let mut c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    let hard = c.limit.ok_or("compaction_cost_input_missing")?;
    let book = c.book.as_ref().ok_or("archive_restart_balance_missing")?;
    if let Some(next) = book.balance.resume_tick(ticket, cursor, hard)? {
        c.tick = next;
    }
    Ok(())
}

/// Publish a conservative ceiling before allowing any member I/O beyond the
/// signed frontier. A clean cursor supersedes the ticket. A lost process leaves
/// the upper bound, never a fabricated claim about how many bytes executed.
pub(super) fn start_quantum(
    root: &Path,
    signer: &RecordVerifier,
    intent: &Value,
    file: &str,
    offset: u64,
    slice: u64,
    read: u64,
    write: u64,
    reopen_reserve: u64,
) -> CResult<()> {
    let cost = current()?;
    // file_size emits a scoped metadata operation, which takes counts itself.
    let control_bytes=super::file_size(&root.join(checkpoint::PLAN))
        .saturating_add(super::file_size(&root.join(checkpoint::CURSOR)))
        .saturating_add(super::file_size(&root.join(super::expiry::RECEIPT)));
    let (raw, cap) = {
        let mut c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
        let hard = c.limit.ok_or("compaction_cost_input_missing")?;
        // Advance only by declared source bytes that this tick can newly cover.
        // A replay of an already read prefix earns no additional credit.
        let end = offset.saturating_add(slice);
        let overlap = |ranges: Option<&Vec<(u64,u64)>>| -> u64 {
            ranges.into_iter().flatten().map(|&(a,b)| end.min(b).saturating_sub(offset.max(a))).sum()
        };
        let fresh = overlap(c.declared.get(file)).saturating_sub(overlap(c.covered.get(file)));
        c.control_credit = c.confirmed_bytes.saturating_add(fresh);
        let confirmed = Bytes {
            read: c.previous.read + c.total.read,
            written: c.previous.written + c.total.written,
        };
        let before = c.used();
        let fixed = |n: u64| format!("{n:016x}");
        let mut ticket = json!({"intent":intent,"source":file,"offset":offset,"tick":c.tick.max(1),
            "read":fixed(confirmed.read),"written":fixed(0),"readUpper":fixed(0),"writeUpper":fixed(0),"hardRead":fixed(hard.read),"hardWrite":fixed(hard.written)});
        let len = checkpoint::ticket_bytes(ticket.clone(), signer)?.len() as u64;
        // Keep enough capacity to read the signed controls and settle an
        // abandoned attempt even if it consumed its entire allocation.
        let controls = control_bytes
            .saturating_add(reopen_reserve)
            .saturating_add(4096);
        let r = hard.read.saturating_sub(controls);
        let w = hard.written.saturating_sub(len.saturating_add(256));
        let cap = Bytes {
            read: before.read.saturating_add(read).min(r),
            written: before.written.saturating_add(len).saturating_add(write).min(w),
        };
        if cap.read <= before.read || cap.written <= before.written.saturating_add(len) {
            return Err("compaction_io_budget_exhausted".into());
        }
        ticket["written"] = json!(fixed(confirmed.written + len));
        ticket["readUpper"] = json!(fixed(cap.read));
        ticket["writeUpper"] = json!(fixed(cap.written));
        let raw = checkpoint::ticket_bytes(ticket, signer)?;
        if raw.len() as u64 != len {
            return Err("archive_work_ticket_invalid".into());
        }
        (raw, cap)
    };
    Scope::phase("reservation", || {
        super::write_durably(root, &root.join(checkpoint::WORK), raw.as_bytes())
    })?;
    let mut c=cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
    c.save_balance(None,Some(cap))?;
    c.quantum=Some(cap);
    Ok(())
}

pub(super) fn seal(root: &Path, fault: &super::Fault) -> CResult<()> {
    let cost = current()?;
    let (mut envelope, signer, totals) = {
        let mut c = cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?;
        let (envelope, signer) = c.pending.take().ok_or("archive_checkpoint_missing")?;
        (
            envelope,
            signer,
            Bytes {
                read: c.previous.read + c.total.read,
                written: c.previous.written + c.total.written,
            },
        )
    };
    fault.at("expiry-before-checkpoint")?;
    // Fixed-width fields outside compression make the self-inclusive final byte
    // count exact. The same atomic rename commits both frontier and counters.
    let confirmed =
        |written: u64| json!({"readBytes":format!("{:016x}",totals.read),"writtenBytes":format!("{:016x}",written)});
    envelope["confirmed"] = confirmed(0);
    let size = checkpoint::signed_bytes(envelope.clone(), &signer)?.len();
    envelope["confirmed"] = confirmed(
        totals
            .written
            .checked_add(size as u64)
            .ok_or("archive_checkpoint_cost_invalid")?,
    );
    let raw = checkpoint::signed_bytes(envelope, &signer)?;
    if raw.len() != size {
        return Err("archive_checkpoint_cost_invalid".into());
    }
    cost.counts
        .lock()
        .map_err(|_| "compaction_cost_poisoned")?
        .checkpoint_reserve = size as u64;
    Scope::phase("checkpoint", || {
        super::write_durably(root, &root.join(checkpoint::CURSOR), raw.as_bytes())
    })?;
    cost.counts.lock().map_err(|_| "compaction_cost_poisoned")?.save_balance(None,None)?;
    fault.at("expiry-checkpoint")
}

impl Observer for Cost {
    fn transfer(
        &self,
        phase: &str,
        path: &Path,
        offset: u64,
        write: bool,
        requested: usize,
        operation: &mut dyn FnMut(usize) -> io::Result<usize>,
    ) -> io::Result<usize> {
        let mut c = self.counts.lock().unwrap_or_else(|p| p.into_inner());
        if requested == 0 {
            return Ok(0);
        }
        let id = self.id(path);
        let physical = category(&id);
        let lock = physical == "locks";
        let source_size = if write || c.replaced.contains(&id) {
            None
        } else {
            self.sources.get(&id).copied()
        };
        let closing = matches!(
            phase.rsplit('.').next(),
            Some("checkpoint" | "recovery" | "publication" | "verification")
        );
        let mut allowed = requested;
        let mut novel = false;
        if let Some(boot) = c.bootstrap {
            if write && (requested as u64 > boot.written.saturating_sub(c.total.written)
                || lock && requested as u64>boot.read.saturating_sub(c.total.read).saturating_sub(c.held_lock_bytes)) {
                return Err(io::Error::other("compaction_io_budget_exhausted"));
            }
            if !write {
                let room =
                    boot.read
                        .saturating_sub(c.total.read)
                        .saturating_sub(if lock { 0 } else { c.held_lock_bytes });
                allowed = allowed.min(usize::try_from(room).unwrap_or(usize::MAX));
                if allowed == 0 {
                    *c.operations.entry("stat".into()).or_default() += 1;
                    if std::fs::metadata(path).is_ok_and(|m| offset >= m.len()) {
                        return Ok(0);
                    }
                    return Err(io::Error::other("compaction_io_budget_exhausted"));
                }
            }
        }
        let debit = if !write && lock { c.lock_reads.get(&id).copied().unwrap_or(0) } else { 0 };
        let other_locks = c.held_lock_bytes.saturating_sub(debit);
        let used = c.used();
        if let Some(mut hard) = c.limit {
            if let Some(q) = c.quantum {
                hard.read = hard.read.min(q.read);
                hard.written = hard.written.min(q.written);
            }
            let d = c.confirmed_bytes.max(c.control_credit);
            let (cap_r, cap_w) = caps_for(d, c.forgetting, c.live);
            let limit = Bytes {
                read: hard.read.min(cap_r),
                written: hard.written.min(cap_w),
            };
            if source_size.is_some() {
                if let Some(declared) = c.declared.get(&id) {
                    let (target, until) = window(declared, offset);
                    let (seen, seen_until) = window(c.covered.get(&id).map_or(&[][..], Vec::as_slice), offset);
                    allowed = allowed.min(usize::try_from(until.min(seen_until)).unwrap_or(usize::MAX));
                    novel = target && !seen;
                }
            }
            let rr = limit
                .read
                .saturating_sub(used.read)
                .saturating_sub(other_locks)
                .saturating_sub(if closing { 0 } else { c.closing.read });
            let ww =
                limit
                    .written
                    .saturating_sub(used.written)
                    .saturating_sub(if closing { 0 } else { c.closing.written });
            let room = if write { ww } else { rr };
            if write {
                // A rejected write must not produce a partial control document
                // or lock token. Physical short writes are charged on return.
                if requested as u64 > room || lock && requested as u64 > rr {
                    #[cfg(test)]
                    println!("m12_transfer_refusal {}",json!({"phase":phase,"file":id,"offset":offset,"requested":requested,
                        "write":write,"confirmedInput":d,"closingRead":c.closing.read,"closingWrite":c.closing.written,
                        "used":used.json(),"limit":limit.json(),"roomRead":rr,"roomWrite":ww,"heldLockRead":other_locks}));
                    return Err(io::Error::other("compaction_io_budget_exhausted"));
                }
            } else {
                let read_room = if novel {
                    hard.read
                        .saturating_sub(used.read)
                        .saturating_sub(other_locks)
                        .saturating_sub(if closing { 0 } else { c.closing.read })
                } else {
                    room
                };
                allowed = allowed.min(usize::try_from(read_room).unwrap_or(usize::MAX));
                if allowed == 0 {
                    *c.operations.entry("stat".into()).or_default() += 1;
                    if std::fs::metadata(path).is_ok_and(|m| offset >= m.len()) {
                        return Ok(0);
                    }
                    #[cfg(test)]
                    println!("m12_transfer_refusal {}",json!({"phase":phase,"file":id,"offset":offset,"requested":requested,
                        "write":write,"confirmedInput":d,"closingRead":c.closing.read,"closingWrite":c.closing.written,
                        "used":used.json(),"limit":limit.json(),"roomRead":rr,"roomWrite":ww,"heldLockRead":other_locks}));
                    return Err(io::Error::other("compaction_io_budget_exhausted"));
                }
            }
        }
        let mut prior_reservation=None;
        if let Some(book) = c.book.as_mut().filter(|book| book.exists()) {
            let cap=book.balance.admission();
            let room=if write {cap.written.saturating_sub(used.written)} else {cap.read.saturating_sub(used.read).saturating_sub(other_locks)};
            if write && allowed as u64>room {return Err(io::Error::other("compaction_io_budget_exhausted"));}
            allowed=allowed.min(usize::try_from(room).unwrap_or(usize::MAX));
            if allowed==0 {
                if !write && std::fs::metadata(path).is_ok_and(|m|offset>=m.len()) {return Ok(0);}
                return Err(io::Error::other("compaction_io_budget_exhausted"));
            }
            let prior=book.balance.upper;
            book.reserve(used,write,allowed as u64)?;
            if !write && book.balance.upper.read!=prior.read {prior_reservation=Some((prior.read,used.read));}
        }
        c.admit_mirror(write, allowed as u64)?;
        let n = operation(allowed)?;
        // EOF or a short control read may have needed a large caller buffer.
        // Refund the unused reservation only after the syscall has returned.
        let refund=prior_reservation.and_then(|(prior,used)|{
            let book=c.book.as_mut()?;
            let mut b=book.balance;
            let end=prior.max(used.saturating_add(n as u64).saturating_add(b.padding()));
            if end>=b.upper.read {return None;}
            b.upper.read=end;
            Some(book.save(b))
        });
        // Account for the completed syscall even if persisting the refund fails.
        // The original reservation remains conservative on disk.
        if n == 0 {
            if let Some(result)=refund {result?;}
            return Ok(0);
        }
        if novel {
            add_range(c.covered.entry(id.clone()).or_default(), offset, offset + n as u64);
            c.confirmed_bytes = c.confirmed_bytes.saturating_add(n as u64);
        }
        if lock {
            if write {
                *c.lock_reads.entry(id.clone()).or_default() += n as u64;
                c.held_lock_bytes += n as u64;
            } else {
                let released = c.lock_reads.get_mut(&id).map_or(0, |r| {
                    let used = (*r).min(n as u64);
                    *r -= used;
                    used
                });
                c.held_lock_bytes -= released;
            }
        } else if closing {
            if write {
                c.closing.written = c.closing.written.saturating_sub(n as u64);
            } else {
                c.closing.read = c.closing.read.saturating_sub(n as u64);
            }
        }
        let alias = c.aliases.get(&id).map(|target| category(target));
        let kind = alias.unwrap_or(physical);
        if write {
            c.replaced.insert(id.clone());
        }
        let original = source_size.filter(|_| matches!(
            physical,
            "journal" | "audit" | "gzip" | "index" | "ledger" | "head" | "manifest" | "anchor" | "snapshot"
        ));
        if let Some(size) = original {
            let end = offset.saturating_add(n as u64).min(size);
            add_range(c.intervals.entry(id.clone()).or_default(), offset, end);
        }
        let role = if original.is_some() {
            "source"
        } else if physical == "temporary" || alias.is_some() {
            "temporary"
        } else {
            "generated"
        };
        let identity = if original.is_some() { id } else { format!("{id}#generated") };
        c.roles.entry(role.to_owned()).or_default().add(write, n as u64);
        c.total.add(write, n as u64);
        c.categories.entry(kind.to_owned()).or_default().add(write, n as u64);
        c.phases.entry(phase.to_owned()).or_default().add(write, n as u64);
        c.files.entry(identity.clone()).or_default().add(write, n as u64);
        #[cfg(test)]
        c.transfers.push(
            json!({"tick":1,"phase":phase,"category":kind,"fileId":identity,"role":role,"offset":offset,
            "readBytes":if write {0} else {n},"writtenBytes":if write {n} else {0}}),
        );
        if let Some(result)=refund {result?;}
        Ok(n)
    }
    fn replaced(&self, path: &Path) {
        self.counts
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .replaced
            .insert(self.id(path));
    }
    fn stage(&self, temp: &Path, target: &Path) {
        self.counts
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .aliases
            .insert(self.id(temp), self.id(target));
    }
    fn operation(&self, _: &str, name: &'static str) {
        *self
            .counts
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .operations
            .entry(name.to_owned())
            .or_default() += 1;
    }
}

#[cfg(test)]
pub(super) fn remove_balance_for_legacy_fixture(root: &Path, signer: &RecordVerifier) {
    Book::open(root, signer).unwrap().clear().unwrap();
}

#[cfg(test)]
impl Cost {
    pub(super) fn leave_publication_read_room(&self,room:u64) {
        let mut c=self.counts.lock().unwrap();
        let cap=c.limit.unwrap().read.min(c.confirmed_bytes*3).min(c.quantum.map_or(u64::MAX,|q|q.read));
        let remaining=cap-c.used().read-c.held_lock_bytes;
        assert!(remaining>=room,"fixture insufficient: {remaining}/{room}");
        c.unconfirmed.read+=remaining-room;
    }
}

#[cfg(test)]
pub(super) fn leave_recovery_read_room(root: &Path, signer: &RecordVerifier, room: u64) {
    let mut book = Book::open(root, signer).unwrap();
    let mut b = book.balance;
    assert!(b.publishing && !b.legacy);
    book.enter_recovery().unwrap();
    b = book.balance;
    let upper = b.admission().read.checked_sub(room).unwrap();
    assert!(upper >= b.upper.read);
    b.upper.read = upper;
    book.save(b).unwrap();
}

#[cfg(test)]
#[path = "cost_tests.rs"]
mod tests;

#[cfg(test)]
pub(super) fn exhaust_archive_reads(root: &Path, signer: &RecordVerifier) {
    let mut book = Book::open(root, signer).unwrap();
    let mut b = book.balance;
    assert!(!b.publishing && !b.legacy && !b.forgetting && b.covered > 0);
    b.upper.read = b.limit().read;
    book.save(b).unwrap();
}
