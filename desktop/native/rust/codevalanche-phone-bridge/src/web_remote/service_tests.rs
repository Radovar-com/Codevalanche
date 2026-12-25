//! Port of tests/web-remote-service.test.mjs, with a fake relay link.
use super::active::{self, PidProbe};
use super::authority::{AccountVerifier, DispatchInput, Dispatched, PairingRequest};
use super::codec::{BoxFuture, Result, SystemClock};
use super::phone_dispatch::WebDispatch;
use super::service::{BlockingService, DeviceSource, LinkSpec, OwnerService, RelayAdapter, RelayChannel, RelayConfig, RelayLink, Service, ServiceConfig};
use super::test_support::{FakePolicy, Gate, TestClock, Verifier};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

struct Alive;
impl PidProbe for Alive {
    fn alive(&self, pid: u32) -> Option<bool> {
        Some(pid == std::process::id())
    }
}

struct Channel {
    closed: Arc<AtomicUsize>,
    offline: Arc<AtomicBool>,
}
impl RelayChannel for Channel {
    fn status(&self) -> String {
        "connected".into()
    }
    fn connected(&self) -> bool {
        !self.offline.load(Ordering::SeqCst)
    }
    fn device_revoked(&self, _: &str) {}
    fn refresh_devices(&self) -> BoxFuture<'_, Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn stop(&self) {
        self.closed.fetch_add(1, Ordering::SeqCst);
    }
}

#[derive(Default)]
struct Link {
    started: Mutex<Vec<(LinkSpec, Arc<dyn DeviceSource>)>>,
    closed: Arc<AtomicUsize>,
    offline: Arc<AtomicBool>,
}
impl RelayLink for Link {
    fn start(&self, spec: LinkSpec, _: Arc<dyn RelayAdapter>, devices: Arc<dyn DeviceSource>) -> BoxFuture<'_, Result<Arc<dyn RelayChannel>>> {
        if let Ok(mut started) = self.started.lock() {
            started.push((spec, devices));
        }
        let (closed, offline) = (self.closed.clone(), self.offline.clone());
        Box::pin(async move { Ok(Arc::new(Channel { closed, offline }) as Arc<dyn RelayChannel>) })
    }
}
impl Link {
    fn at(&self, index: usize) -> Option<(LinkSpec, Arc<dyn DeviceSource>)> {
        self.started.lock().ok().and_then(|s| s.get(index).map(|(spec, devices)| (spec.clone(), devices.clone())))
    }
}

struct Nothing;
impl WebDispatch for Nothing {
    fn dispatch(&self, _: DispatchInput) -> BoxFuture<'_, Result<Dispatched>> {
        Box::pin(async { Ok(Dispatched { status: 200, text: "{}".into(), completion: None }) })
    }
}

fn config(root: &std::path::Path, gate: Arc<Gate>, link: Arc<Link>, relay: Option<RelayConfig>) -> ServiceConfig {
    ServiceConfig {
        private_root: Some(root.to_path_buf()),
        relay,
        gate,
        verifier: Some(Verifier::ok() as Arc<dyn AccountVerifier>),
        policy: Arc::new(FakePolicy),
        dispatch: Arc::new(Nothing),
        link,
        clock: Arc::new(SystemClock),
    }
}

fn relay() -> Option<RelayConfig> {
    Some(RelayConfig { url: "wss://relay.invalid/v1/companion-relay/phone-room".into(), room_id: "phone-room".into(), host_token: "h".repeat(43) })
}

#[tokio::test]
async fn off_enable_invitation_registration_disable_and_public_gate_use_no_listener() {
    let root = tempfile::tempdir().unwrap_or_else(|_| unreachable!());
    let gate = Gate::new();
    let link = Arc::new(Link::default());
    let service = Service::new(config(root.path(), gate.clone(), link.clone(), relay()));
    assert!(!service.snapshot().enabled);
    assert_eq!(service.open_pairing().await.err().map(|e| e.0).as_deref(), Some("web_remote_off"));
    assert!(!active::is_active(root.path(), &Alive));
    assert!(service.enable().await.is_ok());
    assert!(service.snapshot().enabled);
    assert!(active::is_active(root.path(), &Alive), "the phone bridge can see that Web remote is on");
    let Some((web, web_devices)) = link.at(0) else { panic!("web room") };
    assert_ne!(web.room_id, "phone-room", "separate derived room must not replace the phone desktop connection");
    assert_ne!(web.host_token, "h".repeat(43));
    assert_eq!(web.host_token, "X6CVfL45vwMtHjIYZCvPlM1FIHrPFpzYIbpExka9VRM", "Node's derived host credential");
    assert_eq!(web.url, format!("wss://relay.invalid/v1/companion-relay/{}", web.room_id));
    assert_eq!(web.replay_store, Some(root.path().join("web-remote-counters.sqlite")));
    let invitation = service.open_pairing().await.unwrap_or_else(|e| panic!("{e}"));
    assert!(super::pairing_code::normalize_code(&invitation.code).is_some() && invitation.code.as_bytes()[4] == b'-');
    let Some((lane, lane_devices)) = link.at(1) else { panic!("pairing room") };
    assert_ne!(lane.room_id, web.room_id, "the code opens its own short-lived room");
    assert_eq!(lane.url, format!("wss://relay.invalid/v1/companion-relay/{}", lane.room_id));
    assert_eq!(lane_devices.devices().len(), 1);
    assert_eq!(web_devices.devices().len(), 0, "the web room carries approved browsers only");
    assert!(!service.state().to_string().contains(&invitation.code));
    service.sign_out_all_browsers();
    assert!(service.snapshot().enabled, "signing browsers out leaves the owner choice to keep Web remote on");
    assert_eq!(lane_devices.devices().len(), 0, "the open code is closed too");
    gate.set_owner("other");
    assert!(!service.snapshot().enabled);
    assert!(!active::is_active(root.path(), &Alive), "turning off clears it for the phone bridge");
    assert!(link.closed.load(Ordering::SeqCst) >= 1);
    service.disable();
    assert!(!service.snapshot().enabled);

    let closed = Gate::new();
    closed.close();
    let public = Service::new(config(root.path(), closed, Arc::new(Link::default()), None));
    assert_eq!(public.enable().await.err().map(|e| e.0).as_deref(), Some("web_remote_build_disabled"));
}

#[tokio::test]
async fn enabling_without_the_phone_links_relay_configuration_stays_off() {
    let root = tempfile::tempdir().unwrap_or_else(|_| unreachable!());
    let link = Arc::new(Link::default());
    for relay in [
        None,
        Some(RelayConfig { url: "wss://relay.invalid/v1/companion-relay/phone-room".into(), room_id: "phone-room".into(), host_token: "short".into() }),
        Some(RelayConfig { url: "https://relay.invalid/v1/companion-relay/phone-room".into(), room_id: "phone-room".into(), host_token: "h".repeat(43) }),
        Some(RelayConfig { url: "wss://relay.invalid/v1/companion-relay/other?x=1".into(), room_id: "phone-room".into(), host_token: "h".repeat(43) }),
    ] {
        let service = Service::new(config(root.path(), Gate::new(), link.clone(), relay));
        assert_eq!(service.enable().await.err().map(|e| e.0).as_deref(), Some("web_remote_configuration_required"));
        assert!(!service.snapshot().enabled, "a failed start leaves the owner's choice off");
    }
    assert!(link.started.lock().map(|s| s.is_empty()).unwrap_or(false));
}

#[test]
fn the_blocking_owner_service_answers_a_synchronous_route() {
    let root = tempfile::tempdir().unwrap_or_else(|_| unreachable!());
    let service = BlockingService::new(config(root.path(), Gate::new(), Arc::new(Link::default()), relay())).unwrap_or_else(|_| unreachable!());
    assert_eq!(service.state()["enabled"], false);
    let state = service.enable().unwrap_or_default();
    assert_eq!(state["enabled"], true);
    assert_eq!(state["relay"], "connected");
    let invitation = service.open_pairing().unwrap_or_default();
    assert!(invitation["code"].is_string() && invitation["expiresAt"].is_i64());
    assert_eq!(invitation.as_object().map(|o| o.len()), Some(2), "the PC screen gets the code only");
    assert_eq!(service.approve("missing", "000000").err().as_deref(), Some("web_remote_not_pending"));
    service.sign_out_all_browsers();
    service.disable();
    assert_eq!(service.state()["enabled"], false);
}

#[tokio::test]
async fn an_approval_given_while_the_relay_reconnects_is_not_reported_as_a_failure() {
    let root = tempfile::tempdir().unwrap_or_else(|_| unreachable!());
    let link = Arc::new(Link::default());
    let clock = TestClock::at(1_000_000);
    let service = Service::new(ServiceConfig { clock, ..config(root.path(), Gate::new(), link.clone(), relay()) });
    assert!(service.enable().await.is_ok());
    let authority = service.authority();
    let nonce = authority.open_pairing().map(|i| i.nonce).unwrap_or_default();
    let pending = authority
        .request_pairing(&PairingRequest {
            invitation: nonce,
            key_fingerprint: "a".repeat(64),
            browser_key_fingerprint: "b".repeat(64),
            browser: "Chrome".into(),
            os: "Windows".into(),
            code: "482917".into(),
        })
        .unwrap_or_else(|e| panic!("{e}"));
    assert!(authority.confirm_pairing(&pending.request_id, "account-token", "account-session", None).await.is_ok());
    link.offline.store(true, Ordering::SeqCst);
    assert_eq!(service.approve(&pending.request_id, "000000").await.err().map(|e| e.0).as_deref(), Some("web_remote_code_mismatch"));
    assert_eq!(service.snapshot().browsers.len(), 0);
    let answer = service.approve(&pending.request_id, &pending.code).await;
    assert_eq!(service.snapshot().browsers.len(), 1, "the browser has access from here on");
    assert_eq!(answer.err().map(|e| e.0), None);
}
