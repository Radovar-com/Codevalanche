//! The scheduler behind `wake_after` and `monitor_start`
//! (`automations/codevalancheDesktopWakeScheduler.ts`): it holds the agent's
//! pending wake-ups and monitors and turns each into one delivery to the
//! conversation that asked, with the reason. It never calls a model; the
//! delivery (injected) writes the conversation's own prompt queue.
//!
//! Node arms one `setTimeout` per timer and one shared poll timer. Here every
//! timer and the poll keep their absolute due time on the injected clock
//! (Node's `nativeWallClockTimers`) and [`Scheduler::tick`] runs whatever is
//! due, in due order (ties in arming order); the shell calls it from a light
//! ticker and [`Scheduler::next_due`] says when. Everything else (limits,
//! liveness, the undelivered bound, catch-up, the restarted process monitor,
//! the filter's unjudged lines) is Node's.
use super::regex::{self, Matched};
use super::tools::{self, Features, MonitorEnd, TurnInput, MAX_DELAY_SECONDS, MIN_DELAY_SECONDS, MONITOR_FILTER_MAX_CHARS, MONITOR_MAX_MINUTES, REASON_MAX_CHARS};
use crate::peers::text::{js_trim, len16, slice16};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

/// What one delivery answered (`CodevalancheWakeDeliveryOutcome`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Delivered,
    Gone,
    Retry,
    /// F04: not now, by the owner's word (project paused, agent stopped):
    /// tried again like `Retry`, for as long as that lasts.
    Waits,
}
/// `isConversationLive`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Live {
    Live,
    Gone,
    Unknown,
}

/// The scheduler's collaborators (`CodevalancheWakeSchedulerDeps`).
pub trait WakePorts {
    /// Milliseconds since the epoch.
    fn now(&self) -> i64;
    /// The persisted entries; `Err` = the store could not be read.
    fn load(&self) -> Result<Vec<Value>, ()>;
    /// `Err` = not on disk: what was saved before is still there.
    fn persist(&self, entries: &[Value]) -> Result<(), ()>;
    /// `reason` is the wake reason (`timer`, `catch_up`, `monitor_line`, `monitor_exit`).
    fn deliver(&self, entry: &Value, text: &str, reason: &str) -> Outcome;
    fn is_live(&self, entry: &Value) -> Live;
    /// `None` = no such file.
    fn stat_size(&self, path: &str) -> Option<u64>;
    fn read_range(&self, path: &str, start: u64, end: u64) -> Option<Vec<u8>>;
    fn process_alive(&self, pid: i64) -> bool;
    /// The file a monitor follows; `None` = outside the project folder.
    fn resolve_path(&self, workspace_root: &str, file: &str) -> Option<String>;
    fn features(&self) -> Features;
    fn new_id(&self, prefix: &str) -> String;
    fn match_lines(&self, source: &str, lines: &[String]) -> Matched {
        regex::match_lines(source, lines)
    }
    /// The untrusted-data envelope id of a monitor's lines.
    fn envelope_id(&self) -> String {
        crate::peers::text::envelope_id()
    }
}

/// `CODEVALANCHE_WAKE_DEFAULTS`.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub max_timers: usize,
    pub max_monitors: usize,
    pub max_entries: usize,
    pub poll: i64,
    pub quiet: i64,
    pub min_interval: i64,
    pub retry: i64,
    pub live_check: i64,
    pub undelivered: i64,
}
impl Default for Limits {
    fn default() -> Self {
        Self { max_timers: 10, max_monitors: 5, max_entries: 500, poll: 1_000, quiet: 2_000, min_interval: 15_000, retry: 30_000, live_check: 60_000, undelivered: 24 * 60 * 60_000 }
    }
}
const MAX_BUFFERED_LINES: usize = 100;
const MAX_LINE_CHARS: usize = 500;
const MAX_READ_BYTES: u64 = 256 * 1024;
/// What the agent is told when its wake-up is not on disk (nothing is pending then).
const UNSAVED: &str = "it could not be saved, so nothing was scheduled; try again";
const UNREADABLE: &str = "the saved wake-ups cannot be read right now, so nothing was changed; try again";
/// `Number.NEGATIVE_INFINITY` as a time.
const LONG_AGO: i64 = i64::MIN / 4;

/// The conversation a wake-up belongs to (`CodevalancheWakeBinding`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Binding {
    pub owner_key: String,
    pub workspace_id: String,
    pub workspace_root: String,
    pub conversation_id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TimerReason {
    Timer,
    CatchUp,
}
#[derive(Clone, Copy, Debug)]
struct Armed {
    due: i64,
    reason: TimerReason,
    order: u64,
}
#[derive(Debug)]
struct MonitorRuntime {
    buffer: Vec<String>,
    omitted: usize,
    unjudged: usize,
    last_line_at: i64,
    last_delivered_at: i64,
    partial: String,
    ended: Option<MonitorEnd>,
    /// The lines, omitted and unjudged counts of a delivery that may already be
    /// in the queue: asked again exactly as it was, so what came since is not
    /// taken for delivered with it.
    attempt: Option<(usize, usize, usize)>,
}
impl MonitorRuntime {
    /// What was read and not delivered yet: saved with the offset that passed it.
    fn undelivered(&self) -> Option<Value> {
        let empty = self.buffer.is_empty() && self.omitted == 0 && self.unjudged == 0 && self.partial.is_empty();
        (!empty).then(|| json!({"lines":self.buffer,"omitted":self.omitted,"unjudged":self.unjudged,"partial":self.partial}))
    }
    fn restore(&mut self, saved: &Value) {
        let count = |key: &str| saved[key].as_u64().unwrap_or(0) as usize;
        self.buffer = saved["lines"].as_array().into_iter().flatten().filter_map(|l| l.as_str().map(str::to_owned)).collect();
        self.omitted = count("omitted");
        self.unjudged = count("unjudged");
        self.partial = s(&saved["partial"]).to_owned();
        let batch = (self.buffer.len(), self.omitted, self.unjudged);
        self.attempt = (batch != (0, 0, 0)).then_some(batch);
    }
}
impl Default for MonitorRuntime {
    fn default() -> Self {
        Self { buffer: vec![], omitted: 0, unjudged: 0, last_line_at: 0, last_delivered_at: 0, partial: String::new(), ended: None, attempt: None }
    }
}

/// `new Date(ms).toISOString()`.
pub fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms).map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)).unwrap_or_default()
}
/// `Date.parse` of our own ISO strings.
pub fn parse_ms(value: &Value) -> i64 {
    value.as_str().and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).map(|t| t.timestamp_millis()).unwrap_or(i64::MAX / 4)
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn failure(error: impl Into<String>) -> Value {
    json!({"ok":false,"error":error.into()})
}
/// JavaScript's `typeof v === "number" && Number.isInteger(v)`.
fn integer(v: &Value) -> Option<i64> {
    let n = v.as_f64()?;
    (n.fract() == 0.0 && n.is_finite() && n.abs() < 9.007_199_254_740_992e15).then_some(n as i64)
}

/// The scheduler's state; its collaborators are passed to each call.
pub struct Scheduler {
    limits: Limits,
    /// Insertion-ordered, as Node's `Map`.
    entries: Map<String, Value>,
    timers: HashMap<String, Armed>,
    monitors: HashMap<String, MonitorRuntime>,
    /// Each entry that could not be delivered: its last try and how long it
    /// has really been tried. Only that counts for the undelivered bound, not
    /// time the app was closed, the PC slept or the owner held the entry.
    tried: HashMap<String, (i64, i64)>,
    /// The poll's due time and arming order.
    poll_due: Option<(i64, u64)>,
    last_live_check: i64,
    /// When a save that failed is tried again.
    save_due: Option<i64>,
    resumed: bool,
    load_reliable: bool,
    stopped: bool,
    order: u64,
}

impl Scheduler {
    pub fn new(limits: Limits) -> Self {
        Self { limits, entries: Map::new(), timers: HashMap::new(), monitors: HashMap::new(), tried: HashMap::new(), poll_due: None, last_live_check: 0, save_due: None, resumed: false, load_reliable: false, stopped: false, order: 0 }
    }

    fn same_conversation(entry: &Value, binding: &Binding) -> bool {
        entry["ownerKey"] == binding.owner_key.as_str() && entry["workspaceId"] == binding.workspace_id.as_str() && entry["conversationId"] == binding.conversation_id.as_str()
    }
    fn snapshot(&self) -> Vec<Value> {
        let saved = |(id, entry): (&String, &Value)| {
            let mut entry = entry.clone();
            if let Some(undelivered) = self.monitors.get(id).and_then(MonitorRuntime::undelivered) {
                entry["monitor"]["undelivered"] = undelivered;
            }
            entry
        };
        self.entries.iter().map(saved).collect()
    }
    /// Saves what is pending now; a save that fails is tried again by the clock.
    fn persist(&mut self, p: &dyn WakePorts) -> bool {
        let saved = p.persist(&self.snapshot()).is_ok();
        self.save_due = (!saved).then(|| p.now() + self.limits.retry);
        saved
    }
    /// Whether an entry that was not delivered is kept for another try.
    fn keep_trying(&mut self, p: &dyn WakePorts, id: &str, outcome: Outcome) -> bool {
        if outcome == Outcome::Waits {
            self.tried.remove(id);
            return true;
        }
        let now = p.now();
        let (last, spent) = self.tried.entry(id.to_owned()).or_insert((now, 0));
        *spent += now.saturating_sub(*last).clamp(0, self.limits.retry);
        *last = now;
        *spent < self.limits.undelivered
    }
    fn has_monitors(&self) -> bool {
        self.entries.values().any(|e| e["kind"] == "monitor")
    }
    fn drop_entry(&mut self, id: &str) {
        self.entries.shift_remove(id);
        self.timers.remove(id);
        self.monitors.remove(id);
        self.tried.remove(id);
        if !self.has_monitors() {
            self.poll_due = None;
        }
    }

    // ---- timers -------------------------------------------------------------

    fn arm(&mut self, p: &dyn WakePorts, id: &str, delay: i64, reason: TimerReason) {
        self.order += 1;
        self.timers.insert(id.to_owned(), Armed { due: p.now() + delay.max(0), reason, order: self.order });
    }

    fn fire_timer(&mut self, p: &dyn WakePorts, id: &str, reason: TimerReason) {
        let Some(entry) = self.entries.get(id).cloned() else { return };
        if entry["kind"] != "timer" || !entry["dueAt"].is_string() {
            return;
        }
        if !p.features().wake_tool {
            // Switched off remotely: nothing fires, the entry waits as it was.
            self.arm(p, id, self.limits.live_check, reason);
            return;
        }
        let live = p.is_live(&entry);
        if live == Live::Gone {
            self.drop_entry(id);
            self.persist(p);
            return;
        }
        let fired = iso(p.now());
        let text = tools::turn_text(
            &TurnInput::Timer {
                catch_up: reason == TimerReason::CatchUp,
                wake_id: s(&entry["id"]),
                note: s(&entry["note"]),
                scheduled_at: s(&entry["createdAt"]),
                due_at: s(&entry["dueAt"]),
                fired_at: &fired,
            },
            &p.envelope_id(),
        );
        let outcome = if live == Live::Unknown { Outcome::Retry } else { p.deliver(&entry, &text, if reason == TimerReason::CatchUp { "catch_up" } else { "timer" }) };
        if matches!(outcome, Outcome::Retry | Outcome::Waits) && self.keep_trying(p, id, outcome) {
            self.arm(p, id, self.limits.retry, reason);
            return;
        }
        // Delivered, or undeliverable for longer than the bound: done either way.
        self.drop_entry(id);
        self.persist(p);
    }

    // ---- monitors -----------------------------------------------------------

    fn ensure_polling(&mut self, p: &dyn WakePorts) {
        if self.stopped || self.poll_due.is_some() || !self.has_monitors() {
            return;
        }
        let f = p.features();
        let delay = if f.wake_tool && f.process_monitor { self.limits.poll } else { self.limits.live_check };
        self.order += 1;
        self.poll_due = Some((p.now() + delay, self.order));
    }

    fn buffer_lines(&mut self, p: &dyn WakePorts, id: &str, lines: Vec<String>) {
        let now = p.now();
        let runtime = self.monitors.entry(id.to_owned()).or_default();
        for raw in lines {
            let line = raw.strip_suffix('\r').unwrap_or(&raw);
            runtime.last_line_at = now;
            if runtime.buffer.len() >= MAX_BUFFERED_LINES {
                runtime.omitted += 1;
                continue;
            }
            runtime.buffer.push(if len16(line) > MAX_LINE_CHARS { format!("{}...", slice16(line, MAX_LINE_CHARS)) } else { line.to_owned() });
        }
    }

    fn read_new_file_lines(&mut self, p: &dyn WakePorts, id: &str) -> bool {
        let Some(entry) = self.entries.get(id) else { return false };
        let monitor = &entry["monitor"];
        if monitor["target"]["kind"] != "file" {
            return false;
        }
        let path = s(&monitor["target"]["path"]).to_owned();
        let filter = monitor["filter"].as_str().map(str::to_owned);
        let mut offset = monitor["offset"].as_u64().unwrap_or(0);
        let Some(size) = p.stat_size(&path) else { return false };
        let runtime = self.monitors.entry(id.to_owned()).or_default();
        if size < offset {
            // Truncated or rotated: follow the new file from its start.
            offset = 0;
            runtime.partial.clear();
            self.entries[id]["monitor"]["offset"] = json!(0);
        }
        if size == offset {
            return false;
        }
        let end = size.min(offset + MAX_READ_BYTES);
        let Some(chunk) = p.read_range(&path, offset, end) else { return false };
        if self.stopped || !self.entries.contains_key(id) {
            return false;
        }
        let runtime = self.monitors.entry(id.to_owned()).or_default();
        self.entries[id]["monitor"]["offset"] = json!(offset + chunk.len() as u64);
        let text = format!("{}{}", runtime.partial, String::from_utf8_lossy(&chunk));
        let mut parts: Vec<String> = text.split('\n').map(str::to_owned).collect();
        // A line with no newline yet is kept only up to what a wake would show.
        runtime.partial = slice16(&parts.pop().unwrap_or_default(), MAX_LINE_CHARS + 1);
        match filter {
            Some(filter) if !parts.is_empty() => {
                let lines: Vec<String> = parts.iter().map(|l| l.strip_suffix('\r').unwrap_or(l).to_owned()).collect();
                match p.match_lines(&filter, &lines) {
                    Matched::Indexes(indexes) => {
                        let picked = indexes.iter().filter_map(|i| lines.get(*i).cloned()).collect();
                        self.buffer_lines(p, id, picked);
                    }
                    _ => {
                        // The filter could not judge them in time: never silent, never unfiltered.
                        let runtime = self.monitors.entry(id.to_owned()).or_default();
                        runtime.last_line_at = p.now();
                        runtime.unjudged += lines.len();
                    }
                }
            }
            _ => self.buffer_lines(p, id, parts),
        }
        true
    }

    fn deliver_monitor(&mut self, p: &dyn WakePorts, id: &str, exit: bool) {
        let Some(mut entry) = self.entries.get(id).cloned() else { return };
        let monitor = &entry["monitor"];
        let target = if monitor["target"]["kind"] == "file" { format!("file {}", s(&monitor["target"]["path"])) } else { format!("process {}", monitor["target"]["pid"]) };
        let runtime = self.monitors.entry(id.to_owned()).or_default();
        let (count, omitted, unjudged) = runtime.attempt.unwrap_or((runtime.buffer.len(), runtime.omitted, runtime.unjudged));
        // The end is told after a batch that may already be in the queue.
        let exit = exit && runtime.attempt.is_none();
        let lines = runtime.buffer[..count.min(runtime.buffer.len())].to_vec();
        let ended = runtime.ended;
        let fired = iso(p.now());
        let text = tools::turn_text(
            &TurnInput::Monitor {
                exit,
                wake_id: s(&entry["id"]),
                note: s(&entry["note"]),
                target: &target,
                filter: monitor["filter"].as_str(),
                lines: &lines,
                omitted,
                unjudged,
                fired_at: &fired,
                ended: if exit { ended } else { None },
            },
            &p.envelope_id(),
        );
        // The same lines asked again are the same delivery; other lines never are.
        let batch = json!([entry["monitor"]["sent"], exit, lines, omitted, unjudged]).to_string();
        entry["monitor"]["batch"] = json!(codevalanche_agent_control::sha256_text(&batch)[..16]);
        let outcome = p.deliver(&entry, &text, if exit { "monitor_exit" } else { "monitor_line" });
        self.monitors.entry(id.to_owned()).or_default().attempt = (outcome == Outcome::Retry && !exit).then_some((count, omitted, unjudged));
        if matches!(outcome, Outcome::Retry | Outcome::Waits) {
            // An ended monitor that still cannot deliver after the bound is dropped.
            if ended.is_some() && !self.keep_trying(p, id, outcome) {
                self.drop_entry(id);
                self.persist(p);
                return;
            }
            let at = p.now() - self.limits.min_interval + self.limits.retry;
            self.monitors.entry(id.to_owned()).or_default().last_delivered_at = at;
            return;
        }
        let now = p.now();
        let runtime = self.monitors.entry(id.to_owned()).or_default();
        runtime.buffer.drain(..lines.len().min(runtime.buffer.len()));
        runtime.omitted -= omitted;
        runtime.unjudged -= unjudged;
        runtime.last_delivered_at = now;
        if outcome == Outcome::Gone || exit {
            self.drop_entry(id);
        } else {
            let sent = entry["monitor"]["sent"].as_u64().unwrap_or(0) + 1;
            self.entries[id]["monitor"]["sent"] = json!(sent);
        }
        self.persist(p);
    }

    /// `pollOnce`.
    pub fn poll_once(&mut self, p: &dyn WakePorts) {
        if self.stopped {
            return;
        }
        let f = p.features();
        if !f.wake_tool || !f.process_monitor {
            return;
        }
        let now = p.now();
        let check_live = now - self.last_live_check >= self.limits.live_check;
        if check_live {
            self.last_live_check = now;
        }
        let mut advanced = false;
        let ids: Vec<String> = self.entries.keys().cloned().collect();
        for id in ids {
            if self.stopped {
                break;
            }
            let Some(entry) = self.entries.get(&id).cloned() else { continue };
            if entry["kind"] != "monitor" || !entry["monitor"].is_object() {
                continue;
            }
            self.monitors.entry(id.clone()).or_default();
            if check_live && p.is_live(&entry) == Live::Gone {
                self.drop_entry(&id);
                advanced = true;
                continue;
            }
            if entry["monitor"]["target"]["kind"] == "file" {
                if self.read_new_file_lines(p, &id) {
                    advanced = true;
                }
            } else {
                let pid = entry["monitor"]["target"]["pid"].as_i64().unwrap_or(0);
                if self.monitors[&id].ended.is_none() && !p.process_alive(pid) {
                    self.monitors.get_mut(&id).unwrap().ended = Some(MonitorEnd::ProcessExited);
                }
            }
            if !self.entries.contains_key(&id) {
                continue;
            }
            let expires = parse_ms(&entry["monitor"]["expiresAt"]);
            let runtime = self.monitors.get_mut(&id).unwrap();
            if runtime.ended.is_none() && expires <= now {
                runtime.ended = Some(MonitorEnd::Expired);
            }
            if runtime.ended.is_some() {
                self.deliver_monitor(p, &id, true);
                continue;
            }
            if !runtime.buffer.is_empty() || runtime.omitted > 0 || runtime.unjudged > 0 {
                let quiet = p.now() - runtime.last_line_at >= self.limits.quiet;
                let spaced = p.now() - runtime.last_delivered_at >= self.limits.min_interval;
                if quiet && spaced {
                    self.deliver_monitor(p, &id, false);
                }
            }
        }
        if advanced && !self.stopped {
            self.persist(p);
        }
    }

    // ---- the clock ------------------------------------------------------------

    /// When the next timer or poll is due.
    pub fn next_due(&self) -> Option<i64> {
        self.timers.values().map(|a| a.due).chain(self.poll_due.map(|(due, _)| due)).chain(self.save_due).min()
    }

    /// Runs everything due at `p.now()`: timers in due order (ties in arming
    /// order), the poll in its place among them.
    pub fn tick(&mut self, p: &dyn WakePorts) {
        if !self.stopped && self.save_due.is_some_and(|due| due <= p.now()) {
            self.persist(p);
        }
        loop {
            if self.stopped {
                return;
            }
            let now = p.now();
            let timer = self.timers.iter().filter(|(_, a)| a.due <= now).min_by_key(|(_, a)| (a.due, a.order)).map(|(id, a)| (id.clone(), *a));
            let poll = self.poll_due.filter(|(due, _)| *due <= now);
            match (timer, poll) {
                (Some((id, armed)), poll) if poll.is_none_or(|due| (armed.due, armed.order) < due) => {
                    self.timers.remove(&id);
                    self.fire_timer(p, &id, armed.reason);
                }
                (_, Some(_)) => {
                    self.poll_due = None;
                    self.poll_once(p);
                    self.ensure_polling(p);
                }
                _ => return,
            }
        }
    }

    // ---- the tool surface -------------------------------------------------------

    fn count_for(&self, binding: &Binding, kind: &str) -> usize {
        self.entries.values().filter(|e| e["kind"] == kind && Self::same_conversation(e, binding)).count()
    }

    fn describe(entry: &Value) -> Map<String, Value> {
        let mut out = Map::new();
        out.insert("id".into(), entry["id"].clone());
        if entry["kind"] == "timer" {
            out.insert("kind".into(), json!("timer"));
            out.insert("dueAt".into(), entry["dueAt"].clone());
        } else {
            out.insert("kind".into(), json!("monitor"));
            out.insert("target".into(), entry["monitor"]["target"].clone());
            out.insert("filter".into(), entry["monitor"]["filter"].clone());
            out.insert("expiresAt".into(), entry["monitor"]["expiresAt"].clone());
        }
        out.insert("reason".into(), entry["note"].clone());
        out
    }

    fn entry(binding: &Binding, id: String, kind: &str, note: &str, created_at: String, template: &Value) -> Map<String, Value> {
        let mut e = Map::new();
        e.insert("ownerKey".into(), json!(binding.owner_key));
        e.insert("workspaceId".into(), json!(binding.workspace_id));
        e.insert("workspaceRoot".into(), json!(binding.workspace_root));
        e.insert("conversationId".into(), json!(binding.conversation_id));
        e.insert("id".into(), json!(id));
        e.insert("kind".into(), json!(kind));
        e.insert("note".into(), json!(note));
        e.insert("createdAt".into(), json!(created_at));
        e.insert("template".into(), template.clone());
        e
    }

    fn note(arguments: &Map<String, Value>) -> Option<String> {
        let note = arguments.get("reason").and_then(Value::as_str).map(js_trim).unwrap_or("");
        (!note.is_empty() && len16(note) <= REASON_MAX_CHARS).then(|| note.to_owned())
    }

    /// `wake_after`.
    pub fn schedule_timer(&mut self, p: &dyn WakePorts, binding: &Binding, template: &Value, arguments: &Map<String, Value>) -> Value {
        if self.stopped || !p.features().wake_tool {
            return failure("wake_tool_disabled");
        }
        let delay = arguments.get("delaySeconds").and_then(integer).filter(|d| (MIN_DELAY_SECONDS..=MAX_DELAY_SECONDS).contains(d));
        let Some(delay) = delay else {
            return failure(format!("delaySeconds must be an integer from {MIN_DELAY_SECONDS} to {MAX_DELAY_SECONDS}"));
        };
        let Some(note) = Self::note(arguments) else { return failure("reason is required (at most 2000 characters)") };
        if !self.resume(p) {
            return failure(UNREADABLE);
        }
        if self.count_for(binding, "timer") >= self.limits.max_timers {
            return failure(format!("this conversation already has {} pending wake-ups; cancel one first", self.limits.max_timers));
        }
        if self.entries.len() >= self.limits.max_entries {
            return failure("too many pending wake-ups");
        }
        let now = p.now();
        let id = p.new_id("wake");
        let mut entry = Self::entry(binding, id.clone(), "timer", &note, iso(now), template);
        entry.insert("dueAt".into(), json!(iso(now + delay * 1_000)));
        let entry = Value::Object(entry);
        self.entries.insert(id.clone(), entry.clone());
        if !self.persist(p) {
            self.drop_entry(&id);
            return failure(UNSAVED);
        }
        self.arm(p, &id, delay * 1_000, TimerReason::Timer);
        let mut result = Self::describe(&entry);
        result.insert("message".into(), json!(format!("Wake-up scheduled for {}.", s(&entry["dueAt"]))));
        json!({"ok":true,"result":result})
    }

    /// `monitor_start`.
    pub fn start_monitor(&mut self, p: &dyn WakePorts, binding: &Binding, template: &Value, arguments: &Map<String, Value>) -> Value {
        let f = p.features();
        if self.stopped || !f.wake_tool || !f.process_monitor {
            return failure("process_monitor_disabled");
        }
        let Some(note) = Self::note(arguments) else { return failure("reason is required (at most 2000 characters)") };
        let file = arguments.get("file").and_then(Value::as_str).map(js_trim).unwrap_or("").to_owned();
        let pid = arguments.get("pid");
        if usize::from(!file.is_empty()) + usize::from(pid.is_some()) != 1 {
            return failure("give exactly one of file or pid");
        }
        let pid = match pid {
            Some(value) => match integer(value).filter(|n| *n >= 1) {
                Some(pid) => Some(pid),
                None => return failure("pid must be a positive integer"),
            },
            None => None,
        };
        let filter = match arguments.get("filter") {
            None => None,
            Some(value) => {
                let source = value.as_str().map(js_trim).unwrap_or("");
                if source.is_empty() || len16(source) > MONITOR_FILTER_MAX_CHARS {
                    return failure("filter must be a non-empty regular expression");
                }
                if let Err(error) = regex::compile(source) {
                    return failure(format!("filter is not a valid regular expression: {error}"));
                }
                Some(source.to_owned())
            }
        };
        let max_minutes = match arguments.get("maxMinutes") {
            None => Some(MONITOR_MAX_MINUTES),
            Some(value) => integer(value).filter(|m| (1..=MONITOR_MAX_MINUTES).contains(m)),
        };
        let Some(max_minutes) = max_minutes else {
            return failure(format!("maxMinutes must be an integer from 1 to {MONITOR_MAX_MINUTES}"));
        };
        if !self.resume(p) {
            return failure(UNREADABLE);
        }
        if self.stopped {
            return failure("process_monitor_disabled");
        }
        if self.count_for(binding, "monitor") >= self.limits.max_monitors {
            return failure(format!("this conversation already has {} active monitors; cancel one first", self.limits.max_monitors));
        }
        if self.entries.len() >= self.limits.max_entries {
            return failure("too many active monitors");
        }
        let (target, offset) = if !file.is_empty() {
            // Only the project's own files (review W6-WAKE finding 4).
            let Some(resolved) = p.resolve_path(&binding.workspace_root, &file) else {
                return failure("file must be inside the project folder; write the program's output to a file under the project and watch that file");
            };
            let offset = p.stat_size(&resolved).unwrap_or(0);
            (json!({"kind":"file","path":resolved}), offset)
        } else {
            let pid = pid.unwrap_or(0);
            if !p.process_alive(pid) {
                return failure(format!("process {pid} is not running"));
            }
            (json!({"kind":"process","pid":pid}), 0)
        };
        let now = p.now();
        let id = p.new_id("monitor");
        let mut entry = Self::entry(binding, id.clone(), "monitor", &note, iso(now), template);
        entry.insert("monitor".into(), json!({"target":target,"filter":filter,"expiresAt":iso(now + max_minutes * 60_000),"offset":offset}));
        let entry = Value::Object(entry);
        self.entries.insert(id.clone(), entry.clone());
        self.monitors.entry(id.clone()).or_default().last_delivered_at = LONG_AGO;
        if !self.persist(p) {
            self.drop_entry(&id);
            return failure(UNSAVED);
        }
        self.ensure_polling(p);
        let mut result = Self::describe(&entry);
        result.insert("message".into(), json!("Monitor started."));
        json!({"ok":true,"result":result})
    }

    /// `wake_cancel`.
    pub fn cancel(&mut self, p: &dyn WakePorts, binding: &Binding, id: Option<&Value>) -> Value {
        if !self.resume(p) {
            return failure(UNREADABLE);
        }
        let found = id.and_then(Value::as_str).and_then(|id| self.entries.get(id)).filter(|e| Self::same_conversation(e, binding)).map(|e| s(&e["id"]).to_owned());
        let Some(id) = found else { return failure("no pending wake-up or monitor of this conversation has that id") };
        let rest: Vec<Value> = self.snapshot().into_iter().filter(|e| e["id"] != id.as_str()).collect();
        if p.persist(&rest).is_err() {
            return failure("the change could not be saved, so it was not cancelled; try again");
        }
        self.drop_entry(&id);
        json!({"ok":true,"result":{"id":id,"cancelled":true}})
    }

    /// `wake_list`.
    pub fn list(&mut self, p: &dyn WakePorts, binding: &Binding) -> Value {
        if !self.resume(p) {
            return failure(UNREADABLE);
        }
        let pending: Vec<Value> = self.entries.values().filter(|e| Self::same_conversation(e, binding)).map(|e| Value::Object(Self::describe(e))).collect();
        json!({"ok":true,"result":{"pending":pending}})
    }

    /// Re-arms what was persisted; the first call that can read it loads.
    /// `false`: it cannot be read now. Nothing is saved over it, and the next
    /// call reads again.
    pub fn resume(&mut self, p: &dyn WakePorts) -> bool {
        if self.resumed {
            return true;
        }
        // The second read is for a damaged file, which the first one set aside.
        let Ok(loaded) = p.load().or_else(|_| p.load()) else {
            self.load_reliable = false;
            return false;
        };
        self.resumed = true;
        self.load_reliable = true;
        let now = p.now();
        for mut entry in loaded {
            let id = s(&entry["id"]).to_owned();
            if self.entries.contains_key(&id) {
                continue;
            }
            // Kept beside the entry from here on (`snapshot` puts it back).
            let undelivered = entry.get_mut("monitor").and_then(Value::as_object_mut).and_then(|m| m.shift_remove("undelivered"));
            self.entries.insert(id.clone(), entry.clone());
            if entry["kind"] == "timer" && entry["dueAt"].is_string() {
                let due = parse_ms(&entry["dueAt"]);
                if due > now {
                    self.arm(p, &id, due - now, TimerReason::Timer);
                } else {
                    self.arm(p, &id, 0, TimerReason::CatchUp);
                }
            } else if entry["kind"] == "monitor" && entry["monitor"].is_object() {
                let runtime = self.monitors.entry(id).or_default();
                runtime.last_delivered_at = LONG_AGO;
                if let Some(undelivered) = &undelivered {
                    runtime.restore(undelivered);
                }
                // Saved by an earlier process: the id may name another process now.
                if entry["monitor"]["target"]["kind"] == "process" {
                    runtime.ended = Some(MonitorEnd::Restarted);
                }
            }
        }
        self.ensure_polling(p);
        true
    }

    /// Every pending entry of one conversation goes (it was closed or deleted).
    pub fn cancel_conversation(&mut self, p: &dyn WakePorts, workspace_id: &str, conversation_id: &str) -> usize {
        // One that cannot be read now goes at its next check: its conversation is gone.
        if !self.resume(p) {
            return 0;
        }
        let ids: Vec<String> = self
            .entries
            .iter()
            .filter(|(_, e)| e["workspaceId"] == workspace_id && e["conversationId"] == conversation_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &ids {
            self.drop_entry(id);
        }
        if !ids.is_empty() {
            self.persist(p);
        }
        ids.len()
    }

    pub fn stop(&mut self) {
        self.stopped = true;
        self.timers.clear();
        self.poll_due = None;
        self.save_due = None;
    }

    /// Diagnostics: the entries now, and whether the last load was complete.
    pub fn entries(&self) -> Vec<Value> {
        self.snapshot()
    }
    pub fn load_reliable(&self) -> bool {
        self.load_reliable
    }
}
