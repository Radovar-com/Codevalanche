//! This PC as a client of other PCs: paste a key, pair, wait for Allow, read
//! the other PC's catalog over signed requests.
//!
//! Read-only in this part: the only routes called are `/health`, `/pair` and
//! signed GETs a paired phone may already call (`/mirror/runs`,
//! `/companion/options`, `/companion/models`). What they return is kept in
//! memory only and is never written into this PC's conversations.
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use codevalanche_phone_bridge::pairing::{
    build_signature_payload, sign_request, ParsedEnvelope, DEVICE_ID_HEADER, DEVICE_SIGNATURE_HEADER, DEVICE_TIMESTAMP_HEADER,
};
use codevalanche_phone_bridge::relay::reconnect::{system_clock, Clock};
use serde::Serialize;
use serde_json::{json, Value};

use codevalanche_phone_bridge::relay::crypto::{KeyKind, RelayDescriptor};
use codevalanche_phone_bridge::relay::stores::{ReplayStore, SqliteReplayStore};

use crate::key::{parse_pairing_key, pc_match_number, KeyRefusal};
use crate::relay::{PhoneRelay, RelayError};
use crate::liveness::{PcContact, ContactOutcome, PcPresence, PcRoute};
use crate::store::{Approval, PcRecord, RelayRoute, RemotePcStore, SecretVault, PcStoreFailure};
use crate::transport::{exchange, find_home_endpoint, PcReply, PcExchangeFault};

/// The device kind a PC pairs as.
pub const DEVICE_KIND_PC: &str = "pc";
/// The host's answer to a signed request from a PC it has not allowed yet.
pub const PENDING_APPROVAL_ERROR: &str = "device_pending_approval";
/// The host's answer while its `remotePcs` switch is off.
pub const KIND_DISABLED_ERROR: &str = "device_kind_disabled";
/// How long a pairing window stays open on the host; past it, B gives up.
pub const APPROVAL_WINDOW_MS: u64 = 5 * 60 * 1000;
/// Budget for one signed read (a catalog can be large).
pub const READ_BUDGET: Duration = Duration::from_secs(15);
/// The cheap signed read that tells pending, allowed and removed apart.
pub const CHECK_PATH: &str = "/mirror/runs";
/// While the relay carries a PC, home is tried again this often.
pub const HOME_RETRY_MS: u64 = 30_000;
/// The relay replay counters of every remote PC (one SQLite file).
pub const RELAY_REPLAY_FILE: &str = "relay-replay.sqlite";
/// The HostLoadSnapshot read route (PC resources, route id
/// `companion-host-load`, answer `{ok:true, snapshot}`). Each read is a
/// watcher lease on the other PC's sampler, which stops measuring once
/// nobody reads.
pub const HOST_LOAD_SNAPSHOT_PATH: Option<&str> = Some("/companion/host-load");

/// Why pasting a key did not pair. The UI shows one sentence for each.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PcConnectFailure {
    Key(KeyRefusal),
    /// No endpoint answered on the home network.
    Unreachable,
    /// Something answered, but not the PC the key names.
    WrongPc,
    /// The key was already used, the window closed, or too many tries.
    KeyRefused,
    /// The other PC runs a Codevalanche without PC pairing.
    UpdateHost,
    /// The other PC has PC access switched off.
    TurnedOffOnHost,
    /// The other PC answered something this build does not understand.
    HostRefused,
    Store(PcStoreFailure),
}

/// Why a catalog read gave nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PcReadFailure {
    UnknownPc,
    /// Not Connected (waiting, reconnecting, offline or ended): see the state.
    NotConnected,
    /// The other PC answered, but not with a catalog.
    HostError,
    Store(PcStoreFailure),
}

/// One row for the UI. No secret, device id or error code.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PcView {
    /// The handle the UI passes back (the host's bridge id); not shown.
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub state: PcPresence,
}

/// The other PC's catalog as last read. Memory only.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCatalog {
    /// `GET /companion/options`: workspaces, conversations and their messages.
    pub conversations: Value,
    /// `GET /companion/models`.
    pub models: Value,
    /// `GET /mirror/runs`.
    pub runs: Value,
    /// The HostLoadSnapshot (`None` when the other PC has no such route or
    /// could not measure).
    pub load: Option<Value>,
    /// This PC's clock when it was read (never the other PC's).
    pub read_at: u64,
}

struct Live {
    device_id: String,
    liveness: PcContact,
    endpoint: Option<String>,
    /// The relay socket in use while the home network does not answer.
    relay: Option<Arc<PhoneRelay>>,
    /// Held while a relay socket is opened: the relay ends a device's older
    /// socket when it logs in again, so requests must share one. Carries when
    /// the last try failed: whoever waited on it does not try again.
    relay_opening: Arc<tokio::sync::Mutex<Option<Instant>>>,
    /// When the home endpoints were last tried (this PC's clock).
    home_tried_at: Option<u64>,
    catalog: Option<RemoteCatalog>,
    /// The last HostLoadSnapshot and when THIS PC received it.
    load: Option<(Value, u64)>,
}

impl Live {
    fn new(device_id: String, liveness: PcContact, endpoint: Option<String>) -> Self {
        Self { device_id, liveness, endpoint, relay: None, relay_opening: Arc::default(), home_tried_at: None, catalog: None, load: None }
    }
}

/// Every PC this PC is a client of.
pub struct RemotePcs {
    store: RemotePcStore,
    mutation: Mutex<()>,
    own_name: String,
    live: Mutex<HashMap<String, Live>>,
    /// The list could not be read when this was opened: it is read again.
    unread: AtomicBool,
    pub(crate) clock: Clock,
    replay: Mutex<Option<Arc<dyn ReplayStore>>>,
    relay_dial: Mutex<Option<String>>,
    /// Live request bodies and recovered identifiers without bodies.
    pub(crate) pending: crate::commands::PendingWrites,
    /// Per PC: the catalog text-delta reader and the long-poll fingerprint.
    pub(crate) conversations: Mutex<HashMap<String, crate::live::ConversationReader>>,
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn wall_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|elapsed| elapsed.as_millis() as i64).unwrap_or(0)
}

/// What the host reads from our User-Agent (it keeps the word, drops the rest).
fn user_agent() -> String {
    let platform = if cfg!(windows) { "Windows" } else if cfg!(target_os = "macos") { "macOS" } else { "Linux" };
    format!("Codevalanche/{} ({platform}; pc)", env!("CARGO_PKG_VERSION"))
}

fn is_device_secret(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// The three device headers over a fresh timestamp: a retry is signed again.
fn signed_headers(device_id: &str, secret: &str, method: &str, path: &str, body: &str) -> Vec<(&'static str, String)> {
    let timestamp = wall_ms().to_string();
    let signature = sign_request(secret, &build_signature_payload(method, path, &timestamp, Some(body)));
    vec![
        (DEVICE_ID_HEADER, device_id.to_owned()),
        (DEVICE_TIMESTAMP_HEADER, timestamp),
        (DEVICE_SIGNATURE_HEADER, signature),
        ("user-agent", user_agent()),
    ]
}

/// A signed-read answer, as the state machine sees it.
fn outcome_of(reply: &PcReply, route: PcRoute, waiting: bool) -> ContactOutcome {
    // Only the signed runs check may confirm a new pairing. A busy host,
    // a generic denial or a malformed success is not an approval.
    let body = reply.json();
    match (reply.status, body.get("error").and_then(Value::as_str)) {
        (403, Some(PENDING_APPROVAL_ERROR)) => ContactOutcome::Pending,
        (403, Some(KIND_DISABLED_ERROR)) => ContactOutcome::TurnedOff,
        (401, Some("timestamp_out_of_tolerance")) => ContactOutcome::ClockSkew,
        (401, _) => ContactOutcome::Revoked,
        (200, None) if waiting && body["ok"] == true && body["runs"].is_array() => ContactOutcome::Answered(route),
        _ if waiting => ContactOutcome::Unreachable,
        // A command error on an already approved PC is still an answer.
        _ => ContactOutcome::Answered(route),
    }
}

/// How one signed request ended.
#[derive(Debug)]
pub(crate) enum Sent {
    /// An answer, and the route that carried it.
    Answered(PcReply, PcRoute),
    /// Nothing was delivered.
    Unreachable,
    /// The request went out and no answer came back: it may have acted.
    Unknown,
    /// The device was removed on the other PC (relay 4001).
    Revoked,
    /// No request: the PC is removed, not approved, or has no secret.
    Ended,
}

impl RemotePcs {
    /// Open the store under `profile_dir`; every PC on disk starts unchecked.
    pub fn open(profile_dir: &Path, vault: Box<dyn SecretVault>, own_name: &str) -> Self {
        Self::open_with_clock(profile_dir, vault, own_name, system_clock())
    }

    pub fn open_with_clock(profile_dir: &Path, vault: Box<dyn SecretVault>, own_name: &str, clock: Clock) -> Self {
        let pcs = Self {
            store: RemotePcStore::new(profile_dir, vault),
            mutation: Mutex::new(()),
            own_name: own_name.to_owned(),
            live: Mutex::new(HashMap::new()),
            unread: AtomicBool::new(true),
            clock,
            replay: Mutex::new(None),
            relay_dial: Mutex::new(None),
            pending: crate::commands::PendingWrites::default(),
            conversations: Mutex::new(HashMap::new()),
        };
        let _ = pcs.load_records();
        pcs
    }

    /// Bring every PC on disk to life, once. A list that cannot be read now
    /// is tried again at the next [`Self::try_list`].
    fn load_records(&self) -> Result<(), PcStoreFailure> {
        if !self.unread.load(Ordering::SeqCst) {
            return Ok(());
        }
        let _writing = lock(&self.mutation);
        let records = self.store.list()?;
        let mut live = lock(&self.live);
        for record in records {
            if record.removal_pending || live.contains_key(&record.bridge_id) { continue; }
            self.pending.restore(&record);
            let mut liveness = match record.approval {
                Approval::Approved => PcContact::approved(self.clock.clone()),
                Approval::Pending => {
                    let number = self.store.device_secret(&record.device_id).ok().flatten().map(|secret| pc_match_number(&record.device_id, &secret)).unwrap_or_default();
                    PcContact::waiting(number, self.clock.clone())
                }
            };
            if record.revoked {
                liveness.record(ContactOutcome::Revoked);
            }
            live.insert(record.bridge_id.clone(), Live::new(record.device_id, liveness, None));
        }
        self.unread.store(false, Ordering::SeqCst);
        Ok(())
    }

    fn view(&self, record: &PcRecord) -> Option<PcView> {
        let live = lock(&self.live);
        let state = live.get(&record.bridge_id)?.liveness.state();
        Some(PcView { id: record.bridge_id.clone(), name: record.display_name().to_owned(), state })
    }

    /// Every paired PC with its state (none when the list cannot be read).
    pub fn list(&self) -> Vec<PcView> {
        self.try_list().unwrap_or_default()
    }

    /// Every paired PC with its state, or why the list cannot be read: an
    /// unreadable list is not an empty one.
    pub fn try_list(&self) -> Result<Vec<PcView>, PcStoreFailure> {
        self.load_records()?;
        Ok(self.store.list()?.iter().filter_map(|record| self.view(record)).collect())
    }

    pub fn get(&self, id: &str) -> Option<PcView> {
        self.store.find(id).ok().flatten().and_then(|record| self.view(&record))
    }

    /// The catalog last read from `id`, if any (memory only).
    pub fn catalog(&self, id: &str) -> Option<RemoteCatalog> {
        lock(&self.live).get(id).and_then(|live| live.catalog.clone())
    }

    /// Paste a key: check it, find the PC on the home network over the pinned
    /// socket, `/pair` as a `pc`, keep the secret in custody, and learn at
    /// once whether the other PC still has to allow it.
    pub async fn connect_with_key(&self, key_text: &str) -> Result<PcView, PcConnectFailure> {
        let envelope = parse_pairing_key(key_text, wall_ms()).map_err(PcConnectFailure::Key)?;
        if self.store.find(&envelope.bridge_id).map_err(PcConnectFailure::Store)?.is_some_and(|pc| pc.removal_pending) {
            return Err(PcConnectFailure::HostRefused);
        }
        let lan_error = match find_home_endpoint(&envelope.endpoints, &envelope.spki_sha256).await {
            Ok(endpoint) => {
                let record = self.pair(&envelope, Some(&endpoint)).await?;
                return self.check(&record.bridge_id).await.ok_or(PcConnectFailure::Store(PcStoreFailure::Io));
            }
            Err(PcExchangeFault::PinMismatch) => PcConnectFailure::WrongPc,
            Err(_) => PcConnectFailure::Unreachable,
        };
        // Not home: the relay route the key carries, end-to-end encrypted with
        // the key's pair secret (the nonce). No route: the LAN answer stands.
        if envelope.relay.is_none() {
            return Err(lan_error);
        }
        let record = self.pair(&envelope, None).await.map_err(|error| if error == PcConnectFailure::Unreachable { lan_error } else { error })?;
        self.check(&record.bridge_id).await.ok_or(PcConnectFailure::Store(PcStoreFailure::Io))
    }

    /// Local fakes only: dial the relay at this loopback `ws://host:port`
    /// (the keys still name the real `wss:` relay).
    #[doc(hidden)]
    pub fn dial_relay_at(&self, origin: Option<String>) {
        *lock(&self.relay_dial) = origin;
    }

    fn relay_dial(&self) -> Option<String> {
        lock(&self.relay_dial).clone()
    }

    fn replay_store(&self) -> Option<Arc<dyn ReplayStore>> {
        let mut held = lock(&self.replay);
        if held.is_none() {
            std::fs::create_dir_all(self.store.dir()).ok()?;
            let opened = SqliteReplayStore::open(&self.store.dir().join(RELAY_REPLAY_FILE)).ok()?;
            *held = Some(Arc::new(opened));
        }
        held.clone()
    }

    /// `/pair` as a `pc`, through `endpoint` (home) or, with `None`, the
    /// relay route in the key.
    async fn pair(&self, envelope: &ParsedEnvelope, endpoint: Option<&str>) -> Result<PcRecord, PcConnectFailure> {
        let body = json!({ "nonce": envelope.nonce, "deviceKind": DEVICE_KIND_PC, "name": self.own_name }).to_string();
        let reply = match endpoint {
            Some(endpoint) => {
                let headers = [("user-agent", user_agent())];
                exchange(endpoint, &envelope.spki_sha256, "POST", "/pair", &headers, &body, READ_BUDGET).await.map_err(|error| match error {
                    PcExchangeFault::PinMismatch => PcConnectFailure::WrongPc,
                    _ => PcConnectFailure::Unreachable,
                })?
            }
            None => {
                let route = envelope.relay.as_ref().ok_or(PcConnectFailure::Unreachable)?;
                let replay = self.replay_store().ok_or(PcConnectFailure::Store(PcStoreFailure::Io))?;
                let pair_key = RelayDescriptor {
                    room_id: route.room_id.clone(),
                    device_id: route.pair_device_id.clone(),
                    epoch: route.epoch,
                    key_kind: KeyKind::Pair,
                    secret: envelope.nonce.clone(),
                    expires_at_ms: Some(envelope.expires_at as u64),
                };
                let channel = PhoneRelay::connect(&route.url, self.relay_dial().as_deref(), pair_key, replay).await.map_err(|_| PcConnectFailure::Unreachable)?;
                let answer = channel.request("POST", "/pair", &[], &body, READ_BUDGET).await;
                channel.close();
                let answer = answer.map_err(|_| PcConnectFailure::Unreachable)?;
                answer
            }
        };
        let answer = reply.json();
        match (reply.status, reply.error().as_deref()) {
            (200, _) if answer["ok"] == true && answer["approval"] == "pending" => {}
            (400, Some("device_kind_invalid")) => return Err(PcConnectFailure::UpdateHost),
            (403, Some(KIND_DISABLED_ERROR)) => return Err(PcConnectFailure::TurnedOffOnHost),
            (401, _) | (429, _) => return Err(PcConnectFailure::KeyRefused),
            _ => return Err(PcConnectFailure::HostRefused),
        }
        let device_id = answer.get("deviceId").and_then(Value::as_str).filter(|id| !id.is_empty()).ok_or(PcConnectFailure::HostRefused)?;
        let secret = answer.get("deviceSecret").and_then(Value::as_str).filter(|secret| is_device_secret(secret)).ok_or(PcConnectFailure::HostRefused)?;
        let host_name = envelope
            .host_name
            .clone()
            .or_else(|| answer.get("host").and_then(Value::as_str).map(str::to_owned))
            .unwrap_or_else(|| envelope.bridge_id.clone());
        let relay = answer.get("relay").and_then(|relay| {
            Some(RelayRoute {
                url: relay.get("url")?.as_str()?.to_owned(),
                room_id: relay.get("roomId")?.as_str()?.to_owned(),
                epoch: relay.get("epoch")?.as_u64()?,
            })
        });
        // The endpoint that answered goes first next time.
        let mut endpoints: Vec<String> = endpoint.into_iter().map(str::to_owned).collect();
        endpoints.extend(envelope.endpoints.iter().filter(|other| Some(other.as_str()) != endpoint).cloned());
        let record = PcRecord {
            bridge_id: envelope.bridge_id.clone(),
            host_name,
            name: None,
            device_id: device_id.to_owned(),
            spki_sha256: envelope.spki_sha256.clone(),
            endpoints,
            relay,
            relay_qr: envelope.relay.clone(),
            paired_at: wall_ms(),
            approval: Approval::Pending,
            revoked: false,
            removal_pending: false,
            unresolved: Vec::new(),
        };
        let _writing = lock(&self.mutation);
        if self.store.find(&record.bridge_id).map_err(PcConnectFailure::Store)?.is_some_and(|pc| pc.removal_pending) {
            return Err(PcConnectFailure::HostRefused);
        }
        self.store.save(&record, secret).map_err(PcConnectFailure::Store)?;
        // A fresh device can share the previous PC's bridge id, never its drafts.
        self.clear_pairing_memory(&record.bridge_id);
        lock(&self.live).insert(
            record.bridge_id.clone(),
            Live::new(record.device_id.clone(), PcContact::waiting(pc_match_number(device_id, secret), self.clock.clone()), endpoint.map(str::to_owned)),
        );
        Ok(record)
    }

    /// One signed GET to `id`, through the endpoint in use or a fresh
    /// home-first pick. The outcome is recorded; the reply returned.
    pub(crate) async fn signed_get(&self, id: &str, path: &str) -> Result<(Option<PcReply>, Option<u64>), PcReadFailure> {
        let (sent, delay) = self.signed_request(id, "GET", path, "", true).await?;
        Ok((match sent {
            Sent::Answered(reply, _) => Some(reply),
            _ => None,
        }, delay))
    }

    /// One signed request to `id`. `may_resend`: when the request went out on
    /// the home network and no answer came back, it may be sent again through
    /// the relay (reads, and writes whose command id makes a resend safe).
    pub(crate) async fn signed_request(&self, id: &str, method: &str, path: &str, body: &str, may_resend: bool) -> Result<(Sent, Option<u64>), PcReadFailure> {
        let record = self.store.find(id).map_err(PcReadFailure::Store)?.ok_or(PcReadFailure::UnknownPc)?;
        if record.removal_pending || lock(&self.live).get(id).is_none_or(|live| live.device_id != record.device_id || live.liveness.has_ended()) {
            return Ok((Sent::Ended, None));
        }
        let waiting = record.approval == Approval::Pending;
        if waiting && (method != "GET" || path != CHECK_PATH) {
            // No request left this PC. Discard any provisional pending write.
            return Ok((Sent::Ended, None));
        }
        let Some(secret) = self.store.device_secret(&record.device_id).map_err(PcReadFailure::Store)? else {
            return Ok((Sent::Ended, None));
        };
        let sent = self.exchange_signed(id, &record, &secret, method, path, body, may_resend).await;
        drop(secret);
        let outcome = match &sent {
            Sent::Answered(reply, route) => outcome_of(reply, *route, waiting),
            Sent::Revoked => ContactOutcome::Revoked,
            Sent::Unreachable | Sent::Unknown | Sent::Ended => ContactOutcome::Unreachable,
        };
        let delay = if matches!(sent, Sent::Ended) { None } else { self.apply(&record, outcome).map_err(PcReadFailure::Store)? };
        Ok((sent, delay))
    }

    /// Home first, the relay when home does not answer.
    /// While the relay carries a PC, home is tried again at most every
    /// [`HOME_RETRY_MS`], so a PC that comes home switches back.
    #[allow(clippy::too_many_arguments)]
    async fn exchange_signed(&self, id: &str, record: &PcRecord, secret: &str, method: &str, path: &str, body: &str, may_resend: bool) -> Sent {
        let (cached, relay, home_tried_at) = {
            let live = lock(&self.live);
            let entry = live.get(id);
            (
                entry.and_then(|live| live.endpoint.clone()),
                entry.and_then(|live| live.relay.clone()).filter(|relay| relay.is_open()),
                entry.and_then(|live| live.home_tried_at),
            )
        };
        let now = (self.clock)();
        let try_home = cached.is_some() || relay.is_none() || home_tried_at.is_none_or(|at| now.saturating_sub(at) >= HOME_RETRY_MS);
        if try_home {
            let endpoint = match cached {
                Some(endpoint) => Ok(endpoint),
                None => {
                    if let Some(live) = lock(&self.live).get_mut(id) {
                        live.home_tried_at = Some(now);
                    }
                    find_home_endpoint(&record.endpoints, &record.spki_sha256).await
                }
            };
            if let Ok(endpoint) = endpoint {
                let headers = signed_headers(&record.device_id, secret, method, path, body);
                match exchange(&endpoint, &record.spki_sha256, method, path, &headers, body, READ_BUDGET).await {
                    Ok(reply) => {
                        let mut live = lock(&self.live);
                        if let Some(entry) = live.get_mut(id) {
                            entry.endpoint = Some(endpoint);
                            // Home again: the relay socket is let go.
                            if let Some(relay) = entry.relay.take() {
                                relay.close();
                            }
                        }
                        return Sent::Answered(reply, PcRoute::Home);
                    }
                    Err(PcExchangeFault::NoAnswer) if !may_resend => {
                        if let Some(live) = lock(&self.live).get_mut(id) {
                            live.endpoint = None;
                        }
                        return Sent::Unknown;
                    }
                    Err(_) => {}
                }
            }
            // Next attempt picks home-first again (the address may have changed).
            if let Some(live) = lock(&self.live).get_mut(id) {
                live.endpoint = None;
            }
        }
        match self.relay_exchange(id, record, secret, method, path, body, relay).await {
            Ok(reply) => Sent::Answered(reply, PcRoute::Internet),
            Err(RelayError::Revoked) => Sent::Revoked,
            Err(RelayError::NoAnswer | RelayError::Timeout) => Sent::Unknown,
            Err(_) => Sent::Unreachable,
        }
    }

    /// One signed request through the relay with this PC's device key.
    #[allow(clippy::too_many_arguments)]
    async fn relay_exchange(&self, id: &str, record: &PcRecord, secret: &str, method: &str, path: &str, body: &str, open: Option<Arc<PhoneRelay>>) -> Result<PcReply, RelayError> {
        let route = record.relay.as_ref().ok_or(RelayError::Disconnected)?;
        let opening = lock(&self.live).get(id).map(|live| Arc::clone(&live.relay_opening)).ok_or(RelayError::Disconnected)?;
        let asked = Instant::now();
        let mut failed_at = opening.lock().await;
        // Another request may have opened the socket meanwhile.
        let is_open = |relay: &Arc<PhoneRelay>| relay.is_open();
        let open = open.filter(is_open).or_else(|| lock(&self.live).get(id).and_then(|live| live.relay.clone()).filter(is_open));
        let channel = match open {
            Some(channel) => channel,
            None => {
                // A socket that ended with 4001 says the device was revoked.
                let ended = lock(&self.live).get_mut(id).and_then(|live| live.relay.take()).and_then(|relay| relay.ended_by());
                if ended == Some(RelayError::Revoked) {
                    return Err(RelayError::Revoked);
                }
                if failed_at.is_some_and(|at| at >= asked) {
                    return Err(RelayError::Disconnected);
                }
                let replay = self.replay_store().ok_or(RelayError::Disconnected)?;
                let key = RelayDescriptor {
                    room_id: route.room_id.clone(),
                    device_id: record.device_id.clone(),
                    epoch: route.epoch,
                    key_kind: KeyKind::Device,
                    secret: secret.to_owned(),
                    expires_at_ms: None,
                };
                let channel = match PhoneRelay::connect(&route.url, self.relay_dial().as_deref(), key, replay).await {
                    Ok(channel) => channel,
                    Err(error) => {
                        *failed_at = Some(Instant::now());
                        return Err(error);
                    }
                };
                if let Some(live) = lock(&self.live).get_mut(id) {
                    live.relay = Some(Arc::clone(&channel));
                }
                channel
            }
        };
        drop(failed_at);
        let headers: Vec<(&str, String)> = signed_headers(&record.device_id, secret, method, path, body).into_iter().filter(|(name, _)| *name != "user-agent").collect();
        let answer = channel.request(method, path, &headers, body, READ_BUDGET).await?;
        Ok(answer)
    }

    /// Record an outcome, and make the store follow it.
    fn apply(&self, record: &PcRecord, outcome: ContactOutcome) -> Result<Option<u64>, PcStoreFailure> {
        let _writing = lock(&self.mutation);
        let (delay, state) = {
            let mut live = lock(&self.live);
            let Some(entry) = live.get_mut(&record.bridge_id) else { return Ok(None) };
            // A response for an earlier pairing must not end the replacement.
            if entry.device_id != record.device_id {
                return Ok(None);
            }
            let delay = entry.liveness.record(outcome);
            if entry.liveness.has_ended() {
                self.clear_pairing_memory(&record.bridge_id);
                entry.catalog = None;
                entry.load = None;
                entry.endpoint = None;
                if let Some(relay) = entry.relay.take() {
                    relay.close();
                }
            }
            (delay, entry.liveness.state())
        };
        // `record` was read before the request: a rename made since is newer.
        let name = || Ok(self.store.find(&record.bridge_id)?.and_then(|now| now.name));
        match state {
            PcPresence::Connected { .. } if record.approval == Approval::Pending => {
                self.store.update(&PcRecord { approval: Approval::Approved, name: name()?, ..record.clone() })?;
            }
            // Removed by the other PC: the secret goes, the row stays to say so.
            PcPresence::Revoked => {
                self.store.forget_secret(&record.device_id)?;
                self.store.update(&PcRecord { revoked: true, name: name()?, unresolved: Vec::new(), ..record.clone() })?;
            }
            // Not approved: the key is forgotten entirely.
            PcPresence::NotApproved => self.store.remove(&record.bridge_id)?,
            _ => {}
        }
        Ok(delay)
    }

    /// One cheap signed read: tells waiting, allowed, removed and unreachable
    /// apart. Returns the new view (`None` for an unknown PC).
    pub async fn check(&self, id: &str) -> Option<PcView> {
        let record = self.store.find(id).ok().flatten();
        let _ = self.signed_get(id, CHECK_PATH).await;
        // A refused pairing removed the record; answer with the last state.
        let state = lock(&self.live).get(id)?.liveness.state();
        let record = record?;
        Some(PcView { id: record.bridge_id.clone(), name: record.display_name().to_owned(), state })
    }

    /// The delay the state machine asks for before the next attempt on `id`.
    pub async fn check_with_delay(&self, id: &str) -> (Option<PcView>, Option<u64>) {
        let delay = self.signed_get(id, CHECK_PATH).await.ok().and_then(|(_, delay)| delay);
        (self.get(id).or_else(|| self.ended_view(id)), delay)
    }

    fn ended_view(&self, id: &str) -> Option<PcView> {
        let state = lock(&self.live).get(id)?.liveness.state();
        Some(PcView { id: id.to_owned(), name: String::new(), state })
    }

    /// Poll every `poll` until the other PC allows or refuses, or the
    /// approval window passes (then the key is forgotten: "Not approved").
    pub async fn wait_for_approval(&self, id: &str, poll: Duration) -> Option<PcView> {
        let started = (self.clock)();
        loop {
            let view = self.check(id).await.or_else(|| self.ended_view(id))?;
            if !matches!(view.state, PcPresence::WaitingForApproval { .. }) {
                return Some(view);
            }
            if (self.clock)().saturating_sub(started) >= APPROVAL_WINDOW_MS {
                let record = self.store.find(id).ok().flatten()?;
                let _ = self.apply(&record, ContactOutcome::Refused);
                return self.ended_view(id);
            }
            tokio::time::sleep(poll).await;
        }
    }

    /// Read the other PC's catalog (conversations with messages, models,
    /// runs) and keep it in memory. Only while Connected.
    pub async fn read_catalog(&self, id: &str) -> Result<RemoteCatalog, PcReadFailure> {
        let mut parts = Vec::with_capacity(3);
        for path in ["/companion/options", "/companion/models", CHECK_PATH] {
            let (reply, _) = self.signed_get(id, path).await?;
            let connected = matches!(self.get(id).map(|view| view.state), Some(PcPresence::Connected { .. }));
            let reply = reply.filter(|_| connected).ok_or(PcReadFailure::NotConnected)?;
            if reply.status != 200 {
                return Err(PcReadFailure::HostError);
            }
            parts.push(reply.json());
        }
        let load = self.read_load(id).await?;
        let runs = parts.pop().unwrap_or(Value::Null);
        let models = parts.pop().unwrap_or(Value::Null);
        let conversations = parts.pop().unwrap_or(Value::Null);
        let catalog = RemoteCatalog { conversations, models, runs, load, read_at: (self.clock)() };
        if let Some(live) = lock(&self.live).get_mut(id) {
            live.catalog = Some(catalog.clone());
        }
        Ok(catalog)
    }

    /// One signed read of the other PC's HostLoadSnapshot. The outcome is
    /// recorded like [`Self::check`]; the snapshot is kept in memory with
    /// this PC's receive time (ages are never measured on the other clock).
    /// `Ok(None)`: connected, but the other PC has no load route (an older
    /// build) or could not measure.
    pub async fn read_load(&self, id: &str) -> Result<Option<Value>, PcReadFailure> {
        let Some(path) = HOST_LOAD_SNAPSHOT_PATH else { return Ok(None) };
        let (reply, _) = self.signed_get(id, path).await?;
        let connected = matches!(self.get(id).map(|view| view.state), Some(PcPresence::Connected { .. }));
        let reply = reply.filter(|_| connected).ok_or(PcReadFailure::NotConnected)?;
        if reply.status != 200 {
            return Ok(None);
        }
        let body = reply.json();
        let Some(snapshot) = body.get("snapshot").filter(|snapshot| snapshot.is_object()).cloned() else { return Ok(None) };
        if let Some(live) = lock(&self.live).get_mut(id) {
            live.load = Some((snapshot.clone(), (self.clock)()));
        }
        Ok(Some(snapshot))
    }

    /// The last snapshot read from `id` and when this PC received it (ms).
    pub fn last_load(&self, id: &str) -> Option<(Value, u64)> {
        lock(&self.live).get(id).and_then(|live| live.load.clone())
    }

    /// Serialize a command marker with rename, revocation and pairing changes.
    /// No lock is held across an exchange.
    pub(crate) fn edit_command_record<T>(&self, edit: impl FnOnce(&RemotePcStore) -> T) -> T {
        let _writing = lock(&self.mutation);
        edit(&self.store)
    }

    /// Rename a PC on this side only.
    pub fn rename(&self, id: &str, name: &str) -> Result<(), PcStoreFailure> {
        let _writing = lock(&self.mutation);
        let Some(record) = self.store.find(id)? else { return Ok(()) };
        let name = name.trim();
        let name = (!name.is_empty() && name != record.host_name).then(|| name.chars().take(64).collect());
        self.store.update(&PcRecord { name, ..record })
    }

    fn clear_pairing_memory(&self, id: &str) {
        lock(&self.conversations).remove(id);
        self.forget_pending(id);
    }

    /// Hide the row durably before any network attempt. Only the existing
    /// sealed credential remains available to retry this one operation.
    pub async fn forget_remote(&self, id: &str) -> Result<bool, PcStoreFailure> {
        let record = {
            let _writing = lock(&self.mutation);
            let Some(mut pc) = self.store.find(id)? else { return Ok(false) };
            pc.removal_pending = true;
            pc.unresolved.clear();
            self.store.update(&pc)?;
            self.detach(id);
            if pc.revoked {
                self.store.remove(id)?;
                return Ok(false);
            }
            pc
        };
        self.finish_removal(&record).await
    }

    /// Called only by the enabled desktop's existing list poll. Never retry
    /// user messages, answers or Stop while completing an offline removal.
    pub fn pending_removals(&self) -> Result<Vec<String>, PcStoreFailure> {
        Ok(self.store.list()?.into_iter().filter(|pc| pc.removal_pending).map(|pc| pc.bridge_id).collect())
    }

    pub async fn retry_removal(&self, id: &str) -> Result<bool, PcStoreFailure> {
        match self.store.find(id)? {
            Some(pc) if pc.removal_pending => self.finish_removal(&pc).await,
            _ => Ok(false),
        }
    }

    async fn finish_removal(&self, pc: &PcRecord) -> Result<bool, PcStoreFailure> {
        const PATH: &str = "/companion/devices/self/revoke";
        let Some(secret) = self.store.device_secret(&pc.device_id)? else {
            // Recover from interruption between removing the credential and the row.
            self.clear_removal(pc)?;
            return Ok(false);
        };
        // Home first; away from home, the relay route the pairing carries.
        let attempt = async {
            let home = async {
                let endpoint = find_home_endpoint(&pc.endpoints, &pc.spki_sha256).await.ok()?;
                let headers = signed_headers(&pc.device_id, &secret, "POST", PATH, "");
                exchange(&endpoint, &pc.spki_sha256, "POST", PATH, &headers, "", READ_BUDGET).await.ok()
            };
            match home.await {
                Some(reply) => Ok(reply),
                None => self.removal_over_relay(pc, &secret, PATH).await,
            }
        };
        let reply = match tokio::time::timeout(Duration::from_secs(3), attempt).await {
            Ok(Ok(reply)) => reply,
            // The relay ended this device's socket as revoked: access is
            // gone, which ends retries without confirming.
            Ok(Err(RelayError::Revoked)) => {
                self.clear_removal(pc)?;
                return Ok(false);
            }
            _ => return Ok(false),
        };
        let confirmed = reply.status == 200 && reply.json() == json!({ "ok": true, "revoked": true });
        // An earlier answer may have been lost. Loss of access ends retries
        // but is not a positive acknowledgement of durable removal.
        if confirmed || (reply.status == 401 && reply.error().as_deref() == Some("unauthorized")) {
            self.clear_removal(pc)?;
        }
        Ok(confirmed)
    }

    /// The removal through the relay, on a socket of its own that is closed
    /// right after: the row is already detached, nothing is kept.
    async fn removal_over_relay(&self, pc: &PcRecord, secret: &str, path: &str) -> Result<PcReply, RelayError> {
        let route = pc.relay.as_ref().ok_or(RelayError::Disconnected)?;
        let replay = self.replay_store().ok_or(RelayError::Disconnected)?;
        let key = RelayDescriptor {
            room_id: route.room_id.clone(),
            device_id: pc.device_id.clone(),
            epoch: route.epoch,
            key_kind: KeyKind::Device,
            secret: secret.to_owned(),
            expires_at_ms: None,
        };
        let channel = PhoneRelay::connect(&route.url, self.relay_dial().as_deref(), key, replay).await?;
        let headers: Vec<(&str, String)> = signed_headers(&pc.device_id, secret, "POST", path, "").into_iter().filter(|(name, _)| *name != "user-agent").collect();
        let answer = channel.request("POST", path, &headers, "", READ_BUDGET).await;
        channel.close();
        let answer = answer?;
        Ok(answer)
    }

    fn clear_removal(&self, pc: &PcRecord) -> Result<(), PcStoreFailure> {
        let _writing = lock(&self.mutation);
        if self.store.find(&pc.bridge_id)?.is_some_and(|old| old.removal_pending && old.device_id == pc.device_id) {
            self.store.remove(&pc.bridge_id)?;
        }
        Ok(())
    }

    /// Forget only this side, including its secret.
    pub fn forget(&self, id: &str) -> Result<(), PcStoreFailure> {
        let _writing = lock(&self.mutation);
        self.detach(id);
        self.store.remove(id)
    }

    fn detach(&self, id: &str) {
        if let Some(relay) = lock(&self.live).remove(id).and_then(|live| live.relay) {
            relay.close();
        }
        self.clear_pairing_memory(id);
    }
}

#[cfg(test)]
mod approval_tests {
    use super::*;

    #[test]
    fn a_denial_or_failure_cannot_turn_a_pending_pc_into_an_approved_one() {
        for status in [200, 202, 403, 429, 503] {
            let mut state = PcContact::waiting("0421".into(), Arc::new(|| 0));
            let reply = PcReply::new(status, r#"{"ok":false,"error":"unavailable"}"#.into());
            state.record(outcome_of(&reply, PcRoute::Home, true));
            assert!(matches!(state.state(), PcPresence::WaitingForApproval { .. }), "{status}");
        }
    }
}
