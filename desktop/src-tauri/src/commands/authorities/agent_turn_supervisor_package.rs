//! Resolve the installed guardian through the same package manifest as the Node sidecar.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PackageManifest {
    schema: String,
    available: bool,
    git_sha: String,
    source_sha256: String,
    helper_file: String,
    helper_sha256: String,
    evidence_class: String,
    evidence_receipt_sha256: String,
    signature_status: String,
    signer_subject_sha256: Option<String>,
    signer_thumbprint_sha256: Option<String>,
    implementation: String,
    fallback: Option<String>,
}
fn hash_text(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
fn regular_file(path: &Path) -> Result<std::fs::Metadata, String> {
    let metadata = std::fs::symlink_metadata(path).map_err(|_| "turn_guardian_package_invalid")?;
    if !metadata.is_file() {
        return Err("turn_guardian_package_invalid".into());
    }
    Ok(metadata)
}

pub(crate) fn packaged_guardian(resources: &Path) -> Result<PathBuf, String> {
    let invalid = || "turn_guardian_package_invalid".to_owned();
    if !resources.is_absolute() {
        return Err(invalid());
    }
    let name = codevalanche_platform::executable!("codevalanche-process-supervisor");
    let directory = resources.join("runtime/process-supervisor");
    let manifest_path = directory.join("creator-process-supervisor-package.json");
    let metadata = regular_file(&manifest_path)?;
    if metadata.len() == 0 || metadata.len() > 65_536 {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    std::fs::File::open(&manifest_path)
        .map_err(|_| invalid())?
        .take(65_537)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid())?;
    let manifest: PackageManifest = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    let mut canonical = serde_json::to_vec(&manifest).map_err(|_| invalid())?;
    canonical.push(b'\n');
    let candidate_class = if cfg!(windows) {
        "CI_MSVC_CANDIDATE"
    } else {
        "CI_UNIX_CANDIDATE"
    };
    if bytes != canonical
        || manifest.schema != "codevalanche.process-supervisor.package@2"
        || !manifest.available
        || !hash_text(&manifest.git_sha, 40)
        || !hash_text(&manifest.source_sha256, 64)
        || !hash_text(&manifest.helper_sha256, 64)
        || !hash_text(&manifest.evidence_receipt_sha256, 64)
        || manifest.helper_file != name
        || manifest.implementation != "native_rust"
        || manifest.fallback.is_some()
        || !["DEV_FRESH_BUILD", candidate_class].contains(&manifest.evidence_class.as_str())
    {
        return Err(invalid());
    }
    match manifest.signature_status.as_str() {
        "unsigned_ci"
            if manifest.signer_subject_sha256.is_none()
                && manifest.signer_thumbprint_sha256.is_none() => {}
        "valid"
            if cfg!(windows)
                && manifest
                    .signer_subject_sha256
                    .as_deref()
                    .is_some_and(|s| hash_text(s, 64))
                && manifest
                    .signer_thumbprint_sha256
                    .as_deref()
                    .is_some_and(|s| hash_text(s, 64)) => {}
        _ => return Err(invalid()),
    }
    let executable = directory.join(name);
    let metadata = regular_file(&executable)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return Err(invalid());
        }
    }
    #[cfg(not(unix))]
    let _ = metadata;
    let mut file = std::fs::File::open(&executable).map_err(|_| invalid())?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 128 * 1024];
    loop {
        let count = file.read(&mut buffer).map_err(|_| invalid())?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    if format!("{:x}", hash.finalize()) != manifest.helper_sha256 {
        return Err(invalid());
    }
    Ok(executable)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};
    struct Fixture {
        root: PathBuf,
        executable: PathBuf,
        manifest: PathBuf,
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }
    fn sha(bytes: &[u8]) -> String {
        format!("{:x}", Sha256::digest(bytes))
    }
    fn fixture() -> Fixture {
        let root = std::env::temp_dir().join(format!(
            "astra117-guardian-package-{}",
            uuid::Uuid::new_v4()
        ));
        let directory = root.join("runtime/process-supervisor");
        std::fs::create_dir_all(&directory).unwrap();
        let name = if cfg!(windows) {
            "codevalanche-process-supervisor.exe"
        } else {
            "codevalanche-process-supervisor"
        };
        let executable = directory.join(name);
        std::fs::write(&executable, b"actual native helper fixture").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let manifest = directory.join("creator-process-supervisor-package.json");
        // Field order matches the existing canonical @2 package producer exactly.
        let bytes=format!("{{\"schema\":\"codevalanche.process-supervisor.package@2\",\"available\":true,\"gitSha\":\"{}\",\"sourceSha256\":\"{}\",\"helperFile\":\"{}\",\"helperSha256\":\"{}\",\"evidenceClass\":\"DEV_FRESH_BUILD\",\"evidenceReceiptSha256\":\"{}\",\"signatureStatus\":\"unsigned_ci\",\"signerSubjectSha256\":null,\"signerThumbprintSha256\":null,\"implementation\":\"native_rust\",\"fallback\":null}}\n","ab".repeat(20),"1".repeat(64),name,sha(b"actual native helper fixture"),sha(b"actual native helper fixture"));
        std::fs::write(&manifest, bytes).unwrap();
        Fixture {
            root,
            executable,
            manifest,
        }
    }
    #[test]
    fn actual_installed_resource_payload_is_verified_before_native_launch() {
        let f = fixture();
        assert_eq!(packaged_guardian(&f.root).unwrap(), f.executable);
        std::fs::write(&f.executable, b"changed native helper").unwrap();
        assert!(
            packaged_guardian(&f.root).is_err(),
            "changed packaged bytes cannot certify custody"
        );
    }
    #[test]
    fn missing_or_noncanonical_package_manifest_never_grants_native_custody() {
        let f = fixture();
        let original = std::fs::read(&f.manifest).unwrap();
        let value: Value = serde_json::from_slice(&original).unwrap();
        std::fs::write(&f.manifest, serde_json::to_string_pretty(&value).unwrap()).unwrap();
        assert!(packaged_guardian(&f.root).is_err());
        std::fs::remove_file(&f.manifest).unwrap();
        assert!(packaged_guardian(&f.root).is_err());
    }
    #[test]
    fn invalid_package_identity_signer_and_traversal_are_rejected() {
        let f = fixture();
        let original = std::fs::read_to_string(&f.manifest).unwrap();
        for (old, new) in [
            (
                "codevalanche.process-supervisor.package@2",
                "invalid.package@2",
            ),
            ("\"available\":true", "\"available\":false"),
            (
                "\"implementation\":\"native_rust\"",
                "\"implementation\":\"native_cpp\"",
            ),
            ("\"fallback\":null", "\"fallback\":\"legacy\""),
            (
                "\"signatureStatus\":\"unsigned_ci\"",
                "\"signatureStatus\":\"valid\"",
            ),
        ] {
            std::fs::write(&f.manifest, original.replace(old, new)).unwrap();
            assert!(packaged_guardian(&f.root).is_err(), "{new}");
        }
        let value: Value = serde_json::from_str(&original).unwrap();
        assert_eq!(value["implementation"], json!("native_rust"));
        std::fs::write(
            &f.manifest,
            original.replace(
                "\"helperFile\":\"codevalanche-",
                "\"helperFile\":\"../codevalanche-",
            ),
        )
        .unwrap();
        assert!(packaged_guardian(&f.root).is_err());
    }
}
