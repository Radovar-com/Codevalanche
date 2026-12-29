//! What the connector store leaves readable, and what a failed save may cost.
use super::*;

/// What the sealing half does; opening always works on a value it sealed.
#[derive(Clone, Copy)]
enum Seals {
    Yes,
    /// Bytes that cannot be opened again, as a truncated answer leaves them.
    Damaged,
    /// The keyring or the Windows key service does not answer.
    Refused,
    /// This machine has no custody at all.
    Absent,
}
struct Custody(Seals);
impl SecretCustody for Custody {
    fn available(&self) -> bool {
        !matches!(self.0, Seals::Absent)
    }
    fn encrypt(&self, text: &str) -> Result<Vec<u8>, String> {
        match self.0 {
            Seals::Yes => Ok([b"sealed".to_vec(), text.bytes().rev().collect()].concat()),
            Seals::Damaged => Ok(b"corrupt ciphertext".to_vec()),
            Seals::Refused | Seals::Absent => Err("secret_custody_service_unavailable".into()),
        }
    }
    fn decrypt(&self, bytes: &[u8]) -> Result<String, String> {
        if matches!(self.0, Seals::Refused | Seals::Absent) {
            return Err("secret_custody_service_unavailable".into());
        }
        let text = bytes.strip_prefix(b"sealed").ok_or("decryption_failed")?;
        String::from_utf8(text.iter().rev().copied().collect()).map_err(|_| "decryption_failed".into())
    }
}

const SECRETS: [(&str, &str); 3] =
    [("accessToken", "s1-access-value"), ("refreshToken", "s1-refresh-value"), ("clientSecret", "s1-client-value")];

fn open_document() -> Value {
    let mut document = legacy();
    let record = &mut document["connectors"]["demo"];
    record["tokenEndpointAuthMethod"] = "client_secret_post".into();
    for (field, value) in SECRETS {
        record[field] = value.into();
    }
    document
}

fn with(root: &Path, seals: Seals) -> Context {
    let mut c = context(root, vec![]);
    c.custody = Arc::new(Custody(seals));
    c
}

fn raw(c: &Context) -> String {
    std::fs::read_to_string(store_path(c)).unwrap()
}

fn assert_whole(c: &Context) {
    let records = read_store(c).unwrap();
    for (field, value) in SECRETS {
        assert_eq!(records["demo"][field], value);
    }
}

#[test]
fn a_store_an_older_build_left_readable_is_sealed_on_the_first_read_that_can() {
    let root = tempfile::tempdir().unwrap();
    crate::storage::write_json_atomic(&store_path(&with(root.path(), Seals::Yes)), &open_document()).unwrap();
    let before = raw(&with(root.path(), Seals::Yes));
    // A migration that cannot seal, or not verify, loses nothing and changes nothing.
    for seals in [Seals::Refused, Seals::Damaged, Seals::Absent] {
        let c = with(root.path(), seals);
        assert_whole(&c);
        assert_eq!(raw(&c), before);
    }
    let c = with(root.path(), Seals::Yes);
    for _ in 0..2 {
        assert_whole(&c);
        let after = raw(&c);
        for (field, value) in SECRETS {
            assert!(!after.contains(value), "{field} is readable in the file");
        }
        // What is not secret stays legible.
        let record: Value = serde_json::from_str::<Value>(&after).unwrap()["connectors"]["demo"].clone();
        assert_eq!(record["clientId"], "demo");
        assert!(record["accessToken"]["encryptedBase64"].is_string());
    }
}

#[test]
fn a_save_that_cannot_be_sealed_and_read_back_never_replaces_the_store() {
    let root = tempfile::tempdir().unwrap();
    let services = Services::new();
    let mut replacement = open_document()["connectors"]["demo"].clone();
    replacement["accessToken"] = "replacement-value".into();
    for sealed in [false, true] {
        let c = with(root.path(), Seals::Yes);
        crate::storage::write_json_atomic(&store_path(&c), &open_document()).unwrap();
        if sealed {
            assert_whole(&c);
        }
        let before = raw(&c);
        for seals in [Seals::Refused, Seals::Damaged] {
            let c = with(root.path(), seals);
            assert!(services.store_connector(&c, "demo", replacement.clone()).is_err());
            assert_eq!(raw(&c), before);
        }
        assert_whole(&c);
    }
    // A key service that is down says nothing about the values it sealed.
    let down = with(root.path(), Seals::Refused);
    assert_eq!(read_store(&down), Err("unreadable".into()));
}

#[test]
fn a_machine_without_custody_keeps_its_sign_in_as_older_builds_did() {
    let root = tempfile::tempdir().unwrap();
    let c = with(root.path(), Seals::Absent);
    let record = open_document()["connectors"]["demo"].clone();
    Services::new().store_connector(&c, "demo", record).unwrap();
    assert_whole(&c);
    assert!(raw(&c).contains("s1-access-value"));
}

/// From here on this thread's `fsync` and `fdatasync` answer EIO, as a failing disk does.
#[cfg(target_os = "linux")]
fn refuse_syncs() {
    let step = |code: u32, jt, jf, k| libc::sock_filter { code: code as u16, jt, jf, k };
    let mut steps = [
        step(libc::BPF_LD | libc::BPF_W | libc::BPF_ABS, 0, 0, 0),
        step(libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K, 1, 0, libc::SYS_fsync as u32),
        step(libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K, 0, 1, libc::SYS_fdatasync as u32),
        step(libc::BPF_RET | libc::BPF_K, 0, 0, libc::SECCOMP_RET_ERRNO | libc::EIO as u32),
        step(libc::BPF_RET | libc::BPF_K, 0, 0, libc::SECCOMP_RET_ALLOW),
    ];
    let program = libc::sock_fprog { len: steps.len() as u16, filter: steps.as_mut_ptr() };
    // SAFETY: `program` and its steps outlive the call; the filter binds this thread only.
    unsafe {
        assert_eq!(libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), 0);
        assert_eq!(libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &program), 0);
    }
}

#[cfg(target_os = "linux")]
#[test]
fn a_sign_in_that_did_not_reach_the_disk_never_replaces_the_store() {
    let root = tempfile::tempdir().unwrap();
    let c = with(root.path(), Seals::Yes);
    let services = Services::new();
    let record = open_document()["connectors"]["demo"].clone();
    services.store_connector(&c, "demo", record.clone()).unwrap();
    let before = raw(&c);
    std::thread::scope(|threads| {
        threads.spawn(|| {
            refuse_syncs();
            let mut next = record.clone();
            next["accessToken"] = "replacement-value".into();
            assert!(services.store_connector(&c, "demo", next).is_err());
        });
    });
    assert_eq!(raw(&c), before, "the store was replaced before its bytes were on disk");
    assert_whole(&c);
}
