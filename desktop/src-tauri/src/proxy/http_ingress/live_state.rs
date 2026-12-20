//! Generation-stamped register of state that only Node holds in memory. Node
//! fences a key before changing it and settles it afterwards, over the signed
//! lifecycle callback; a read answers only from a settled, leased value of the
//! current sidecar generation, so every other state relays.
//!
//! A settle or lease carries `sentAtMs`, the publisher's monotonic time since
//! it saw the generation. The shell's own origin for that time is when it
//! installed the generation, which is earlier, so a lease it grants never
//! outlives the one Node counts from its send, however late the message lands.
//! Node reads `performance.now()` and the shell `Instant`; both are the
//! system's monotonic clock (CLOCK_MONOTONIC, mach absolute time, QPC).
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock, Weak,
    },
    time::{Duration, Instant},
};

/// How long a settle or lease keeps a value readable (`leaseMs` in
/// tests/fixtures/astra131/live-state-messages.json). Node renews it every
/// [`HEARTBEAT`] and, when a fence goes unacknowledged, waits it out before
/// applying the change.
pub const LEASE: Duration = Duration::from_millis(10_000);
/// How often an idle publisher leases the keys it holds (`heartbeatMs`).
pub const HEARTBEAT: Duration = Duration::from_millis(3_000);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LiveKey {
    JournalPreparation,
    PhoneCompanionRemoteDisabled,
    IcuProfile,
    /// The confirmed online account sessions Node's `__supabaseDesktopTokens`
    /// holds (`supabaseDesktopAccount.ts`), as the session verifier reads them
    /// (`session::admit_live`): never a token, only each entry's subject and
    /// the instants Node's own check runs out at.
    SupabaseSessions,
}
impl LiveKey {
    pub const ALL: [LiveKey; KEY_COUNT] = [
        LiveKey::JournalPreparation,
        LiveKey::PhoneCompanionRemoteDisabled,
        LiveKey::IcuProfile,
        LiveKey::SupabaseSessions,
    ];

    /// The key's name on the wire.
    pub fn name(self) -> &'static str {
        match self {
            LiveKey::JournalPreparation => "journalPreparation",
            LiveKey::PhoneCompanionRemoteDisabled => "phoneCompanionRemoteDisabled",
            LiveKey::IcuProfile => "icuProfile",
            LiveKey::SupabaseSessions => "supabaseSessions",
        }
    }

    fn index(self) -> usize {
        self as usize
    }

    /// The values Node can publish for this key; anything else is a parse error.
    fn accepts(self, value: &Value) -> bool {
        match self {
            LiveKey::JournalPreparation => matches!(
                value.as_str(),
                Some("not_started" | "preparing" | "ready" | "failed")
            ),
            LiveKey::PhoneCompanionRemoteDisabled => value.is_boolean(),
            LiveKey::IcuProfile => value.is_object(),
            LiveKey::SupabaseSessions => value.as_object().is_some_and(|sessions| {
                sessions.len() <= MAX_ONLINE_SESSIONS
                    && sessions.iter().all(|(reference, entry)| {
                        !reference.is_empty() && online_session_entry(entry)
                    })
            }),
        }
    }
}

/// How many keys the register holds.
pub const KEY_COUNT: usize = 4;
/// Node keeps at most 128 credentials (`rememberSupabaseDesktopTokens`); a
/// fenced eviction may leave a few more for one round trip.
const MAX_ONLINE_SESSIONS: usize = 256;

/// `{subject, verifiedUntil, expires}`: a non-empty subject and two finite
/// epoch-millisecond instants, nothing else.
fn online_session_entry(entry: &Value) -> bool {
    let Some(fields) = entry.as_object() else {
        return false;
    };
    let instant = |key: &str| {
        fields
            .get(key)
            .and_then(Value::as_f64)
            .is_some_and(f64::is_finite)
    };
    fields.len() == 3
        && fields
            .get("subject")
            .and_then(Value::as_str)
            .is_some_and(|subject| !subject.is_empty())
        && instant("verifiedUntil")
        && instant("expires")
}

#[derive(Clone, Debug, PartialEq)]
pub struct LiveRead {
    pub seq: u64,
    pub value: Value,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Message {
    LiveStateFence {
        protocol_version: u32,
        generation: String,
        pid: u32,
        key: LiveKey,
        seq: u64,
    },
    LiveStateSettle {
        protocol_version: u32,
        generation: String,
        pid: u32,
        key: LiveKey,
        seq: u64,
        value: Value,
        sent_at_ms: u64,
    },
    LiveStateLease {
        protocol_version: u32,
        generation: String,
        pid: u32,
        seqs: HashMap<LiveKey, u64>,
        sent_at_ms: u64,
    },
}

#[derive(Clone, Debug, Default)]
enum Slot {
    #[default]
    Unknown,
    Unsettled(u64),
    Settled {
        seq: u64,
        value: Value,
        lease_until: Instant,
    },
}

#[derive(Default)]
struct KeyState {
    slot: Slot,
    /// The highest seq fenced in this generation. It survives an invalidation,
    /// so a fence or settle that is older than one already seen can never
    /// bring back a value Node has since moved away from.
    fenced: u64,
}

#[derive(Default)]
struct Inner {
    generation: Option<String>,
    /// When the shell installed the generation: no later than Node saw it.
    started_at: Option<Instant>,
    /// The publisher's pid, bound by its first accepted message.
    pid: Option<u32>,
    keys: [KeyState; KEY_COUNT],
}
impl Inner {
    fn reset(&mut self) {
        self.pid = None;
        self.keys = Default::default();
    }
}

#[derive(Default)]
pub struct LiveStateRegister {
    inner: Mutex<Inner>,
    /// A proxy answers native routes from this register, so Node publishes to it.
    read_by_proxy: AtomicBool,
}
impl LiveStateRegister {
    /// Only observe the lease times. A register that never held any values,
    /// is being replaced, or is locked tells the watchdog nothing.
    pub(crate) fn publisher_expired(&self, now: Instant) -> Option<bool> {
        let inner = self.inner.try_lock().ok()?;
        inner.generation.as_ref()?;
        let mut expired = false;
        for key in &inner.keys {
            if let Slot::Settled { lease_until, .. } = &key.slot {
                if now < *lease_until { return Some(false); }
                expired = true;
            }
        }
        expired.then_some(true)
    }

    /// A proxy with native routes reads this register for as long as it serves.
    pub fn mark_read_by_proxy(&self) {
        self.read_by_proxy.store(true, Ordering::SeqCst);
    }

    /// Whether a lifecycle bootstrap tells Node to publish here.
    pub fn read_by_proxy(&self) -> bool {
        self.read_by_proxy.load(Ordering::SeqCst)
    }

    /// A value Node holds right now: settled, leased, and published by the
    /// current generation. `None` relays.
    pub fn read(&self, k: LiveKey, now: Instant) -> Option<LiveRead> {
        self.read_fresh(k, now, LEASE)
    }

    /// [`Self::read`] of a value whose latest settle or lease Node sent at
    /// most `max_age` before `now`, as the shell counts its send times: a
    /// publisher that stopped heartbeating stops counting then, not only once
    /// its lease runs out. A `max_age` of [`LEASE`] or more is [`Self::read`].
    pub fn read_fresh(&self, k: LiveKey, now: Instant, max_age: Duration) -> Option<LiveRead> {
        let inner = self.inner.lock().ok()?;
        inner.generation.as_ref()?;
        match &inner.keys[k.index()].slot {
            Slot::Settled {
                seq,
                value,
                lease_until,
            } if lease_until
                .checked_sub(LEASE.saturating_sub(max_age))
                .is_some_and(|fresh_until| now < fresh_until) =>
            {
                Some(LiveRead {
                    seq: *seq,
                    value: value.clone(),
                })
            }
            _ => None,
        }
    }

    /// Handle one `liveStateFence`, `liveStateSettle` or `liveStateLease`
    /// message; the answer is the callback's status and JSON body. A fence is
    /// in force before its 200 is returned. A lease answers the keys it
    /// extended, so Node publishes every other one again.
    pub fn apply(&self, msg: &Value, now: Instant) -> (u16, Value) {
        let Ok(mut inner) = self.inner.lock() else {
            return (503, refusal("live_state_unavailable"));
        };
        let message = match Message::deserialize(msg) {
            Ok(message) if message.is_well_formed() => message,
            _ => {
                invalidate(&mut inner);
                return (400, refusal("live_state_message_invalid"));
            }
        };
        let (generation, pid) = message.sender();
        if inner.generation.as_deref() != Some(generation) {
            return (403, refusal("backend_generation_stale"));
        }
        let started_at = inner.started_at.unwrap_or(now);
        // A value is held for a lease from when Node sent it, never from when
        // it landed; a send time still in the shell's future is impossible.
        let lease_until = match message.sent_at_ms().map(|sent_at| {
            started_at
                .checked_add(Duration::from_millis(sent_at))
                .filter(|sent_at| *sent_at <= now)
                .and_then(|sent_at| sent_at.checked_add(LEASE))
        }) {
            Some(None) => {
                invalidate(&mut inner);
                return (400, refusal("live_state_message_invalid"));
            }
            Some(Some(until)) => until,
            None => now,
        };
        match inner.pid {
            Some(bound) if bound != pid => {
                // Two processes speak for one generation: neither is trusted.
                invalidate(&mut inner);
                return (403, refusal("live_state_pid_stale"));
            }
            _ => inner.pid = Some(pid),
        }
        match message {
            Message::LiveStateFence { key, seq, .. } => {
                let state = &mut inner.keys[key.index()];
                let repeat =
                    seq == state.fenced && matches!(state.slot, Slot::Unsettled(s) if s == seq);
                if seq <= state.fenced && !repeat {
                    return (409, refusal("live_state_seq_stale"));
                }
                state.fenced = seq;
                state.slot = Slot::Unsettled(seq);
            }
            Message::LiveStateSettle {
                key, seq, value, ..
            } => {
                let state = &mut inner.keys[key.index()];
                match &state.slot {
                    Slot::Unsettled(s) if *s == seq => {}
                    // A settle retried after its answer was lost, while it holds.
                    Slot::Settled {
                        seq: s,
                        value: v,
                        lease_until,
                    } if *s == seq && *v == value && now < *lease_until => {}
                    _ => return (409, refusal("live_state_seq_stale")),
                }
                state.slot = Slot::Settled {
                    seq,
                    value,
                    lease_until,
                };
            }
            Message::LiveStateLease { seqs, .. } => {
                let mut extended = Vec::new();
                for key in LiveKey::ALL {
                    let Some(seq) = seqs.get(&key) else { continue };
                    if let Slot::Settled {
                        seq: s,
                        lease_until: held,
                        ..
                    } = &mut inner.keys[key.index()].slot
                    {
                        // An expired value stays expired: Node may already
                        // have waited the lease out and applied a change.
                        if s == seq && now < *held && now < lease_until {
                            *held = (*held).max(lease_until);
                            extended.push(key.name());
                        }
                    }
                }
                return (200, json!({"ok":true,"extended":extended}));
            }
        }
        (200, json!({"ok":true}))
    }

    /// The answer when `body` is a live-state callback, `None` for every
    /// other lifecycle message. A body that names a live-state kind but is
    /// not JSON still forgets every value before the caller refuses it.
    pub fn handle_callback(&self, body: &[u8], now: Instant) -> Option<(u16, Value)> {
        if !names_live_state(body) {
            return None;
        }
        match serde_json::from_slice::<Value>(body) {
            Ok(message)
                if message
                    .get("kind")
                    .and_then(Value::as_str)
                    .is_some_and(|kind| kind.starts_with("liveState")) =>
            {
                Some(self.apply(&message, now))
            }
            Ok(_) => None,
            Err(_) => {
                self.invalidate_all();
                None
            }
        }
    }

    /// A signed callback naming a live-state kind could not be processed:
    /// every key is unknown until Node publishes it again. A body that is not
    /// signed, or that never got that far (busy, body timeout), changes
    /// nothing: Node's unanswered fence holds its change until every lease it
    /// sent has run out.
    pub fn invalidate_all(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            invalidate(&mut inner);
        }
    }

    /// A new sidecar generation was installed; nothing published before it
    /// counts. Called before Node is sent the generation.
    pub fn begin_generation(&self, generation: &str) {
        self.begin_generation_at(generation, Instant::now());
    }

    /// [`Self::begin_generation`] with the instant it took effect.
    pub fn begin_generation_at(&self, generation: &str, started_at: Instant) {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.generation = Some(generation.to_owned());
        inner.started_at = Some(started_at);
        inner.reset();
    }

    /// `generation` was rotated away, retired, stopped, or its process exited
    /// or was replaced. A newer generation is left as it is.
    pub fn end_generation(&self, generation: &str) {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if inner.generation.as_deref() == Some(generation) {
            inner.generation = None;
            inner.started_at = None;
            inner.reset();
        }
    }
}

impl Message {
    fn sender(&self) -> (&str, u32) {
        match self {
            Message::LiveStateFence {
                generation, pid, ..
            }
            | Message::LiveStateSettle {
                generation, pid, ..
            }
            | Message::LiveStateLease {
                generation, pid, ..
            } => (generation, *pid),
        }
    }

    /// The publisher's send time, on a message that holds a value.
    fn sent_at_ms(&self) -> Option<u64> {
        match self {
            Message::LiveStateFence { .. } => None,
            Message::LiveStateSettle { sent_at_ms, .. }
            | Message::LiveStateLease { sent_at_ms, .. } => Some(*sent_at_ms),
        }
    }

    fn is_well_formed(&self) -> bool {
        let (protocol_version, seq_ok) = match self {
            Message::LiveStateFence {
                protocol_version,
                seq,
                ..
            } => (*protocol_version, *seq > 0),
            Message::LiveStateSettle {
                protocol_version,
                seq,
                key,
                value,
                ..
            } => (*protocol_version, *seq > 0 && key.accepts(value)),
            Message::LiveStateLease {
                protocol_version, ..
            } => (*protocol_version, true),
        };
        protocol_version == 1 && seq_ok && self.sender().1 > 0
    }
}

fn invalidate(inner: &mut Inner) {
    for state in &mut inner.keys {
        state.slot = Slot::Unknown;
    }
}

fn refusal(error: &str) -> Value {
    json!({"ok":false,"error":error})
}

/// Whether a lifecycle body speaks of live state at all, read from its bytes
/// so that a body too broken to parse is still recognised.
pub fn names_live_state(body: &[u8]) -> bool {
    const KIND: &[u8] = b"\"liveState";
    body.windows(KIND.len()).any(|window| window == KIND)
}

// Routing cell only, keyed by proxy origin like the lifecycle controls: the
// lifecycle callback writes the register the proxy's native routes read.
static REGISTERS: OnceLock<Mutex<HashMap<String, Weak<LiveStateRegister>>>> = OnceLock::new();

/// The register of the proxy at `origin`, shared for as long as anyone holds it.
pub fn register_for(origin: &str) -> Arc<LiveStateRegister> {
    let mut registers = REGISTERS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(register) = registers.get(origin).and_then(Weak::upgrade) {
        return register;
    }
    registers.retain(|_, register| register.strong_count() > 0);
    let register = Arc::new(LiveStateRegister::default());
    registers.insert(origin.to_owned(), Arc::downgrade(&register));
    register
}
