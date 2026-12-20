//! Locating the packaged verifier, checking it against its pin, and building the verification job.

use super::*;

/// The satellite's file name for a platform. The producer stages the
/// platform-correct name, so the consumer must agree rather than assume `.exe`.
pub fn verifier_exe_name() -> String {
    if cfg!(windows) {
        format!("{VERIFIER_EXE_STEM}.exe")
    } else {
        VERIFIER_EXE_STEM.to_owned()
    }
}

fn json_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_owned())
}

/// The producer's canonical bytes, reproduced field for field.
///
/// KEY ORDER IS LOAD-BEARING and is why this is built as text rather than
/// re-serialized from a parsed `Value`: `prepare-codevalanche-engine-host-package.mjs`
/// writes `JSON.stringify(manifest)` — insertion order — while a
/// `serde_json::Value` round trip would emit the keys alphabetically and never
/// match a manifest the producer actually wrote. Same trap, same fix, as the
/// audit chain's `canonical_from_line`.
pub(super) fn canonical_manifest_bytes(record: &Map<String, Value>) -> Option<String> {
    let source = record.get("source")?.as_object()?;
    Some(format!(
        concat!(
            "{{\"schema\":{},\"gitSha\":{},\"exeFile\":{},\"exeSha256\":{},\"builtAt\":{},",
            "\"source\":{{\"command\":{},\"crate\":{},\"rustcVersion\":{},\"workspace\":{}}},",
            "\"licence\":{}}}\n"
        ),
        json_string(text(record, "schema")),
        json_string(text(record, "gitSha")),
        json_string(text(record, "exeFile")),
        json_string(text(record, "exeSha256")),
        json_string(text(record, "builtAt")),
        json_string(text(source, "command")),
        json_string(text(source, "crate")),
        json_string(text(source, "rustcVersion")),
        json_string(text(source, "workspace")),
        json_string(text(record, "licence")),
    ))
}

fn sha256_hex_of_file(path: &Path) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => hasher.update(&buffer[..read]),
            Err(_) => return None,
        }
    }
    Some(format!("{:x}", hasher.finalize()))
}

/// Whether the packaged satellite still matches its own sibling manifest.
///
/// Ported from `packagedVerifierMatchesSiblingManifest`, and it proves the same
/// bounded thing: the manifest is present, canonical, names THIS executable,
/// and the executable's bytes hash to what the manifest recorded. It is NOT
/// authenticity and NOT a signed trust root — a coordinated replacement of both
/// files is deliberately outside this proof. What it does buy is that deleting
/// or editing either half is not a way to switch the verification off.
pub fn verifier_matches_sibling_manifest(exe_path: &Path) -> bool {
    let Some(directory) = exe_path.parent() else {
        return false;
    };
    let manifest_path = directory.join(VERIFIER_MANIFEST_NAME);
    if !is_regular_single_link(exe_path) || !is_regular_single_link(&manifest_path) {
        return false;
    }
    let Ok(raw) = fs::read_to_string(&manifest_path) else {
        return false;
    };
    // A manifest larger than the producer's own ceiling is refused before it is
    // parsed rather than after.
    if raw.is_empty() || raw.len() > 64 * 1024 {
        return false;
    }
    let Some(record) = serde_json::from_str::<Value>(&raw)
        .ok()
        .and_then(|value| value.as_object().cloned())
    else {
        return false;
    };
    // Exactly the producer's seven keys, and its four source keys.
    let expected_keys = [
        "schema",
        "gitSha",
        "exeFile",
        "exeSha256",
        "builtAt",
        "source",
        "licence",
    ];
    if record.len() != expected_keys.len()
        || expected_keys.iter().any(|key| !record.contains_key(*key))
    {
        return false;
    }
    match record.get("source").and_then(Value::as_object) {
        Some(source)
            if source.len() == 4
                && ["command", "crate", "rustcVersion", "workspace"]
                    .iter()
                    .all(|key| source.get(*key).and_then(Value::as_str).is_some()) => {}
        _ => return false,
    }
    if canonical_manifest_bytes(&record).as_deref() != Some(raw.as_str()) {
        return false;
    }
    let expected_sha256 = text(&record, "exeSha256");
    if text(&record, "schema") != VERIFIER_MANIFEST_SCHEMA
        || record.get("exeFile").and_then(Value::as_str) != Some(verifier_exe_name().as_str())
        || !is_lowercase_sha256(expected_sha256)
    {
        return false;
    }
    sha256_hex_of_file(exe_path).as_deref() == Some(expected_sha256)
}

/// The packaged satellite, or a typed refusal. There is NO other source: no
/// PATH lookup, no environment override, no developer target directory.
///
/// CV-016: the sibling manifest proves only that the two files agree. The
/// authenticity root is `expected_sha256`, the hash compiled into this shell
/// (`pinned_satellites::compiled_updater_verifier_sha256`): a verifier whose
/// bytes are not exactly those is refused even when a rewritten manifest
/// beside it agrees, and a shell with no pin refuses every verifier.
pub fn resolve_packaged_verifier(
    packaged_native_dir: Option<&Path>,
    expected_sha256: Option<&str>,
) -> Result<PathBuf, &'static str> {
    let directory = packaged_native_dir.ok_or(NOT_PACKAGED)?;
    if !directory.is_absolute()
        || !is_directory_without_reparse(directory)
        || dunce::canonicalize(directory).ok().as_deref() != Some(directory)
    {
        return Err(VERIFIER_INTEGRITY_INVALID);
    }
    let exe = directory.join(verifier_exe_name());
    if !exe.is_file() {
        // Deleting the satellite out of a packaged build must not be a way to
        // switch the check off, so this is its own reason and not `not packaged`.
        return Err(VERIFIER_MISSING);
    }
    if !verifier_matches_sibling_manifest(&exe) {
        return Err(VERIFIER_INTEGRITY_INVALID);
    }
    verifier_matches_compiled_pin(&exe, expected_sha256)?;
    Ok(exe)
}

/// CV-016: the verifier's bytes against the hash compiled into the shell.
fn verifier_matches_compiled_pin(
    exe: &Path,
    expected_sha256: Option<&str>,
) -> Result<(), &'static str> {
    use super::super::pinned_satellites::{open_pinned_executable, PinRefusal};
    match open_pinned_executable(exe, expected_sha256) {
        Ok(_) => Ok(()),
        Err(PinRefusal::PinMissing) => Err(VERIFIER_PIN_MISSING),
        Err(PinRefusal::Unreadable | PinRefusal::Mismatch) => Err(VERIFIER_INTEGRITY_INVALID),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct VerificationJob {
    #[serde(rename = "packagePath")]
    package_path: String,
    #[serde(rename = "expectedPackagePath")]
    expected_package_path: String,
    #[serde(rename = "artifactUrl")]
    artifact_url: String,
    #[serde(rename = "expectedSizeBytes")]
    expected_size_bytes: u64,
    #[serde(rename = "expectedSha512")]
    expected_sha512: String,
    manifest: VerificationManifest,
    #[serde(rename = "currentVersion")]
    current_version: String,
    #[serde(rename = "signerPolicy")]
    pub(super) signer_policy: PinnedSignerPolicy,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct VerificationManifest {
    version: String,
    files: [VerificationManifestFile; 1],
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct VerificationManifestFile {
    #[serde(rename = "fileName")]
    file_name: String,
    #[serde(rename = "sizeBytes")]
    size_bytes: u64,
    sha512: String,
    #[serde(rename = "artifactUrl")]
    artifact_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(super) struct PinnedSignerPolicy {
    pub(super) mode: &'static str,
    #[serde(rename = "subjectSha256")]
    pub(super) subject_sha256: String,
    #[serde(rename = "thumbprintSha256")]
    pub(super) thumbprint_sha256: String,
}

/// The one JSON job the satellite reads, in its exact field names.
///
/// `packagePath` and `expectedPackagePath` are BOTH the canonical staged path:
/// the satellite re-canonicalizes and compares them itself, which is what stops
/// byte-identical content somewhere else from borrowing this admission.
pub fn build_verification_job(
    staged: &StagedInstaller,
    current_version: &str,
    trusted: &TrustedSignerPins,
) -> Result<VerificationJob, &'static str> {
    let Some((staged_subject, staged_thumbprint)) = &staged.signer_pins else {
        return Err(STAGED_SIGNER_AUTHORITY_REQUIRED);
    };
    if staged_subject != &trusted.subject_sha256 || staged_thumbprint != &trusted.thumbprint_sha256
    {
        return Err(STAGED_SIGNER_AUTHORITY_MISMATCH);
    }
    let package = staged.package_path.to_string_lossy().into_owned();
    Ok(VerificationJob {
        package_path: package.clone(),
        expected_package_path: package,
        artifact_url: staged.artifact_url.clone(),
        expected_size_bytes: staged.size_bytes,
        expected_sha512: staged.sha512.clone(),
        manifest: VerificationManifest {
            version: staged.version.clone(),
            files: [VerificationManifestFile {
                file_name: staged.file_name.clone(),
                size_bytes: staged.size_bytes,
                sha512: staged.sha512.clone(),
                artifact_url: staged.artifact_url.clone(),
            }],
        },
        current_version: current_version.to_owned(),
        signer_policy: PinnedSignerPolicy {
            mode: "pinned-sha256",
            subject_sha256: trusted.subject_sha256.clone(),
            thumbprint_sha256: trusted.thumbprint_sha256.clone(),
        },
    })
}

pub(super) struct LockedVerifier {
    _executable: File,
    _manifest: File,
}

pub(super) fn lock_packaged_verifier(
    executable: &Path,
    expected_sha256: Option<&str>,
) -> Option<LockedVerifier> {
    let manifest = executable.parent()?.join(VERIFIER_MANIFEST_NAME);
    if !is_regular_single_link(executable) || !is_regular_single_link(&manifest) {
        return None;
    }
    #[cfg(windows)]
    fn open_locked(path: &Path) -> Option<File> {
        use std::os::windows::fs::OpenOptionsExt as _;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        };
        let mut options = fs::OpenOptions::new();
        options
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        options.open(path).ok()
    }
    #[cfg(not(windows))]
    fn open_locked(path: &Path) -> Option<File> {
        File::open(path).ok()
    }
    let locked = LockedVerifier {
        _executable: open_locked(executable)?,
        _manifest: open_locked(&manifest)?,
    };
    // Both proofs again, UNDER the lock: the sibling manifest, and (CV-016) the
    // hash compiled into this shell. The locked handle denies writers, so the
    // bytes hashed here are the bytes about to run.
    (verifier_matches_sibling_manifest(executable)
        && verifier_matches_compiled_pin(executable, expected_sha256).is_ok())
    .then_some(locked)
}
