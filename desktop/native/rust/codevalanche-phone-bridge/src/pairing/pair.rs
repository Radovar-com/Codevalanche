//! `POST /pair` (server.mjs `handlePairing`) and `openPairing` (host.mjs).
//!
//! Transport-free: the listener hands over the body bytes (bounded by
//! [`MAX_PAIR_BODY_BYTES`]) and the User-Agent, and writes back the status and
//! JSON this returns. Blocking file I/O happens inside (the registry write).
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use super::code::{evaluate_pairing_redemption, MAX_PAIRING_FAILURES_PER_CODE};
use super::envelope::{build_lan_pairing_envelope, RelayQrDescriptor};
use super::pc::DeviceKinds;
use crate::registry::live::lock;
use crate::registry::text::parse_js_json;
use crate::registry::{
    enrol_device, read_companion_device_platform_from_user_agent, BridgeDevices, DeviceKind, RegistryEvent,
    RelayKeyKind,
};

/// Pairing is tiny JSON; anything larger is refused before it is buffered.
pub const MAX_PAIR_BODY_BYTES: usize = 4 * 1024;

/// The relay's public address (`relayPublic`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayPublic {
    pub url: String,
    pub room_id: String,
}

/// Is a legacy browser enrolment allowed right now (`authorizeLegacyBrowser`)?
/// `false` while Web remote is active. A panicking gate counts as `false`.
pub trait LegacyBrowserGate: Send + Sync {
    fn authorize(&self, device_id: Option<&str>) -> bool;
}

/// What `/pair` needs from around it.
pub struct PairEnvironment<'a> {
    /// `os.hostname()`: the desktop's name, which a phone learns only here.
    pub host_name: &'a str,
    /// Set when the relay is configured (with `relay_epochs` on the registry):
    /// the reply then carries `relay:{v:1,url,roomId,epoch}`, LAN pairing too.
    pub relay_public: Option<&'a RelayPublic>,
    pub legacy_browser: Option<&'a dyn LegacyBrowserGate>,
    /// Which kinds may pair now ([`DeviceKinds::PHONES_ONLY`] before PCs).
    pub device_kinds: DeviceKinds,
}

/// One `/pair` request as the listener received it.
pub struct PairRequest<'a> {
    pub body: &'a [u8],
    /// The listener stopped reading because the body passed the cap.
    pub body_too_large: bool,
    pub user_agent: Option<&'a str>,
}

/// Status and JSON body to send (`Cache-Control: no-store`).
#[derive(Clone, Debug, PartialEq)]
pub struct PairResponse {
    pub status: u16,
    pub body: Value,
}

fn answer(status: u16, error: &str) -> PairResponse {
    PairResponse { status, body: json!({ "ok": false, "error": error }) }
}

fn legacy_browser_allowed(gate: Option<&dyn LegacyBrowserGate>, device_id: Option<&str>) -> bool {
    match gate {
        None => true,
        Some(gate) => std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| gate.authorize(device_id))).unwrap_or(false),
    }
}

/// While the relay is connected, the QR also names the pairing route.
pub trait QrRelay {
    fn public(&self) -> RelayPublic;
    /// Wait (bounded by `deadline`) for the relay to be ready; `false` if not.
    fn ready(&self, deadline: Instant) -> bool;
    /// Is the relay connected right now?
    fn connected(&self) -> bool;
}

impl BridgeDevices {
    /// `POST /pair`. Ten wrong secrets lock the window until the operator
    /// opens a new one; the answer to every wrong secret is the same
    /// `pairing_refused`, so a prober cannot learn whether pairing is open.
    pub fn handle_pair(&self, request: &PairRequest<'_>, environment: &PairEnvironment<'_>) -> PairResponse {
        if self.pairing_rate_limited() {
            return answer(429, "pairing_rate_limited");
        }
        if request.body_too_large || request.body.len() > MAX_PAIR_BODY_BYTES {
            return answer(413, "body_too_large");
        }
        let body = if request.body.is_empty() { b"{}".as_slice() } else { request.body };
        let Some(parsed) = parse_js_json(body) else {
            return answer(400, "body_not_json");
        };

        let _writing = lock(&self.mutation);
        let now = self.now();
        let empty = Map::new();
        let named = parsed.as_object().unwrap_or(&empty);
        let enrolment = {
            let mut state = lock(&self.state);
            // Rechecked inside the serialized section: concurrent wrong codes
            // cannot spend more guesses than the cap.
            if state.pairing_failures >= MAX_PAIRING_FAILURES_PER_CODE {
                return answer(429, "pairing_rate_limited");
            }
            let mut submitted = Map::new();
            for key in ["nonce", "code"] {
                if let Some(value) = named.get(key) {
                    submitted.insert(key.to_owned(), value.clone());
                }
            }
            if let Err(reason) = evaluate_pairing_redemption(state.pending.as_ref(), &Value::Object(submitted), now) {
                state.pairing_failures += 1;
                drop(state);
                (self.log)("pairing_refused", json!({ "reason": reason.as_str() }));
                return answer(401, "pairing_refused");
            }
            let platform = read_companion_device_platform_from_user_agent(request.user_agent);
            let device_kind = match named.get("deviceKind") {
                None => None,
                Some(Value::String(kind)) if kind == "browser" => Some(DeviceKind::Browser),
                Some(Value::String(kind)) if kind == "phone" => Some(DeviceKind::Phone),
                // Another Codevalanche desktop (phase 2): enrolled WAITING for
                // the owner's approval on this PC. Keys this build does not
                // read (a later same-account proof, say) are ignored, so a
                // newer client can add one without breaking this host.
                Some(Value::String(kind)) if kind == "pc" => Some(DeviceKind::Pc),
                Some(_) => return answer(400, "device_kind_invalid"),
            };
            // A kind switched off: the window stays open for an allowed one.
            if !environment.device_kinds.allows(device_kind.unwrap_or(DeviceKind::Phone)) {
                return answer(403, "device_kind_disabled");
            }
            if device_kind == Some(DeviceKind::Browser) && !legacy_browser_allowed(environment.legacy_browser, None) {
                return answer(403, "web_remote_active");
            }
            enrol_device(&state.registry, named.get("name"), platform, device_kind, now, self.entropy.as_ref())
        };
        if self.save(&enrolment.registry).is_err() {
            return answer(503, "device_registry_pair_persist_failed");
        }
        {
            let mut state = lock(&self.state);
            let device = enrolment.registry.find(&enrolment.device_id).cloned().expect("the enrolled device");
            // Appended to what memory holds NOW, so a concurrent "last seen"
            // stamp is kept.
            state.registry.devices.push(device);
            state.remember_persisted(&enrolment.registry);
            state.pending = None;
            state.pairing_failures = 0;
        }
        self.notify(&RegistryEvent::Paired { device_id: enrolment.device_id.clone() });
        (self.log)("device_paired", json!({ "deviceId": enrolment.device_id, "total": self.device_count() }));
        self.audit_append(&enrolment.device_id, "pair", "device_paired");

        let mut reply = json!({
            "ok": true,
            "deviceId": enrolment.device_id,
            "deviceSecret": enrolment.device_secret,
            "host": environment.host_name,
        });
        // Only a PC hears this; a phone's answer is byte-for-byte what it was.
        if enrolment.registry.find(&enrolment.device_id).is_some_and(|device| device.awaiting_approval()) {
            reply["approval"] = json!("pending");
        }
        if let (Some(relay), Some(_)) = (environment.relay_public, &self.relay_epochs) {
            if let Ok(descriptors) = self.relay_descriptors(&relay.room_id) {
                if let Some(descriptor) = descriptors.iter().find(|row| row.device_id == enrolment.device_id) {
                    reply["relay"] = json!({ "v": 1, "url": relay.url, "roomId": relay.room_id, "epoch": descriptor.epoch });
                }
            }
        }
        PairResponse { status: 200, body: reply }
    }

    /// `openPairing` (host.mjs): open a window and mint its QR. Refuses
    /// BEFORE opening when there is no TLS pin or no LAN endpoint, so a
    /// refused pairing never replaces a window already on screen. The answer
    /// is `{ok:true, code, expiresAt, endpoints, qrPayload}` or a closed error.
    ///
    /// `host_name`: the PC's name for the QR's `hostName`; pass
    /// [`super::envelope::computer_host_name`] (Node: `os.hostname()`). A name
    /// that fails [`super::envelope::normalize_pairing_host_name`] is left out.
    pub fn open_lan_pairing(
        &self,
        tls_spki_sha256: Option<&str>,
        endpoints: &[String],
        relay: Option<&dyn QrRelay>,
        host_name: Option<&str>,
    ) -> Value {
        let Some(spki) = tls_spki_sha256.filter(|pin| !pin.is_empty()) else {
            return json!({ "ok": false, "error": "lan_pairing_requires_tls" });
        };
        if endpoints.is_empty() {
            return json!({ "ok": false, "error": "lan_pairing_no_network" });
        }
        let code = self.open_pairing();
        let Some(pending) = self.pending_pairing().filter(|pending| pending.code == code) else {
            self.close_pairing();
            return json!({ "ok": false, "error": "lan_pairing_nonce_unavailable" });
        };
        let mut relay_block = None;
        if let (Some(relay), Some(_)) = (relay, &self.relay_epochs) {
            // The whole optional relay step stays under the shell's 10 s IPC
            // deadline; running out keeps the usable LAN envelope.
            let deadline = Instant::now() + Duration::from_secs(8);
            let refreshed = relay.ready(deadline) && Instant::now() < deadline && self.notify(&RegistryEvent::PairingChanged);
            if self.pending_pairing().is_none_or(|current| current.nonce != pending.nonce) {
                return json!({ "ok": false, "error": "lan_pairing_nonce_unavailable" });
            }
            if refreshed && relay.connected() {
                let public = relay.public();
                if let Ok(rows) = self.relay_descriptors(&public.room_id) {
                    relay_block = rows
                        .into_iter()
                        .find(|row| row.key_kind == RelayKeyKind::Pair && row.secret == pending.nonce)
                        .map(|row| RelayQrDescriptor {
                            v: 1,
                            url: public.url.clone(),
                            room_id: public.room_id.clone(),
                            pair_device_id: row.device_id,
                            epoch: row.epoch,
                        })
                        // A route the phone would refuse is left out; the LAN
                        // envelope stays usable.
                        .filter(RelayQrDescriptor::is_valid);
                }
            }
        }
        match build_lan_pairing_envelope(&pending.code, &pending.nonce, endpoints, pending.expires_at, spki, host_name, relay_block.as_ref()) {
            Ok(qr_payload) => json!({
                "ok": true,
                "code": pending.code,
                "expiresAt": pending.expires_at,
                "endpoints": endpoints,
                "qrPayload": qr_payload,
            }),
            Err(_) => {
                self.close_pairing();
                json!({ "ok": false, "error": "lan_pairing_envelope_invalid" })
            }
        }
    }
}
