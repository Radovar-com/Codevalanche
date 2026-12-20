//! Identity proof for the managed local engine's loopback port.
//!
//! The same idea as the sidecar's health challenge (`bootstrap.rs`,
//! `probe_health_scoped`): before any secret is sent to a port, the process
//! behind it proves it is the one the app started. The app picks a per-launch
//! key and hands it to the engine at spawn; the engine answers a random
//! challenge with `HMAC-SHA256(key, "codevalanche-engine-health-v1\0" +
//! challenge)`. A program that took the port while the engine was down never
//! saw the key, so it cannot answer, and receives nothing.
//!
//! The key is not the engine token and is never written to `engine.lock`.
//! The label is this domain's own: a sidecar proof can never stand for an
//! engine proof, nor the other way round.
use codevalanche_sha256::Sha256;
use std::{
    collections::HashMap,
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    sync::Mutex,
    time::{Duration, Instant},
};

pub const CHALLENGE_HEADER: &str = "x-codevalanche-engine-health-challenge";
pub const PROOF_HEADER: &str = "x-codevalanche-engine-health-proof";
/// The environment name that carries the per-launch key into the engine.
pub const KEY_ENV: &str = "CODEVALANCHE_ENGINE_PROOF_KEY";
pub const PROOF_CONTEXT: &[u8] = b"codevalanche-engine-health-v1\0";
/// A challenge or key shorter than this is not random enough to mean anything.
pub const MIN_SECRET_CHARS: usize = 32;
pub const MAX_CHALLENGE_CHARS: usize = 128;
const HEADERS_MAX_BYTES: usize = 16 * 1024;

fn hmac_sha256(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        let mut hasher = Sha256::new();
        hasher.update(key);
        block[..32].copy_from_slice(&hasher.finalize());
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(&block.map(|byte| byte ^ 0x36));
    for part in parts {
        inner.update(part);
    }
    let inner = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(&block.map(|byte| byte ^ 0x5c));
    outer.update(&inner);
    outer.finalize()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The proof the engine presents for a challenge: lowercase hex.
pub fn proof(key: &str, challenge: &str) -> String {
    hex(&hmac_sha256(key.as_bytes(), &[PROOF_CONTEXT, challenge.as_bytes()]))
}

/// Constant-time comparison of a presented proof with the expected one.
pub fn proof_matches(key: &str, challenge: &str, presented: &str) -> bool {
    let expected = proof(key, challenge);
    let (a, b) = (expected.as_bytes(), presented.trim().as_bytes());
    let mut difference = (a.len() ^ b.len()) as u8 | ((a.len() ^ b.len()) >> 8) as u8;
    for (index, &expected_byte) in a.iter().enumerate() {
        difference |= expected_byte ^ b.get(index).copied().unwrap_or(0);
    }
    difference == 0
}

/// A challenge worth answering: printable URL-safe characters, long enough,
/// bounded. The engine answers nothing else.
pub fn challenge_acceptable(challenge: &str) -> bool {
    (MIN_SECRET_CHARS..=MAX_CHALLENGE_CHARS).contains(&challenge.len())
        && challenge.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// A key worth keeping.
pub fn key_acceptable(key: &str) -> bool {
    key.len() >= MIN_SECRET_CHARS && key.len() <= 256 && key.bytes().all(|byte| byte.is_ascii_graphic())
}

// ---------------------------------------------------------------------------
// The keys this process gave its engines, by port.
// ---------------------------------------------------------------------------

static KEYS: Mutex<Option<HashMap<u16, String>>> = Mutex::new(None);

/// Remember the key this process gave the engine it started on `port`.
pub fn register_key(port: u16, key: &str) {
    KEYS.lock().unwrap_or_else(|p| p.into_inner()).get_or_insert_with(HashMap::new).insert(port, key.to_owned());
}
/// The key of the engine this process started on `port`, if it started one.
pub fn key_for(port: u16) -> Option<String> {
    KEYS.lock().unwrap_or_else(|p| p.into_inner()).as_ref()?.get(&port).cloned()
}
pub fn forget_key(port: u16) {
    if let Some(map) = KEYS.lock().unwrap_or_else(|p| p.into_inner()).as_mut() {
        map.remove(&port);
    }
}

// ---------------------------------------------------------------------------
// The challenge over a plain socket, for senders that hold no transport.
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// This process started no engine on the port: nothing to prove with.
    NoKey,
    Unreachable,
    /// The port answered, without the proof.
    ProofMissing,
}

/// What a response must show for `challenge` to be answered by the engine.
pub fn answered(key: &str, challenge: &str, presented: Option<&str>) -> bool {
    presented.is_some_and(|value| proof_matches(key, challenge, value))
}

/// One unauthenticated `GET /api/health` carrying `challenge`, read up to the
/// end of the response head: `Ok` only when the proof header is the engine's.
/// No credential of any kind is sent.
pub fn prove(address: SocketAddr, key: &str, challenge: &str, timeout: Duration) -> Result<(), Refusal> {
    let deadline = Instant::now() + timeout;
    let mut stream = TcpStream::connect_timeout(&address, timeout).map_err(|_| Refusal::Unreachable)?;
    let remaining = |deadline: Instant| deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
    let _ = stream.set_write_timeout(Some(remaining(deadline)));
    let request = format!(
        "GET /api/health HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\nAccept: */*\r\n{CHALLENGE_HEADER}: {challenge}\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).map_err(|_| Refusal::Unreachable)?;
    let mut head = Vec::with_capacity(512);
    loop {
        if Instant::now() >= deadline {
            return Err(Refusal::ProofMissing);
        }
        let _ = stream.set_read_timeout(Some(remaining(deadline)));
        let mut byte = [0u8; 1];
        match stream.read(&mut byte) {
            Ok(1) => head.push(byte[0]),
            _ => break,
        }
        if head.len() >= HEADERS_MAX_BYTES {
            return Err(Refusal::ProofMissing);
        }
        if head.ends_with(b"\r\n\r\n") || head.ends_with(b"\n\n") {
            break;
        }
    }
    let head = String::from_utf8_lossy(&head);
    let presented = head.lines().skip(1).find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.trim().eq_ignore_ascii_case(PROOF_HEADER).then(|| value.trim().to_owned())
    });
    if answered(key, challenge, presented.as_deref()) { Ok(()) } else { Err(Refusal::ProofMissing) }
}

/// `prove` with the key this process registered for the address's port.
pub fn prove_registered(address: SocketAddr, challenge: &str, timeout: Duration) -> Result<(), Refusal> {
    let key = key_for(address.port()).ok_or(Refusal::NoKey)?;
    prove(address, &key, challenge, timeout)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_matches_rfc4231_vectors() {
        // RFC 4231 test case 1 and 2, and a key longer than the block (case 6).
        assert_eq!(hex(&hmac_sha256(&[0x0b; 20], &[b"Hi There"])), "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");
        assert_eq!(hex(&hmac_sha256(b"Jefe", &[b"what do ya want ", b"for nothing?"])), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
        assert_eq!(
            hex(&hmac_sha256(&[0xaa; 131], &[b"Test Using Larger Than Block-Size Key - Hash Key First"])),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn the_proof_is_bound_to_key_challenge_and_label() {
        let (key, challenge) = ("k".repeat(32), "c".repeat(32));
        let good = proof(&key, &challenge);
        assert!(proof_matches(&key, &challenge, &good));
        assert!(!proof_matches(&"x".repeat(32), &challenge, &good));
        assert!(!proof_matches(&key, &"d".repeat(32), &good));
        assert!(!proof_matches(&key, &challenge, &good[..63]));
        assert!(!proof_matches(&key, &challenge, ""));
        // The sidecar's label gives a different value: the domains never mix.
        let sidecar = hex(&hmac_sha256(key.as_bytes(), &[b"codevalanche-sidecar-health-v1\0", challenge.as_bytes()]));
        assert_ne!(sidecar, good);
    }

    #[test]
    fn challenge_and_key_shapes() {
        assert!(challenge_acceptable(&"a".repeat(64)));
        assert!(!challenge_acceptable("short"));
        assert!(!challenge_acceptable(&"a".repeat(129)));
        assert!(!challenge_acceptable(&format!("{} \r\nx: y", "a".repeat(40))));
        assert!(key_acceptable(&"k".repeat(64)));
        assert!(!key_acceptable("short"));
    }

    #[test]
    fn the_registry_is_per_port() {
        register_key(61001, &"a".repeat(40));
        assert_eq!(key_for(61001).as_deref(), Some("a".repeat(40).as_str()));
        assert_eq!(key_for(61002), None);
        forget_key(61001);
        assert_eq!(key_for(61001), None);
    }
}
