use super::*;
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use sha2::Sha512;

pub const INSTALLER_NAME: &str = "Codevalanche-Setup-0.2.0.exe";

pub fn base64_sha512(bytes: &[u8]) -> String {
    let mut hasher = Sha512::new();
    hasher.update(bytes);
    BASE64_STANDARD.encode(hasher.finalize())
}

pub fn artifact_url(version: &str, file_name: &str) -> String {
    format!(
            "https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/v{version}/{file_name}"
        )
}

/// The exact record `writeReadyMetadata` produces, with overrides applied.
pub fn download_record(version: &str, file_name: &str, bytes: &[u8]) -> Value {
    json!({
        "schema": METADATA_SCHEMA,
        "version": version,
        "artifactUrl": artifact_url(version, file_name),
        "channel": "latest",
        "commit": "0123456789abcdef0123456789abcdef01234567",
        "fileName": file_name,
        "expectedTotalBytes": bytes.len(),
        "bytesDownloaded": bytes.len(),
        "etag": Value::Null,
        "lastModified": Value::Null,
        "sha512": base64_sha512(bytes),
        "phase": READY_PHASE,
        "resumed": false,
        "restartCount": 0,
        "updatedAt": "2026-08-31T10:00:00.000Z",
        "failure": Value::Null,
    })
}

/// Stages `<root>/updates/<version>/{<file_name>,download.json}`.
pub fn stage(root: &Path, version: &str, file_name: &str, bytes: &[u8]) -> PathBuf {
    stage_with_record(
        root,
        version,
        file_name,
        bytes,
        download_record(version, file_name, bytes),
    )
}

pub fn stage_with_record(
    root: &Path,
    version: &str,
    file_name: &str,
    bytes: &[u8],
    record: Value,
) -> PathBuf {
    let version_dir = root.join(STAGING_DIR).join(version);
    fs::create_dir_all(&version_dir).expect("version dir");
    let package = version_dir.join(file_name);
    fs::write(&package, bytes).expect("stage artifact");
    fs::write(
        version_dir.join(METADATA_NAME),
        format!(
            "{}\n",
            serde_json::to_string_pretty(&record).expect("record")
        ),
    )
    .expect("stage metadata");
    package
}

/// The satellite package manifest in the EXACT shape and key order
/// `prepare-codevalanche-engine-host-package.mjs` writes it.
pub fn manifest_for(bytes: &[u8]) -> Value {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    json!({
        "schema": VERIFIER_MANIFEST_SCHEMA,
        "gitSha": "0123456789abcdef0123456789abcdef01234567",
        "exeFile": verifier_exe_name(),
        "exeSha256": format!("{:x}", hasher.finalize()),
        "builtAt": "2026-08-31T08:00:00.000Z",
        "source": {
            "command": "cargo build --release",
            "crate": "codevalanche-updater-verification",
            "rustcVersion": "rustc 1.90.0",
            "workspace": "desktop/native/rust/updater-verification",
        },
        "licence": "First-party Codevalanche Rust source.",
    })
}

/// The lowercase SHA-256 the shell compiles in for a verifier (CV-016).
pub fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub fn mutated_manifest(bytes: &[u8], key: &str, value: Value) -> Value {
    let mut manifest = manifest_for(bytes);
    manifest[key] = value;
    manifest
}

/// Writes the satellite (or a stand-in) and, optionally, its manifest —
/// canonicalised the way the producer canonicalises it.
pub fn write_verifier(directory: &Path, bytes: &[u8], manifest: Option<Value>) -> PathBuf {
    let exe = directory.join(verifier_exe_name());
    fs::write(&exe, bytes).expect("write verifier");
    let manifest_path = directory.join(VERIFIER_MANIFEST_NAME);
    let _ = fs::remove_file(&manifest_path);
    if let Some(manifest) = manifest {
        fs::write(&manifest_path, canonical_manifest_text(&manifest)).expect("write manifest");
    }
    exe
}

/// `JSON.stringify(manifest) + "\n"` for the producer's key order. Built by
/// hand for the same reason the production reader builds it by hand: a
/// `Value` round trip would sort the keys and never match a real manifest.
pub fn canonical_manifest_text(manifest: &Value) -> String {
    let producer_shaped = manifest
        .as_object()
        .filter(|record| record.len() == 7)
        .and_then(canonical_manifest_bytes);
    match producer_shaped {
        Some(canonical) => canonical,
        // A hostile fixture that is not the producer's shape is written
        // compactly; it must be refused on its content, not on its layout.
        None => format!(
            "{}\n",
            serde_json::to_string(manifest).expect("serialize hostile manifest")
        ),
    }
}

/// Writes the rollback baseline in the shape the `.cjs` wrote it.
pub fn stage_rollback_record(root: &Path, previous: &str, to: &str, file_name: &str, bytes: &[u8]) {
    let staging = root.join(STAGING_DIR);
    fs::create_dir_all(&staging).expect("staging");
    fs::write(
        staging.join(ROLLBACK_NAME),
        json!({
            "schema": ROLLBACK_SCHEMA,
            "previousVersion": previous,
            "toVersion": to,
            "fileName": file_name,
            "sha512": base64_sha512(bytes),
            "sizeBytes": bytes.len(),
            "recordedAt": "2026-08-31T09:00:00.000Z",
        })
        .to_string(),
    )
    .expect("rollback record");
}
pub use super::install_on_quit_tests::as_invoker_installer;
