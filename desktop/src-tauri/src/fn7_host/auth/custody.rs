//! The online account's token custody in the shell (FN-7): what
//! `lib/codevalanche/accounts/supabaseDesktopAccount.ts` keeps in
//! `globalThis.__supabaseDesktopTokens`, and the account-service checks it runs
//! over that store, with the same rules.
//!
//! * Tokens live in this process's memory only. Nothing here is persisted,
//!   logged, serialised or handed back: every answer is token-free (a user
//!   projection, a reference, an outcome code).
//! * An entry is parked by the broker under `sha256(idToken)` (exchange, or a
//!   refresh that carried an ID token) or under a one-shot `refresh:<uuid>`
//!   reference (a refresh without one), and admission redeems it once into an
//!   admitted session under a fresh random reference, after the account service
//!   confirmed it.
//! * `verify` answers from the last confirmation for 15 s; afterwards it
//!   rechecks, single-flight. A session that was confirmed keeps answering
//!   from that confirmation while the recheck runs (stale while revalidate).
//!   An identity answer (`subject_mismatch`, `email_verification_required`)
//!   ends the session at once; `account_session_revoked` ends it only when two
//!   consecutive rechecks, a window apart, both say so. A failed recheck backs
//!   off for one window. The access token's own expiry is the ceiling
//!   (`prune`).
//! * The store holds at most 128 entries when a new credential is parked: the
//!   oldest gives way.
//!
//! Every error code is one `supabaseDesktopAccount.ts` throws. Where Node
//! throws something it does not name (a transport exception, a body that is
//! not JSON, a `null` body), this answers `account_status_unavailable`: Node's
//! classifiers (`classifyCodevalancheSessionVerificationFailure`, admission's
//! public reasons) read both as an unavailability, never as a revocation.
use super::broker::public_address;
use codevalanche_desktop_host_domain::auth::{AccountTokenCustody, OidcFailure, OidcTokens};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::Read,
    net::{SocketAddr, ToSocketAddrs},
    sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

/// How long one confirmation answers without asking the service.
pub const RECHECK_WINDOW_MS: f64 = 15_000.0;
/// Consecutive `account_session_revoked` rechecks that end a confirmed session.
pub const TOKEN_FAILURE_STRIKES: u32 = 2;
/// Entries held before parking a credential evicts the oldest.
pub const MAX_ENTRIES: usize = 128;
const SERVICE_TIMEOUT_MS: u64 = 8_000;
/// Node bounds every account-function answer it reads in full at 512 KiB
/// (`boundedAccountResponse`); the identity check reads at most as much.
pub const MAX_SERVICE_RESPONSE_BYTES: usize = 512 * 1024;
const ACCOUNT_FUNCTION_PATH: &str = "/functions/v1/codevalanche-account";
const PROVIDER_LOGOUT_PATH: &str = "/auth/v1/logout?scope=local";

/// The codes `supabaseDesktopAccount.ts` throws, spelled as it spells them.
pub mod codes {
    pub const SESSION_EXPIRED: &str = "account_session_expired";
    pub const SESSION_REVOKED: &str = "account_session_revoked";
    pub const STATUS_UNAVAILABLE: &str = "account_status_unavailable";
    pub const SUBJECT_MISMATCH: &str = "subject_mismatch";
    pub const EMAIL_VERIFICATION_REQUIRED: &str = "email_verification_required";
    pub const ACCESS_TOKEN_MISSING: &str = "account_access_token_missing";
    pub const SERVICE_UNCONFIGURED: &str = "account_service_unconfigured";
    pub const SERVICE_UNAVAILABLE: &str = "account_service_unavailable";
    /// Not Node's: a relayed call outside the account function allow-list.
    pub const RELAY_REFUSED: &str = "fn7_account_relay_refused";
    /// Not Node's: the entry a relayed call names is no longer held.
    pub const RELAY_SESSION_GONE: &str = "fn7_account_relay_session_gone";
}

/// Not Node's: the answer of [`SupabaseCustody::verify_without_waiting`] where
/// Node would wait. Its caller relays; it never reaches a client.
pub const UNCONFIRMED: &str = "fn7_account_session_unconfirmed";

fn identity_failure(reason: &str) -> bool {
    matches!(reason, codes::SUBJECT_MISMATCH | codes::EMAIL_VERIFICATION_REQUIRED)
}

/// `String.prototype.trim`'s whitespace (WhiteSpace and LineTerminator).
pub(super) fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| {
        matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}

/// JavaScript truthiness of a JSON value (`undefined` is `None`).
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// The public account configuration the sidecar environment carries, read as
/// `productAccountBackend.ts` reads it.
#[derive(Clone, Default)]
pub struct ServiceConfig {
    supabase_url: Option<String>,
    publishable_key: Option<String>,
    v2: bool,
}

/// Where one service call goes and the publishable key it presents.
struct Target {
    url: url::Url,
    apikey: String,
}

impl ServiceConfig {
    pub fn from_values(values: &HashMap<String, String>) -> Self {
        Self {
            supabase_url: values.get("CODEVALANCHE_SUPABASE_URL").cloned(),
            publishable_key: values.get("CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY").cloned(),
            v2: values.get("CODEVALANCHE_ACCOUNT_V2_ENABLED").map(String::as_str) == Some("1"),
        }
    }

    /// `resolveSupabaseAccountPublishableKey`.
    fn v2_publishable_key(&self) -> Option<String> {
        let key = js_trim(self.publishable_key.as_deref()?);
        let shaped = key.strip_prefix("sb_publishable_").is_some_and(|rest| {
            !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        });
        shaped.then(|| key.to_owned())
    }

    /// `resolveSupabaseAccountOrigin`: the origin of a bare https URL, only with
    /// a publishable key of the v2 shape.
    fn v2_origin(&self) -> Option<url::Url> {
        let base = url::Url::parse(self.supabase_url.as_deref().unwrap_or("")).ok()?;
        if base.scheme() != "https"
            || !base.username().is_empty()
            || base.password().is_some()
            || base.path() != "/"
            || !base.query().unwrap_or("").is_empty()
            || !base.fragment().unwrap_or("").is_empty()
            || self.v2_publishable_key().is_none()
        {
            return None;
        }
        url::Url::parse(&base.origin().ascii_serialization()).ok()
    }

    /// The legacy publishable key as `verifySupabaseDesktopAccess` sends it.
    fn v1_publishable_key(&self) -> String {
        self.publishable_key.clone().unwrap_or_default()
    }

    /// `base.protocol === 'https:'` with no credentials and the root path.
    fn bare_https(base: &url::Url) -> bool {
        base.scheme() == "https" && base.username().is_empty() && base.password().is_none() && base.path() == "/"
    }

    /// `verifySupabaseDesktopAccess`'s endpoint and key.
    fn access_target(&self) -> Result<Target, &'static str> {
        let (base, apikey) = if self.v2 {
            let origin = self.v2_origin().ok_or(codes::SERVICE_UNCONFIGURED)?;
            (origin, self.v2_publishable_key().unwrap_or_default())
        } else {
            let raw = self.supabase_url.as_deref().filter(|raw| !raw.is_empty()).ok_or(codes::SERVICE_UNCONFIGURED)?;
            // Node's `new URL` throws a TypeError here: an unavailability.
            let base = url::Url::parse(raw).map_err(|_| codes::STATUS_UNAVAILABLE)?;
            (base, self.v1_publishable_key())
        };
        if !Self::bare_https(&base) {
            return Err(codes::SERVICE_UNCONFIGURED);
        }
        let url = base.join(ACCOUNT_FUNCTION_PATH).map_err(|_| codes::SERVICE_UNCONFIGURED)?;
        Ok(Target { url, apikey })
    }

    /// Every account-function endpoint Node calls with an entry's token, each
    /// with the publishable keys Node may present to it: the identity check's
    /// (`verifySupabaseDesktopAccess`), account v2's (`requestSupabaseDesktopAccountV2`)
    /// and feedback's and the web remote's (`resolveSupabaseFeedbackService`).
    pub fn account_function_urls(&self) -> Vec<(url::Url, Vec<String>)> {
        let mut urls: Vec<(url::Url, Vec<String>)> = Vec::new();
        let mut add = |url: Option<url::Url>, key: Option<String>| {
            if let (Some(url), Some(key)) = (url, key) {
                match urls.iter_mut().find(|(known, _)| *known == url) {
                    Some((_, keys)) => keys.push(key),
                    None => urls.push((url, vec![key])),
                }
            }
        };
        let function = |base: url::Url| base.join(ACCOUNT_FUNCTION_PATH).ok();
        if let Ok(target) = self.access_target() {
            add(Some(target.url), Some(target.apikey));
        }
        if let Some(origin) = self.v2_origin() {
            add(function(origin), self.v2_publishable_key());
        }
        if !self.v2 {
            // `resolveSupabaseFeedbackService` without v2: a bare https URL and a
            // non-empty trimmed key.
            let base = url::Url::parse(self.supabase_url.as_deref().unwrap_or("")).ok().filter(|base| {
                Self::bare_https(base) && base.query().unwrap_or("").is_empty() && base.fragment().unwrap_or("").is_empty()
            });
            let key = self.publishable_key.as_deref().map(js_trim).filter(|key| !key.is_empty()).map(str::to_owned);
            add(base.and_then(|base| url::Url::parse(&base.origin().ascii_serialization()).ok()).and_then(function), key);
        }
        urls
    }

    /// `revokeSupabaseDesktopAuthSession`'s endpoint and key.
    fn logout_target(&self) -> Result<Target, &'static str> {
        let (base, apikey) = if self.v2 {
            let origin = self.v2_origin().ok_or(codes::SERVICE_UNCONFIGURED)?;
            (origin, self.v2_publishable_key().unwrap_or_default())
        } else {
            let base = url::Url::parse(self.supabase_url.as_deref().unwrap_or("")).map_err(|_| codes::SERVICE_UNCONFIGURED)?;
            (base, self.v1_publishable_key())
        };
        if !Self::bare_https(&base) {
            return Err(codes::SERVICE_UNCONFIGURED);
        }
        let url = base.join(PROVIDER_LOGOUT_PATH).map_err(|_| codes::SERVICE_UNCONFIGURED)?;
        Ok(Target { url, apikey })
    }
}

/// One call to the account service. Deliberately not `Debug`: it carries the
/// bearer token.
pub struct ServiceRequest<'a> {
    pub method: &'static str,
    pub url: &'a str,
    pub bearer: &'a str,
    pub apikey: &'a str,
    pub content_type: Option<&'static str>,
    pub body: &'a [u8],
    pub timeout_ms: u64,
    pub max_response_bytes: usize,
}

/// What the service answered. `body` is empty when the caller did not need it.
pub struct ServiceResponse {
    pub status: u16,
    pub content_type: Option<String>,
    pub retry_after: Option<String>,
    pub body: Vec<u8>,
}

/// The account service door. `Err` is a transport failure: nothing was
/// answered (unreachable, refused address, timeout, oversized answer).
pub trait AccountService: Send + Sync {
    fn send(&self, request: &ServiceRequest<'_>) -> Result<ServiceResponse, ()>;
}

/// The value `fetch` would put on the wire for a header, or `None` where
/// `fetch` throws (a byte it refuses). Non-ASCII is refused outright rather
/// than re-encoded differently from Node.
fn header_value(value: &str) -> Option<String> {
    let value = value.trim_matches(|c| matches!(c, '\t' | '\n' | '\r' | ' '));
    value.bytes().all(|b| b.is_ascii() && b != 0 && b != b'\r' && b != b'\n').then(|| value.to_owned())
}

/// The governed HTTPS door for the account service, as Node's `remote_api`
/// class: https only, every resolved address public and pinned, no redirect,
/// a deadline, and a byte bound enforced while reading.
pub struct ServiceDoor {
    connector: Arc<native_tls::TlsConnector>,
}

impl ServiceDoor {
    pub fn system() -> Option<Self> {
        Some(Self { connector: Arc::new(native_tls::TlsConnector::new().ok()?) })
    }
}

impl AccountService for ServiceDoor {
    fn send(&self, request: &ServiceRequest<'_>) -> Result<ServiceResponse, ()> {
        let url = url::Url::parse(request.url).map_err(|_| ())?;
        if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
            return Err(());
        }
        let host = url.host_str().ok_or(())?.to_owned();
        let port = url.port_or_known_default().ok_or(())?;
        let addresses: Vec<SocketAddr> = (host.as_str(), port).to_socket_addrs().map_err(|_| ())?.collect();
        if addresses.is_empty() || !addresses.iter().all(|address| public_address(&address.ip())) {
            return Err(());
        }
        // An empty bearer or key sends no header at all (the What's new file on
        // codevalanche.com is asked with no credential of any kind).
        let authorization = if request.bearer.is_empty() { None } else { Some(header_value(&format!("Bearer {}", request.bearer)).ok_or(())?) };
        let apikey = if request.apikey.is_empty() { None } else { Some(header_value(request.apikey).ok_or(())?) };
        let expected = format!("{host}:{port}");
        let pinned = addresses.clone();
        let agent = ureq::AgentBuilder::new()
            .tls_connector(self.connector.clone())
            .redirects(0)
            .timeout(Duration::from_millis(request.timeout_ms.max(1)))
            .resolver(move |netloc: &str| {
                if netloc == expected { Ok(pinned.clone()) } else { Err(std::io::Error::other("unapproved DNS name")) }
            })
            .build();
        let mut call = agent.request(request.method, url.as_str());
        if let Some(authorization) = &authorization {
            call = call.set("authorization", authorization);
        }
        if let Some(apikey) = &apikey {
            call = call.set("apikey", apikey);
        }
        let call = match request.content_type {
            Some(kind) => call.set("content-type", kind),
            None => call,
        };
        let outcome = if request.body.is_empty() && request.method == "GET" {
            call.call()
        } else {
            call.send_bytes(request.body)
        };
        let response = match outcome {
            Ok(response) | Err(ureq::Error::Status(_, response)) => response,
            Err(_) => return Err(()),
        };
        let status = response.status();
        let retry_after = response.header("retry-after").map(str::to_owned);
        let content_type = response.header("content-type").map(str::to_owned);
        let mut body = Vec::new();
        if request.max_response_bytes > 0 {
            response
                .into_reader()
                .take(request.max_response_bytes as u64 + 1)
                .read_to_end(&mut body)
                .map_err(|_| ())?;
            if body.len() > request.max_response_bytes {
                return Err(());
            }
        }
        Ok(ServiceResponse { status, content_type, retry_after, body })
    }
}

/// Epoch milliseconds, as `Date.now()`.
pub type Clock = Arc<dyn Fn() -> f64 + Send + Sync>;
/// Runs a background recheck (a thread in production, inline in tests).
pub type Spawner = Arc<dyn Fn(Box<dyn FnOnce() + Send>) + Send + Sync>;

pub fn system_clock() -> Clock {
    Arc::new(|| crate::proxy::cookies::now_ms() as f64)
}

#[path = "custody_recheck.rs"]
mod recheck;
#[cfg(test)]
pub use recheck::REFUSE_RECHECK_THREAD;
use recheck::Recheck;
pub use recheck::thread_spawner;
/// One recheck in flight, which every caller that must wait for it shares
/// (`entry.checking ??= …`).
#[derive(Default)]
struct Flight {
    outcome: Mutex<Option<Result<Value, &'static str>>>,
    done: Condvar,
}

impl Flight {
    fn finish(&self, outcome: Result<Value, &'static str>) {
        *self.outcome.lock().unwrap_or_else(PoisonError::into_inner) = Some(outcome);
        self.done.notify_all();
    }
    fn wait(&self) -> Result<Value, &'static str> {
        let mut slot = self.outcome.lock().unwrap_or_else(PoisonError::into_inner);
        loop {
            if let Some(outcome) = slot.as_ref() {
                return outcome.clone();
            }
            slot = self.done.wait(slot).unwrap_or_else(PoisonError::into_inner);
        }
    }
}

struct Entry {
    /// Insertion order of the key (a `Map` keeps it across a `set` of the same key).
    seq: u64,
    /// The identity of the object Node would hold (`store().get(r) !== entry`).
    generation: u64,
    token: String,
    expires: f64,
    subject: Option<String>,
    user: Option<Value>,
    verified_until: Option<f64>,
    last_verified_at: Option<f64>,
    strikes: u32,
    checking: Option<Arc<Flight>>,
}

impl Entry {
    fn parked(token: String, expires: f64) -> Self {
        Self {
            seq: 0,
            generation: 0,
            token,
            expires,
            subject: None,
            user: None,
            verified_until: None,
            last_verified_at: None,
            strikes: 0,
            checking: None,
        }
    }
}

#[derive(Default)]
struct State {
    entries: HashMap<String, Entry>,
    next_seq: u64,
    next_generation: u64,
    /// Node's web-remote owner (`codevalancheWebRemoteOwnerEvents.ts`): set by
    /// every admission (`admitted`), cleared by the owner's sign-out
    /// (`logout`). Kept here because the custody outlives a Node process, so
    /// a Node that starts after an admission refills its owner from it.
    owner: Option<String>,
}

impl State {
    /// `prune()`: the access token's own expiry is the ceiling.
    fn prune(&mut self, now: f64) {
        self.entries.retain(|_, entry| !(entry.expires <= now));
    }

    /// `store().set(key, entry)`: a new object, at the end unless the key is held.
    fn set(&mut self, key: String, mut entry: Entry) {
        self.next_generation += 1;
        entry.generation = self.next_generation;
        entry.seq = match self.entries.get(&key) {
            Some(held) => held.seq,
            None => {
                self.next_seq += 1;
                self.next_seq
            }
        };
        self.entries.insert(key, entry);
    }

    /// `makeRoom()`: the oldest credential gives way to a new one.
    fn make_room(&mut self) {
        if self.entries.len() >= MAX_ENTRIES {
            if let Some(oldest) = self.entries.iter().min_by_key(|(_, entry)| entry.seq).map(|(key, _)| key.clone()) {
                self.entries.remove(&oldest);
            }
        }
    }
}

/// `Math.min(expiresInSeconds || 3600, 86400) * 1000` past `now`. The broker
/// hands over `expires_in` absent (`null`) or a finite number in (0, 86400]
/// (`OidcBroker::tokens` refuses anything else), so only those reach here.
fn expiry(now: f64, expires_in_seconds: &Value) -> f64 {
    let seconds = expires_in_seconds.as_f64().filter(|n| *n != 0.0 && !n.is_nan()).unwrap_or(3600.0);
    now + seconds.min(86_400.0) * 1000.0
}

/// `createHash('sha256').update(idToken).digest('hex')`.
fn id_token_key(id_token: &str) -> String {
    Sha256::digest(id_token.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// What the provider holds after a sign-out at Supabase Auth.
pub type Revocation = &'static str;

/// An admitted session: the service's confirmed user (token-free) and the
/// reference the session cookie names as its `sourceVersion`.
pub struct Admitted {
    pub user: Value,
    pub reference: String,
}

/// What [`SupabaseCustody::entry`] shows Node of one held entry: never its token.
#[derive(Clone, Debug, PartialEq)]
pub struct HeldEntry {
    pub user: Option<Value>,
    pub expires: f64,
    pub generation: u64,
}

/// One relayed account call ([`SupabaseCustody::authorized_fetch`]).
pub struct AccountCall<'a> {
    pub method: &'static str,
    pub url: &'a str,
    pub apikey: &'a str,
    pub content_type: Option<&'static str>,
    pub body: &'a [u8],
}

/// The service's answer to a relayed call, and whether the entry it was made
/// for is still the one held.
pub struct AccountReply {
    pub response: ServiceResponse,
    pub current: bool,
}

/// The largest request body Node relays (its account actions are a few hundred bytes).
pub const MAX_RELAYED_REQUEST_BYTES: usize = 64 * 1024;

/// A token-free view of one entry, for tests and diagnostics.
#[derive(Clone, Debug, PartialEq)]
pub struct EntryView {
    pub key: String,
    pub subject: Option<String>,
    pub user: Option<Value>,
    pub verified_until: Option<f64>,
    pub last_verified_at: Option<f64>,
    pub strikes: u32,
    pub expires: f64,
}

pub struct SupabaseCustody {
    config: ServiceConfig,
    service: Arc<dyn AccountService>,
    clock: Clock,
    spawner: Spawner,
    state: Mutex<State>,
    /// Node's relayed requests being served (`custody_relay::MAX_IN_FLIGHT`).
    pub(super) relay_slots: std::sync::atomic::AtomicUsize,
}

impl SupabaseCustody {
    pub fn new(config: ServiceConfig, service: Arc<dyn AccountService>, clock: Clock, spawner: Spawner) -> Arc<Self> {
        Arc::new(Self { config, service, clock, spawner, state: Mutex::new(State::default()), relay_slots: Default::default() })
    }

    /// The production custody: the governed door, the system clock and a
    /// background thread per recheck. `None` when no TLS connector can be built.
    pub fn system(values: &HashMap<String, String>) -> Option<Arc<Self>> {
        let door = ServiceDoor::system()?;
        Some(Self::new(ServiceConfig::from_values(values), Arc::new(door), system_clock(), thread_spawner()))
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn now(&self) -> f64 {
        (self.clock)()
    }

    /// `rememberSupabaseDesktopTokens`.
    pub fn remember_tokens(&self, id_token: Option<&str>, access_token: Option<&str>, expires_in_seconds: &Value) {
        let now = self.now();
        let mut state = self.lock();
        state.prune(now);
        let (Some(id_token), Some(access_token)) =
            (id_token.filter(|t| !t.is_empty()), access_token.filter(|t| !t.is_empty()))
        else {
            return;
        };
        state.make_room();
        state.set(id_token_key(id_token), Entry::parked(access_token.to_owned(), expiry(now, expires_in_seconds)));
    }

    /// `rememberSupabaseDesktopRefresh`: the one-shot reference, or `None`.
    pub fn remember_refresh(&self, access_token: Option<&str>, expires_in_seconds: &Value) -> Option<String> {
        let now = self.now();
        let mut state = self.lock();
        state.prune(now);
        let access_token = access_token.filter(|t| !t.is_empty())?;
        state.make_room();
        let reference = format!("refresh:{}", uuid::Uuid::new_v4());
        state.set(reference.clone(), Entry::parked(access_token.to_owned(), expiry(now, expires_in_seconds)));
        Some(reference)
    }

    /// `verifySupabaseDesktopAccess`: the service's user for `token`, or the
    /// code Node throws.
    pub fn verify_access(&self, token: &str, subject: &str) -> Result<Value, &'static str> {
        let target = self.config.access_target()?;
        let response = self
            .service
            .send(&ServiceRequest {
                method: "GET",
                url: target.url.as_str(),
                bearer: token,
                apikey: &target.apikey,
                content_type: None,
                body: &[],
                timeout_ms: SERVICE_TIMEOUT_MS,
                max_response_bytes: MAX_SERVICE_RESPONSE_BYTES,
            })
            .map_err(|_| codes::STATUS_UNAVAILABLE)?;
        if !(200..300).contains(&response.status) {
            return Err(if matches!(response.status, 401 | 403) { codes::SESSION_REVOKED } else { codes::STATUS_UNAVAILABLE });
        }
        // `response.json()`: UTF-8 decoded with replacement, a leading BOM dropped.
        let text = String::from_utf8_lossy(&response.body);
        let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
        let user: Value = serde_json::from_str(text).map_err(|_| codes::STATUS_UNAVAILABLE)?;
        user_checks(&user, subject)?;
        Ok(user)
    }

    /// `revokeSupabaseDesktopAuthSession`: `revoked` or `already_ended`, else
    /// `account_service_unconfigured` / `account_service_unavailable`.
    pub fn revoke_at_provider(&self, access_token: &str) -> Result<Revocation, &'static str> {
        let target = self.config.logout_target();
        let target = match target {
            Ok(target) if !access_token.is_empty() => target,
            _ => return Err(codes::SERVICE_UNCONFIGURED),
        };
        let response = self
            .service
            .send(&ServiceRequest {
                method: "POST",
                url: target.url.as_str(),
                bearer: access_token,
                apikey: &target.apikey,
                content_type: None,
                body: &[],
                timeout_ms: SERVICE_TIMEOUT_MS,
                max_response_bytes: 0,
            })
            .map_err(|_| codes::SERVICE_UNAVAILABLE)?;
        match response.status {
            200..=299 => Ok("revoked"),
            401 | 403 | 404 => Ok("already_ended"),
            _ => Err(codes::SERVICE_UNAVAILABLE),
        }
    }

    /// `admitSupabaseDesktopAccess`: a revoked session is also ended at the
    /// provider with the fresh token in hand, best effort.
    fn admit_access(&self, token: &str, subject: &str) -> Result<Value, &'static str> {
        self.verify_access(token, subject).inspect_err(|reason| {
            if *reason == codes::SESSION_REVOKED {
                let _ = self.revoke_at_provider(token);
            }
        })
    }

    /// The redeemed entry becomes an admitted session under a fresh reference.
    fn admit_entry(&self, entry: Entry, subject: &str) -> Result<Admitted, &'static str> {
        let user = self.admit_access(&entry.token, subject)?;
        let reference = uuid::Uuid::new_v4().to_string();
        let now = self.now();
        let admitted = Entry {
            subject: Some(subject.to_owned()),
            user: Some(user.clone()),
            verified_until: Some(now + RECHECK_WINDOW_MS),
            last_verified_at: Some(now),
            checking: None,
            ..entry
        };
        let mut state = self.lock();
        state.set(reference.clone(), admitted);
        state.owner = Some(subject.to_owned());
        drop(state);
        Ok(Admitted { user, reference })
    }

    /// `admitSupabaseDesktopIdentity`: the entry the broker parked for this ID
    /// token, redeemed once.
    pub fn admit_identity(&self, id_token: &str, subject: &str) -> Result<Admitted, &'static str> {
        self.admit_identity_key(&id_token_key(id_token), subject)
    }

    /// [`Self::admit_identity`] by the key (`sha256(idToken)`, hex) Node derives
    /// from the ID token it verified, so the ID token never crosses to the shell.
    pub fn admit_identity_key(&self, key: &str, subject: &str) -> Result<Admitted, &'static str> {
        let now = self.now();
        let entry = {
            let mut state = self.lock();
            state.prune(now);
            state.entries.remove(key)
        };
        self.admit_entry(entry.ok_or(codes::ACCESS_TOKEN_MISSING)?, subject)
    }

    /// `admitSupabaseDesktopRefresh`: the entry parked under a `refresh:`
    /// reference, redeemed once.
    pub fn admit_refresh(&self, refresh_reference: &str, subject: &str) -> Result<Admitted, &'static str> {
        let now = self.now();
        let entry = {
            let mut state = self.lock();
            state.prune(now);
            if refresh_reference.starts_with("refresh:") { state.entries.remove(refresh_reference) } else { None }
        };
        self.admit_entry(entry.ok_or(codes::ACCESS_TOKEN_MISSING)?, subject)
    }

    /// `verifySupabaseDesktopSession` for a cookie's `sourceVersion` and
    /// `userId`: the confirmed user, or the code Node throws.
    pub fn verify(self: &Arc<Self>, reference: Option<&str>, subject: &str) -> Result<Value, &'static str> {
        self.verify_with(reference, subject, true)
    }

    /// [`Self::verify`] for a caller that must not block (the ingress): where
    /// Node would wait for a recheck (an entry with no confirmation), the
    /// recheck starts in the background and this answers
    /// [`UNCONFIRMED`], so the caller relays and Node's own wait joins it.
    pub fn verify_without_waiting(self: &Arc<Self>, reference: Option<&str>, subject: &str) -> Result<Value, &'static str> {
        self.verify_with(reference, subject, false)
    }

    fn verify_with(self: &Arc<Self>, reference: Option<&str>, subject: &str, wait: bool) -> Result<Value, &'static str> {
        let now = self.now();
        let key = reference.unwrap_or("").to_owned();
        let mut state = self.lock();
        state.prune(now);
        let entry = state
            .entries
            .get_mut(&key)
            .filter(|entry| entry.subject.as_deref() == Some(subject))
            .ok_or(codes::SESSION_EXPIRED)?;
        if let Some(user) = entry.user.as_ref().filter(|_| entry.verified_until.unwrap_or(0.0) > now) {
            return Ok(user.clone());
        }
        let started = match &entry.checking {
            Some(flight) => (flight.clone(), false),
            None => {
                let flight = Arc::new(Flight::default());
                entry.checking = Some(flight.clone());
                (flight, true)
            }
        };
        let (flight, owner) = started;
        let job = owner.then(|| Recheck {
            custody: self.clone(),
            key,
            subject: subject.to_owned(),
            token: entry.token.clone(),
            generation: entry.generation,
            flight: flight.clone(),
            settled: false,
        });
        let stale = entry.user.clone().filter(|_| entry.last_verified_at.is_some());
        drop(state);
        match stale {
            // Stale while revalidate: answer from the confirmation, recheck behind it.
            Some(user) => {
                if let Some(job) = job {
                    (self.spawner)(Box::new(move || job.run()));
                }
                Ok(user)
            }
            None if !wait => {
                if let Some(job) = job {
                    (self.spawner)(Box::new(move || job.run()));
                }
                Err(UNCONFIRMED)
            }
            None => {
                if let Some(job) = job {
                    job.run();
                }
                flight.wait()
            }
        }
    }

    /// A recheck's answer, applied to the entry it was started for.
    fn settle_recheck(&self, key: &str, generation: u64, outcome: Result<Value, &'static str>, flight: &Flight) {
        let now = self.now();
        let mut state = self.lock();
        let mut definitive = false;
        if let Some(entry) = state.entries.get_mut(key).filter(|entry| entry.generation == generation) {
            entry.checking = None;
            match &outcome {
                Ok(user) => {
                    entry.user = Some(user.clone());
                    entry.verified_until = Some(now + RECHECK_WINDOW_MS);
                    entry.last_verified_at = Some(now);
                    entry.strikes = 0;
                }
                Err(reason) => {
                    // An answer about the identity ends the session at once; one
                    // about the token only when a second recheck repeats it, unless
                    // nothing was ever confirmed under this entry.
                    definitive = identity_failure(reason)
                        || (*reason == codes::SESSION_REVOKED
                            && (entry.user.is_none() || {
                                entry.strikes += 1;
                                entry.strikes >= TOKEN_FAILURE_STRIKES
                            }));
                    // Otherwise a failed recheck backs off for a window.
                    if !definitive && entry.user.is_some() {
                        entry.verified_until = Some(now + RECHECK_WINDOW_MS);
                    }
                }
            }
        }
        if definitive {
            state.entries.remove(key);
        }
        drop(state);
        flight.finish(outcome);
    }

    /// The token-free view Node reads where it held the entry itself (account
    /// operations, feedback, the web remote): after `prune()`, the entry for
    /// `reference` under `subject`, its confirmed user, the access token's
    /// expiry and the entry's identity for [`Self::authorized_fetch`].
    pub fn entry(&self, reference: &str, subject: &str) -> Option<HeldEntry> {
        let now = self.now();
        let mut state = self.lock();
        state.prune(now);
        state.entries.get(reference).filter(|entry| entry.subject.as_deref() == Some(subject)).map(|entry| HeldEntry {
            user: entry.user.clone(),
            expires: entry.expires,
            generation: entry.generation,
        })
    }

    /// One call Node makes with the entry's access token, made here so the
    /// token never leaves: only to the account function of a configured
    /// account service (the identity check's, account v2's or feedback's), with
    /// the publishable key configured for it, while the entry `generation`
    /// names is held for `subject`. `current` tells whether that same entry is
    /// still held, unexpired, once the answer was read (Node's
    /// `store().get(reference) !== entry || entry.expires <= Date.now()`).
    pub fn authorized_fetch(&self, reference: &str, subject: &str, generation: u64, call: &AccountCall<'_>) -> Result<AccountReply, &'static str> {
        if !matches!(call.method, "GET" | "POST") || call.body.len() > MAX_RELAYED_REQUEST_BYTES {
            return Err(codes::RELAY_REFUSED);
        }
        let allowed = self.config.account_function_urls();
        if !allowed.iter().any(|(url, keys)| url.as_str() == call.url && keys.iter().any(|key| key == call.apikey)) {
            return Err(codes::RELAY_REFUSED);
        }
        let held = |state: &State, now: f64| {
            state.entries.get(reference).is_some_and(|entry| {
                entry.generation == generation && entry.subject.as_deref() == Some(subject) && entry.expires > now
            })
        };
        let token = {
            let state = self.lock();
            if !held(&state, self.now()) {
                return Err(codes::RELAY_SESSION_GONE);
            }
            state.entries.get(reference).map(|entry| entry.token.clone()).unwrap_or_default()
        };
        let response = self
            .service
            .send(&ServiceRequest {
                method: call.method,
                url: call.url,
                bearer: &token,
                apikey: call.apikey,
                content_type: call.content_type,
                body: call.body,
                timeout_ms: SERVICE_TIMEOUT_MS,
                max_response_bytes: MAX_SERVICE_RESPONSE_BYTES,
            })
            .map_err(|_| codes::SERVICE_UNAVAILABLE)?;
        let current = held(&self.lock(), self.now());
        Ok(AccountReply { response, current })
    }

    /// `forgetSupabaseDesktopSession` (the credential half; the web remote is
    /// told by whoever holds it).
    pub fn forget(&self, reference: &str) {
        if !reference.is_empty() {
            self.lock().entries.remove(reference);
        }
    }

    /// `forgetSupabaseDesktopSession`: the entry withdrawn and the web-remote
    /// `logout` event (the owner, when it is this subject, cleared).
    pub fn sign_out(&self, reference: &str, subject: &str) {
        let mut state = self.lock();
        if !reference.is_empty() {
            state.entries.remove(reference);
        }
        if state.owner.as_deref() == Some(subject) {
            state.owner = None;
        }
    }

    /// The web-remote owner the last admission or sign-out left.
    pub fn web_remote_owner(&self) -> Option<String> {
        self.lock().owner.clone()
    }

    /// `endRevokedSupabaseDesktopSessionAtProvider`: `revoked`,
    /// `already_ended`, `not_this_session` or `unavailable`.
    pub fn end_revoked(&self, reference: Option<&str>, subject: &str, revoked_session_id: &str) -> &'static str {
        let key = reference.unwrap_or("");
        let token = {
            let mut state = self.lock();
            let this_session = state.entries.get(key).is_some_and(|entry| {
                entry.subject.as_deref() == Some(subject)
                    && entry
                        .user
                        .as_ref()
                        .and_then(|user| user.get("session_id"))
                        .and_then(Value::as_str)
                        .filter(|id| !id.is_empty())
                        .is_some_and(|id| id.to_lowercase() == revoked_session_id.to_lowercase())
            });
            if !this_session {
                return "not_this_session";
            }
            state.entries.remove(key).map(|entry| entry.token).unwrap_or_default()
        };
        self.revoke_at_provider(&token).unwrap_or("unavailable")
    }

    /// The local half of `isSupabaseDesktopSessionPresent`: an entry for the
    /// reference under the subject whose access token still runs.
    pub fn present(&self, reference: &str, subject: &str) -> bool {
        let now = self.now();
        self.lock()
            .entries
            .get(reference)
            .is_some_and(|entry| entry.subject.as_deref() == Some(subject) && entry.expires > now)
    }

    /// `publishedSupabaseDesktopSessions`: every confirmed entry whose
    /// confirmation and access token both still run, token-free.
    pub fn published(&self, except: Option<&str>) -> Map<String, Value> {
        let now = self.now();
        let state = self.lock();
        let mut held: Vec<(&String, &Entry)> = state.entries.iter().collect();
        held.sort_by_key(|(_, entry)| entry.seq);
        let mut sessions = Map::new();
        for (reference, entry) in held {
            let (Some(subject), Some(_), Some(_)) = (&entry.subject, &entry.user, entry.last_verified_at) else {
                continue;
            };
            if Some(reference.as_str()) == except {
                continue;
            }
            let verified_until = entry.verified_until.unwrap_or(0.0);
            if verified_until > now && entry.expires > now {
                sessions.insert(reference.clone(), json!({"subject": subject, "verifiedUntil": verified_until, "expires": entry.expires}));
            }
        }
        sessions
    }

    /// Test-only: the entry at `key` loses its confirmed user, a state no
    /// admission leaves, so the waiting arm of `verify` can be replayed.
    #[cfg(test)]
    pub fn drop_confirmation(&self, key: &str) {
        if let Some(entry) = self.lock().entries.get_mut(key) {
            entry.user = None;
        }
    }

    /// Every entry in insertion order, without its token.
    pub fn snapshot(&self) -> Vec<EntryView> {
        let state = self.lock();
        let mut held: Vec<(&String, &Entry)> = state.entries.iter().collect();
        held.sort_by_key(|(_, entry)| entry.seq);
        held.into_iter()
            .map(|(key, entry)| EntryView {
                key: key.clone(),
                subject: entry.subject.clone(),
                user: entry.user.clone(),
                verified_until: entry.verified_until,
                last_verified_at: entry.last_verified_at,
                strikes: entry.strikes,
                expires: entry.expires,
            })
            .collect()
    }
}

/// The identity bar `verifySupabaseDesktopAccess` sets on the service's answer.
fn user_checks(user: &Value, subject: &str) -> Result<(), &'static str> {
    // `(user.sub || user.id)` on `null` throws a TypeError: an unavailability.
    if user.is_null() {
        return Err(codes::STATUS_UNAVAILABLE);
    }
    // Any other non-object has neither field of its own: a mismatch.
    let Some(object) = user.as_object() else {
        return Err(codes::SUBJECT_MISMATCH);
    };
    let claimed = if truthy(object.get("sub")) { object.get("sub") } else { object.get("id") };
    let session = object.get("session_id").and_then(Value::as_str).filter(|id| !id.is_empty());
    if claimed.and_then(Value::as_str) != Some(subject) || session.is_none() {
        return Err(codes::SUBJECT_MISMATCH);
    }
    let email = object.get("email").and_then(Value::as_str).map(js_trim).filter(|email| !email.is_empty());
    if email.is_none() || object.get("email_verified") != Some(&Value::Bool(true)) {
        return Err(codes::EMAIL_VERIFICATION_REQUIRED);
    }
    Ok(())
}

/// The broker's custody (`AccountTokenCustody`) over this store: exchange,
/// refresh and provider revocation answer from the shell.
pub struct BrokerCustody(pub Arc<SupabaseCustody>);

impl AccountTokenCustody for BrokerCustody {
    fn remember_tokens(&self, tokens: &OidcTokens) -> Result<(), OidcFailure> {
        self.0.remember_tokens(tokens.id_token.as_deref(), tokens.access_token.as_deref(), &tokens.expires_in_seconds);
        Ok(())
    }
    fn remember_refresh(&self, tokens: &OidcTokens) -> Result<Option<String>, OidcFailure> {
        Ok(self.0.remember_refresh(tokens.access_token.as_deref(), &tokens.expires_in_seconds))
    }
    fn revoke_access_token(&self, access_token: &str) -> Result<String, OidcFailure> {
        match self.0.revoke_at_provider(access_token) {
            Ok(outcome) => Ok(outcome.to_owned()),
            Err(codes::SERVICE_UNCONFIGURED) => Err(OidcFailure::new(503, codes::SERVICE_UNCONFIGURED)),
            Err(_) => Err(OidcFailure::new(503, "revocation_unavailable")),
        }
    }
}
