use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use codevalanche_desktop_shell::commands::authorities::account_auth::{
    AccountAuthAuthorityImpl, AccountAuthBackend, AccountAuthCapabilities, AccountAuthConfig,
    AuthProgress, CancellationToken,
};
use serde_json::{json, Value};

fn account_ref(fill: char) -> String {
    format!("acct_{}", fill.to_string().repeat(43))
}

fn user(name: &str) -> Value {
    json!({
        "userId": format!("user-{name}"),
        "tenantId": "tenant-1",
        "displayName": name,
        "email": format!("{}@example.test", name.to_ascii_lowercase()),
        "avatarUrl": Value::Null,
        "roles": ["member"],
        "issuer": "https://accounts.example.test/realms/codevalanche",
        "created": false,
    })
}

fn configured_capabilities() -> AccountAuthCapabilities {
    AccountAuthCapabilities {
        accounts: "configured",
        signup: true,
        google: true,
        apple: false,
        github: true,
        local_fallback: true,
    }
}

#[derive(Clone)]
struct SignInGate {
    entered: mpsc::Sender<()>,
    release: Arc<Mutex<mpsc::Receiver<()>>>,
    result: Value,
}

struct FakeBackend {
    capabilities: AccountAuthCapabilities,
    gate: Mutex<Option<SignInGate>>,
    sign_out_calls: AtomicUsize,
    switched_to: Mutex<Vec<String>>,
    listed_accounts: RwLock<Value>,
}

impl FakeBackend {
    fn immediate() -> Arc<Self> {
        Arc::new(Self {
            capabilities: configured_capabilities(),
            gate: Mutex::new(None),
            sign_out_calls: AtomicUsize::new(0),
            switched_to: Mutex::new(Vec::new()),
            listed_accounts: RwLock::new(json!({
                "ok": true,
                "activeAccountRef": account_ref('A'),
                "accounts": [
                    { "accountRef": account_ref('A'), "active": true },
                    { "accountRef": account_ref('B'), "active": false },
                ],
            })),
        })
    }

    fn gated(result: Value) -> (Arc<Self>, mpsc::Receiver<()>, mpsc::Sender<()>) {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let backend = Arc::new(Self {
            capabilities: configured_capabilities(),
            gate: Mutex::new(Some(SignInGate {
                entered: entered_tx,
                release: Arc::new(Mutex::new(release_rx)),
                result,
            })),
            sign_out_calls: AtomicUsize::new(0),
            switched_to: Mutex::new(Vec::new()),
            listed_accounts: RwLock::new(json!({
                "ok": true,
                "activeAccountRef": Value::Null,
                "accounts": [],
            })),
        });
        (backend, entered_rx, release_tx)
    }
}

impl AccountAuthBackend for FakeBackend {
    fn capabilities(&self) -> AccountAuthCapabilities {
        self.capabilities.clone()
    }

    fn list_accounts(&self) -> Value {
        self.listed_accounts.read().expect("account list").clone()
    }

    fn sign_in(
        &self,
        _mode: &str,
        cancellation: &CancellationToken,
        progress: &mut dyn FnMut(AuthProgress),
    ) -> Result<Value, String> {
        progress(AuthProgress::Exchanging);
        let gate = self.gate.lock().expect("gate").clone();
        if let Some(gate) = gate {
            gate.entered.send(()).expect("test waiting");
            gate.release
                .lock()
                .expect("release gate")
                .recv_timeout(Duration::from_secs(5))
                .expect("test released sign-in");
            // Deliberately return success even after cancellation. The state
            // machine, not this fake, must suppress a stale completion.
            let _ = cancellation.is_cancelled();
            return Ok(gate.result);
        }
        progress(AuthProgress::Admitting);
        Ok(user("Ada"))
    }

    fn sign_out(&self) -> Result<(), String> {
        self.sign_out_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn switch_account(
        &self,
        account_ref: &str,
        _progress: &mut dyn FnMut(AuthProgress),
    ) -> Result<Value, String> {
        self.switched_to
            .lock()
            .expect("switch calls")
            .push(account_ref.to_owned());
        Ok(user("Grace"))
    }
}

struct CapturedFrames {
    frames: RwLock<Vec<Value>>,
    notifications: Mutex<mpsc::Receiver<()>>,
}

impl CapturedFrames {
    fn read(&self) -> std::sync::LockResult<std::sync::RwLockReadGuard<'_, Vec<Value>>> {
        self.frames.read()
    }

    fn wait_for(&self, predicate: impl Fn(&[Value]) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(2);
        let notifications = self.notifications.lock().expect("frame notifications");
        loop {
            if predicate(&self.read().expect("frames")) {
                return;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(
                notifications.recv_timeout(remaining).is_ok(),
                "timed out waiting for captured publication: {:?}",
                self.read().expect("frames"),
            );
        }
    }
}

fn authority(
    backend: Arc<dyn AccountAuthBackend>,
) -> (AccountAuthAuthorityImpl, Arc<CapturedFrames>) {
    let (notify, notifications) = mpsc::channel();
    let frames = Arc::new(CapturedFrames {
        frames: RwLock::new(Vec::new()),
        notifications: Mutex::new(notifications),
    });
    let target = Arc::clone(&frames);
    let authority = AccountAuthAuthorityImpl::new(AccountAuthConfig::with_backend(
        backend,
        Arc::new(move |frame| {
            target.frames.write().expect("frames").push(frame);
            let _ = notify.send(());
        }),
    ));
    (authority, frames)
}

fn wait_for_phase(authority: &AccountAuthAuthorityImpl, phase: &str) -> Value {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let answer = authority.invoke("accountAuth.getState", &Value::Null);
        if answer["state"]["phase"] == json!(phase) {
            return answer;
        }
        assert!(Instant::now() < deadline, "timed out waiting for {phase}: {answer}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn start_publishes_bare_progress_frames_and_finishes_without_credentials() {
    let (authority, frames) = authority(FakeBackend::immediate());

    let started = authority.invoke("accountAuth.start", &json!("signin"));
    assert_eq!(started["ok"], json!(true));
    assert_eq!(started["state"]["phase"], json!("waiting_browser"));
    let finished = wait_for_phase(&authority, "success");
    assert_eq!(finished["state"]["mode"], json!("signin"));
    assert_eq!(finished["state"]["user"]["displayName"], json!("Ada"));

    let frames = frames.read().expect("frames").clone();
    let phases: Vec<&str> = frames
        .iter()
        .map(|frame| frame["phase"].as_str().expect("bare state frame"))
        .collect();
    assert_eq!(phases, ["waiting_browser", "exchanging", "admitting", "success"]);
    let rendered = Value::Array(frames).to_string();
    for forbidden in ["accessToken", "refreshToken", "idToken", "codeVerifier", "grantCode"] {
        assert!(!rendered.contains(forbidden), "{forbidden} crossed onState");
    }
}

#[test]
fn cancel_returns_idle_and_a_late_sign_in_completion_cannot_restore_success() {
    let (backend, entered, release) = FakeBackend::gated(user("Late"));
    let (authority, frames) = authority(backend);

    let started = authority.invoke("accountAuth.start", &json!("signin"));
    assert_eq!(started["state"]["phase"], json!("waiting_browser"));
    entered
        .recv_timeout(Duration::from_secs(5))
        .expect("worker entered sign-in");

    let cancelled = authority.invoke("accountAuth.cancel", &Value::Null);
    assert_eq!(cancelled["state"]["phase"], json!("idle"));
    assert_eq!(cancelled["state"]["errorCode"], Value::Null);
    release.send(()).expect("release stale worker");
    std::thread::sleep(Duration::from_millis(50));

    let after = authority.invoke("accountAuth.getState", &Value::Null);
    assert_eq!(after["state"]["phase"], json!("idle"));
    assert_eq!(after["state"]["user"], Value::Null);
    assert_eq!(
        frames.read().expect("frames").last().expect("cancel frame")["phase"],
        json!("idle")
    );
}

#[test]
fn sign_out_invokes_the_backend_and_publishes_an_empty_idle_identity() {
    let backend = FakeBackend::immediate();
    let (authority, frames) = authority(backend.clone());
    authority.invoke("accountAuth.start", &json!("signin"));
    wait_for_phase(&authority, "success");

    let signed_out = authority.invoke("accountAuth.signOut", &Value::Null);
    assert_eq!(signed_out["state"]["phase"], json!("idle"));
    assert_eq!(signed_out["state"]["mode"], Value::Null);
    assert_eq!(signed_out["state"]["user"], Value::Null);
    assert_eq!(backend.sign_out_calls.load(Ordering::SeqCst), 1);
    frames.wait_for(|captured| captured.last().is_some_and(|frame| frame["phase"] == json!("idle")));
    assert_eq!(
        frames.read().expect("frames").last().expect("sign-out frame")["phase"],
        json!("idle")
    );
}

#[test]
fn switch_account_checks_the_list_then_publishes_admitting_and_success() {
    let backend = FakeBackend::immediate();
    let (authority, frames) = authority(backend.clone());
    let target = account_ref('B');

    let switched = authority.invoke(
        "accountAuth.switchAccount",
        &json!({ "accountRef": target }),
    );
    assert_eq!(switched["state"]["phase"], json!("success"));
    assert_eq!(switched["state"]["mode"], json!("switch"));
    assert_eq!(switched["state"]["user"]["displayName"], json!("Grace"));
    assert_eq!(
        backend.switched_to.lock().expect("switch calls").as_slice(),
        [account_ref('B')]
    );
    frames.wait_for(|captured| captured.last().is_some_and(|frame| frame["phase"] == json!("success")));
    let phases: Vec<String> = frames
        .read()
        .expect("frames")
        .iter()
        .map(|frame| frame["phase"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(phases, ["admitting", "success"]);

    let missing = authority.invoke(
        "accountAuth.switchAccount",
        &json!({ "accountRef": account_ref('Z') }),
    );
    assert_eq!(missing["state"]["phase"], json!("error"));
    assert_eq!(missing["state"]["errorCode"], json!("account_not_found"));
    assert_eq!(backend.switched_to.lock().expect("switch calls").len(), 1);
}
