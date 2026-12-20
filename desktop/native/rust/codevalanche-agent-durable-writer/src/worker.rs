#[path = "compaction_wake.rs"]
mod compaction_wake;
use compaction_wake::{live_bytes, CompactionWake};
use crate::{encoding::stringify, event_size_allowed, Journal};
use serde_json::Value;
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, SyncSender, TrySendError},
        Arc, Condvar, Mutex,
    },
    thread::{self, JoinHandle},
    time::Duration,
};
pub const MAX_EVENTS: usize = 256;
pub const MAX_BYTES: usize = 1024 * 1024;
/// Most events one group commit takes from the queue (1.1.85.3).
pub const MAX_GROUP: usize = MAX_EVENTS;
fn same_run(a: &Append, b: &Append) -> bool {
    a.event["runId"].is_string() && a.event["runId"] == b.event["runId"]
}
fn commit_snapshot(journal: &Journal) -> Result<crate::CommittedHead, String> {
    let document = journal.head();
    let identity = |field: &str| {
        document[field]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| "journal_head_unavailable".to_owned())
    };
    Ok(crate::CommittedHead {
        log_id: identity("logId")?,
        key_id: identity("keyId")?,
        document: document.clone(),
    })
}

fn publish_head(
    published: &Mutex<Result<crate::CommittedHead, String>>,
    wake: &CompactionWake,
    snapshot: Result<crate::CommittedHead, String>,
) {
    let mut committed = published.lock().unwrap_or_else(|error| error.into_inner());
    *committed = snapshot;
    if let Ok(head) = &*committed {
        wake.observe(head);
    }
}
pub struct Ticket(Receiver<Result<(Value, Value), String>>);
impl Ticket {
    /// A receipt exists only after the signed head and external anchor are durable.
    pub fn wait(self) -> Result<Value, String> {
        self.0
            .recv()
            .map_err(|_| "durable_writer_disconnected_unknown".to_owned())?
            .map(|(receipt, _)| receipt)
    }
    /// Exact persisted masked event; available only after the same durable acknowledgment.
    pub fn wait_event(self) -> Result<Value, String> {
        self.0
            .recv()
            .map_err(|_| "durable_writer_disconnected_unknown".to_owned())?
            .map(|(_, event)| event)
    }
}
/// `append_many`'s answer: one ticket per event, in order, or nothing submitted.
pub enum ManyAdmission {
    Admitted(Vec<Ticket>),
    Backpressure,
    Refused(&'static str),
}
pub enum Admission {
    Admitted(Ticket),
    Backpressure,
    Refused(&'static str),
}
struct Append {
    event: Value,
    now: String,
    size: usize,
    reply: SyncSender<Result<(Value, Value), String>>,
}
/// Work that must see the journal between two appends, on the writer's own
/// thread: no append can interleave and none fails on a held lock.
type Exclusive = Box<dyn FnOnce(&mut Journal) + Send>;
enum Command {
    Append(Append),
    /// Consecutive events of one run that commit together (`append_many`).
    Batch(Vec<Append>),
    Exclusive(Exclusive),
    Verify,
    /// Tell a registered hook about a journal that opened verified.
    Announce,
    Drain(SyncSender<Result<(), String>>),
}
#[derive(Default)]
struct Pending {
    bytes: usize,
    events: usize,
    closed: bool,
}
type SettledHook = Box<dyn FnOnce(&crate::VerificationStatus) + Send>;
pub struct WriterClient {
    sender: Option<SyncSender<Command>>,
    state: Arc<(Mutex<Pending>, Condvar)>,
    thread: Option<JoinHandle<()>>,
    committed: Arc<Mutex<Result<crate::CommittedHead, String>>>,
    /// `Journal::durable_commits`, published after every append command.
    commits: Arc<std::sync::atomic::AtomicU64>,
    compaction_wake: Arc<CompactionWake>,
    verification: Arc<Mutex<crate::VerificationStatus>>,
    /// What runs once when the started full verification settles (28 Nov 2026).
    settled: Arc<Mutex<Option<SettledHook>>>,
    cancel: Arc<AtomicBool>,
    opening_head: Value,
    // Serializes blocking control submissions with the terminal drain fence.
    // Append already submits under Pending's admission lock using try_send.
    control_submission: Mutex<()>,
}
impl WriterClient {
    pub fn verification_status(&self) -> crate::VerificationStatus {
        if self
            .thread
            .as_ref()
            .is_none_or(|thread| thread.is_finished())
        {
            return crate::VerificationStatus::Failed("durable_writer_disconnected_unknown".into());
        }
        self.verification
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
    /// Display/cache metadata only. This is deliberately not a CommittedHead.
    pub fn opening_head(&self) -> Value {
        self.opening_head.clone()
    }
    /// Registers what runs, once and on the writer's own thread, when the started full
    /// verification settles. It must be brief. For a journal that opened verified (a full
    /// replay) it runs when the verification is started, as there is nothing left to verify.
    pub fn on_verification_settled(&self, hook: impl FnOnce(&crate::VerificationStatus) + Send + 'static) {
        *self.settled.lock().unwrap_or_else(|e| e.into_inner()) = Some(Box::new(hook));
    }
    pub fn start_full_verification(&self) -> Result<(), String> {
        let mut status = self
            .verification
            .lock()
            .map_err(|_| "journal_verification_unavailable")?;
        match &*status {
            crate::VerificationStatus::Pending => {
                self.sender
                    .as_ref()
                    .ok_or("durable_writer_closed")?
                    .try_send(Command::Verify)
                    .map_err(|_| "journal_verification_unavailable")?;
                *status = crate::VerificationStatus::Running;
                Ok(())
            }
            crate::VerificationStatus::Running => Ok(()),
            crate::VerificationStatus::Verified => {
                // 1.1.85.2 archive probe (Defect 3): the hook of a journal that opened
                // verified was never called, so the app never logged the verification
                // nor told the window the journal was ready. A hook already told (or
                // never registered) makes this a no-op.
                //
                // The journal is verified whatever happens to the notice: a full queue waits
                // for room (as `Drain` and `Exclusive` do) after the status lock, which the
                // writer takes to announce, is released; a closed writer has no hook to run.
                if self.settled.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
                    drop(status);
                    if let Some(sender) = self.sender.as_ref() {
                        let _ = sender.send(Command::Announce);
                    }
                }
                Ok(())
            }
            state => state.require_verified(),
        }
    }
    pub fn cancel_verification(&self) {
        let mut status = self.verification.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(
            *status,
            crate::VerificationStatus::Pending | crate::VerificationStatus::Running
        ) {
            self.cancel.store(true, Ordering::Release);
            *status = crate::VerificationStatus::Cancelled;
        }
    }
    /// Terminal admission fence followed by a FIFO barrier. Previously admitted
    /// writes retain their normal durable ACK; provisional verification is cancelled.
    /// This runs on the shutdown worker, never on the UI thread.
    pub fn drain_for_shutdown(&self) -> Result<(), String> {
        let _submission = self
            .control_submission
            .lock()
            .map_err(|_| "durable_writer_closed")?;
        let sender = {
            let mut pending = self.state.0.lock().map_err(|_| "durable_writer_closed")?;
            pending.closed = true;
            self.state.1.notify_all();
            self.sender.clone().ok_or("durable_writer_closed")?
        };
        self.cancel_verification();
        let (reply, answer) = mpsc::sync_channel(1);
        sender
            .send(Command::Drain(reply))
            .map_err(|_| "durable_writer_disconnected_unknown")?;
        answer
            .recv()
            .map_err(|_| "durable_writer_disconnected_unknown".to_owned())?
    }
    pub fn last_committed_head(&self) -> Result<crate::CommittedHead, String> {
        self.verification_status().require_verified()?;
        if self
            .thread
            .as_ref()
            .is_none_or(|thread| thread.is_finished())
            || self
                .state
                .0
                .lock()
                .map_err(|_| "journal_head_unavailable")?
                .closed
        {
            return Err("journal_head_unavailable".into());
        }
        self.committed
            .lock()
            .map_err(|_| "journal_head_unavailable")?
            .clone()
    }
    /// Durable append commits since the writer opened (a group commit counts once).
    pub fn durable_commits(&self) -> u64 {
        self.commits.load(Ordering::Acquire)
    }
    pub fn compaction_notifications(&self) -> std::io::Result<Receiver<()>> {
        self.compaction_wake.subscribe()
    }
    pub fn committed_live_bytes(&self) -> Option<u64> {
        live_bytes(self.committed.lock().ok()?.as_ref().ok()?)
    }
    pub fn arm_compaction_at(&self, threshold: u64) {
        let committed = self.committed.lock().unwrap_or_else(|error| error.into_inner());
        self.compaction_wake.arm(threshold, committed.as_ref().ok());
    }
    pub fn open(root: &Path, created_at: &str, owner: &str) -> Result<Self, String> {
        Self::open_inner(root, created_at, owner, None, false, None).map(|(client, _)| client)
    }
    /// Bootstrap the native runtime's index from verified events owned by this exact writer.
    pub fn open_with_replay(
        root: &Path,
        created_at: &str,
        owner: &str,
        external_key: Option<&Path>,
    ) -> Result<(Self, Vec<Value>), String> {
        Self::open_inner(root, created_at, owner, external_key, true, None)
    }
    pub fn open_with_legacy_replay(
        root: &Path,
        created_at: &str,
        owner: &str,
        external_key: Option<&Path>,
        reader: Box<dyn crate::LegacyJournalReader>,
    ) -> Result<(Self, Vec<Value>), String> {
        Self::open_inner(root, created_at, owner, external_key, true, Some(reader))
    }
    fn open_inner(
        root: &Path,
        created_at: &str,
        owner: &str,
        external_key: Option<&Path>,
        replay: bool,
        legacy: Option<Box<dyn crate::LegacyJournalReader>>,
    ) -> Result<(Self, Vec<Value>), String> {
        Self::open_snapshot_inner(root, created_at, owner, external_key, replay, legacy, None)
            .map(|(writer, events, _)| (writer, events))
    }
    pub fn open_with_state_snapshot(
        root: &Path,
        created_at: &str,
        owner: &str,
        external_key: Option<&Path>,
        reader: Box<dyn crate::LegacyJournalReader>,
        snapshot: Option<Value>,
    ) -> Result<(Self, Vec<Value>, Option<Value>), String> {
        Self::open_snapshot_inner(
            root,
            created_at,
            owner,
            external_key,
            true,
            Some(reader),
            snapshot,
        )
    }
    fn open_snapshot_inner(
        root: &Path,
        created_at: &str,
        owner: &str,
        external_key: Option<&Path>,
        replay: bool,
        legacy: Option<Box<dyn crate::LegacyJournalReader>>,
        snapshot: Option<Value>,
    ) -> Result<(Self, Vec<Value>, Option<Value>), String> {
        let (root, created_at, owner) = (root.to_owned(), created_at.to_owned(), owner.to_owned());
        let external_key = external_key.map(Path::to_owned);
        let (sender, commands) = mpsc::sync_channel::<Command>(MAX_EVENTS);
        let (ready_tx, ready_rx) = mpsc::sync_channel(1);
        let state = Arc::new((Mutex::new(Pending::default()), Condvar::new()));
        let pending = state.clone();
        let committed = Arc::new(Mutex::new(Err("journal_head_unavailable".into())));
        let published = committed.clone();
        let commits = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let counted = commits.clone();
        let compaction_wake = Arc::new(CompactionWake::default());
        let wake = compaction_wake.clone();
        let verification = Arc::new(Mutex::new(crate::VerificationStatus::Pending));
        let verified = verification.clone();
        let settled: Arc<Mutex<Option<SettledHook>>> = Arc::new(Mutex::new(None));
        let settling = settled.clone();
        let cancel = Arc::new(AtomicBool::new(false));
        let cancelled = cancel.clone();
        let thread = thread::spawn(move || {
            let mut journal = match Journal::open_prepared(
                &root,
                &created_at,
                &owner,
                external_key.as_deref(),
                legacy,
                replay,
                snapshot,
            ) {
                Ok((mut j, events, payload)) => {
                    let status = if j.provisional {
                        crate::VerificationStatus::Pending
                    } else {
                        crate::VerificationStatus::Verified
                    };
                    if !j.provisional {
                        *published.lock().unwrap_or_else(|e| e.into_inner()) = commit_snapshot(&j);
                    }
                    *verified.lock().unwrap_or_else(|e| e.into_inner()) = status;
                    j.verification_cancel = Some(cancelled.clone());
                    let _ = ready_tx.send(Ok((events, payload, j.head().clone())));
                    j
                }
                Err(e) => {
                    let _ = ready_tx.send(Err(e));
                    return;
                }
            };
            // The barrier's verdict on the last append, which a refusal that
            // wrote nothing still fails without becoming the committed head.
            let mut last_refusal: Option<String> = None;
            // A command taken from the queue while gathering a group, run next.
            let mut carried: Option<Command> = None;
            loop {
                let command = match carried.take() {
                    Some(command) => command,
                    None => match commands.recv() {
                        Ok(command) => command,
                        Err(_) => break,
                    },
                };
                let first = match command {
                    Command::Drain(reply) => {
                        // A barrier must observe, not refresh, the last commit
                        // verdict. Exclusive's normal publication would erase
                        // a preceding append/flush error with a cached head.
                        let status = verified.lock().unwrap_or_else(|e| e.into_inner());
                        let result = if matches!(*status, crate::VerificationStatus::Verified) {
                            match &last_refusal {
                                Some(error) => Err(error.clone()),
                                None => published
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .clone()
                                    .map(|_| ()),
                            }
                        } else {
                            // Read-only provisional/failed/cancelled verification
                            // admitted no mutations, so draining it is legitimate.
                            Ok(())
                        };
                        let _ = reply.send(result);
                        continue;
                    }
                    Command::Verify => {
                        let result = journal.complete_background_verification();
                        let mut status = verified.lock().unwrap_or_else(|e| e.into_inner());
                        let snapshot = match &result {
                            Ok(()) if !cancelled.load(Ordering::Acquire) => {
                                commit_snapshot(&journal)
                            }
                            Ok(()) => Err("journal_verification_cancelled".into()),
                            Err(reason) => Err(reason.clone()),
                        };
                        *status = if cancelled.load(Ordering::Acquire) {
                            crate::VerificationStatus::Cancelled
                        } else {
                            match result {
                                Ok(()) => crate::VerificationStatus::Verified,
                                Err(reason) => crate::VerificationStatus::Failed(reason),
                            }
                        };
                        let outcome = (*status).clone();
                        publish_head(&published, &wake, snapshot);
                        drop(status);
                        let hook = settling.lock().unwrap_or_else(|e| e.into_inner()).take();
                        if let Some(hook) = hook {
                            hook(&outcome);
                        }
                        continue;
                    }
                    Command::Announce => {
                        let outcome = verified.lock().unwrap_or_else(|e| e.into_inner()).clone();
                        let hook = settling.lock().unwrap_or_else(|e| e.into_inner()).take();
                        if let Some(hook) = hook {
                            hook(&outcome);
                        }
                        continue;
                    }
                    Command::Append(c) => vec![c],
                    Command::Batch(group) if group.is_empty() => continue,
                    Command::Batch(group) => group,
                    Command::Exclusive(work) => {
                        last_refusal = None;
                        work(&mut journal);
                        publish_head(&published, &wake, commit_snapshot(&journal));
                        continue;
                    }
                };
                // Group commit (1.1.85.3): every append of the same run already
                // waiting behind this one is committed with it, under one set of
                // file syncs. Each caller still gets its receipt only after that
                // shared commit is durable, in queue order. Anything else waiting
                // (another run, a barrier, exclusive work) runs after the group.
                let mut group = first;
                while group.len() < MAX_GROUP {
                    match commands.try_recv() {
                        Ok(Command::Append(next)) if same_run(&group[0], &next) => group.push(next),
                        Ok(Command::Batch(next))
                            if next.iter().all(|n| same_run(&group[0], n))
                                && group.len() + next.len() <= MAX_GROUP =>
                        {
                            group.extend(next)
                        }
                        Ok(other) => {
                            carried = Some(other);
                            break;
                        }
                        Err(_) => break,
                    }
                }
                let inputs: Vec<(Value, String)> =
                    group.iter().map(|c| (c.event.clone(), c.now.clone())).collect();
                let results = journal.append_group(&inputs);
                counted.store(journal.durable_commits(), Ordering::Release);
                for (c, (result, refused_before_write)) in group.into_iter().zip(results) {
                    last_refusal = None;
                    match &result {
                        Ok(_) => {
                            publish_head(&published, &wake, commit_snapshot(&journal));
                        }
                        // A refusal that wrote nothing (a foreign lease, a takeover that
                        // must come first, a wrong seq, an oversized event) leaves the
                        // last commit standing. Publishing it as the head blocked every
                        // later append on every run until restart (S40 0005).
                        Err(error) if refused_before_write => last_refusal = Some(error.clone()),
                        Err(error) => {
                            *published.lock().unwrap_or_else(|e| e.into_inner()) = Err(error.clone())
                        }
                    }
                    // The receipt lets the caller submit its next event. Release
                    // this event's admission budget first, or a sequential large
                    // answer can see stale backpressure after its durable ACK.
                    {
                        let mut p = pending.0.lock().unwrap_or_else(|e| e.into_inner());
                        p.bytes -= c.size;
                        p.events -= 1;
                        pending.1.notify_all();
                    }
                    let _ = c.reply.send(result);
                }
            }
        });
        match ready_rx.recv() {
            Ok(Ok((events, payload, opening_head))) => Ok((
                Self {
                    sender: Some(sender),
                    state,
                    thread: Some(thread),
                    committed,
                    commits,
                    compaction_wake,
                    verification,
                    settled,
                    cancel,
                    opening_head,
                    control_submission: Mutex::new(()),
                },
                events,
                payload,
            )),
            other => {
                drop(sender);
                let _ = thread.join();
                Err(other
                    .ok()
                    .and_then(Result::err)
                    .unwrap_or("durable_writer_open_failed".into()))
            }
        }
    }
    /// Never waits for I/O or queue capacity. Backpressure means the event was not submitted.
    pub fn append(&self, event: Value, now: String) -> Admission {
        if self.verification_status().require_verified().is_err() {
            return Admission::Refused("verification_unavailable");
        }
        let size = stringify(&event, false).len();
        if !event_size_allowed(&event, size) {
            return Admission::Refused("event_too_large");
        }
        let mut p = self.state.0.lock().unwrap_or_else(|e| e.into_inner());
        let Some(sender) = &self.sender else {
            return Admission::Refused("closed");
        };
        if p.closed {
            return Admission::Refused("closed");
        }
        // A large answer occupies the queue alone. Ordinary traffic keeps
        // its previous budget and cannot accumulate behind that answer.
        if p.events >= MAX_EVENTS || p.bytes + size > MAX_BYTES.max(size) {
            return Admission::Backpressure;
        }
        let (reply, receiver) = mpsc::sync_channel(1);
        p.events += 1;
        p.bytes += size;
        match sender.try_send(Command::Append(Append {
            event,
            now,
            size,
            reply,
        })) {
            Ok(()) => Admission::Admitted(Ticket(receiver)),
            Err(error) => {
                p.events -= 1;
                p.bytes -= size;
                match error {
                    TrySendError::Full(_) => Admission::Backpressure,
                    TrySendError::Disconnected(_) => {
                        p.closed = true;
                        Admission::Refused("closed")
                    }
                }
            }
        }
    }
    /// Group commit for one producer (1.1.85.3): consecutive events of one run,
    /// admitted together or not at all, committed under one set of file syncs.
    /// Each ticket answers exactly as `append` would have for that event, and
    /// only after the shared commit is durable. Never waits for I/O or capacity.
    pub fn append_many(&self, events: Vec<Value>, now: String) -> ManyAdmission {
        if events.is_empty() {
            return ManyAdmission::Admitted(Vec::new());
        }
        if events.len() > MAX_GROUP {
            return ManyAdmission::Refused("batch_too_large");
        }
        if self.verification_status().require_verified().is_err() {
            return ManyAdmission::Refused("verification_unavailable");
        }
        let mut sizes = Vec::with_capacity(events.len());
        for event in &events {
            let size = stringify(event, false).len();
            if !event_size_allowed(event, size) {
                return ManyAdmission::Refused("event_too_large");
            }
            sizes.push(size);
        }
        let total: usize = sizes.iter().sum();
        let mut p = self.state.0.lock().unwrap_or_else(|e| e.into_inner());
        let Some(sender) = &self.sender else {
            return ManyAdmission::Refused("closed");
        };
        if p.closed {
            return ManyAdmission::Refused("closed");
        }
        // The same budget as `append`, counted for the whole group.
        if p.events + events.len() > MAX_EVENTS || p.bytes + total > MAX_BYTES.max(total) {
            return ManyAdmission::Backpressure;
        }
        let mut tickets = Vec::with_capacity(events.len());
        let mut group = Vec::with_capacity(events.len());
        for (event, size) in events.into_iter().zip(sizes) {
            let (reply, receiver) = mpsc::sync_channel(1);
            tickets.push(Ticket(receiver));
            group.push(Append { event, now: now.clone(), size, reply });
        }
        p.events += group.len();
        p.bytes += total;
        let count = group.len();
        match sender.try_send(Command::Batch(group)) {
            Ok(()) => ManyAdmission::Admitted(tickets),
            Err(error) => {
                p.events -= count;
                p.bytes -= total;
                match error {
                    TrySendError::Full(_) => ManyAdmission::Backpressure,
                    TrySendError::Disconnected(_) => {
                        p.closed = true;
                        ManyAdmission::Refused("closed")
                    }
                }
            }
        }
    }
    /// L3 (journal compaction): runs `work` on the writer thread after every
    /// append queued before it, and before any queued after it. Blocks until it
    /// ran. The committed head published afterwards is re-read from the journal.
    pub fn exclusive<R: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Journal) -> R + Send + 'static,
    ) -> Result<R, String> {
        let _submission = self
            .control_submission
            .lock()
            .map_err(|_| "durable_writer_closed")?;
        self.verification_status().require_verified()?;
        let sender = {
            let p = self.state.0.lock().unwrap_or_else(|e| e.into_inner());
            if p.closed {
                return Err("durable_writer_closed".into());
            }
            self.sender.clone().ok_or("durable_writer_closed")?
        };
        let scope = codevalanche_fs_journal::io_scope::Scope::current().map(|s| s.worker());
        let (reply, answer) = mpsc::sync_channel(1);
        sender
            .send(Command::Exclusive(Box::new(
                move |journal: &mut Journal| {
                    let _ = reply.send(codevalanche_fs_journal::io_scope::Scope::run(scope, || work(journal)));
                },
            )))
            .map_err(|_| "durable_writer_closed".to_owned())?;
        answer
            .recv()
            .map_err(|_| "durable_writer_disconnected_unknown".to_owned())
    }
    /// A bounded wait for capacity after backpressure. Call append again to acquire it.
    pub fn wait_ready(&self, timeout: Duration) -> bool {
        let p = self.state.0.lock().unwrap_or_else(|e| e.into_inner());
        let (p, _) = self
            .state
            .1
            .wait_timeout_while(p, timeout, |p| {
                !p.closed && (p.events >= MAX_EVENTS || p.bytes >= MAX_BYTES)
            })
            .unwrap_or_else(|e| e.into_inner());
        !p.closed && p.events < MAX_EVENTS && p.bytes < MAX_BYTES
    }
    pub fn close(mut self) -> Result<(), String> {
        self.finish()
    }
    fn finish(&mut self) -> Result<(), String> {
        self.cancel_verification();
        {
            let mut p = self.state.0.lock().unwrap_or_else(|e| e.into_inner());
            p.closed = true;
            self.state.1.notify_all();
        }
        self.sender.take();
        if let Some(t) = self.thread.take() {
            t.join()
                .map_err(|_| "durable_writer_disconnected_unknown".to_owned())?;
        }
        Ok(())
    }
}
impl Drop for WriterClient {
    fn drop(&mut self) {
        let _ = self.finish();
    }
}

#[cfg(test)]
#[path = "worker_ack_tests.rs"]
mod ack_tests;
