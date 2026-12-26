use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use rcgen::{CertificateParams, DistinguishedName, DnType, KeyPair, PublicKeyData};
use sha2::{Digest, Sha256};

use crate::contract::{
    BridgeTlsErrorV1, BridgeTlsResult, EnsuredCertificateV1, CERTIFICATE_VALIDITY_DAYS,
    MAX_PEM_BYTES,
};

const CERT_FILE: &str = "codevalanche-bridge-tls.cert.pem";
const KEY_FILE: &str = "codevalanche-bridge-tls.key.pem";
const LOCK_FILE: &str = "codevalanche-bridge-tls.lock";
const LOCK_TIMEOUT: Duration = Duration::from_secs(5);
/// A backup or a virus scan holds a file for moments.
const READ_RETRY_WAITS: [Duration; 3] =
    [Duration::from_millis(50), Duration::from_millis(100), Duration::from_millis(200)];
const CERTIFICATE_COMMON_NAME: &str = "Codevalanche Desktop Bridge";

/// Per-installation TLS identity store. One key + self-signed certificate pair
/// under an absolute state root; `ensure` loads the stored pair when it is
/// intact and mints a fresh one otherwise. The private key never leaves the
/// state root — callers receive paths and the SPKI fingerprint only.
#[derive(Clone, Debug)]
pub struct CertificateStore {
    root: PathBuf,
    cert_path: PathBuf,
    key_path: PathBuf,
    lock_path: PathBuf,
}

impl CertificateStore {
    pub fn open(root: &Path) -> BridgeTlsResult<Self> {
        if !root.is_absolute() {
            return Err(BridgeTlsErrorV1::RootNotAbsolute(
                "state root must be an absolute launch argument".into(),
            ));
        }
        fs::create_dir_all(root).map_err(io_error)?;
        let canonical = fs::canonicalize(root).map_err(io_error)?;
        if !canonical.is_absolute() || !canonical.is_dir() {
            return Err(BridgeTlsErrorV1::RootNotAbsolute(
                "state root must resolve to an absolute directory".into(),
            ));
        }
        Ok(Self {
            cert_path: canonical.join(CERT_FILE),
            key_path: canonical.join(KEY_FILE),
            lock_path: canonical.join(LOCK_FILE),
            root: canonical,
        })
    }

    /// The canonical absolute state root the pair lives under.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Load-or-create, under the store lock. A pair that fails ANY validation
    /// step (absent file, oversized file, unparseable key, unparseable
    /// certificate, certificate that does not embed this key's
    /// SubjectPublicKeyInfo) is replaced with a freshly minted one and the NEW
    /// fingerprint is reported — never a fingerprint the served certificate
    /// would not match. A file that is there but cannot be read right now is an
    /// error: every paired phone pins the key it holds.
    pub fn ensure(&self) -> BridgeTlsResult<EnsuredCertificateV1> {
        let _lock = FileLock::acquire(&self.lock_path, LOCK_TIMEOUT)?;
        if let Some(reloaded) = self.load_intact_pair()? {
            return Ok(reloaded);
        }
        self.generate_and_persist()
    }

    /// The stored pair, when every validation step passes; None means "mint a
    /// new one": a file is absent or its content is not usable. A failed read
    /// says nothing about the content, so it is an error instead.
    fn load_intact_pair(&self) -> BridgeTlsResult<Option<EnsuredCertificateV1>> {
        let key_pem = read_bounded_text(&self.key_path).map_err(unreadable)?;
        let cert_pem = read_bounded_text(&self.cert_path).map_err(unreadable)?;
        Ok(key_pem.zip(cert_pem).and_then(|(key, cert)| self.intact_pair(&key, &cert)))
    }

    fn intact_pair(&self, key_pem: &str, cert_pem: &str) -> Option<EnsuredCertificateV1> {
        let key_pair = KeyPair::from_pem(key_pem).ok()?;
        let spki_der = key_pair.subject_public_key_info();
        let cert_block = pem::parse(cert_pem.as_bytes()).ok()?;
        if cert_block.tag() != "CERTIFICATE" {
            return None;
        }
        // The certificate embeds the SubjectPublicKeyInfo structure verbatim,
        // so the stored key's SPKI DER must appear inside the certificate DER
        // byte-for-byte. A pair whose halves disagree is corrupt: serving that
        // certificate while publishing this key's fingerprint would make every
        // pinning phone refuse the connection.
        if !contains_bytes(cert_block.contents(), &spki_der) {
            return None;
        }
        Some(EnsuredCertificateV1 {
            cert_pem_path: self.cert_path.clone(),
            key_pem_path: self.key_path.clone(),
            spki_sha256_base64: spki_sha256_base64(&spki_der),
            created: false,
        })
    }

    fn generate_and_persist(&self) -> BridgeTlsResult<EnsuredCertificateV1> {
        let key_pair = KeyPair::generate().map_err(generate_error)?;
        // No SANs on purpose: the phone pins the SPKI fingerprint from the
        // pairing payload, not a hostname, so names would only go stale as the
        // desktop's LAN addresses change.
        let mut params =
            CertificateParams::new(Vec::<String>::new()).map_err(generate_error)?;
        let mut distinguished_name = DistinguishedName::new();
        distinguished_name.push(DnType::CommonName, CERTIFICATE_COMMON_NAME);
        params.distinguished_name = distinguished_name;
        let now = time::OffsetDateTime::now_utc();
        // A day of backdating absorbs clock skew between desktop and phone.
        params.not_before = now - time::Duration::days(1);
        params.not_after = now + time::Duration::days(CERTIFICATE_VALIDITY_DAYS);
        let certificate = params.self_signed(&key_pair).map_err(generate_error)?;

        codevalanche_fs_atomic::atomic::replace_private_file(&self.key_path, key_pair.serialize_pem().as_bytes())
            .map_err(|error| BridgeTlsErrorV1::StoreIo(error.to_string()))?;
        codevalanche_fs_atomic::atomic::replace_file(&self.cert_path, certificate.pem().as_bytes())
            .map_err(|error| BridgeTlsErrorV1::StoreIo(error.to_string()))?;

        Ok(EnsuredCertificateV1 {
            cert_pem_path: self.cert_path.clone(),
            key_pem_path: self.key_path.clone(),
            spki_sha256_base64: spki_sha256_base64(&key_pair.subject_public_key_info()),
            created: true,
        })
    }

}

/// SHA-256 over the SubjectPublicKeyInfo DER, standard base64 with padding —
/// the exact `pin-sha256` value iOS (TrustKit et al.) and OkHttp pin against.
pub fn spki_sha256_base64(spki_der: &[u8]) -> String {
    let digest = Sha256::digest(spki_der);
    BASE64_STANDARD.encode(digest)
}

fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|window| window == needle)
}

/// Bounded whole-file read; None for an absent file and for anything that is
/// not a small regular text file.
fn read_bounded_text(path: &Path) -> std::io::Result<Option<String>> {
    let read = || -> std::io::Result<Option<String>> {
        let metadata = fs::metadata(path)?;
        if !metadata.is_file() || metadata.len() > MAX_PEM_BYTES as u64 {
            return Ok(None);
        }
        read_bounded_text_from(File::open(path)?, metadata.len())
    };
    let mut waits = READ_RETRY_WAITS.iter();
    loop {
        match read() {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => match waits.next() {
                Some(wait) => std::thread::sleep(*wait),
                None => return Err(error),
            },
            outcome => return outcome,
        }
    }
}

fn read_bounded_text_from(reader: impl Read, metadata_len: u64) -> std::io::Result<Option<String>> {
    if metadata_len > MAX_PEM_BYTES as u64 {
        return Ok(None);
    }
    let mut text = String::new();
    // Metadata is only a snapshot; limit the read even if this file grows.
    match reader.take(MAX_PEM_BYTES as u64 + 1).read_to_string(&mut text) {
        Ok(_) => Ok((text.len() <= MAX_PEM_BYTES).then_some(text)),
        // Not UTF-8, so not a PEM.
        Err(error) if error.kind() == std::io::ErrorKind::InvalidData => Ok(None),
        Err(error) => Err(error),
    }
}

fn io_error(error: std::io::Error) -> BridgeTlsErrorV1 {
    BridgeTlsErrorV1::StoreIo(error.to_string())
}

fn unreadable(error: std::io::Error) -> BridgeTlsErrorV1 {
    BridgeTlsErrorV1::IdentityUnreadable(error.to_string())
}

fn generate_error(error: rcgen::Error) -> BridgeTlsErrorV1 {
    BridgeTlsErrorV1::GenerateFailed(error.to_string())
}

struct FileLock {
    #[cfg_attr(not(windows), allow(dead_code))]
    file: File,
}

impl FileLock {
    #[cfg(windows)]
    fn acquire(path: &Path, timeout: Duration) -> BridgeTlsResult<Self> {
        let file = codevalanche_fs_atomic::atomic::open_lock_file(path).map_err(io_error)?;
        Self::acquire_opened(file, timeout, || {
            BridgeTlsErrorV1::StoreIo(
                "bridge tls lock was not acquired within five seconds".into(),
            )
        })
    }

    #[cfg(not(windows))]
    fn acquire(path: &Path, timeout: Duration) -> BridgeTlsResult<Self> {
        // The system lets go of this lock when its process ends, however it
        // ends. A marker file stayed behind and refused every later start.
        let file = codevalanche_fs_atomic::atomic::open_lock_file(path).map_err(io_error)?;
        let started = Instant::now();
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(Self { file }),
                Err(fs::TryLockError::WouldBlock) => {
                    if started.elapsed() >= timeout {
                        return Err(BridgeTlsErrorV1::StoreIo(
                            "bridge tls lock was not acquired within five seconds".into(),
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(fs::TryLockError::Error(error)) => return Err(io_error(error)),
            }
        }
    }
}

#[cfg(windows)]
#[path = "../../shared/windows_store_lock.rs"]
mod windows_store_lock;

#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "fixed test fixtures intentionally assert successful setup and expected shapes"
)]
mod tests {
    use super::*;

    struct ScratchRoot(PathBuf);

    impl ScratchRoot {
        fn new(label: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "codevalanche-bridge-tls-store-{label}-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos()
            ));
            fs::create_dir_all(&root).expect("scratch root");
            Self(root)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for ScratchRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn legacy_p256_identity_reloads_without_rewriting_saved_pem() {
        let scratch = ScratchRoot::new("legacy-vector");
        let cert = include_bytes!("../tests/fixtures/codevalanche-bridge-tls.cert.pem");
        let key = include_bytes!("../tests/fixtures/codevalanche-bridge-tls.key.pem");
        fs::write(scratch.path().join(CERT_FILE), cert).unwrap();
        fs::write(scratch.path().join(KEY_FILE), key).unwrap();
        let identity = CertificateStore::open(scratch.path()).unwrap().ensure().unwrap();
        assert!(!identity.created, "an upgrade must retain the saved identity");
        assert_eq!(identity.spki_sha256_base64,
            "Xc6Y0OplWyjkd2mxnDsv6qsJ5Jil8neWXSq7CHdjK68=");
        assert_eq!(fs::read(identity.cert_pem_path).unwrap(), cert);
        assert_eq!(fs::read(identity.key_pem_path).unwrap(), key);
    }

    #[test]
    fn fixed_ed25519_key_and_certificate_params_keep_the_same_der() {
        // RFC 8032 test vector 1 is public test material, never a live identity.
        let key = KeyPair::from_pem(include_str!("../tests/fixtures/ed25519.key.pem")).unwrap();
        assert_eq!(spki_sha256_base64(&key.subject_public_key_info()),
            "BuP9j9opu2CrWVV95h7bCuzbIxE0vjDnW0Vfjht5L6k=");
        let mut params = CertificateParams::new(Vec::<String>::new()).unwrap();
        params.serial_number = Some(1u64.into());
        params.not_before = rcgen::date_time_ymd(2024, 1, 1);
        params.not_after = rcgen::date_time_ymd(2034, 1, 1);
        let certificate = params.self_signed(&key).unwrap();
        assert_eq!(certificate.der().as_ref(),
            include_bytes!("../tests/fixtures/ed25519.cert.der"));
    }

    #[test]
    fn relative_root_is_refused() {
        let refusal = CertificateStore::open(Path::new("relative/root")).expect_err("relative");
        assert_eq!(refusal.code(), "root_not_absolute");
    }

    #[test]
    fn first_ensure_mints_and_second_ensure_reloads_the_same_identity() {
        let scratch = ScratchRoot::new("idempotent");
        let store = CertificateStore::open(scratch.path()).expect("store");

        let first = store.ensure().expect("first ensure");
        assert!(first.created, "the first run mints the pair");
        assert!(first.cert_pem_path.is_absolute());
        assert!(first.key_pem_path.is_absolute());
        assert_eq!(first.spki_sha256_base64.len(), 44, "SHA-256 in base64");
        assert!(first.spki_sha256_base64.ends_with('='));

        let key_bytes = fs::read(&first.key_pem_path).expect("key on disk");
        let cert_bytes = fs::read(&first.cert_pem_path).expect("cert on disk");
        assert!(String::from_utf8_lossy(&key_bytes).contains("PRIVATE KEY"));
        assert!(String::from_utf8_lossy(&cert_bytes).contains("BEGIN CERTIFICATE"));

        let second = store.ensure().expect("second ensure");
        assert!(!second.created, "the second run reloads, never re-mints");
        assert_eq!(second.spki_sha256_base64, first.spki_sha256_base64);
        assert_eq!(
            fs::read(&first.key_pem_path).expect("key unchanged"),
            key_bytes,
            "a reload must not rewrite the key"
        );
        assert_eq!(
            fs::read(&first.cert_pem_path).expect("cert unchanged"),
            cert_bytes,
            "a reload must not rewrite the certificate"
        );
    }

    #[test]
    fn the_certificate_embeds_the_reported_spki_verbatim() {
        let scratch = ScratchRoot::new("spki-binding");
        let store = CertificateStore::open(scratch.path()).expect("store");
        let ensured = store.ensure().expect("ensure");

        let key_pem = fs::read_to_string(&ensured.key_pem_path).expect("key text");
        let key_pair = KeyPair::from_pem(&key_pem).expect("stored key parses");
        let spki = key_pair.subject_public_key_info();
        assert_eq!(
            spki_sha256_base64(&spki),
            ensured.spki_sha256_base64,
            "the reported fingerprint is the stored key's SPKI digest"
        );

        let cert_pem = fs::read_to_string(&ensured.cert_pem_path).expect("cert text");
        let cert_block = pem::parse(cert_pem.as_bytes()).expect("cert PEM parses");
        assert_eq!(cert_block.tag(), "CERTIFICATE");
        assert!(
            contains_bytes(cert_block.contents(), &spki),
            "the certificate DER must embed the key's SubjectPublicKeyInfo byte-for-byte"
        );
    }

    /// Another program holds the key for a moment: it may be replaced but not
    /// read. The paired phones pin this key, so it must survive.
    #[cfg(windows)]
    #[test]
    fn a_key_that_cannot_be_read_right_now_is_never_replaced() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_DELETE: u32 = 4;
        let scratch = ScratchRoot::new("held-key");
        let store = CertificateStore::open(scratch.path()).expect("store");
        let first = store.ensure().expect("first ensure");
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_DELETE)
            .open(&first.key_pem_path)
            .expect("hold the key");
        let while_held = store.ensure();
        drop(held);
        let after = store.ensure().expect("the key is readable again");
        assert_eq!(
            after.spki_sha256_base64, first.spki_sha256_base64,
            "every paired phone lost its pinned identity"
        );
        assert_eq!(while_held.expect_err("not readable").code(), "identity_unreadable");
    }

    /// A key that was read and is not a key helps no phone: it is replaced, so
    /// the bridge is never left without TLS.
    #[test]
    fn a_key_that_reads_but_is_unusable_is_still_replaced() {
        let scratch = ScratchRoot::new("unusable-key");
        let store = CertificateStore::open(scratch.path()).expect("store");
        let first = store.ensure().expect("first ensure");
        for unusable in [&b""[..], b"not a key", b"\xff\xfe\x00binary", &[b'x'; MAX_PEM_BYTES + 1]] {
            fs::write(&first.key_pem_path, unusable).expect("damage the key");
            let next = store.ensure().expect("a fresh pair");
            assert!(next.created);
            assert!(!store.ensure().expect("reload").created);
        }
    }

    /// The app was killed, or the computer lost power, while it held the lock.
    /// Whatever that run left in the folder must not refuse every later start.
    #[cfg(unix)]
    #[test]
    fn a_run_that_ended_while_holding_the_lock_does_not_refuse_the_next_one() {
        let scratch = ScratchRoot::new("killed-holder");
        let store = CertificateStore::open(scratch.path()).expect("store");
        let first = store.ensure().expect("first ensure");
        let status = std::process::Command::new(std::env::current_exe().expect("test binary"))
            .args(["--exact", "store::tests::holds_the_lock_and_dies", "--ignored", "--nocapture"])
            .env("BRIDGE_TLS_LOCK_FOLDER", scratch.path())
            .status()
            .expect("the run that dies");
        assert!(!status.success(), "the helper run must die holding the lock");
        let next = store.ensure().expect("the next run");
        assert!(!next.created);
        assert_eq!(next.spki_sha256_base64, first.spki_sha256_base64);
    }

    #[cfg(unix)]
    #[test]
    #[ignore = "run as a child process by the test above"]
    fn holds_the_lock_and_dies() {
        let Some(folder) = std::env::var_os("BRIDGE_TLS_LOCK_FOLDER") else { return };
        let store = CertificateStore::open(Path::new(&folder)).expect("store");
        let _lock = FileLock::acquire(&store.lock_path, LOCK_TIMEOUT).expect("lock");
        std::process::abort();
    }

    #[test]
    fn a_held_lock_still_keeps_a_second_owner_out() {
        let scratch = ScratchRoot::new("held-lock");
        let store = CertificateStore::open(scratch.path()).expect("store");
        let held = FileLock::acquire(&store.lock_path, LOCK_TIMEOUT).expect("lock");
        let refused = FileLock::acquire(&store.lock_path, Duration::from_millis(50));
        assert_eq!(refused.err().map(|error| error.code()), Some("store_io"));
        drop(held);
        assert!(FileLock::acquire(&store.lock_path, Duration::from_millis(50)).is_ok());
    }

    #[test]
    fn a_corrupt_key_forces_regeneration_with_a_new_fingerprint() {
        let scratch = ScratchRoot::new("corrupt-key");
        let store = CertificateStore::open(scratch.path()).expect("store");
        let first = store.ensure().expect("first ensure");
        fs::write(&first.key_pem_path, b"not a pem at all").expect("corrupt key");

        let regenerated = store.ensure().expect("regenerate");
        assert!(regenerated.created, "a corrupt key must mint a fresh pair");
        assert_ne!(
            regenerated.spki_sha256_base64, first.spki_sha256_base64,
            "a fresh key means a fresh fingerprint — the old pin is dead"
        );
        // The regenerated pair must itself reload cleanly.
        let reloaded = store.ensure().expect("reload after regeneration");
        assert!(!reloaded.created);
        assert_eq!(reloaded.spki_sha256_base64, regenerated.spki_sha256_base64);
    }

    #[test]
    fn a_corrupt_certificate_forces_regeneration_even_with_an_intact_key() {
        let scratch = ScratchRoot::new("corrupt-cert");
        let store = CertificateStore::open(scratch.path()).expect("store");
        let first = store.ensure().expect("first ensure");
        fs::write(&first.cert_pem_path, b"-----BEGIN GARBAGE-----").expect("corrupt cert");

        let regenerated = store.ensure().expect("regenerate");
        assert!(regenerated.created);
        assert_ne!(regenerated.spki_sha256_base64, first.spki_sha256_base64);
    }

    #[test]
    fn a_certificate_from_a_different_key_is_treated_as_corrupt() {
        let scratch = ScratchRoot::new("mismatched-pair");
        let store = CertificateStore::open(scratch.path()).expect("store");
        let first = store.ensure().expect("first ensure");

        // Swap in a certificate minted over a DIFFERENT key: both files parse,
        // but serving that certificate would betray the published fingerprint.
        let other_key = KeyPair::generate().expect("other key");
        let params = CertificateParams::new(Vec::<String>::new()).expect("params");
        let other_cert = params.self_signed(&other_key).expect("other cert");
        fs::write(&first.cert_pem_path, other_cert.pem()).expect("swap cert");

        let regenerated = store.ensure().expect("regenerate");
        assert!(regenerated.created, "a mismatched pair must be replaced");
        assert_ne!(regenerated.spki_sha256_base64, first.spki_sha256_base64);
    }

    #[cfg(unix)]
    #[test]
    fn the_private_key_is_written_0600() {
        use std::os::unix::fs::PermissionsExt;
        let scratch = ScratchRoot::new("key-mode");
        let store = CertificateStore::open(scratch.path()).expect("store");
        let ensured = store.ensure().expect("ensure");
        let mode = fs::metadata(&ensured.key_pem_path)
            .expect("key metadata")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600, "the key must be owner-only");
    }

    #[test]
    fn temp_files_never_survive_a_write() {
        let scratch = ScratchRoot::new("no-temps");
        let store = CertificateStore::open(scratch.path()).expect("store");
        store.ensure().expect("ensure");
        let leftovers: Vec<_> = fs::read_dir(scratch.path())
            .expect("root listing")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temp files must not survive a write");
    }
}

#[cfg(test)]
mod bounded_read_tests {
    use super::*;
    use std::fs::OpenOptions;
    use std::io::Seek;

    #[test]
    fn pem_read_rejects_growth_after_metadata() -> Result<(), Box<dyn std::error::Error>> {
        let path = std::env::temp_dir().join(format!("astra73-pem-{}", std::process::id()));
        fs::write(&path, b"x")?;
        let mut file = File::open(&path)?;
        let size = file.metadata()?.len();
        OpenOptions::new()
            .write(true)
            .open(&path)?
            .set_len((MAX_PEM_BYTES + 1) as u64)?;
        let result = read_bounded_text_from(&mut file, size)?;
        let consumed = file.stream_position()?;
        fs::remove_file(&path)?;
        assert!(consumed <= MAX_PEM_BYTES as u64 + 1);
        assert!(
            result.is_none(),
            "growing PEM must be refused, got {} bytes",
            result.map_or(0, |text| text.len())
        );
        Ok(())
    }

    #[test]
    fn pem_read_rejects_wide_sparse_metadata_before_reading(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let path = std::env::temp_dir().join(format!("astra73-wide-pem-{}", std::process::id()));
        File::create(&path)?.set_len((1u64 << 32) + 7)?;
        let mut file = File::open(&path)?;
        let metadata_len = file.metadata()?.len();
        let result = read_bounded_text_from(&mut file, metadata_len)?;
        let consumed = file.stream_position()?;
        fs::remove_file(&path)?;
        assert!(result.is_none());
        assert_eq!(consumed, 0);
        Ok(())
    }

    #[test]
    fn pem_read_accepts_the_exact_limit() {
        let text = read_bounded_text_from(std::io::repeat(b'x').take(MAX_PEM_BYTES as u64), 0).unwrap();
        assert_eq!(text.map(|text| text.len()), Some(MAX_PEM_BYTES));
    }
}
