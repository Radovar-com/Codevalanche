//! Port of `createWebRemoteAuthority` (webRemoteAuthority.mjs): the deny-by-
//! default boundary that holds the owner's choice, the one open invitation,
//! the browsers waiting for approval and the approved ones.
//!
//! Rules kept from Node: invitations live 120 s; a request reaches the PC with
//! a 6-digit matching code and may be approved only after the browser user
//! confirmed it with the owner's account; an approval ends after 15 min idle,
//! 8 h in total, on off, on an owner/build change, on a clock going back and
//! on restart (nothing here is written to disk). Every request re-checks the
//! account online and the session binding before anything reaches the PC.
use super::codec::{fail, js_len, random_bytes, random_uuid, BoxFuture, Clock, Fail, Result, Signal};
use super::route::{self, PhonePolicy, WebRoute};
use serde::Serialize;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

pub const IDLE_MS: i64 = 15 * 60_000;
pub const LIFETIME_MS: i64 = 8 * 60 * 60_000;
pub const PAIRING_MS: i64 = 120_000;
const MAX_BROWSERS: usize = 16;
const MAX_PENDING: usize = 3;
const MAX_AUTH_CALLS: usize = 4;
const MAX_IN_FLIGHT: usize = 2;
const AUTH_TIMEOUT: Duration = Duration::from_secs(5);

/// The compiled feature gate and the signed-in owner, read at every use.
/// Either may fail; a failure reads as "off" / "no owner".
pub trait OwnerGate: Send + Sync {
    fn build_gate(&self) -> bool;
    fn owner(&self) -> Option<String>;
}

/// What the account service answered about a browser's token.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountIdentity {
    pub user_id: String,
    pub session_id: String,
    pub expires_at: i64,
    /// `None` where the answer lacked the field (refused).
    pub mfa_required: Option<bool>,
    pub aal: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AccountError {
    /// The account service could not be reached (429, 5xx, network).
    Unavailable,
    /// Anything else: the token does not prove the owner.
    Required,
}

/// `verifyAccount`: validates the token online, including session revocation
/// and MFA, on every call (no cache). Implemented over the account service by
/// [`super::account::AccountVerifierHttp`]. `Ok(None)` is an empty answer.
pub trait AccountVerifier: Send + Sync {
    fn verify<'a>(&'a self, token: &'a str, signal: Signal) -> BoxFuture<'a, std::result::Result<Option<AccountIdentity>, AccountError>>;
}

/// `onInvalidate` / `onRevoke`. Called after the authority's lock is released.
pub trait AuthorityHooks: Send + Sync {
    fn invalidated(&self);
    fn revoked(&self, request_id: &str);
}

struct NoHooks;
impl AuthorityHooks for NoHooks {
    fn invalidated(&self) {}
    fn revoked(&self, _: &str) {}
}

/// A fixed window that never slides on refusal.
#[derive(Clone, Copy)]
struct Window {
    limit: u32,
    start: i64,
    used: u32,
}

impl Window {
    fn new(limit: u32) -> Self {
        Self { limit, start: -1, used: 0 }
    }
    fn hit(&mut self, time: i64) -> Result<()> {
        if self.start < 0 || time - self.start >= 60_000 {
            self.start = time;
            self.used = 0;
        }
        self.used += 1;
        if self.used > self.limit {
            return fail("rate_limited");
        }
        Ok(())
    }
}

/// Constant-time comparison of two strings (`timingSafeEqual`).
pub fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn safe_id(value: &str) -> bool {
    super::codec::is_id(value)
}

fn label(value: &str) -> bool {
    let length = js_len(value);
    length > 0
        && length <= 80
        && !value.chars().any(|c| c.is_control() || ('\u{202a}'..='\u{202e}').contains(&c) || ('\u{2066}'..='\u{2069}').contains(&c))
}

struct Session {
    serial: u64,
    request_id: String,
    code: String,
    key_fingerprint: String,
    browser_key_fingerprint: String,
    browser: String,
    os: String,
    account_session: Option<String>,
    approved: bool,
    expires_at: i64,
    approved_at: i64,
    active_at: i64,
    last_used_at: Option<i64>,
    in_flight: Vec<Signal>,
    background: Vec<Signal>,
    rate: Window,
}

impl Session {
    fn abort_all(&self) {
        for signal in self.in_flight.iter().chain(&self.background) {
            signal.abort();
        }
    }
    fn expired(&self, time: i64) -> bool {
        time >= self.approved_at + LIFETIME_MS || time >= self.active_at + IDLE_MS
    }
}

struct Invitation {
    nonce: String,
    expires_at: i64,
}

enum Effect {
    Invalidated,
    Revoked(String),
}

struct Inner {
    enabled: bool,
    owner_id: Option<String>,
    generation: u64,
    last_time: i64,
    invitation: Option<Invitation>,
    auth_calls: usize,
    sessions: Vec<Session>,
    auth_controllers: Vec<Signal>,
    pairing_limit: Window,
    sign_in_limit: Window,
    serial: u64,
}

/// What `openPairing` returns to the protocol (never to a screen).
#[derive(Clone, Debug)]
pub struct OpenInvitation {
    pub nonce: String,
    pub expires_at: i64,
    pub owner: String,
}

/// `requestPairing`'s input, computed by the protocol.
#[derive(Clone, Debug)]
pub struct PairingRequest {
    pub invitation: String,
    pub key_fingerprint: String,
    pub browser_key_fingerprint: String,
    pub browser: String,
    pub os: String,
    pub code: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pending {
    pub request_id: String,
    pub code: String,
    pub expires_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingStatus {
    pub state: &'static str,
    pub request_id: String,
    pub code: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRow {
    pub request_id: String,
    pub browser: String,
    pub os: String,
    pub code: String,
    pub expires_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserRow {
    pub request_id: String,
    pub browser: String,
    pub os: String,
    pub last_used_at: Option<i64>,
}

/// The public snapshot: no credentials, fingerprints or account ids.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Snapshot {
    pub enabled: bool,
    pub pending: Vec<PendingRow>,
    pub matching: Vec<PendingRow>,
    pub browsers: Vec<BrowserRow>,
}

/// `execute`'s input.
pub struct ExecuteInput {
    pub session_id: String,
    pub token: String,
    pub method: String,
    pub path: String,
    pub body: Option<serde_json::Value>,
    pub signal: Option<Signal>,
}

/// What the dispatcher receives: the rebuilt route and the browser's scope.
pub struct DispatchInput {
    pub route: WebRoute,
    pub session_id: String,
    pub key_fingerprint: String,
    pub signal: Signal,
}

/// What the PC answered. `completion` is detached work that must stay bound
/// to the browser's grant after the reply (Node's `output.completion`).
pub struct Dispatched {
    pub status: u16,
    pub text: String,
    pub completion: Option<BoxFuture<'static, ()>>,
}

impl std::fmt::Debug for Dispatched {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Dispatched").field("status", &self.status).field("detached", &self.completion.is_some()).finish_non_exhaustive()
    }
}

pub struct Authority {
    inner: Mutex<Inner>,
    gate: Arc<dyn OwnerGate>,
    verifier: Option<Arc<dyn AccountVerifier>>,
    policy: Arc<dyn PhonePolicy>,
    clock: Arc<dyn Clock>,
    hooks: Mutex<Arc<dyn AuthorityHooks>>,
}

type Fx = Vec<Effect>;

impl Authority {
    pub fn new(
        gate: Arc<dyn OwnerGate>,
        verifier: Option<Arc<dyn AccountVerifier>>,
        policy: Arc<dyn PhonePolicy>,
        clock: Arc<dyn Clock>,
    ) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(Inner {
                enabled: false,
                owner_id: None,
                generation: 0,
                last_time: 0,
                invitation: None,
                auth_calls: 0,
                sessions: Vec::new(),
                auth_controllers: Vec::new(),
                pairing_limit: Window::new(5),
                // Sign-ins only; approved browsers have their own window.
                sign_in_limit: Window::new(60),
                serial: 0,
            }),
            gate,
            verifier,
            policy,
            clock,
            hooks: Mutex::new(Arc::new(NoHooks)),
        })
    }

    pub fn set_hooks(&self, hooks: Arc<dyn AuthorityHooks>) {
        if let Ok(mut slot) = self.hooks.lock() {
            *slot = hooks;
        }
    }

    pub fn policy(&self) -> &Arc<dyn PhonePolicy> {
        &self.policy
    }

    pub fn clock(&self) -> &Arc<dyn Clock> {
        &self.clock
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Runs `f` under the lock, then tells the hooks what happened.
    fn with<R>(&self, f: impl FnOnce(&mut Inner, &mut Fx) -> R) -> R {
        let mut fx = Vec::new();
        let result = {
            let mut inner = self.lock();
            f(&mut inner, &mut fx)
        };
        if !fx.is_empty() {
            let hooks = self.hooks.lock().map(|h| Arc::clone(&h)).unwrap_or_else(|_| Arc::new(NoHooks));
            for effect in fx {
                match effect {
                    Effect::Invalidated => hooks.invalidated(),
                    Effect::Revoked(id) => hooks.revoked(&id),
                }
            }
        }
        result
    }

    fn invalidate(inner: &mut Inner, fx: &mut Fx) {
        inner.generation += 1;
        inner.invitation = None;
        for controller in &inner.auth_controllers {
            controller.abort();
        }
        for session in &inner.sessions {
            session.abort_all();
        }
        inner.sessions.clear();
        fx.push(Effect::Invalidated);
    }

    fn clock_locked(&self, inner: &mut Inner, fx: &mut Fx) -> Result<i64> {
        let time = self.clock.now_ms();
        if time < inner.last_time || !(0..=9_007_199_254_740_991).contains(&time) {
            inner.enabled = false;
            Self::invalidate(inner, fx);
            return fail("clock_invalid");
        }
        inner.last_time = time;
        Ok(time)
    }

    fn live(&self, inner: &mut Inner, fx: &mut Fx) -> Result<i64> {
        let time = self.clock_locked(inner, fx)?;
        let gate = self.gate.build_gate();
        let owner = self.gate.owner();
        if !inner.enabled || !gate {
            if inner.enabled {
                inner.enabled = false;
                Self::invalidate(inner, fx);
            }
            return fail("off");
        }
        if !owner.as_deref().is_some_and(safe_id) || owner != inner.owner_id {
            inner.enabled = false;
            Self::invalidate(inner, fx);
            return fail("owner_changed");
        }
        Ok(time)
    }

    fn revoke_locked(inner: &mut Inner, id: &str, fx: &mut Fx) {
        if let Some(index) = inner.sessions.iter().position(|s| s.request_id == id) {
            let session = inner.sessions.remove(index);
            session.abort_all();
        }
        fx.push(Effect::Revoked(id.to_owned()));
    }

    fn position(inner: &Inner, id: &str) -> Option<usize> {
        inner.sessions.iter().position(|s| s.request_id == id)
    }

    /// `sessionFor`: an approved, unexpired browser.
    fn session_for(&self, inner: &mut Inner, id: &str, fx: &mut Fx) -> Result<usize> {
        let time = self.live(inner, fx)?;
        let Some(index) = Self::position(inner, id).filter(|&i| inner.sessions[i].approved) else { return fail("not_approved") };
        if inner.sessions[index].expired(time) {
            Self::revoke_locked(inner, id, fx);
            return fail("session_expired");
        }
        Ok(index)
    }

    /// `account`: one online account check, bounded in time and in number.
    async fn account(&self, token: &str, request_signal: Option<&Signal>) -> Result<AccountIdentity> {
        let (generation, controller, signal) = self.with(|inner, fx| -> Result<_> {
            self.live(inner, fx)?;
            if js_len(token) < 1 || js_len(token) > 12_000 || self.verifier.is_none() {
                return fail("account_required");
            }
            if inner.auth_calls >= MAX_AUTH_CALLS {
                return fail("capacity");
            }
            inner.auth_calls += 1;
            let controller = Signal::new();
            let signal = match request_signal {
                Some(parent) => Signal::any(&[&controller, parent]),
                None => Signal::any(&[&controller]),
            };
            inner.auth_controllers.push(controller.clone());
            Ok((inner.generation, controller, signal))
        })?;
        let verifier = self.verifier.as_ref().map(Arc::clone);
        let outcome = match verifier {
            None => Err(AccountError::Required),
            Some(verifier) => {
                tokio::select! {
                    answer = tokio::time::timeout(AUTH_TIMEOUT, verifier.verify(token, signal.clone())) => match answer {
                        Ok(answer) => answer,
                        Err(_) => { controller.abort(); Err(AccountError::Required) }
                    },
                    () = signal.cancelled() => Err(AccountError::Required),
                }
            }
        };
        self.with(|inner, _| {
            inner.auth_calls = inner.auth_calls.saturating_sub(1);
            inner.auth_controllers.retain(|c| !c.same(&controller));
        });
        let identity = match outcome {
            Ok(identity) => identity,
            Err(AccountError::Unavailable) => return fail("account_unavailable"),
            Err(AccountError::Required) => return fail("account_required"),
        };
        self.with(|inner, fx| {
            let fresh = self.live(inner, fx)?;
            if generation != inner.generation || signal.is_aborted() {
                return fail("account_required");
            }
            let Some(identity) = identity else { return fail("account_required") };
            let valid = Some(&identity.user_id) == inner.owner_id.as_ref()
                && safe_id(&identity.session_id)
                && identity.expires_at > fresh
                && identity.expires_at <= 9_007_199_254_740_991
                && matches!(identity.aal.as_str(), "aal1" | "aal2")
                && identity.mfa_required.is_some_and(|mfa| !mfa || identity.aal == "aal2");
            if !valid {
                return fail("account_required");
            }
            Ok(identity)
        })
    }

    pub fn revoke(&self, id: &str) {
        self.with(|inner, fx| Self::revoke_locked(inner, id, fx));
    }

    pub fn deny(&self, id: &str) {
        self.revoke(id);
    }

    /// Signs every browser out and closes the open code; Web remote stays on.
    pub fn revoke_all(&self) {
        self.with(|inner, fx| {
            inner.invitation = None;
            let ids: Vec<String> = inner.sessions.iter().map(|s| s.request_id.clone()).collect();
            for id in ids {
                Self::revoke_locked(inner, &id, fx);
            }
        });
    }

    pub fn set_enabled(&self, value: bool) -> Result<()> {
        self.with(|inner, fx| {
            Self::invalidate(inner, fx);
            inner.enabled = false;
            inner.owner_id = None;
            if !value {
                return Ok(());
            }
            if !self.gate.build_gate() {
                return fail("build_disabled");
            }
            let Some(owner) = self.gate.owner().filter(|o| safe_id(o)) else { return fail("account_required") };
            self.clock_locked(inner, fx)?;
            inner.enabled = true;
            inner.owner_id = Some(owner);
            Ok(())
        })
    }

    /// One open code at a time; a new one withdraws unapproved requests.
    pub fn open_pairing(&self) -> Result<OpenInvitation> {
        self.with(|inner, fx| {
            let time = self.live(inner, fx)?;
            let pending: Vec<String> = inner.sessions.iter().filter(|s| !s.approved).map(|s| s.request_id.clone()).collect();
            for id in pending {
                Self::revoke_locked(inner, &id, fx);
            }
            let nonce = super::codec::hex(&random_bytes::<32>());
            inner.invitation = Some(Invitation { nonce: nonce.clone(), expires_at: time + PAIRING_MS });
            Ok(OpenInvitation { nonce, expires_at: time + PAIRING_MS, owner: inner.owner_id.clone().unwrap_or_default() })
        })
    }

    /// The browser revealed its nonce; both sides know the matching code.
    pub fn request_pairing(&self, input: &PairingRequest) -> Result<Pending> {
        self.with(|inner, fx| {
            let time = self.live(inner, fx)?;
            inner.pairing_limit.hit(time)?;
            let valid_invitation =
                inner.invitation.as_ref().is_some_and(|i| time < i.expires_at && same(&i.nonce, &input.invitation));
            if !valid_invitation {
                return fail("invitation_invalid");
            }
            let hex64 = super::codec::is_hex64;
            if !hex64(&input.key_fingerprint)
                || !hex64(&input.browser_key_fingerprint)
                || !(input.code.len() == 6 && input.code.bytes().all(|b| b.is_ascii_digit()))
                || !label(&input.browser)
                || !label(&input.os)
            {
                return fail("pairing_invalid");
            }
            if inner.sessions.len() >= MAX_BROWSERS || inner.sessions.iter().filter(|s| !s.approved).count() >= MAX_PENDING {
                return fail("capacity");
            }
            inner.invitation = None;
            inner.serial += 1;
            let request_id = random_uuid();
            inner.sessions.push(Session {
                serial: inner.serial,
                request_id: request_id.clone(),
                code: input.code.clone(),
                key_fingerprint: input.key_fingerprint.clone(),
                browser_key_fingerprint: input.browser_key_fingerprint.clone(),
                browser: input.browser.clone(),
                os: input.os.clone(),
                account_session: None,
                approved: false,
                expires_at: time + PAIRING_MS,
                approved_at: 0,
                active_at: 0,
                last_used_at: None,
                in_flight: Vec::new(),
                background: Vec::new(),
                rate: Window::new(60),
            });
            Ok(Pending { request_id, code: input.code.clone(), expires_at: time + PAIRING_MS })
        })
    }

    /// The browser user saw the same code on both screens; only now does the
    /// account token leave the browser.
    pub async fn confirm_pairing(&self, id: &str, token: &str, account_session_id: &str, signal: Option<&Signal>) -> Result<PairingStatus> {
        let serial = self.with(|inner, fx| -> Result<u64> {
            let Some(index) = Self::position(inner, id) else { return fail("not_pending") };
            if inner.sessions[index].approved || inner.sessions[index].account_session.is_some() {
                return fail("not_pending");
            }
            let serial = inner.sessions[index].serial;
            let time = self.live(inner, fx)?;
            let Some(index) = Self::position(inner, id).filter(|&i| inner.sessions[i].serial == serial) else { return fail("not_pending") };
            if time >= inner.sessions[index].expires_at {
                Self::revoke_locked(inner, id, fx);
                return fail("pairing_expired");
            }
            inner.sign_in_limit.hit(time)?;
            Ok(serial)
        })?;
        let identity = self.account(token, signal).await?;
        self.with(|inner, _| {
            let Some(session) = inner.sessions.iter_mut().find(|s| s.serial == serial && s.request_id == id) else { return fail("not_pending") };
            if session.account_session.is_some() {
                return fail("not_pending");
            }
            if identity.session_id != account_session_id {
                return fail("account_changed");
            }
            session.account_session = Some(identity.session_id.clone());
            Ok(PairingStatus { state: if session.approved { "approved" } else { "pending" }, request_id: id.into(), code: session.code.clone() })
        })
    }

    pub fn approve(&self, id: &str, code: &str) -> Result<()> {
        self.with(|inner, fx| {
            let time = self.live(inner, fx)?;
            let Some(index) = Self::position(inner, id) else { return fail("not_pending") };
            let session = &inner.sessions[index];
            if session.approved || session.account_session.is_none() {
                return fail("not_pending");
            }
            if time >= session.expires_at {
                Self::revoke_locked(inner, id, fx);
                return fail("pairing_expired");
            }
            if !same(code, &session.code) {
                return fail("code_mismatch");
            }
            let browser_key = session.browser_key_fingerprint.clone();
            let replaced: Vec<String> = inner
                .sessions
                .iter()
                .filter(|old| old.request_id != id && old.approved && same(&old.browser_key_fingerprint, &browser_key))
                .map(|old| old.request_id.clone())
                .collect();
            for old in replaced {
                Self::revoke_locked(inner, &old, fx);
            }
            if let Some(session) = inner.sessions.iter_mut().find(|s| s.request_id == id) {
                session.approved = true;
                session.approved_at = time;
                session.active_at = time;
            }
            Ok(())
        })
    }

    /// The browser shows a person is there: refreshes the idle window.
    pub fn activity(&self, id: &str) -> Result<()> {
        self.with(|inner, fx| {
            let index = self.session_for(inner, id, fx)?;
            let time = self.clock_locked(inner, fx)?;
            if let Some(session) = inner.sessions.get_mut(index) {
                session.active_at = time;
            }
            Ok(())
        })
    }

    pub async fn pairing_status(&self, id: &str, token: &str, signal: Option<&Signal>) -> Result<PairingStatus> {
        let serial = self.with(|inner, fx| -> Result<u64> {
            let Some(index) = Self::position(inner, id).filter(|&i| inner.sessions[i].account_session.is_some()) else {
                return fail("not_approved");
            };
            let time = self.clock_locked(inner, fx)?;
            let session = inner.sessions.get_mut(index).ok_or_else(|| Fail::web("not_approved"))?;
            session.rate.hit(time)?;
            Ok(session.serial)
        })?;
        let identity = self.account(token, signal).await?;
        self.with(|inner, fx| {
            let Some(index) = Self::position(inner, id).filter(|&i| inner.sessions[i].serial == serial) else { return fail("not_approved") };
            if inner.sessions[index].account_session.as_deref() != Some(identity.session_id.as_str()) {
                return fail("account_changed");
            }
            if inner.sessions[index].approved {
                self.session_for(inner, id, fx)?;
            } else if self.clock_locked(inner, fx)? >= inner.sessions[index].expires_at {
                Self::revoke_locked(inner, id, fx);
                return fail("pairing_expired");
            }
            let session = Self::position(inner, id).and_then(|i| inner.sessions.get(i)).ok_or_else(|| Fail::web("not_approved"))?;
            Ok(PairingStatus { state: if session.approved { "approved" } else { "pending" }, request_id: id.into(), code: session.code.clone() })
        })
    }

    fn current(inner: &Inner, id: &str, serial: u64) -> bool {
        inner.sessions.iter().any(|s| s.request_id == id && s.serial == serial)
    }

    /// `execute`: one browser request, from proof to reply.
    pub async fn execute<F, Fut>(self: &Arc<Self>, input: ExecuteInput, dispatch: F) -> Result<Dispatched>
    where
        F: FnOnce(DispatchInput) -> Fut,
        Fut: Future<Output = Result<Dispatched>>,
    {
        let post = input.method == "POST";
        let (serial, controller, signal, key_fingerprint) = self.with(|inner, fx| -> Result<_> {
            let index = self.session_for(inner, &input.session_id, fx)?;
            let time = self.clock_locked(inner, fx)?;
            let session = inner.sessions.get_mut(index).ok_or_else(|| Fail::web("not_approved"))?;
            session.rate.hit(time)?;
            if session.in_flight.len() >= MAX_IN_FLIGHT {
                return fail("capacity");
            }
            if post && session.background.len() >= 8 {
                return fail("capacity");
            }
            let controller = Signal::new();
            let signal = match &input.signal {
                Some(parent) => Signal::any(&[&controller, parent]),
                None => Signal::any(&[&controller]),
            };
            session.in_flight.push(controller.clone());
            if post {
                session.background.push(controller.clone());
            }
            Ok((session.serial, controller, signal, session.key_fingerprint.clone()))
        })?;
        let id = input.session_id.clone();
        let mut retained = false;
        let outcome: Result<Dispatched> = async {
            let web_route = route::resolve(self.policy.as_ref(), &input.method, &input.path, input.body.as_ref())?;
            let identity = self.account(&input.token, Some(&signal)).await?;
            self.with(|inner, fx| -> Result<()> {
                let index = self.session_for(inner, &id, fx)?;
                if inner.sessions[index].serial != serial {
                    return fail("not_approved");
                }
                if signal.is_aborted() {
                    return fail("request_cancelled");
                }
                if inner.sessions[index].account_session.as_deref() != Some(identity.session_id.as_str()) {
                    Self::revoke_locked(inner, &id, fx);
                    return fail("account_changed");
                }
                Ok(())
            })?;
            let mut output = dispatch(DispatchInput { route: web_route, session_id: id.clone(), key_fingerprint, signal: signal.clone() }).await?;
            self.with(|inner, fx| -> Result<()> {
                let index = self.session_for(inner, &id, fx)?;
                if inner.sessions[index].serial != serial || signal.is_aborted() {
                    return fail("not_approved");
                }
                let time = self.clock_locked(inner, fx)?;
                if time >= identity.expires_at {
                    Self::revoke_locked(inner, &id, fx);
                    return fail("account_required");
                }
                if let Some(session) = inner.sessions.get_mut(index) {
                    session.last_used_at = Some(time);
                    if post {
                        session.active_at = time;
                    }
                }
                Ok(())
            })?;
            if let Some(completion) = output.completion.take() {
                self.with(|inner, _| {
                    if let Some(session) = inner.sessions.iter_mut().find(|s| s.serial == serial) {
                        if !session.background.iter().any(|c| c.same(&controller)) {
                            session.background.push(controller.clone());
                        }
                    }
                });
                retained = true;
                let authority = Arc::clone(self);
                let held = controller.clone();
                tokio::spawn(async move {
                    completion.await;
                    authority.with(|inner, _| {
                        if let Some(session) = inner.sessions.iter_mut().find(|s| s.serial == serial) {
                            session.background.retain(|c| !c.same(&held));
                        }
                    });
                });
            }
            Ok(output)
        }
        .await;
        self.with(|inner, _| {
            if let Some(session) = inner.sessions.iter_mut().find(|s| s.serial == serial) {
                session.in_flight.retain(|c| !c.same(&controller));
                if !retained {
                    session.background.retain(|c| !c.same(&controller));
                }
            }
        });
        match outcome {
            Err(error) if error.code() == "web_remote_account_required" && !self.with(|inner, _| Self::current(inner, &id, serial)) => {
                fail("not_approved")
            }
            other => other,
        }
    }

    /// Scheduling only. Unlike a snapshot this does not evaluate the owner
    /// gate, expire sessions or call any relay hooks.
    pub(crate) fn session_busy(&self) -> bool {
        self.inner.try_lock().map_or(true, |inner| inner.enabled)
    }

    pub fn snapshot(&self) -> Snapshot {
        self.with(|inner, fx| {
            if inner.enabled {
                let _ = self.live(inner, fx);
            }
            let time = inner.last_time;
            let expired: Vec<String> = inner
                .sessions
                .iter()
                .filter(|row| if row.approved { row.expired(time) } else { time >= row.expires_at })
                .map(|row| row.request_id.clone())
                .collect();
            for id in expired {
                Self::revoke_locked(inner, &id, fx);
            }
            let rows = |confirmed: bool| -> Vec<PendingRow> {
                inner
                    .sessions
                    .iter()
                    .filter(|row| !row.approved && row.account_session.is_some() == confirmed)
                    .map(|row| PendingRow {
                        request_id: row.request_id.clone(),
                        browser: row.browser.clone(),
                        os: row.os.clone(),
                        code: row.code.clone(),
                        expires_at: row.expires_at,
                    })
                    .collect()
            };
            Snapshot {
                enabled: inner.enabled,
                pending: rows(true),
                matching: rows(false),
                browsers: inner
                    .sessions
                    .iter()
                    .filter(|row| row.approved)
                    .map(|row| BrowserRow {
                        request_id: row.request_id.clone(),
                        browser: row.browser.clone(),
                        os: row.os.clone(),
                        last_used_at: row.last_used_at,
                    })
                    .collect(),
            }
        })
    }
}
