//! The real `codevalanche-engine-control` binary answers the identity
//! challenge only for the key its starter gave it, and never publishes that
//! key: not on the wire, not in `engine.lock`, not to a child.
use codevalanche_loopback_http::proof;
use serde_json::Value;
use std::io::{BufRead, BufReader};
use std::net::{SocketAddr, TcpListener};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

struct Engine {
    child: Child,
    root: PathBuf,
    port: u16,
}
impl Drop for Engine {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.root);
    }
}
impl Engine {
    fn start(key: Option<&str>) -> Engine {
        let port = {
            let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            listener.local_addr().unwrap().port()
        };
        let root = std::env::temp_dir().join(format!("cec-proof-{}-{port}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let mut command = Command::new(env!("CARGO_BIN_EXE_codevalanche-engine-control"));
        command
            .env("CODEVALANCHE_DESKTOP_USER_DATA_DIR", &root)
            .env("CODEVALANCHE_MANAGED_ENGINE_PORT", port.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(key) = key {
            command.env(proof::KEY_ENV, key);
        }
        let mut child = command.spawn().expect("engine-control spawns");
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).expect("startup line");
        assert!(line.contains("codevalanche-engine-control-ready"), "{line}");
        Engine { child, root, port }
    }
    fn address(&self) -> SocketAddr {
        SocketAddr::from(([127, 0, 0, 1], self.port))
    }
    fn lock_text(&self) -> String {
        std::fs::read_to_string(self.root.join("codevalanche-engine").join("engine.lock")).unwrap()
    }
}

const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef";
const CHALLENGE: &str = "fedcba9876543210fedcba9876543210fedcba98";

#[test]
fn the_engine_proves_itself_with_the_key_its_starter_gave_it() {
    let engine = Engine::start(Some(KEY));
    assert_eq!(proof::prove(engine.address(), KEY, CHALLENGE, Duration::from_secs(3)), Ok(()));
    // Another key (an impostor's guess) does not verify against this engine.
    assert_eq!(
        proof::prove(engine.address(), &"z".repeat(48), CHALLENGE, Duration::from_secs(3)),
        Err(proof::Refusal::ProofMissing)
    );
    // The proof is never in the lock, and the lock's token is not the key.
    let lock: Value = serde_json::from_str(&engine.lock_text()).unwrap();
    assert!(!engine.lock_text().contains(KEY));
    assert_ne!(lock["token"], KEY);
}

#[test]
fn an_engine_started_without_a_key_proves_nothing() {
    let engine = Engine::start(None);
    assert_eq!(proof::prove(engine.address(), KEY, CHALLENGE, Duration::from_secs(3)), Err(proof::Refusal::ProofMissing));
}

#[test]
fn the_refusal_stays_what_it_was_and_a_malformed_challenge_gets_no_proof() {
    let engine = Engine::start(Some(KEY));
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(3)).build();
    let url = format!("http://127.0.0.1:{}/api/health", engine.port);
    // No challenge: the plain 401, no proof header.
    let ureq::Error::Status(status, response) = agent.get(&url).call().unwrap_err() else { panic!("expected a status") };
    assert_eq!(status, 401);
    assert!(response.header(proof::PROOF_HEADER).is_none());
    let body: Value = serde_json::from_str(&response.into_string().unwrap()).unwrap();
    assert_eq!(body["error"], "engine_unauthorized");
    // A challenge that is too short to be random: no proof either.
    let ureq::Error::Status(_, response) = agent.get(&url).set(proof::CHALLENGE_HEADER, "abc").call().unwrap_err() else { panic!() };
    assert!(response.header(proof::PROOF_HEADER).is_none());
    // A proper challenge on a route other than the health read: no proof.
    let tags = format!("http://127.0.0.1:{}/api/tags", engine.port);
    let ureq::Error::Status(_, response) = agent.get(&tags).set(proof::CHALLENGE_HEADER, CHALLENGE).call().unwrap_err() else { panic!() };
    assert!(response.header(proof::PROOF_HEADER).is_none());
}
