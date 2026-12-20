//! Update handoff tests: pre-rename receipts, stamped feed identities and lifecycle dispositions.

use super::*;

/// An install that downloaded 0.2.0 before the rename and is opened by the
/// renamed shell: `download.json` still says `creator-desktop-update-
/// download-v1`, and the artifact beside it is still the right bytes.
#[test]
fn a_pre_rename_staged_download_receipt_resolves_to_its_artifact() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    let legacy_installer = "Creator-Setup-0.2.0.exe";
    let mut record = download_record("0.2.0", legacy_installer, BYTES);
    record["schema"] = json!(LEGACY_METADATA_SCHEMA);
    let package = stage_with_record(root, "0.2.0", legacy_installer, BYTES, record);

    let resolved = resolve_staged_installer(root, "0.2.0").expect("resolve");
    assert_eq!(resolved.package_path, package);
    assert_eq!(resolved.version, "0.2.0");
    assert_eq!(resolved.file_name, legacy_installer);
    assert_eq!(resolved.sha512, base64_sha512(BYTES));
}

/// The alias relaxes the TAG ONLY: a legacy record whose digest, phase or
/// version does not match is refused exactly as a canonical one is.
#[test]
fn a_pre_rename_staged_receipt_keeps_every_other_invariant() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();

    let mut wrong_phase = download_record("0.2.0", INSTALLER_NAME, BYTES);
    wrong_phase["schema"] = json!(LEGACY_METADATA_SCHEMA);
    wrong_phase["phase"] = json!("downloading");
    stage_with_record(root, "0.2.0", INSTALLER_NAME, BYTES, wrong_phase);
    assert_eq!(
        resolve_staged_installer(root, "0.2.0"),
        Err(STAGED_NOT_READY)
    );

    let mut wrong_version = download_record("0.2.0", INSTALLER_NAME, BYTES);
    wrong_version["schema"] = json!(LEGACY_METADATA_SCHEMA);
    wrong_version["version"] = json!("0.9.9");
    stage_with_record(root, "0.2.0", INSTALLER_NAME, BYTES, wrong_version);
    assert_eq!(
        resolve_staged_installer(root, "0.2.0"),
        Err(STAGED_METADATA_INVALID)
    );

    let mut foreign = download_record("0.2.0", INSTALLER_NAME, BYTES);
    foreign["schema"] = json!("acme-desktop-update-download-v1");
    stage_with_record(root, "0.2.0", INSTALLER_NAME, BYTES, foreign);
    assert_eq!(
        resolve_staged_installer(root, "0.2.0"),
        Err(STAGED_METADATA_INVALID),
        "an unrelated schema is not an accepted alias"
    );
}

/// Rollback authorization: both witnesses may be pre-rename, and the
/// baseline is still bound to the exact recorded artifact.
#[test]
fn a_pre_rename_rollback_baseline_authorizes_only_its_exact_artifact() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    let legacy_installer = "Creator-Setup-0.1.0.exe";
    let mut staged_record = download_record("0.1.0", legacy_installer, BYTES);
    staged_record["schema"] = json!(LEGACY_METADATA_SCHEMA);
    stage_with_record(root, "0.1.0", legacy_installer, BYTES, staged_record);
    fs::write(
        root.join(STAGING_DIR).join(ROLLBACK_NAME),
        json!({
            "schema": "creator-desktop-update-rollback-v1",
            "previousVersion": "0.1.0",
            "toVersion": "0.2.0",
            "fileName": legacy_installer,
            "sizeBytes": BYTES.len(),
            "sha512": base64_sha512(BYTES),
            "recordedAt": "2026-08-27T00:00:00.000Z"
        })
        .to_string(),
    )
    .expect("legacy rollback baseline");

    let resolved = resolve_rollback_installer(root, "0.1.0", "0.2.0").expect("rollback");
    assert_eq!(resolved.version, "0.1.0");
    assert_eq!(resolved.file_name, legacy_installer);
    // Any version other than the recorded baseline is still refused.
    assert_eq!(
        resolve_rollback_installer(root, "0.1.1", "0.2.0"),
        Err(ROLLBACK_VERSION_MISMATCH)
    );
}

const STAMPED_FEED: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/update-feed-stable-stamped.json"
));

const UNSTAMPED_FEED: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/update-feed-stable-unstamped.json"
));

fn feed_signer_pins(feed: &str) -> Option<(String, String)> {
    let document: Value = serde_json::from_str(feed).expect("feed JSON");
    let subject = document.get("signerSubjectSha256")?.as_str()?.to_owned();
    let thumbprint = document.get("signerThumbprintSha256")?.as_str()?.to_owned();
    Some((subject, thumbprint))
}

#[test]
fn a_stamped_feed_identity_is_what_the_native_job_pins_the_installer_to() {
    let (subject, thumbprint) =
        feed_signer_pins(STAMPED_FEED).expect("stamped feed carries an identity");
    // Canonical on arrival: the shell compares its embedded pins to these
    // bytes literally, so a feed that needed normalising would already be a
    // feed that cannot match.
    assert!(is_lowercase_sha256(&subject), "{subject}");
    assert!(is_lowercase_sha256(&thumbprint), "{thumbprint}");
    assert_ne!(subject, thumbprint);

    let trusted =
        TrustedSignerPins::new(subject.clone(), thumbprint.clone()).expect("feed pins are valid");
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    let mut record = download_record("0.2.0", INSTALLER_NAME, BYTES);
    // Exactly what the download service copies out of the candidate the feed
    // produced (`writeReadyMetadata` in codevalancheDesktopUpdateService.ts).
    record["signerPins"] = json!({
        "subjectSha256": subject,
        "thumbprintSha256": thumbprint,
    });
    stage_with_record(root, "0.2.0", INSTALLER_NAME, BYTES, record);

    let staged = resolve_staged_installer(root, "0.2.0").expect("resolve");
    assert_eq!(
        staged.signer_pins,
        Some((subject.clone(), thumbprint.clone()))
    );

    let job = build_verification_job(&staged, "0.1.0", &trusted).expect("job");
    assert_eq!(job.signer_policy.mode, "pinned-sha256");
    assert_eq!(job.signer_policy.subject_sha256, subject);
    assert_eq!(job.signer_policy.thumbprint_sha256, thumbprint);
}

#[test]
fn a_feed_with_no_identity_can_never_satisfy_a_pinned_shell() {
    // The unsigned dev channel's feed, unchanged: it carries no identity at
    // all, and that is the property the whole dev path depends on.
    assert_eq!(feed_signer_pins(UNSTAMPED_FEED), None);

    // A client following it produces a record with no `signerPins`, and the
    // job builder refuses rather than inventing signer authority.
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    stage(root, "0.2.0", INSTALLER_NAME, BYTES);
    let staged = resolve_staged_installer(root, "0.2.0").expect("resolve");
    assert_eq!(staged.signer_pins, None);
    assert_eq!(
        build_verification_job(&staged, "0.1.0", &trusted_pins()),
        Err(STAGED_SIGNER_AUTHORITY_REQUIRED)
    );
}

#[test]
fn a_stamped_feed_from_another_publisher_is_refused_by_the_job_builder() {
    let (subject, thumbprint) =
        feed_signer_pins(STAMPED_FEED).expect("stamped feed carries an identity");
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    let mut record = download_record("0.2.0", INSTALLER_NAME, BYTES);
    record["signerPins"] = json!({
        "subjectSha256": subject,
        "thumbprintSha256": thumbprint,
    });
    stage_with_record(root, "0.2.0", INSTALLER_NAME, BYTES, record);
    let staged = resolve_staged_installer(root, "0.2.0").expect("resolve");

    // The shell's own pins are a DIFFERENT publisher's. A stamped feed is
    // not authority by itself; matching the installed shell is.
    assert_eq!(
        build_verification_job(&staged, "0.1.0", &trusted_pins()),
        Err(STAGED_SIGNER_AUTHORITY_MISMATCH)
    );
}

#[test]
fn the_recorded_feeds_differ_only_by_the_signer_identity() {
    // The whole safety argument for stamping rests on this: turning the
    // identity on adds two fields and moves nothing else, so the unsigned
    // dev channel's bytes cannot drift while the signed path is prepared.
    let stamped: Value = serde_json::from_str(STAMPED_FEED).expect("stamped JSON");
    let unstamped: Value = serde_json::from_str(UNSTAMPED_FEED).expect("unstamped JSON");
    let mut reduced = stamped.as_object().expect("object").clone();
    reduced.remove("signerSubjectSha256");
    reduced.remove("signerThumbprintSha256");
    assert_eq!(Value::Object(reduced), unstamped);
}

#[test]
fn lifecycle_disposition_preflight_refusal_proves_runtime_intact() {
    let directory = tempdir().unwrap();
    let authority = UpdateHandoffAuthority::new(lifecycle_config(
        directory.path(),
        successful_runner(),
        std::sync::Arc::new(|_, _| Ok(())),
        std::sync::Arc::new(|| panic!("preflight cannot quiesce")),
        std::sync::Arc::new(|| panic!("preflight cannot exit")),
    ));
    let outcome = authority.install_with_disposition("0.2.0", false);
    assert_eq!(outcome.disposition, InstallDisposition::RuntimeIntact);
    assert_eq!(outcome.response["ok"], false);
    assert!(outcome.response.get("disposition").is_none());
}

#[test]
fn lifecycle_disposition_pre_destructive_refusal_is_intact_even_for_ambiguous_error_text() {
    let directory = tempdir().unwrap();
    staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let authority = UpdateHandoffAuthority::new(lifecycle_config(
        directory.path(),
        std::sync::Arc::new(|_| panic!("refusal cannot spawn")),
        std::sync::Arc::new(|_, _| Ok(())),
        std::sync::Arc::new(|| Err("staged_installer_audit_write_failed".into())),
        std::sync::Arc::new(|| panic!("refusal cannot exit")),
    ));
    let outcome = authority.install_with_disposition("0.2.0", false);
    assert_eq!(outcome.disposition, InstallDisposition::RuntimeIntact);
    assert_eq!(
        outcome.response,
        json!({"ok":false,"error":"staged_installer_audit_write_failed"})
    );
}

#[test]
fn lifecycle_disposition_post_quiesce_audit_failure_and_returning_exit_is_not_intact() {
    let directory = tempdir().unwrap();
    staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let exits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen = exits.clone();
    let authority = UpdateHandoffAuthority::new(lifecycle_config(
        directory.path(),
        std::sync::Arc::new(|_| ProcessOutput {
            exit_code: Some(1),
            stdout: vec![],
        }),
        std::sync::Arc::new(|_, entry| {
            if entry.event == "install_restart_authorized" {
                Ok(())
            } else {
                Err("fixture audit failure")
            }
        }),
        std::sync::Arc::new(|| Ok(())),
        std::sync::Arc::new(move || {
            seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }),
    ));
    let outcome = authority.install_with_disposition("0.2.0", false);
    assert_eq!(outcome.disposition, InstallDisposition::ExitRequested);
    assert_eq!(
        outcome.response,
        json!({"ok":false,"error":"staged_installer_audit_write_failed"})
    );
    assert_eq!(exits.load(std::sync::atomic::Ordering::SeqCst), 1);
}

#[test]
fn lifecycle_disposition_success_preserves_public_json_and_reports_exit() {
    let directory = tempdir().unwrap();
    staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let authority = UpdateHandoffAuthority::new(lifecycle_config(
        directory.path(),
        successful_runner(),
        std::sync::Arc::new(|_, _| Ok(())),
        std::sync::Arc::new(|| Ok(())),
        std::sync::Arc::new(|| {}),
    ));
    let outcome = authority.install_with_disposition("0.2.0", false);
    assert_eq!(outcome.disposition, InstallDisposition::ExitRequested);
    assert_eq!(outcome.response["ok"], true);
    assert_eq!(outcome.response, authority.install("0.2.0", false));
    assert!(outcome.response.get("disposition").is_none());
}
