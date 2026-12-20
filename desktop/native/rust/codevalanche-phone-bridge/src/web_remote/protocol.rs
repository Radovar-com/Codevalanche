//! Port of `createWebRemoteProtocol` (webRemoteProtocol.mjs): the encrypted
//! relay endpoint of Web remote. It opens no listener and reaches no arbitrary
//! URL. Two lanes:
//! - `handle_pairing` serves the short-lived room the code on the PC's screen
//!   derives (offer, reveal, confirm, poll, cancel);
//! - `handle` serves the web room, and only browsers the PC approved.
//!
//! The transport (part d) has already bound `deviceHeaders.x-codevalanche-device-id`
//! to the frame's authenticated device before calling either.
use super::authority::{Authority, Dispatched, ExecuteInput, PairingRequest, Snapshot};
use super::codec::{exact, fail, is_hex64, is_safe_integer, js_json, record, sha256_hex, std_b64, std_unb64_canonical, Clock, Fail, Result, Signal};
use super::keys::{self, CredentialContext, KeySet, PublicKeys, WebCredentials};
use super::ordered::Ordered;
use super::pairing_code::{self, PairingDevice, PairingLane, PAIRING_DEVICE};
use super::phone_dispatch::WebDispatch;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

const MAX_FAILURES: u32 = 3;
/// Room for the browser's last poll after an approval near the deadline.
const LANE_GRACE_MS: i64 = 30_000;
const UPSTREAM_MAX: usize = 16 * 1024 * 1024;

/// An approved browser's key in the web room.
#[derive(Clone, Debug)]
pub struct WebDescriptor {
    pub room_id: String,
    pub device_id: String,
    pub epoch: u32,
    pub credentials: WebCredentials,
}

/// Where the code on screen leads: the pairing room's relay coordinates.
#[derive(Clone)]
pub struct LaneSpec {
    pub room_id: String,
    pub url: String,
    pub host_token: String,
}

impl std::fmt::Debug for LaneSpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LaneSpec").field("room_id", &self.room_id).field("url", &self.url).finish_non_exhaustive()
    }
}

#[derive(Clone, Debug)]
pub struct OpenedPairing {
    /// `XXXX-XXXX`, for the PC's screen.
    pub code: String,
    pub expires_at: i64,
    pub lane: LaneSpec,
}

struct Offer {
    client_keys: PublicKeys,
    client_fingerprint: String,
    commitment: String,
    browser: String,
    os: String,
    account_session_id: String,
}

struct PairingState {
    serial: u64,
    nonce: String,
    expires_at: i64,
    lane_until: i64,
    failures: u32,
    lane: PairingLane,
    keys: Arc<KeySet>,
    desktop_fingerprint: String,
    desktop_nonce: String,
    offer: Option<Offer>,
    request_id: Option<String>,
}

struct Paired {
    descriptor: WebDescriptor,
    public_keys: PublicKeys,
    account_session_id: String,
    pairing_serial: u64,
}

#[derive(Default)]
struct State {
    paired: HashMap<String, Paired>,
    receipts: HashMap<String, HashMap<String, i64>>,
    pairing: Option<PairingState>,
    opening: u64,
    serial: u64,
    budget_started: i64,
    budget_used: u32,
}

enum Outcome {
    Json(Value),
    Upstream(u16, String),
}

pub struct Protocol {
    authority: Arc<Authority>,
    room_id: String,
    url: String,
    dispatch: Arc<dyn WebDispatch>,
    clock: Arc<dyn Clock>,
    state: Mutex<State>,
}

fn json_response(request_id: Option<&Value>, status: u16, body: &Value) -> Value {
    let mut out = serde_json::Map::new();
    if let Some(id) = request_id {
        out.insert("requestId".into(), id.clone());
    }
    out.insert("status".into(), json!(status));
    out.insert("contentType".into(), json!("application/json"));
    out.insert("responseHeaders".into(), json!({}));
    out.insert("bodyBase64".into(), json!(std_b64(js_json(body).as_bytes())));
    Value::Object(out)
}

impl Protocol {
    pub fn new(authority: Arc<Authority>, room_id: &str, url: &str, dispatch: Arc<dyn WebDispatch>) -> Arc<Self> {
        let clock = Arc::clone(authority.clock());
        Arc::new(Self { authority, room_id: room_id.into(), url: url.into(), dispatch, clock, state: Mutex::new(State::default()) })
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn now(&self) -> i64 {
        self.clock.now_ms()
    }

    /// Ends the pairing room. Its request goes with it unless the PC approved it.
    /// Never call with the state lock held: it may call into the authority.
    fn close_pairing_with(&self, snapshot: &Snapshot) {
        let request_id = {
            let mut state = self.lock();
            let request_id = state.pairing.take().and_then(|p| p.request_id);
            state.receipts.remove(PAIRING_DEVICE);
            request_id.filter(|id| !snapshot.browsers.iter().any(|b| &b.request_id == id))
        };
        if let Some(id) = request_id {
            self.authority.deny(&id);
            self.lock().paired.remove(&id);
        }
    }

    pub fn close_pairing(&self) {
        if self.lock().pairing.is_some() {
            let snapshot = self.authority.snapshot();
            self.close_pairing_with(&snapshot);
        }
    }

    fn prune(&self) -> Snapshot {
        let snapshot = self.authority.snapshot();
        let close = {
            let mut state = self.lock();
            let live: Vec<&str> =
                snapshot.pending.iter().chain(&snapshot.matching).map(|r| r.request_id.as_str()).chain(snapshot.browsers.iter().map(|b| b.request_id.as_str())).collect();
            let gone: Vec<String> = state.paired.keys().filter(|id| !live.contains(&id.as_str())).cloned().collect();
            for id in gone {
                state.paired.remove(&id);
                state.receipts.remove(&id);
            }
            state.pairing.as_ref().is_some_and(|p| !snapshot.enabled || self.now() >= p.lane_until)
        };
        if close {
            self.close_pairing_with(&snapshot);
        }
        snapshot
    }

    fn budget(&self) -> Result<()> {
        let time = self.now();
        let mut state = self.lock();
        if state.budget_started == 0 || time - state.budget_started >= 60_000 {
            state.budget_started = time;
            state.budget_used = 0;
        }
        state.budget_used += 1;
        if state.budget_used > 120 {
            return fail("rate_limited");
        }
        Ok(())
    }

    /// Opens a fresh code: its pairing room, keys and nonce.
    pub async fn open_pairing(&self) -> Result<OpenedPairing> {
        self.prune();
        self.close_pairing();
        let ticket = {
            let mut state = self.lock();
            state.opening += 1;
            state.opening
        };
        let invitation = self.authority.open_pairing()?;
        let code = pairing_code::create_code();
        let owner = invitation.owner.clone();
        let derive_code = code.clone();
        // PBKDF2 with 200k rounds: off the async workers.
        let lane = tokio::task::spawn_blocking(move || pairing_code::derive_pairing(&derive_code, &owner))
            .await
            .map_err(|_| Fail::web("off"))??;
        let keys = Arc::new(KeySet::create()?);
        let desktop_fingerprint = keys.public().fingerprint();
        let enabled = self.authority.snapshot().enabled;
        let mut state = self.lock();
        if ticket != state.opening || !enabled || invitation.expires_at <= self.now() {
            return fail("off");
        }
        state.serial += 1;
        let spec = LaneSpec { room_id: lane.room_id.clone(), url: pairing_code::pairing_url(&self.url, &lane.room_id)?, host_token: lane.host_token.clone() };
        state.pairing = Some(PairingState {
            serial: state.serial,
            nonce: invitation.nonce,
            expires_at: invitation.expires_at,
            lane_until: invitation.expires_at,
            failures: 0,
            lane,
            keys,
            desktop_fingerprint,
            desktop_nonce: pairing_code::create_nonce(),
            offer: None,
            request_id: None,
        });
        Ok(OpenedPairing { code: pairing_code::format_code(&code), expires_at: invitation.expires_at, lane: spec })
    }

    pub fn pairing_room(&self) -> Option<String> {
        self.prune();
        self.lock().pairing.as_ref().map(|p| p.lane.room_id.clone())
    }

    pub fn pairing_descriptors(&self) -> Vec<PairingDevice> {
        self.prune();
        self.lock().pairing.as_ref().map(|p| vec![p.lane.device.clone()]).unwrap_or_default()
    }

    /// The approved browsers' keys, for the web room's transport.
    pub fn descriptors(&self) -> Vec<WebDescriptor> {
        let snapshot = self.prune();
        let state = self.lock();
        snapshot.browsers.iter().filter_map(|b| state.paired.get(&b.request_id).map(|p| p.descriptor.clone())).collect()
    }

    fn proof(&self, keys: &PublicKeys, ordered: &Ordered, signature: &Value, device_id: &str, packet_id: &Value) -> Result<()> {
        let signed_ordered = ordered.get("signed").cloned().unwrap_or(Ordered::Null);
        let signed = &signed_ordered.to_value();
        let now = self.now();
        let Some(timestamp) = is_safe_integer(&signed["timestamp"]) else { return fail("proof_invalid") };
        if !record(signed) || signed.get("requestId") != Some(packet_id) || (now - timestamp).abs() >= 30_000 {
            return fail("proof_invalid");
        }
        if signed_ordered.stringify().len() > 256 * 1024 || !keys::verify(keys, &signed_ordered, signature.as_str().unwrap_or_default()) {
            return fail("proof_invalid");
        }
        let packet_id = packet_id.as_str().unwrap_or_default().to_owned();
        let current = self.now();
        let mut state = self.lock();
        let used = state.receipts.entry(device_id.to_owned()).or_default();
        used.retain(|_, expires| *expires > current);
        if used.contains_key(&packet_id) {
            return fail("replay_rejected");
        }
        if used.len() >= 128 {
            return fail("capacity");
        }
        // Kept through the future timestamp's whole acceptance window.
        used.insert(packet_id, current.max(timestamp) + 30_000);
        Ok(())
    }

    fn parse(packet: &Value, anonymous: bool) -> Result<(Value, Ordered, String)> {
        let fields = ["requestId", "method", "path", "deviceHeaders", "bodyBase64"];
        let with_timeout = ["requestId", "method", "path", "deviceHeaders", "bodyBase64", "timeoutMs"];
        let body = packet["bodyBase64"].as_str();
        if !(exact(packet, &fields) || exact(packet, &with_timeout))
            || packet["method"] != "POST"
            || packet["path"] != "/web-remote"
            || !exact(&packet["deviceHeaders"], &["x-codevalanche-device-id"])
            || !body.is_some_and(|b| b.len() <= 360_000)
        {
            return fail("request_invalid");
        }
        let Some(bytes) = body.and_then(std_unb64_canonical).filter(|b| b.len() <= 256 * 1024) else { return fail("request_invalid") };
        let Ok(text) = String::from_utf8(bytes) else { return fail("request_invalid") };
        let Some(ordered) = Ordered::parse(&text) else { return fail("request_invalid") };
        let payload = ordered.to_value();
        if !exact(&payload, &["token", "signed", "signature"]) && !(anonymous && exact(&payload, &["signed", "signature"])) {
            return fail("request_invalid");
        }
        let device = packet["deviceHeaders"]["x-codevalanche-device-id"].as_str().unwrap_or_default().to_owned();
        Ok((payload, ordered, device))
    }

    /// Step 1: the browser's keys and commitment; the PC answers with its own.
    fn offer(&self, payload: &Value, ordered: &Ordered, packet_id: &Value) -> Result<Value> {
        let signed = &payload["signed"];
        let body = &signed["body"];
        let serial = {
            let state = self.lock();
            let Some(current) = state.pairing.as_ref() else { return fail("pairing_invalid") };
            if current.offer.is_some()
                || self.now() >= current.expires_at
                || signed["sessionId"] != PAIRING_DEVICE
                || signed["method"] != "POST"
                || !exact(body, &["keys", "commitment", "browser", "os"])
                || !body["commitment"].as_str().is_some_and(is_hex64)
                || !signed["accountSessionId"].is_string()
            {
                return fail("pairing_invalid");
            }
            current.serial
        };
        let client_keys = PublicKeys::validate(&body["keys"])?;
        self.proof(&client_keys, ordered, &payload["signature"], PAIRING_DEVICE, packet_id)?;
        let client_fingerprint = client_keys.fingerprint();
        let mut state = self.lock();
        let Some(current) = state.pairing.as_mut().filter(|p| p.serial == serial && p.offer.is_none()) else { return fail("pairing_invalid") };
        current.offer = Some(Offer {
            client_keys,
            client_fingerprint,
            commitment: body["commitment"].as_str().unwrap_or_default().into(),
            browser: body["browser"].as_str().unwrap_or_default().into(),
            os: body["os"].as_str().unwrap_or_default().into(),
            account_session_id: signed["accountSessionId"].as_str().unwrap_or_default().into(),
        });
        Ok(json!({ "desktopKeys": current.keys.public().to_json(), "desktopNonce": current.desktop_nonce }))
    }

    /// Step 2: the browser opens its commitment; both sides compute the same
    /// matching code, which the PC signs with the key the code pins.
    fn reveal(&self, payload: &Value, ordered: &Ordered, packet_id: &Value) -> Result<Value> {
        let signed = &payload["signed"];
        let body = &signed["body"];
        let (serial, client_keys) = {
            let state = self.lock();
            let current = state.pairing.as_ref();
            let Some((current, offered)) = current.and_then(|c| c.offer.as_ref().map(|o| (c, o))) else { return fail("pairing_invalid") };
            if current.request_id.is_some()
                || signed["sessionId"] != PAIRING_DEVICE
                || signed["method"] != "POST"
                || signed["accountSessionId"].as_str() != Some(offered.account_session_id.as_str())
                || !exact(body, &["nonce"])
                || !body["nonce"].as_str().is_some_and(is_hex64)
            {
                return fail("pairing_invalid");
            }
            (current.serial, offered.client_keys.clone())
        };
        self.proof(&client_keys, ordered, &payload["signature"], PAIRING_DEVICE, packet_id)?;
        let browser_nonce = body["nonce"].as_str().unwrap_or_default();
        let (request, keys, client_fingerprint, account_session_id) = {
            let state = self.lock();
            let Some(current) = state.pairing.as_ref().filter(|p| p.serial == serial && p.request_id.is_none()) else { return fail("pairing_invalid") };
            let Some(offered) = current.offer.as_ref() else { return fail("pairing_invalid") };
            if pairing_code::commitment(&offered.client_fingerprint, browser_nonce) != offered.commitment {
                drop(state);
                self.close_pairing();
                return fail("pairing_invalid");
            }
            let code = pairing_code::matching_code(&pairing_code::MatchingInput {
                pair_room_id: &current.lane.room_id,
                room_id: &self.room_id,
                desktop_fingerprint: &current.desktop_fingerprint,
                client_fingerprint: &offered.client_fingerprint,
                desktop_nonce: &current.desktop_nonce,
                browser_nonce,
            });
            let key_fingerprint = sha256_hex(json!([offered.client_fingerprint, current.desktop_fingerprint]).to_string().as_bytes());
            let request = PairingRequest {
                invitation: current.nonce.clone(),
                key_fingerprint,
                browser_key_fingerprint: offered.client_fingerprint.clone(),
                browser: offered.browser.clone(),
                os: offered.os.clone(),
                code,
            };
            (request, Arc::clone(&current.keys), offered.client_fingerprint.clone(), offered.account_session_id.clone())
        };
        let pending = self.authority.request_pairing(&request)?;
        let credentials = keys.derive_credentials(&client_keys, &CredentialContext { room_id: &self.room_id, device_id: &pending.request_id, epoch: 1 })?;
        {
            let mut state = self.lock();
            let Some(current) = state.pairing.as_mut().filter(|p| p.serial == serial) else { return fail("pairing_invalid") };
            current.request_id = Some(pending.request_id.clone());
            current.lane_until = pending.expires_at + LANE_GRACE_MS;
            let descriptor = WebDescriptor { room_id: self.room_id.clone(), device_id: pending.request_id.clone(), epoch: 1, credentials };
            state.paired.insert(
                pending.request_id.clone(),
                Paired { descriptor, public_keys: client_keys, account_session_id: account_session_id.clone(), pairing_serial: serial },
            );
        }
        let attestation = json!({
            "sessionId": PAIRING_DEVICE,
            "accountSessionId": account_session_id,
            "requestId": pending.request_id,
            "method": "POST",
            "path": "/web-remote/pair-result",
            "body": { "clientFingerprint": client_fingerprint, "roomId": self.room_id, "url": self.url, "code": pending.code, "expiresAt": pending.expires_at },
            "timestamp": self.now(),
        });
        let desktop_signature = keys.sign(&Ordered::from_value(&attestation))?;
        if !self.authority.snapshot().matching.iter().any(|row| row.request_id == pending.request_id) {
            return fail("not_approved");
        }
        Ok(json!({
            "state": "matching",
            "requestId": pending.request_id,
            "code": pending.code,
            "expiresAt": pending.expires_at,
            "attestation": attestation,
            "desktopSignature": desktop_signature,
        }))
    }

    async fn pairing_lane(&self, packet: &Value, signal: Option<&Signal>) -> Result<Outcome> {
        if signal.is_some_and(Signal::is_aborted) {
            return fail("request_cancelled");
        }
        self.budget()?;
        self.prune();
        let (payload, ordered, device_id) = Self::parse(packet, true)?;
        if device_id != PAIRING_DEVICE || self.lock().pairing.is_none() {
            return fail("not_approved");
        }
        let signed = &payload["signed"];
        let path = signed["path"].as_str().unwrap_or_default();
        if path == "/web-remote/pair" || path == "/web-remote/reveal" {
            let result = if path == "/web-remote/pair" { self.offer(&payload, &ordered, &packet["requestId"]) } else { self.reveal(&payload, &ordered, &packet["requestId"]) };
            if let Err(error) = &result {
                // A wrong guess at a step costs the code; a few close it.
                if error.code() != "web_remote_replay_rejected" {
                    let close = {
                        let mut state = self.lock();
                        state.pairing.as_mut().is_some_and(|p| {
                            p.failures += 1;
                            p.failures >= MAX_FAILURES
                        })
                    };
                    if close {
                        self.close_pairing();
                    }
                }
            }
            return result.map(Outcome::Json);
        }
        let pending_id = signed["body"]["pendingId"].as_str().unwrap_or_default().to_owned();
        let keys = {
            let state = self.lock();
            let current = state.pairing.as_ref().map(|p| p.serial);
            let Some(item) = state.paired.get(&pending_id) else { return fail("not_approved") };
            if Some(item.pairing_serial) != current
                || signed["sessionId"].as_str() != Some(pending_id.as_str())
                || signed["accountSessionId"].as_str() != Some(item.account_session_id.as_str())
                || !exact(&signed["body"], &["pendingId"])
            {
                return fail("not_approved");
            }
            item.public_keys.clone()
        };
        self.proof(&keys, &ordered, &payload["signature"], &device_id, &packet["requestId"])?;
        let token = payload["token"].as_str().unwrap_or_default();
        let account_session_id = signed["accountSessionId"].as_str().unwrap_or_default();
        match path {
            "/web-remote/cancel-pairing" => {
                self.authority.deny(&pending_id);
                let same = {
                    let mut state = self.lock();
                    let serial = state.paired.remove(&pending_id).map(|p| p.pairing_serial);
                    serial.is_some() && state.pairing.as_ref().map(|p| p.serial) == serial
                };
                if same {
                    self.close_pairing();
                }
                Ok(Outcome::Json(json!({ "ok": true })))
            }
            "/web-remote/confirm" => {
                let status = self.authority.confirm_pairing(&pending_id, token, account_session_id, signal).await?;
                Ok(Outcome::Json(serde_json::to_value(status).unwrap_or_default()))
            }
            "/web-remote/poll" => {
                let status = self.authority.pairing_status(&pending_id, token, signal).await?;
                if status.state == "approved" {
                    let now = self.now();
                    let mut state = self.lock();
                    let serial = state.paired.get(&pending_id).map(|p| p.pairing_serial);
                    if let Some(pairing) = state.pairing.as_mut().filter(|p| Some(p.serial) == serial) {
                        pairing.lane_until = pairing.lane_until.min(now + 5_000);
                    }
                }
                Ok(Outcome::Json(serde_json::to_value(status).unwrap_or_default()))
            }
            _ => fail("request_invalid"),
        }
    }

    async fn process(self: &Arc<Self>, packet: &Value, signal: Option<&Signal>) -> Result<Outcome> {
        if signal.is_some_and(Signal::is_aborted) {
            return fail("request_cancelled");
        }
        self.budget()?;
        self.prune();
        let (payload, ordered, device_id) = Self::parse(packet, false)?;
        let signed = &payload["signed"];
        let keys = {
            let state = self.lock();
            let Some(item) = state.paired.get(&device_id) else { return fail("not_approved") };
            if signed["sessionId"].as_str() != Some(device_id.as_str()) || signed["accountSessionId"].as_str() != Some(item.account_session_id.as_str()) {
                return fail("not_approved");
            }
            item.public_keys.clone()
        };
        self.proof(&keys, &ordered, &payload["signature"], &device_id, &packet["requestId"])?;
        let token = payload["token"].as_str().unwrap_or_default().to_owned();
        let path = signed["path"].as_str().unwrap_or_default().to_owned();
        // The proof already shows this is the browser's own key: signing out
        // needs no account check and ends only this one browser.
        if path == "/web-remote/logout" {
            if !exact(&signed["body"], &[]) {
                return fail("request_invalid");
            }
            self.lock().paired.remove(&device_id);
            // Its relay key goes only after this reply is on its way.
            let authority = Arc::clone(&self.authority);
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                authority.revoke(&device_id);
            });
            return Ok(Outcome::Json(json!({ "ok": true })));
        }
        if path == "/web-remote/activity" {
            let authority = Arc::clone(&self.authority);
            let id = device_id.clone();
            let input = ExecuteInput { session_id: device_id, token, method: "GET".into(), path: "/mirror/runs".into(), body: None, signal: signal.cloned() };
            self.authority
                .execute(input, move |_| async move {
                    authority.activity(&id)?;
                    Ok(Dispatched { status: 200, text: r#"{"ok":true}"#.into(), completion: None })
                })
                .await?;
            return Ok(Outcome::Json(json!({ "ok": true })));
        }
        let method = signed["method"].as_str().unwrap_or_default().to_owned();
        let body = if method == "GET" && signed["body"].is_null() { None } else { signed.get("body").cloned() };
        let dispatch = Arc::clone(&self.dispatch);
        let input = ExecuteInput { session_id: device_id, token, method, path, body, signal: signal.cloned() };
        let result = self.authority.execute(input, move |route| async move { dispatch.dispatch(route).await }).await?;
        if result.text.len() > UPSTREAM_MAX {
            return fail("upstream_invalid");
        }
        Ok(Outcome::Upstream(result.status, result.text))
    }

    fn respond(packet: &Value, outcome: Result<Outcome>) -> Value {
        let request_id = packet.get("requestId");
        match outcome {
            Ok(Outcome::Upstream(status, text)) => {
                let mut out = serde_json::Map::new();
                if let Some(id) = request_id {
                    out.insert("requestId".into(), id.clone());
                }
                out.insert("status".into(), json!(status));
                out.insert("contentType".into(), json!("application/json"));
                out.insert("responseHeaders".into(), json!({}));
                out.insert("bodyBase64".into(), json!(std_b64(text.as_bytes())));
                Value::Object(out)
            }
            Ok(Outcome::Json(body)) => {
                let waiting = matches!(body["state"].as_str(), Some("pending" | "matching"));
                json_response(request_id, if waiting { 202 } else { 200 }, &body)
            }
            Err(error) => {
                let reason = error.code();
                let status: u16 = match reason {
                    "web_remote_account_unavailable" => 503,
                    "web_remote_replay_rejected" => 409,
                    "web_remote_rate_limited" | "web_remote_capacity" => 429,
                    "web_remote_route_refused" => 403,
                    "web_remote_request_invalid" | "web_remote_pairing_invalid" => 400,
                    _ => 401,
                };
                let code = match status {
                    503 => "web_remote_unavailable",
                    429 => "web_remote_rate_limited",
                    403 => "web_remote_pc_action_required",
                    _ => "web_remote_access_refused",
                };
                json_response(request_id, status, &json!({ "ok": false, "error": code }))
            }
        }
    }

    /// The web room: approved browsers only.
    pub async fn handle(self: &Arc<Self>, packet: &Value, signal: Option<&Signal>) -> Value {
        let outcome = self.process(packet, signal).await;
        Self::respond(packet, outcome)
    }

    /// The pairing room of the code on screen.
    pub async fn handle_pairing(&self, packet: &Value, signal: Option<&Signal>) -> Value {
        let outcome = self.pairing_lane(packet, signal).await;
        Self::respond(packet, outcome)
    }

    pub fn close(&self) {
        let mut state = self.lock();
        state.pairing = None;
        state.paired.clear();
        state.receipts.clear();
    }
}
