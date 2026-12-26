//! In-memory scheduling hint. Only complete scans can settle a generation.
//! A reader and every publication continue to authenticate the durable files.
use codevalanche_fs_journal::io_scope;
use super::{ledger, now_ms, parse_iso, plan, walk::Walked, CResult, CompactionOptions, DAY_MS};
use crate::RuntimeStore;
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{Read, Seek, SeekFrom},
    path::Path,
};

// Both writers put the signed generation MAC last. Legacy noncanonical
// formatting can still be compared through the existing bounded ledger read.
fn same_generation(root: &Path, mac: &str) -> bool {
    let tail_matches = || -> std::io::Result<bool> {
        let mut file = io_scope::File::open(root.join(ledger::LEDGER))?;
        let len = file.metadata()?.len();
        file.seek(SeekFrom::Start(len.saturating_sub(128)))?;
        let mut tail = Vec::new();
        file.take(128).read_to_end(&mut tail)?;
        let tail = String::from_utf8_lossy(&tail);
        Ok(tail.rsplit_once("\"mac\"").is_some_and(|(_, value)| {
            value
                .trim()
                .strip_prefix(':')
                .and_then(|v| v.trim().strip_suffix('}'))
                .is_some_and(|v| v.trim().strip_prefix('"').and_then(|v| v.strip_suffix('"')) == Some(mac))
        }))
    };
    tail_matches().unwrap_or(false)
        || ledger::read_raw(root)
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .is_some_and(|doc| doc["mac"] == mac)
}

#[derive(Clone, Copy)]
pub(super) enum LiveCheck {
    Savings(u64),
    NeedsSpace(u64),
    CostInfeasible,
}

pub(crate) struct ExpiryCheck {
    head: String,
    generation: Option<String>,
    pub(super) live: Option<LiveCheck>,
    pub(super) direct_archive: bool,
    pub(super) required_space: Option<u64>,
    terminal_revisions: HashMap<String, u64>,
    pub(super) held: HashSet<String>,
    at: i64,
    pub(super) next_due: Option<i64>,
    policy: (u64, i64, u64, u64, u64, u8),
    pub(super) runs: HashMap<String, Option<u64>>,
}

// A terminal review, a deferred check and a checkpoint all bind the rules
// they used to judge archive entries. Older signatures still verify their
// saved controls, but cannot make an eligibility decision for this revision.
pub(super) fn policy(options: &CompactionOptions) -> (u64, i64, u64, u64, u64, u8) {
    const ARCHIVE_ELIGIBILITY_REVISION: u8 = 2;
    (
        options.threshold_bytes,
        options.retain_ms,
        options.min_archivable_bytes,
        options.min_archivable_fraction.to_bits(),
        options.margin_bytes,
        ARCHIVE_ELIGIBILITY_REVISION,
    )
}

fn revision(id: &str, walked: &Walked, eligible: &HashSet<String>) -> Option<u64> {
    walked
        .runs
        .get(id)
        .filter(|r| r.last_is_terminal && eligible.contains(id))
        .map(|r| r.event_count)
}

impl ExpiryCheck {
    pub(super) fn new(
        head: String,
        mac: Option<&str>,
        walked: &Walked,
        held: HashSet<String>,
        at: i64,
        options: &CompactionOptions,
    ) -> Self {
        let next_due = walked
            .runs
            .values()
            .filter(|r| r.terminal && r.pending_approvals.is_empty() && r.pending_questions.is_empty())
            .filter_map(|r| parse_iso(&r.last_ts))
            .flat_map(|ts| [options.retain_ms, options.retain_ms.max(7 * DAY_MS)].map(|ms| ts.saturating_add(ms)))
            .filter(|due| *due > at)
            .min();
        Self {
            head,
            generation: mac.map(str::to_owned),
            live: None,
            direct_archive: false,
            required_space: None,
            terminal_revisions: walked.runs.iter().filter(|(_, r)| r.terminal)
                .map(|(id, r)| (id.clone(), r.event_count)).collect(),
            held,
            at,
            next_due,
            policy: policy(options),
            runs: HashMap::new(),
        }
    }
    pub(super) fn same_archive_inputs(&self, next: &Self, walked: &Walked, eligible: &HashSet<String>) -> bool {
        self.required_space.is_none() && self.generation == next.generation
            && self.policy == next.policy
            && self.runs.iter().all(|(id, old)| *old == revision(id, walked, eligible))
    }
    pub(super) fn remember(&mut self, mac: &str, runs: HashSet<String>, walked: &Walked, eligible: &HashSet<String>) {
        self.generation = Some(mac.to_owned());
        self.runs = runs
            .into_iter()
            .map(|id| {
                let r = revision(&id, walked, eligible);
                (id, r)
            })
            .collect();
    }
}

pub(super) fn unchanged(store: &RuntimeStore, options: &CompactionOptions, now: i64, total: u64) -> CResult<Option<bool>> {
    let previous = store.expiry_check.lock().map_err(|_| "expiry_pacing_poisoned")?;
    let Some(check) = previous.as_ref() else { return Ok(None) };
    let root = store.journal_root();
    let Ok(head) = io_scope::read_to_string(root.join("events.head.json")) else {
        return Ok(Some(false)); // Retry with the committed snapshot under the journal locks.
    };
    let live_bytes = super::file_size(&root.join("events.jsonl"));
    let space_blocked = |required| super::expiry::available(root, options).is_some_and(|free| free < required);
    let live_unchanged = match check.live {
        Some(LiveCheck::Savings(saved)) => saved == 0 || saved < super::compact::minimum_savings(options, total, live_bytes),
        // With no reusable backup, an append limited to ineligible runs can only
        // grow the live rewrite's scratch requirement. The index and anchor below
        // must confirm that eligibility is unchanged before this hint can skip.
        Some(LiveCheck::NeedsSpace(required)) => space_blocked(required),
        Some(LiveCheck::CostInfeasible) => head == check.head,
        None => false,
    };
    Ok(Some(
        live_unchanged
            && check.required_space.is_none_or(space_blocked)
            && check.policy == policy(options)
            && now >= check.at
            && check.next_due.is_none_or(|due| now < due)
            && match &check.generation {
                Some(mac) => same_generation(root, mac),
                None => !root.join(ledger::LEDGER).try_exists().map_err(|e| e.to_string())?,
            }
            && (head == check.head || serde_json::from_str(&head).ok().is_some_and(|current|
                store.unchanged_terminal_eligibility(&current, &check.terminal_revisions, now.saturating_sub(options.retain_ms)).unwrap_or(false)))
            && codevalanche_agent_durable_writer::Journal::anchor_for_root(root)
                .is_ok_and(|path| io_scope::read_to_string(path).is_ok_and(|raw| raw == head))
            && !root.join("events.transaction.json").try_exists().map_err(|e| e.to_string())?
            && !root.join(super::swap::BACKUPS_DIR).try_exists().map_err(|e| e.to_string())?
            && !root.join(super::swap::TRANSACTION).try_exists().map_err(|e| e.to_string())?
            && plan::held_run_ids(root, now_ms())? == check.held,
    ))
}
