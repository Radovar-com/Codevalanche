//! The round lease (`managedLocalRoundLease.ts`) and its authenticated
//! L1-RPC-ROUND-v1 transport (`managedLocalRoundLeaseHttp.ts`).
use super::{auth, client_token, hex64, post, Binding, STATUS_TIMEOUT_MS};
use codevalanche_ai_connections::{trim_ecma, HttpTransport, TransportError};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};

pub struct AcquireRequest<'a> {
    pub model_tag: &'a str,
    pub acquisition_id: &'a str,
    pub binding: &'a Binding,
}
pub struct Claim {
    pub token: String,
    pub binding: Binding,
}
/// `ManagedLocalRoundLeaseTransport`: the authenticated L1-RPC-ROUND-v1 calls.
/// Errors are the transport's own codes.
pub trait RoundTransport: Send + Sync {
    fn acquire(&self, request: &AcquireRequest<'_>) -> Result<Claim, String>;
    fn release(&self, acquisition_id: &str, token: Option<&str>) -> Result<(), String>;
}

/// `createManagedLocalRoundLeaseHttpTransport`.
pub struct HttpRoundTransport {
    pub transport: Arc<dyn HttpTransport>,
    pub base: String,
    pub engine_root: PathBuf,
    pub owner_pid: u32,
}
fn lower_code(value: &Value) -> Option<String> {
    let code = value.as_str()?;
    let mut chars = code.chars();
    (chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && code.len() <= 128
        && code.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_'))
    .then(|| code.to_owned())
}
impl HttpRoundTransport {
    fn call(&self, action: &str, body: &Value) -> Result<Value, String> {
        let token = client_token(self.transport.as_ref(), &self.base, &self.engine_root).ok_or_else(|| "local_round_lease_auth_unavailable".to_owned())?;
        let url = format!("{}/api/runtime/round/{action}", self.base);
        match post(self.transport.as_ref(), &url, auth(&token), body, STATUS_TIMEOUT_MS) {
            // `await response.json()` throws before the status is read.
            Ok((_, _, false)) => Err("local_round_lease_acquisition_unknown".into()),
            Ok((status, Some(payload), true)) => {
                if !(200..300).contains(&status) {
                    return Err(lower_code(&payload["code"]).unwrap_or_else(|| "local_round_lease_rpc_refused".into()));
                }
                if payload["ok"] != true {
                    return Err("local_round_lease_reply_invalid".into());
                }
                Ok(payload)
            }
            Ok((_, None, true)) => Err("local_round_lease_acquisition_unknown".into()),
            Err(TransportError::Timeout | TransportError::Cancelled) => Err("local_round_lease_transport_unknown".into()),
            Err(_) => Err("local_round_lease_acquisition_unknown".into()),
        }
    }
}
impl RoundTransport for HttpRoundTransport {
    fn acquire(&self, request: &AcquireRequest<'_>) -> Result<Claim, String> {
        let payload = self.call(
            "acquire",
            &json!({"model": request.model_tag, "acquisitionId": request.acquisition_id, "instanceBinding": request.binding.to_json(), "ownerPid": self.owner_pid}),
        )?;
        let token = payload["leaseToken"].as_str().filter(|t| !trim_ecma(t).is_empty());
        let binding = Binding::from_reply(&payload["instanceBinding"]);
        if payload["acquisitionId"] != request.acquisition_id
            || token.is_none()
            || binding.is_none()
            || payload["modelId"].as_str().is_none_or(str::is_empty)
            || !hex64(&payload["artifactSha256"])
        {
            return Err("local_round_lease_reply_invalid".into());
        }
        Ok(Claim { token: token.unwrap_or_default().to_owned(), binding: binding.expect("checked") })
    }
    fn release(&self, acquisition_id: &str, token: Option<&str>) -> Result<(), String> {
        let mut body = json!({"acquisitionId": acquisition_id});
        if let Some(token) = token {
            body["leaseToken"] = json!(token);
        }
        body["ownerPid"] = json!(self.owner_pid);
        let payload = self.call("release", &body)?;
        if payload["acquisitionId"] != acquisition_id || payload["released"] != true {
            return Err("local_round_lease_reply_invalid".into());
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Release {
    Released,
    /// `local_round_lease_release_unknown`.
    Unknown,
}

/// A held round (`ManagedLocalRoundLease`): released exactly once, on drop at
/// the latest, on its own request (a run's Stop never cancels its release).
pub struct RoundLease {
    pub binding: Binding,
    pub acquisition_id: String,
    token: Option<String>,
    transport: Arc<dyn RoundTransport>,
    released: Mutex<Option<Release>>,
}
impl RoundLease {
    pub fn token(&self) -> Option<&str> {
        self.token.as_deref()
    }
    /// Released once; a release whose answer was lost (`Unknown`) is asked
    /// again on the next call (the drop at the latest). 6 Dec 2026 (Neon): one
    /// timed-out release used to be remembered for good, and the engine kept
    /// the round counted for as long as the app ran.
    pub fn release(&self) -> Release {
        let mut released = self.released.lock().unwrap_or_else(|e| e.into_inner());
        if *released == Some(Release::Released) {
            return Release::Released;
        }
        let outcome = match self.transport.release(&self.acquisition_id, self.token.as_deref()) {
            Ok(()) => Release::Released,
            Err(_) => Release::Unknown,
        };
        *released = Some(outcome);
        outcome
    }
}
impl Drop for RoundLease {
    fn drop(&mut self) {
        self.release();
    }
}

fn token_printable(token: &str) -> bool {
    !token.is_empty() && token.len() <= 4096 && token.bytes().all(|b| (0x21..=0x7e).contains(&b))
}
pub fn is_uuid(id: &str) -> bool {
    let groups: Vec<&str> = id.split('-').collect();
    groups.len() == 5
        && groups.iter().zip([8, 4, 4, 4, 12]).all(|(g, n)| g.len() == n && g.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// `retainManagedLocalRoundLease`. A lost acknowledgement is never retried;
/// every failure releases what the engine may hold (by acquisition id when no
/// token came back). `Err` carries the code and the release outcome.
pub fn retain(
    transport: Arc<dyn RoundTransport>,
    model_tag: &str,
    round_id: &str,
    binding: &Binding,
    acquisition_id: &str,
    cancelled: &dyn Fn() -> bool,
) -> Result<RoundLease, (String, Option<Release>)> {
    if cancelled() {
        return Err(("local_round_lease_cancelled".into(), None));
    }
    if trim_ecma(model_tag).is_empty() || trim_ecma(round_id).is_empty() || !is_uuid(acquisition_id) {
        return Err(("local_round_lease_identity_required".into(), None));
    }
    let mut lease = RoundLease {
        binding: binding.clone(),
        acquisition_id: acquisition_id.to_owned(),
        token: None,
        transport: transport.clone(),
        released: Mutex::new(None),
    };
    let fail = |lease: RoundLease, code: &str| {
        let release = lease.release();
        Err((code.to_owned(), Some(release)))
    };
    let claim = transport.acquire(&AcquireRequest { model_tag, acquisition_id, binding });
    let claim = match claim {
        // A Stop wins over whatever the transport said.
        Err(_) if cancelled() => return fail(lease, "local_round_lease_cancelled"),
        // The transport's typed code (`ManagedLocalRoundLeaseTransportError`).
        Err(code) => return fail(lease, &code),
        Ok(claim) => claim,
    };
    if !token_printable(&claim.token) {
        return fail(lease, "local_round_lease_acquisition_unknown");
    }
    lease.token = Some(claim.token);
    if cancelled() {
        return fail(lease, "local_round_lease_cancelled");
    }
    if claim.binding != *binding {
        return fail(lease, "local_round_lease_binding_mismatch");
    }
    Ok(lease)
}

/// `opaqueLocalCorrelationId`: the facade's, the poller's and the round's id.
pub fn opaque_id(id: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(id.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// A fresh v4 acquisition id (`randomUUID()`).
pub fn new_acquisition_id() -> String {
    let mut bytes: [u8; 16] = rand::random();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32])
}

#[cfg(test)]
mod release_retry_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// Grants the round; the first release times out, later ones succeed.
    struct FirstReleaseLost(AtomicUsize);
    impl RoundTransport for FirstReleaseLost {
        fn acquire(&self, request: &AcquireRequest<'_>) -> Result<Claim, String> {
            Ok(Claim { token: "token".into(), binding: request.binding.clone() })
        }
        fn release(&self, _: &str, _: Option<&str>) -> Result<(), String> {
            if self.0.fetch_add(1, Ordering::SeqCst) == 0 { Err("timeout".into()) } else { Ok(()) }
        }
    }

    #[test]
    fn a_release_whose_answer_was_lost_is_asked_again() {
        let transport = Arc::new(FirstReleaseLost(AtomicUsize::new(0)));
        let binding = Binding { engine_generation: 1, model_generation: 1, plan_version: "0".repeat(64), context_window_tokens: 32768 };
        let lease = retain(transport.clone(), "qwen", "round", &binding, "00000000-0000-0000-0000-000000000001", &|| false).unwrap();
        assert_eq!(lease.release(), Release::Unknown);
        assert_eq!(lease.release(), Release::Released, "the lost release is retried");
        drop(lease);
        assert_eq!(transport.0.load(Ordering::SeqCst), 2, "a release that went through is not sent again");
    }
}
