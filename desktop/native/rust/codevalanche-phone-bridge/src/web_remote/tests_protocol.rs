//! Port of tests/web-remote-protocol.test.mjs: a browser (played with the
//! same key code) pairs through the code's room and reaches the PC only after
//! both screens matched and the PC approved.
use super::authority::{Authority, DispatchInput, Dispatched};
use super::codec::{random_uuid, std_b64, std_unb64_canonical, BoxFuture, Clock, Result, SystemClock};
use super::keys::{self, KeySet, PublicKeys};
use super::ordered::Ordered;
use super::pairing_code::{self, MatchingInput, PAIRING_DEVICE};
use super::phone_dispatch::WebDispatch;
use super::protocol::{OpenedPairing, Protocol};
use super::test_support::{Gate, Verifier};
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

const ACCOUNT_SESSION: &str = "account-session";

#[derive(Default)]
struct Recorder(Mutex<Vec<String>>);
impl WebDispatch for Recorder {
    fn dispatch(&self, input: DispatchInput) -> BoxFuture<'_, Result<Dispatched>> {
        Box::pin(async move {
            if let Ok(mut calls) = self.0.lock() {
                calls.push(input.route.upstream_path.clone());
            }
            Ok(Dispatched { status: 200, text: json!({"message":"agent reply"}).to_string(), completion: None })
        })
    }
}
impl Recorder {
    fn count(&self) -> usize {
        self.0.lock().map(|c| c.len()).unwrap_or_default()
    }
}

struct Browser {
    keys: KeySet,
}

impl Browser {
    fn new() -> Self {
        Self { keys: KeySet::create().unwrap_or_else(|_| unreachable!()) }
    }
    /// A request packet as the browser builds it; `body: None` is a GET.
    fn packet(&self, device_id: &str, path: &str, body: Option<Value>, session_id: &str, token: Option<&str>) -> Value {
        let request_id = random_uuid();
        let method = if body.is_none() { "GET" } else { "POST" };
        let signed = json!({
            "sessionId": session_id, "accountSessionId": ACCOUNT_SESSION, "requestId": request_id,
            "method": method, "path": path, "body": body.unwrap_or(Value::Null), "timestamp": SystemClock.now_ms(),
        });
        let ordered = Ordered::from_value(&signed);
        let signature = self.keys.sign(&ordered).unwrap_or_default();
        let mut payload = vec![("signed".to_owned(), ordered), ("signature".to_owned(), Ordered::String(signature))];
        if let Some(token) = token {
            payload.insert(0, ("token".to_owned(), Ordered::String(token.into())));
        }
        let text = Ordered::Object(payload).stringify();
        json!({
            "requestId": request_id, "method": "POST", "path": "/web-remote",
            "deviceHeaders": { "x-codevalanche-device-id": device_id }, "bodyBase64": std_b64(text.as_bytes()),
        })
    }
}

fn decode(response: &Value) -> Value {
    let bytes = response["bodyBase64"].as_str().and_then(std_unb64_canonical).unwrap_or_default();
    serde_json::from_slice(&bytes).unwrap_or_default()
}

struct Fixture {
    authority: Arc<Authority>,
    protocol: Arc<Protocol>,
    invitation: OpenedPairing,
    browser: Browser,
    client_fingerprint: String,
    nonce: String,
    offer: Value,
    offered: Value,
    revealed: Value,
    pending: Value,
    calls: Arc<Recorder>,
    verifier: Arc<Verifier>,
}

fn verifier() -> Arc<Verifier> {
    Verifier::with(|| {
        let mut identity = super::test_support::identity();
        identity.expires_at = SystemClock.now_ms() + 60_000;
        Ok(Some(identity))
    })
}

fn system_authority(verifier: &Arc<Verifier>) -> Arc<Authority> {
    let authority = Authority::new(Gate::new(), Some(verifier.clone() as Arc<dyn super::authority::AccountVerifier>), Arc::new(super::test_support::FakePolicy), Arc::new(SystemClock));
    assert!(authority.set_enabled(true).is_ok());
    authority
}

impl Fixture {
    async fn lane(&self, path: &str, body: Value, session_id: &str, token: Option<&str>) -> Value {
        let packet = self.browser.packet(PAIRING_DEVICE, path, Some(body), session_id, token);
        self.protocol.handle_pairing(&packet, None).await
    }
    async fn send(&self, device_id: &str, path: &str, body: Option<Value>) -> (Value, Value) {
        let packet = self.browser.packet(device_id, path, body, device_id, Some("account-token"));
        let response = self.protocol.handle(&packet, None).await;
        (packet, response)
    }
    fn request_id(&self) -> String {
        self.pending["requestId"].as_str().unwrap_or_default().to_owned()
    }
}

async fn setup(confirm: bool) -> Fixture {
    let verifier = verifier();
    let authority = system_authority(&verifier);
    let calls = Arc::new(Recorder::default());
    let protocol = Protocol::new(authority.clone(), "room", "wss://relay.invalid/v1/companion-relay/room", calls.clone());
    let invitation = protocol.open_pairing().await.unwrap_or_else(|e| panic!("{e}"));
    let browser = Browser::new();
    let client_fingerprint = browser.keys.public().fingerprint();
    let nonce = pairing_code::create_nonce();
    let mut f = Fixture {
        authority,
        protocol,
        invitation,
        browser,
        client_fingerprint: client_fingerprint.clone(),
        nonce: nonce.clone(),
        offer: Value::Null,
        offered: Value::Null,
        revealed: Value::Null,
        pending: Value::Null,
        calls,
        verifier,
    };
    let keys = f.browser.keys.public().to_json();
    f.offer = f
        .lane("/web-remote/pair", json!({"keys": keys, "commitment": pairing_code::commitment(&client_fingerprint, &nonce), "browser": "Chrome", "os": "Windows"}), PAIRING_DEVICE, None)
        .await;
    f.offered = decode(&f.offer);
    f.revealed = f.lane("/web-remote/reveal", json!({"nonce": nonce}), PAIRING_DEVICE, None).await;
    f.pending = decode(&f.revealed);
    if confirm && f.revealed["status"] == 202 {
        let id = f.request_id();
        f.lane("/web-remote/confirm", json!({"pendingId": id}), &id, Some("account-token")).await;
    }
    f
}

fn approve(f: &Fixture) {
    let code = f.pending["code"].as_str().unwrap_or_default();
    assert!(f.authority.approve(&f.request_id(), code).is_ok());
}

#[tokio::test]
async fn the_pc_shows_a_short_code_and_only_its_pairing_room_carries_the_pairing_steps() {
    let f = setup(true).await;
    let code = f.invitation.code.clone();
    assert!(code.len() == 9 && code.as_bytes()[4] == b'-' && pairing_code::normalize_code(&code).is_some());
    assert_eq!(f.invitation.lane.url, format!("wss://relay.invalid/v1/companion-relay/{}", f.invitation.lane.room_id));
    assert_eq!(f.protocol.pairing_room().as_deref(), Some(f.invitation.lane.room_id.as_str()));
    let lane = pairing_code::derive_pairing(&code.to_lowercase().replace('-', " "), "owner").ok();
    assert_eq!(f.protocol.pairing_descriptors(), lane.map(|l| vec![l.device]).unwrap_or_default(), "the code alone gives the browser the room and its key");
    assert_eq!(f.offer["status"], 200);
    assert_eq!(f.revealed["status"], 202);
    assert_eq!(f.pending["state"], "matching");
    let id = f.request_id();
    let (_, web) = f.send(&id, "/web-remote/poll", Some(json!({"pendingId": id}))).await;
    assert_eq!(web["status"], 401, "pairing steps are refused in the web room");
}

#[tokio::test]
async fn both_sides_derive_the_matching_code_the_pc_signs_it_with_the_key_the_code_pins() {
    let f = setup(true).await;
    let desktop_keys = PublicKeys::validate(&f.offered["desktopKeys"]).unwrap_or_else(|e| panic!("{e}"));
    let expected = pairing_code::matching_code(&MatchingInput {
        pair_room_id: &f.invitation.lane.room_id,
        room_id: "room",
        desktop_fingerprint: &desktop_keys.fingerprint(),
        client_fingerprint: &f.client_fingerprint,
        desktop_nonce: f.offered["desktopNonce"].as_str().unwrap_or_default(),
        browser_nonce: &f.nonce,
    });
    assert_eq!(f.pending["code"], expected.as_str());
    // The browser reads the attestation from the reply text, as JSON.parse would.
    let attestation = Ordered::from_value(&f.pending["attestation"]);
    let signature = f.pending["desktopSignature"].as_str().unwrap_or_default();
    assert!(keys::verify(&desktop_keys, &attestation, signature));
    assert_eq!(f.pending["attestation"]["body"]["clientFingerprint"], f.client_fingerprint.as_str());
    assert_eq!(f.pending["attestation"]["body"]["code"], f.pending["code"]);
    assert_eq!(f.pending["attestation"]["body"]["url"], "wss://relay.invalid/v1/companion-relay/room");
    let mut changed = f.pending["attestation"].clone();
    changed["body"]["clientFingerprint"] = json!("f".repeat(64));
    assert!(!keys::verify(&desktop_keys, &Ordered::from_value(&changed), signature));
}

#[tokio::test]
async fn a_wrong_reveal_closes_the_code_repeated_bad_steps_close_it_too() {
    let f = setup(false).await;
    let other = Browser::new();
    let packet = other.packet(PAIRING_DEVICE, "/web-remote/pair", Some(json!({"keys": other.keys.public().to_json(), "commitment": "a".repeat(64), "browser": "Chrome", "os": "Windows"})), PAIRING_DEVICE, None);
    assert_eq!(f.protocol.handle_pairing(&packet, None).await["status"], 400, "the code was consumed by the first browser");

    let verifier = verifier();
    let authority = system_authority(&verifier);
    let protocol = Protocol::new(authority.clone(), "room", "wss://relay.invalid/v1/companion-relay/room", Arc::new(Recorder::default()));
    assert!(protocol.open_pairing().await.is_ok());
    let browser = Browser::new();
    let step = |path: &str, body: Value| browser.packet(PAIRING_DEVICE, path, Some(body), PAIRING_DEVICE, None);
    let offer = step("/web-remote/pair", json!({"keys": browser.keys.public().to_json(), "commitment": "b".repeat(64), "browser": "Chrome", "os": "Windows"}));
    assert_eq!(protocol.handle_pairing(&offer, None).await["status"], 200);
    let reveal = step("/web-remote/reveal", json!({"nonce": "c".repeat(64)}));
    assert_eq!(protocol.handle_pairing(&reveal, None).await["status"], 400, "the nonce does not open the commitment");
    assert_eq!(protocol.pairing_room(), None);
    assert!(authority.snapshot().matching.is_empty());
    assert_eq!(verifier.calls.load(Ordering::SeqCst), 0, "no account call before confirm");
}

#[tokio::test]
async fn pending_browser_has_no_access_and_the_pc_cannot_approve_before_the_browser_confirms() {
    let f = setup(false).await;
    assert_eq!(f.verifier.calls.load(Ordering::SeqCst), 0, "no account token was needed or sent so far");
    assert_eq!(f.authority.snapshot().matching.len(), 1);
    assert_eq!(f.authority.snapshot().pending.len(), 0);
    let code = f.pending["code"].as_str().unwrap_or_default().to_owned();
    assert_eq!(f.authority.approve(&f.request_id(), &code).err().map(|e| e.0).as_deref(), Some("web_remote_not_pending"));
    let id = f.request_id();
    let confirmed = f.lane("/web-remote/confirm", json!({"pendingId": id}), &id, Some("account-token")).await;
    assert_eq!(confirmed["status"], 202);
    assert_eq!(f.verifier.calls.load(Ordering::SeqCst), 1);
    assert_eq!(f.authority.snapshot().pending.len(), 1);
    assert_eq!(f.protocol.descriptors().len(), 0);
    let (_, request) = f.send(&id, "/mirror/runs", None).await;
    assert_eq!(request["status"], 401);
    assert_eq!(f.calls.count(), 0);
}

#[tokio::test]
async fn local_approval_enables_an_ecdh_credential_request_proof_and_phone_policy_stay_mandatory() {
    let f = setup(true).await;
    approve(&f);
    let descriptors = f.protocol.descriptors();
    assert_eq!(descriptors.len(), 1);
    assert_eq!(descriptors[0].device_id, f.request_id());
    assert!(!format!("{:?}", descriptors[0]).contains(&descriptors[0].credentials.route_token), "the key material is not printable");
    let id = f.request_id();
    let status = decode(&f.lane("/web-remote/poll", json!({"pendingId": id}), &id, Some("account-token")).await);
    assert_eq!(status["state"], "approved");
    let (_, read) = f.send(&id, "/mirror/runs", None).await;
    assert_eq!(read["status"], 200);
    assert_eq!(decode(&read)["message"], "agent reply");
    assert_eq!(f.calls.0.lock().map(|c| c[0].clone()).unwrap_or_default(), "/api/codevalanche-desktop/agent/runs");
    let (_, forbidden) = f.send(&id, "/companion/browser/dispatch", Some(json!({"operation":"files.delete"}))).await;
    assert_eq!(forbidden["status"], 403);
    assert_eq!(f.calls.count(), 1);
}

#[tokio::test]
async fn repackaged_signed_requests_are_not_executed_a_second_time() {
    let f = setup(true).await;
    approve(&f);
    let (packet, original) = f.send(&f.request_id(), "/mirror/runs", None).await;
    assert_eq!(original["status"], 200);
    let replay = f.protocol.handle(&packet, None).await;
    assert_eq!(replay["status"], 409);
    assert_eq!(f.calls.count(), 1);
}

#[tokio::test]
async fn revocation_removes_routing_credentials_and_denies_reconnect_with_old_proof() {
    let f = setup(true).await;
    approve(&f);
    f.authority.revoke(&f.request_id());
    assert!(!f.protocol.descriptors().iter().any(|d| d.device_id == f.request_id()));
    let (_, request) = f.send(&f.request_id(), "/mirror/runs", None).await;
    assert_eq!(request["status"], 401);
    assert_eq!(f.calls.count(), 0);
}

#[tokio::test]
async fn browser_sign_out_ends_only_that_browser_and_leaves_web_remote_on() {
    let f = setup(true).await;
    approve(&f);
    let id = f.request_id();
    let (_, out) = f.send(&id, "/web-remote/logout", Some(json!({}))).await;
    assert_eq!(out["status"], 200);
    assert!(!f.protocol.descriptors().iter().any(|d| d.device_id == id));
    assert_eq!(f.authority.snapshot().browsers.len(), 1, "the relay key stays until the reply is on its way");
    let (_, after) = f.send(&id, "/mirror/runs", None).await;
    assert_eq!(after["status"], 401);
    // Its relay key goes about a second later, after the reply left. Wait for
    // that task instead of racing it with a sleep of our own: when the timer
    // driver wakes late, both timers fire in one turn and either may run first.
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    while !f.authority.snapshot().browsers.is_empty() && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(f.authority.snapshot().browsers.is_empty());
    assert!(f.authority.snapshot().enabled);
    assert_eq!(f.calls.count(), 0);
}

#[tokio::test]
async fn approved_browser_cannot_request_permission_bypass_through_a_signed_run_start() {
    let f = setup(true).await;
    approve(&f);
    for permission in [json!({"contractId":"claude-code","value":"bypassPermissions"}), json!({"contractId":"codex","value":":danger-full-access"})] {
        let body = json!({"workspaceRoot":"C:/work/project","prompt":"review navigation","modelId":"model_a","nativePermission":permission});
        let (_, result) = f.send(&f.request_id(), "/companion/runs", Some(body)).await;
        assert_eq!(result["status"], 403);
    }
    assert_eq!(f.calls.count(), 0);
}

#[tokio::test]
async fn a_browser_body_in_its_own_key_order_still_proves_itself() {
    // The browser signs JSON.stringify of its own object; the PC must hash the
    // same bytes, not a re-sorted copy.
    let f = setup(true).await;
    approve(&f);
    let id = f.request_id();
    let request_id = random_uuid();
    let text = format!(
        r#"{{"sessionId":"{id}","accountSessionId":"{ACCOUNT_SESSION}","requestId":"{request_id}","method":"POST","path":"/companion/runs/run_1/steer","body":{{"message":"go","zeta":1,"alpha":2}},"timestamp":{}}}"#,
        SystemClock.now_ms()
    );
    let signed = Ordered::parse(&text).unwrap_or(Ordered::Null);
    let signature = f.browser.keys.sign(&signed).unwrap_or_default();
    let payload = format!(r#"{{"token":"account-token","signed":{text},"signature":"{signature}"}}"#);
    let packet = json!({"requestId": request_id, "method":"POST", "path":"/web-remote", "deviceHeaders":{"x-codevalanche-device-id": id}, "bodyBase64": std_b64(payload.as_bytes())});
    assert_eq!(f.protocol.handle(&packet, None).await["status"], 200);
}
