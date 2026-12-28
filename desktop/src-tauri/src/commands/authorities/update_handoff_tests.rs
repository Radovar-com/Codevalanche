use super::fixtures::*;
use super::*;
use creator_native_updates::{
    test_support::{TestPublisher, TEST_FEED_URL},
    FeedAuthority, NativeUpdateService, UpdateConfig,
};
use tempfile::tempdir;

#[path = "update_handoff_tests/native_protocol.rs"]
mod native_protocol;
#[path = "update_handoff_tests/lifecycle.rs"]
mod lifecycle;
#[path = "update_handoff_tests/legacy_and_feeds.rs"]
mod legacy_and_feeds;

pub(super) use native_protocol::*;
pub(super) use lifecycle::*;

const BYTES: &[u8] = b"MZ fake staged installer payload for the handoff resolver\n";

#[test]
fn a_ready_staged_record_resolves_to_the_artifact_beside_it() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    let package = stage(root, "0.2.0", INSTALLER_NAME, BYTES);

    let resolved = resolve_staged_installer(root, "0.2.0").expect("resolve");
    assert_eq!(resolved.package_path, package);
    assert_eq!(resolved.version, "0.2.0");
    assert_eq!(resolved.file_name, INSTALLER_NAME);
    assert_eq!(resolved.size_bytes, BYTES.len() as u64);
    assert_eq!(resolved.sha512, base64_sha512(BYTES));
    assert_eq!(resolved.artifact_url, artifact_url("0.2.0", INSTALLER_NAME));
    // No pins in the record is preserved as missing corroboration; the job
    // builder refuses it rather than inventing signer authority.
    assert_eq!(resolved.signer_pins, None);
    // A record with no rolloutStage is `general`, the closed vocabulary's
    // default — the same one `update_receipts` applies.
    assert_eq!(resolved.rollout_stage, "general");
}

#[test]
fn what_the_update_service_prepares_resolves_to_its_canonical_final_installer() {
    let directory = tempdir().expect("tempdir");
    let bytes = b"MZ service-to-shell canonical installer fixture\n";
    let version = "9.9.9";
    let file_name = "Codevalanche-Setup-9.9.9.exe";
    let publisher = TestPublisher::new(bytes.to_vec());
    let service = update_service(directory.path(), "0.2.0", &publisher);
    publisher.publish(release(version, file_name, bytes)).expect("signed feed");
    assert!(service.check().ok, "{}", service.snapshot());
    assert!(service.download().ok, "{}", service.snapshot());
    service.settle();
    assert_eq!(service.snapshot()["status"], "ready_to_install", "{}", service.snapshot());

    let resolved = resolve_staged_installer(directory.path(), version).expect("resolve");
    assert_eq!(resolved.file_name, file_name);
    assert_eq!(resolved.size_bytes, bytes.len() as u64);
    assert_eq!(resolved.sha512, base64_sha512(bytes));
    assert_eq!(
        resolved.package_path,
        directory
            .path()
            .join(STAGING_DIR)
            .join(version)
            .join(file_name)
    );
    assert!(!directory
        .path()
        .join(STAGING_DIR)
        .join(version)
        .join("installer.part")
        .exists());
}

/// The real update service over the shell's own staging root.
pub(super) fn update_service(
    user_data: &Path,
    current_version: &str,
    publisher: &std::sync::Arc<TestPublisher>,
) -> std::sync::Arc<NativeUpdateService> {
    // The service refuses a linked ancestor, which the macOS temporary folder has.
    let user_data = dunce::canonicalize(user_data).expect("user data");
    let mut config = UpdateConfig::new(user_data.join(STAGING_DIR), current_version);
    config.feed = Some(FeedAuthority::new(TEST_FEED_URL, "stable", Some(signer_pins())));
    NativeUpdateService::new_for_test(
        config,
        vec![TestPublisher::public_key().expect("test key")],
        publisher.clone(),
    )
}

pub(super) fn release(version: &str, file_name: &str, bytes: &[u8]) -> Value {
    json!({
        "version": version,
        "commit": "0123456789abcdef0123456789abcdef01234567",
        "channel": "stable",
        "issuedAt": "2026-10-28T10:00:00Z",
        "autoUpdateReady": true,
        "rolloutStage": "general",
        "signerSubjectSha256": signer_pins()["subjectSha256"],
        "signerThumbprintSha256": signer_pins()["thumbprintSha256"],
        "installer": {
            "fileName": file_name,
            "url": format!("https://releases.example.test/{file_name}"),
            "sizeBytes": bytes.len(),
            "sha512": base64_sha512(bytes),
        },
    })
}

fn signer_pins() -> Value {
    json!({ "subjectSha256": "a".repeat(64), "thumbprintSha256": "b".repeat(64) })
}

#[test]
fn an_absent_or_unparseable_record_is_named_rather_than_guessed_at() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    assert_eq!(
        resolve_staged_installer(root, "0.2.0"),
        Err(STAGED_METADATA_MISSING)
    );

    let version_dir = root.join(STAGING_DIR).join("0.2.0");
    fs::create_dir_all(&version_dir).expect("version dir");
    fs::write(version_dir.join(METADATA_NAME), "{not json").expect("write");
    assert_eq!(
        resolve_staged_installer(root, "0.2.0"),
        Err(STAGED_METADATA_INVALID)
    );
}

#[test]
fn a_version_that_could_escape_the_staging_root_never_reaches_the_filesystem() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    for hostile in ["../escape", "..", "", "a/b", "a\\b", ".hidden"] {
        assert_eq!(
            resolve_staged_installer(root, hostile),
            Err(STAGED_METADATA_INVALID),
            "accepted version {hostile:?}"
        );
    }
}

#[test]
fn a_record_that_names_another_version_or_another_phase_is_refused() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();

    // The record's own version must be the version the caller asked for:
    // a directory named 0.2.0 holding a record for 9.9.9 is not evidence
    // that 0.2.0 is staged.
    let mut record = download_record("9.9.9", INSTALLER_NAME, BYTES);
    record["version"] = json!("9.9.9");
    stage_with_record(root, "0.2.0", INSTALLER_NAME, BYTES, record);
    assert_eq!(
        resolve_staged_installer(root, "0.2.0"),
        Err(STAGED_METADATA_INVALID)
    );

    // A download still in flight is not a candidate for execution.
    let mut record = download_record("0.2.0", INSTALLER_NAME, BYTES);
    record["phase"] = json!("downloading");
    stage_with_record(root, "0.2.0", INSTALLER_NAME, BYTES, record);
    assert_eq!(
        resolve_staged_installer(root, "0.2.0"),
        Err(STAGED_NOT_READY)
    );
}

#[test]
fn every_integrity_field_the_satellite_needs_must_be_present_and_well_shaped() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    for (field, hostile) in [
        // A file name that is not one canonical `.exe` basename is the
        // primitive the version-only bridge exists to remove.
        ("fileName", json!("..\\evil.exe")),
        ("fileName", json!("Codevalanche-Setup-0.2.0.bat")),
        ("fileName", json!("Codevalanche-Setup-0.2.0.EXE")),
        ("fileName", json!("")),
        ("sha512", json!("not-a-digest")),
        ("sha512", json!(Value::Null)),
        ("expectedTotalBytes", json!(0)),
        ("expectedTotalBytes", json!(-1)),
        ("expectedTotalBytes", json!("59")),
        // Only an absolute HTTPS artifact may be named; the manifest binds
        // to this exact string.
        ("artifactUrl", json!("http://example.invalid/a.exe")),
        ("artifactUrl", json!("file:///C:/a.exe")),
        (
            "artifactUrl",
            json!("https://example.invalid/a.exe\r\nx-injected: yes"),
        ),
        (
            "artifactUrl",
            json!("https://user:secret@example.invalid/a.exe"),
        ),
        ("artifactUrl", json!("")),
        ("schema", json!("something-else")),
    ] {
        let mut record = download_record("0.2.0", INSTALLER_NAME, BYTES);
        record[field] = hostile.clone();
        stage_with_record(root, "0.2.0", INSTALLER_NAME, BYTES, record);
        assert_eq!(
            resolve_staged_installer(root, "0.2.0"),
            Err(STAGED_METADATA_INVALID),
            "accepted {field}={hostile}"
        );
    }
}

#[test]
fn a_half_populated_signer_pin_pair_is_refused_rather_than_half_checked() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    let pin = "a".repeat(64);

    let mut record = download_record("0.2.0", INSTALLER_NAME, BYTES);
    record["signerPins"] = json!({ "subjectSha256": pin });
    stage_with_record(root, "0.2.0", INSTALLER_NAME, BYTES, record);
    assert_eq!(
        resolve_staged_installer(root, "0.2.0"),
        Err(STAGED_METADATA_INVALID)
    );

    // An UPPERCASE pin is refused as malformed rather than case-folded —
    // `hashIdentity` only ever mints lowercase.
    let mut record = download_record("0.2.0", INSTALLER_NAME, BYTES);
    record["signerPins"] =
        json!({ "subjectSha256": "A".repeat(64), "thumbprintSha256": pin.clone() });
    stage_with_record(root, "0.2.0", INSTALLER_NAME, BYTES, record);
    assert_eq!(
        resolve_staged_installer(root, "0.2.0"),
        Err(STAGED_METADATA_INVALID)
    );

    let mut record = download_record("0.2.0", INSTALLER_NAME, BYTES);
    record["signerPins"] =
        json!({ "subjectSha256": pin.clone(), "thumbprintSha256": pin.clone() });
    stage_with_record(root, "0.2.0", INSTALLER_NAME, BYTES, record);
    assert_eq!(
        resolve_staged_installer(root, "0.2.0")
            .expect("resolve")
            .signer_pins,
        Some((pin.clone(), pin))
    );
}

#[test]
fn a_record_with_no_artifact_beside_it_is_missing_not_ready() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    stage(root, "0.2.0", INSTALLER_NAME, BYTES);
    fs::remove_file(root.join(STAGING_DIR).join("0.2.0").join(INSTALLER_NAME))
        .expect("remove artifact");
    assert_eq!(
        resolve_staged_installer(root, "0.2.0"),
        Err(STAGED_INSTALLER_MISSING)
    );

    // A directory wearing the installer's name is not an installer.
    fs::create_dir(root.join(STAGING_DIR).join("0.2.0").join(INSTALLER_NAME))
        .expect("directory in its place");
    assert_eq!(
        resolve_staged_installer(root, "0.2.0"),
        Err(STAGED_INSTALLER_UNTRUSTED)
    );
}

#[test]
fn the_resolver_never_reports_bytes_it_did_not_read_from_inside_the_staging_root() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    stage(root, "0.2.0", INSTALLER_NAME, BYTES);

    // The resolved path canonicalizes back INSIDE `updates/`, which is what
    // makes the satellite's own `expectedPackagePath` check meaningful.
    let resolved = resolve_staged_installer(root, "0.2.0").expect("resolve");
    let staging = fs::canonicalize(root.join(STAGING_DIR)).expect("canonical staging");
    let package = fs::canonicalize(&resolved.package_path).expect("canonical package");
    assert!(package.starts_with(&staging));
}

#[test]
fn hard_linked_metadata_or_installer_bytes_are_not_handoff_evidence() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    let package = stage(root, "0.2.0", INSTALLER_NAME, BYTES);
    let version_dir = root.join(STAGING_DIR).join("0.2.0");

    fs::hard_link(&package, version_dir.join("installer-hardlink.exe")).expect("package link");
    assert_eq!(
        resolve_staged_installer(root, "0.2.0"),
        Err(STAGED_INSTALLER_UNTRUSTED)
    );

    fs::remove_file(version_dir.join("installer-hardlink.exe")).expect("remove package link");
    let metadata = version_dir.join(METADATA_NAME);
    fs::hard_link(&metadata, version_dir.join("metadata-hardlink.json"))
        .expect("metadata link");
    assert_eq!(
        resolve_staged_installer(root, "0.2.0"),
        Err(STAGED_METADATA_INVALID)
    );
}

#[cfg(windows)]
#[test]
fn an_in_tree_version_junction_is_refused_even_when_it_resolves_inside_updates() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    let record = download_record("0.2.0", INSTALLER_NAME, BYTES);
    stage_with_record(root, "real-version-dir", INSTALLER_NAME, BYTES, record);
    let target = root.join(STAGING_DIR).join("real-version-dir");
    let junction = root.join(STAGING_DIR).join("0.2.0");
    let status = std::process::Command::new("cmd.exe")
        .args([
            "/d",
            "/c",
            "mklink",
            "/J",
            junction.to_string_lossy().as_ref(),
            target.to_string_lossy().as_ref(),
        ])
        .status()
        .expect("mklink");
    assert!(status.success(), "mklink /J failed");
    assert_eq!(
        resolve_staged_installer(root, "0.2.0"),
        Err(STAGED_INSTALLER_UNTRUSTED)
    );
    fs::remove_dir(&junction).expect("remove junction");
}

// -----------------------------------------------------------------------
// The rollback baseline
// -----------------------------------------------------------------------

#[test]
fn a_rollback_resolves_only_the_exact_recorded_baseline() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    let previous_name = "Codevalanche-Setup-0.1.39.exe";
    let package = stage(root, "0.1.39", previous_name, BYTES);
    stage_rollback_record(root, "0.1.39", "0.2.0", previous_name, BYTES);

    let resolved =
        resolve_rollback_installer(root, "0.1.39", "0.2.0").expect("resolve rollback");
    assert_eq!(resolved.package_path, package);
    assert_eq!(resolved.version, "0.1.39");
    assert_eq!(resolved.sha512, base64_sha512(BYTES));

    // Any version other than the recorded baseline is refused: a revert
    // door that accepts an arbitrary version is an arbitrary installer.
    assert_eq!(
        resolve_rollback_installer(root, "0.2.0", "0.2.0"),
        Err(ROLLBACK_VERSION_MISMATCH)
    );

    assert_eq!(
        resolve_rollback_installer(root, "0.1.39", "0.3.0"),
        Err(ROLLBACK_VERSION_MISMATCH)
    );
}

#[test]
fn a_rollback_with_no_baseline_recorded_refuses_rather_than_picking_a_version() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    stage(root, "0.1.39", "Codevalanche-Setup-0.1.39.exe", BYTES);
    assert_eq!(
        resolve_rollback_installer(root, "0.1.39", "0.2.0"),
        Err(ROLLBACK_BASELINE_MISSING)
    );
}

#[test]
fn a_baseline_the_staged_record_does_not_corroborate_is_refused() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    let previous_name = "Codevalanche-Setup-0.1.39.exe";
    stage(root, "0.1.39", previous_name, BYTES);
    // The baseline claims a different digest than the staged record for the
    // same bytes: the two receipts disagree, so neither is trusted.
    stage_rollback_record(root, "0.1.39", "0.2.0", previous_name, b"other bytes");
    assert_eq!(
        resolve_rollback_installer(root, "0.1.39", "0.2.0"),
        Err(ROLLBACK_BASELINE_UNBOUND)
    );

    // A baseline naming a file the staged record does not name is the same
    // disagreement.
    stage_rollback_record(
        root,
        "0.1.39",
        "0.2.0",
        "Codevalanche-Setup-9.9.9.exe",
        BYTES,
    );
    assert_eq!(
        resolve_rollback_installer(root, "0.1.39", "0.2.0"),
        Err(ROLLBACK_BASELINE_UNBOUND)
    );
}

#[test]
fn a_malformed_baseline_is_invalid_rather_than_absent() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    let staging = root.join(STAGING_DIR);
    fs::create_dir_all(&staging).expect("staging");
    for hostile in [
        json!({ "schema": "something-else", "previousVersion": "0.1.39" }),
        json!({ "schema": ROLLBACK_SCHEMA, "previousVersion": "../escape" }),
        json!({ "schema": ROLLBACK_SCHEMA }),
    ] {
        fs::write(staging.join(ROLLBACK_NAME), hostile.to_string()).expect("write");
        assert_eq!(
            resolve_rollback_installer(root, "0.1.39", "0.2.0"),
            Err(ROLLBACK_BASELINE_INVALID),
            "accepted {hostile}"
        );
    }
}

// -----------------------------------------------------------------------
// The verifier's own bytes
// -----------------------------------------------------------------------

#[test]
fn the_packaged_verifier_must_match_its_own_sibling_manifest() {
    let directory = tempdir().expect("tempdir");
    let bytes = b"verifier bytes";
    let exe = write_verifier(directory.path(), bytes, Some(manifest_for(bytes)));
    assert!(verifier_matches_sibling_manifest(&exe));
    assert_eq!(
        resolve_packaged_verifier(Some(directory.path()), Some(&sha256_hex(bytes))).as_deref(),
        Ok(exe.as_path())
    );

    // A single byte changed in the executable breaks the binding.
    fs::write(&exe, b"verifier bytez").expect("rewrite");
    assert!(!verifier_matches_sibling_manifest(&exe));
    assert_eq!(
        resolve_packaged_verifier(Some(directory.path()), Some(&sha256_hex(bytes))),
        Err(VERIFIER_INTEGRITY_INVALID)
    );
}

#[test]
fn a_hard_linked_verifier_is_refused_before_its_bytes_can_execute() {
    let directory = tempdir().expect("tempdir");
    let bytes = b"MZ verifier stand-in\n";
    let exe = write_verifier(directory.path(), bytes, Some(manifest_for(bytes)));
    fs::hard_link(&exe, directory.path().join("verifier-hardlink.exe")).expect("verifier link");
    assert_eq!(
        resolve_packaged_verifier(Some(directory.path()), Some(&sha256_hex(bytes))),
        Err(VERIFIER_INTEGRITY_INVALID)
    );
}

#[cfg(windows)]
#[test]
fn a_packaged_native_junction_is_not_an_exact_verifier_directory() {
    let directory = tempdir().expect("tempdir");
    let real = directory.path().join("real-native");
    fs::create_dir_all(&real).expect("real native");
    let bytes = b"MZ verifier stand-in\n";
    write_verifier(&real, bytes, Some(manifest_for(bytes)));
    let junction = directory.path().join("native");
    let status = std::process::Command::new("cmd.exe")
        .args([
            "/d",
            "/c",
            "mklink",
            "/J",
            junction.to_string_lossy().as_ref(),
            real.to_string_lossy().as_ref(),
        ])
        .status()
        .expect("mklink");
    assert!(status.success(), "mklink /J failed");
    assert_eq!(
        resolve_packaged_verifier(Some(&junction), Some(&sha256_hex(bytes))),
        Err(VERIFIER_INTEGRITY_INVALID)
    );
    fs::remove_dir(&junction).expect("remove junction");
}

#[test]
fn a_missing_or_malformed_manifest_is_a_refusal_not_a_pass() {
    let directory = tempdir().expect("tempdir");
    let bytes = b"verifier bytes";

    // No manifest at all: deleting it must not switch the check off.
    let exe = write_verifier(directory.path(), bytes, None);
    assert!(!verifier_matches_sibling_manifest(&exe));

    for hostile in [
        mutated_manifest(bytes, "schema", json!("another-schema")),
        mutated_manifest(bytes, "exeFile", json!("somethingelse.exe")),
        // UPPERCASE hex is not what the producer mints.
        mutated_manifest(bytes, "exeSha256", json!("A".repeat(64))),
        mutated_manifest(bytes, "exeSha256", json!("a".repeat(64))),
        // A key the producer never writes, and one it always writes.
        mutated_manifest(bytes, "extra", json!("surplus")),
        json!({ "schema": VERIFIER_MANIFEST_SCHEMA }),
        json!([1, 2, 3]),
    ] {
        write_verifier(directory.path(), bytes, Some(hostile.clone()));
        assert!(
            !verifier_matches_sibling_manifest(&exe),
            "accepted {hostile}"
        );
    }

    // And an absent satellite is its own reason, not "not packaged".
    let empty = tempdir().expect("tempdir");
    assert_eq!(
        resolve_packaged_verifier(Some(empty.path()), Some(&sha256_hex(bytes))),
        Err(VERIFIER_MISSING)
    );
    assert_eq!(
        resolve_packaged_verifier(None, Some(&sha256_hex(bytes))),
        Err(NOT_PACKAGED)
    );
}

#[test]
fn a_reformatted_manifest_is_refused_because_the_bytes_are_the_record() {
    let directory = tempdir().expect("tempdir");
    let bytes = b"verifier bytes";
    let exe = write_verifier(directory.path(), bytes, Some(manifest_for(bytes)));
    assert!(verifier_matches_sibling_manifest(&exe));

    // The producer writes ONE compact line plus a newline. Pretty-printing
    // it, or appending to it, is a different document.
    for reformatted in [
        format!(
            "{}\n",
            serde_json::to_string_pretty(&manifest_for(bytes)).expect("pretty")
        ),
        format!(
            "{}\n\n",
            serde_json::to_string(&manifest_for(bytes)).expect("compact")
        ),
        serde_json::to_string(&manifest_for(bytes)).expect("no newline"),
    ] {
        fs::write(directory.path().join(VERIFIER_MANIFEST_NAME), &reformatted)
            .expect("reformat");
        assert!(
            !verifier_matches_sibling_manifest(&exe),
            "accepted {reformatted:?}"
        );
    }
}

fn trusted_pins() -> TrustedSignerPins {
    TrustedSignerPins::new("a".repeat(64), "b".repeat(64)).expect("trusted pins")
}

#[test]
fn the_job_uses_shell_trusted_pins_and_never_has_an_unsigned_policy() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    let trusted = trusted_pins();
    let mut record = download_record("0.2.0", INSTALLER_NAME, BYTES);
    record["signerPins"] = json!({
        "subjectSha256": trusted.subject_sha256,
        "thumbprintSha256": trusted.thumbprint_sha256,
    });
    stage_with_record(root, "0.2.0", INSTALLER_NAME, BYTES, record);
    let staged = resolve_staged_installer(root, "0.2.0").expect("resolve");
    let job = build_verification_job(&staged, "0.1.39", &trusted).expect("build job");
    let job = serde_json::to_value(job).expect("job value");

    assert_eq!(job["packagePath"], job["expectedPackagePath"]);
    assert_eq!(job["expectedSizeBytes"], json!(BYTES.len()));
    assert_eq!(job["expectedSha512"], json!(base64_sha512(BYTES)));
    assert_eq!(job["currentVersion"], json!("0.1.39"));
    assert_eq!(job["manifest"]["version"], json!("0.2.0"));
    assert_eq!(
        job["manifest"]["files"][0]["fileName"],
        json!(INSTALLER_NAME)
    );
    assert_eq!(
        job["manifest"]["files"][0]["artifactUrl"],
        json!(artifact_url("0.2.0", INSTALLER_NAME))
    );
    assert_eq!(
        job["signerPolicy"],
        json!({
            "mode": "pinned-sha256",
            "subjectSha256": trusted.subject_sha256,
            "thumbprintSha256": trusted.thumbprint_sha256,
        })
    );
    assert!(!job.to_string().contains("unsigned-accepted"));
}

#[test]
fn staged_signer_pins_are_only_a_corroborating_copy_of_shell_authority() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    let trusted = trusted_pins();

    stage(root, "0.2.0", INSTALLER_NAME, BYTES);
    let missing = resolve_staged_installer(root, "0.2.0").expect("resolve missing pins");
    assert_eq!(
        build_verification_job(&missing, "0.1.39", &trusted),
        Err(STAGED_SIGNER_AUTHORITY_REQUIRED)
    );

    let mut record = download_record("0.2.0", INSTALLER_NAME, BYTES);
    record["signerPins"] = json!({
        "subjectSha256": "c".repeat(64),
        "thumbprintSha256": trusted.thumbprint_sha256,
    });
    stage_with_record(root, "0.2.0", INSTALLER_NAME, BYTES, record);
    let mismatched = resolve_staged_installer(root, "0.2.0").expect("resolve mismatch");
    assert_eq!(
        build_verification_job(&mismatched, "0.1.39", &trusted),
        Err(STAGED_SIGNER_AUTHORITY_MISMATCH)
    );
}

#[test]
fn malformed_shell_pins_never_become_a_trusted_configuration() {
    assert_eq!(
        TrustedSignerPins::new("A".repeat(64), "b".repeat(64)),
        Err(TRUSTED_SIGNER_PINS_INVALID)
    );
    assert_eq!(
        TrustedSignerPins::new("a".repeat(64), String::new()),
        Err(TRUSTED_SIGNER_PINS_INVALID)
    );
}

// -----------------------------------------------------------------------
// Staged receipts written before `ea39fa1a9` renamed the product.
// -----------------------------------------------------------------------

// -----------------------------------------------------------------------
// The feed's signer identity, consumed by the native verification job.
//
// Until 2026-09-03 no producer wrote `signerSubjectSha256` /
// `signerThumbprintSha256` into an update feed, so a PINNED client refused
// every feed the pipeline could build and this half of the chain had no
// reachable input (WORKER3-COMPLEMENT-31-20260903.md §5.2).
//
// Both fixtures are the REAL producer's output, regenerated and byte-compared
// by `tests/codevalanche-desktop-update-feed-signer.test.mts`, so a shape
// change in the TypeScript writer cannot leave this Rust proof reading a
// document the product no longer emits.
// -----------------------------------------------------------------------

mod update_idle_unsigned_tests { include!("update_idle_unsigned_tests.rs"); }
