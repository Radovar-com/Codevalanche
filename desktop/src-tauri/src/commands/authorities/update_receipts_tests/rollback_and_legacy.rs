//! Update receipt tests: the rollout vocabulary, rollback records and pre-rename receipts.

use super::*;

#[test]
fn the_rollout_stage_vocabulary_is_closed() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    for (requested, expected) in [
        ("canary", "canary"),
        ("staged", "staged"),
        ("general", "general"),
        ("experimental", "general"),
        ("", "general"),
    ] {
        let entry = append_audit_entry(
            root,
            AuditAppend {
                event: "install_started",
                from_version: "0.1.39",
                to_version: "0.2.0",
                rollout_stage: requested,
                reason: "",
                installer_path: "",
                occurred_at: "2026-08-30T10:00:00.000Z",
                updater_verification: Value::Null,
                handoff_identity: Value::Null,
                process_id: None,
            },
        )
        .expect("append");
        assert_eq!(entry.rollout_stage, expected, "{requested}");
    }
}

/// PARITY: the rollback baseline the `.cjs` wrote reads back here.
#[test]
fn the_rollback_record_the_cjs_wrote_reads_back() {
    let root = fixture_root().join("rollback");
    let record = read_rollback_record(&root)
        .expect("read")
        .expect("a baseline");
    assert_eq!(record["previousVersion"], json!("0.1.38"));
    assert_eq!(record["toVersion"], json!("0.1.39"));
    assert_eq!(record["staged"], json!(true));
    assert!(record["recordedAt"]
        .as_str()
        .is_some_and(|value| value.ends_with('Z')));
    // The renderer reads exactly these four fields; the artifact's hash and
    // file name stay host-side.
    assert_eq!(record.as_object().map(|object| object.len()), Some(4));
    assert!(record.get("sha512").is_none());
    assert!(record.get("fileName").is_none());
}

#[test]
fn rollback_is_not_staged_when_the_recorded_artifact_is_missing() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    seed_rollback_fixture(root);
    fs::remove_file(
        root.join(STAGING_DIR)
            .join("0.1.38")
            .join("Codevalanche-Setup-0.1.38.exe"),
    )
    .expect("remove artifact");

    let record = read_rollback_record(root)
        .expect("read")
        .expect("rollback receipt");
    assert_eq!(record["staged"], json!(false));
}

#[test]
fn rollback_is_not_staged_when_the_artifact_is_truncated() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    seed_rollback_fixture(root);
    fs::write(
        root.join(STAGING_DIR)
            .join("0.1.38")
            .join("Codevalanche-Setup-0.1.38.exe"),
        b"truncated",
    )
    .expect("truncate artifact");

    let record = read_rollback_record(root)
        .expect("read")
        .expect("rollback receipt");
    assert_eq!(record["staged"], json!(false));
}

#[test]
fn rollback_is_not_staged_when_the_streamed_sha512_does_not_match() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    seed_rollback_fixture(root);
    let path = rollback_path(root);
    let mut receipt: Value =
        serde_json::from_str(&fs::read_to_string(&path).expect("read rollback receipt"))
            .expect("parse rollback receipt");
    receipt["sha512"] = json!(
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=="
    );
    fs::write(&path, receipt.to_string()).expect("write wrong digest");

    let record = read_rollback_record(root)
        .expect("read")
        .expect("rollback receipt");
    assert_eq!(record["staged"], json!(false));
}

#[test]
fn rollback_is_not_staged_when_the_artifact_path_is_not_a_regular_file() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    seed_rollback_fixture(root);
    let artifact = root
        .join(STAGING_DIR)
        .join("0.1.38")
        .join("Codevalanche-Setup-0.1.38.exe");
    fs::remove_file(&artifact).expect("remove artifact");
    fs::create_dir(&artifact).expect("replace artifact with directory");

    let record = read_rollback_record(root)
        .expect("read")
        .expect("rollback receipt");
    assert_eq!(record["staged"], json!(false));
}

#[cfg(any(windows, unix))]
#[test]
fn rollback_is_not_staged_when_an_intermediate_version_link_escapes_updates() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    let staging = root.join(STAGING_DIR);
    fs::create_dir_all(&staging).expect("staging");
    fs::copy(
        fixture_root()
            .join("rollback")
            .join(STAGING_DIR)
            .join(ROLLBACK_NAME),
        staging.join(ROLLBACK_NAME),
    )
    .expect("copy rollback receipt");

    let outside = tempdir().expect("outside tempdir");
    fs::copy(
        fixture_root()
            .join("rollback")
            .join(STAGING_DIR)
            .join("0.1.38")
            .join("Codevalanche-Setup-0.1.38.exe"),
        outside.path().join("Codevalanche-Setup-0.1.38.exe"),
    )
    .expect("copy outside artifact");
    create_directory_link(outside.path(), &staging.join("0.1.38"))
        .expect("create privilege-free directory link");

    let record = read_rollback_record(root)
        .expect("read")
        .expect("rollback receipt");
    assert_eq!(record["staged"], json!(false));
}

#[test]
fn a_record_from_another_schema_or_with_no_version_is_refused() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    fs::create_dir_all(root.join(STAGING_DIR)).expect("staging");
    for hostile in [
        json!({ "schema": "something-else", "previousVersion": "0.1.38" }),
        json!({ "schema": ROLLBACK_SCHEMA, "previousVersion": "" }),
        json!({ "schema": ROLLBACK_SCHEMA, "previousVersion": "../escape" }),
        json!({ "previousVersion": "0.1.38" }),
        json!({
            "schema": ROLLBACK_SCHEMA,
            "previousVersion": "0.1.38",
            "toVersion": "../escape",
            "fileName": "Codevalanche-Setup-0.1.38.exe",
            "sha512": "FByjJDL4/9JDn3p9sRBOfQRcAQTkLLYUCiLmiLsOqbBDjVz6uIZ1RZeJsWlM5mNy319eUT/7vfFcSCA3CfNJ7w==",
            "sizeBytes": 59
        }),
        json!({
            "schema": ROLLBACK_SCHEMA,
            "previousVersion": "0.1.38",
            "toVersion": "0.1.39",
            "fileName": "../outside.exe",
            "sha512": "FByjJDL4/9JDn3p9sRBOfQRcAQTkLLYUCiLmiLsOqbBDjVz6uIZ1RZeJsWlM5mNy319eUT/7vfFcSCA3CfNJ7w==",
            "sizeBytes": 59
        }),
        json!({
            "schema": ROLLBACK_SCHEMA,
            "previousVersion": "0.1.38",
            "toVersion": "0.1.39",
            "fileName": "Codevalanche-Setup-0.1.38.exe",
            "sha512": "not-a-sha512",
            "sizeBytes": 59
        }),
        json!({
            "schema": ROLLBACK_SCHEMA,
            "previousVersion": "0.1.38",
            "toVersion": "0.1.39",
            "fileName": "Codevalanche-Setup-0.1.38.exe",
            "sha512": "FByjJDL4/9JDn3p9sRBOfQRcAQTkLLYUCiLmiLsOqbBDjVz6uIZ1RZeJsWlM5mNy319eUT/7vfFcSCA3CfNJ7w==",
            "sizeBytes": 0
        }),
    ] {
        fs::write(rollback_path(root), hostile.to_string()).expect("write");
        assert_eq!(
            read_rollback_record(root),
            Err("update_rollback_record_invalid"),
            "accepted {hostile}"
        );
    }
    fs::write(rollback_path(root), "not json").expect("write");
    assert_eq!(
        read_rollback_record(root),
        Err("update_rollback_record_invalid")
    );
}

#[test]
fn an_absent_baseline_is_absent_not_an_error() {
    let directory = tempdir().expect("tempdir");
    assert_eq!(read_rollback_record(directory.path()), Ok(None));
}

/// Builds the exact line a pre-rename `staged-install.cjs` wrote: the
/// legacy tag is inside the hashed region, and `hash` is spliced in last.
fn legacy_audit_line(sequence: u64, previous_hash: Option<&str>) -> String {
    let previous = match previous_hash {
        Some(hash) => format!("\"{hash}\""),
        None => "null".to_owned(),
    };
    let unsigned = format!(
        concat!(
            r#"{{"schema":"creator-desktop-update-audit-v1","sequence":{},"previousHash":{},"#,
            r#""occurredAt":"2026-08-27T00:0{}:00.000Z","event":"installer_launch_authorized","#,
            r#""fromVersion":"0.1.0","toVersion":"0.2.0","rolloutStage":"general","#,
            r#""reason":"","installerPath":"C:/staged/Creator.exe","updaterVerification":null}}"#
        ),
        sequence, previous, sequence,
    );
    let hash = hash_canonical(&unsigned);
    format!(
        "{},\"hash\":\"{}\"}}\n",
        unsigned.strip_suffix('}').expect("object"),
        hash
    )
}

fn legacy_rollback_value() -> Value {
    json!({
        "schema": LEGACY_ROLLBACK_SCHEMA,
        "previousVersion": "0.1.0",
        "toVersion": "0.2.0",
        "fileName": "Creator-Setup-0.1.0.exe",
        "sizeBytes": 1,
        "sha512": BASE64_STANDARD.encode([0_u8; 64]),
        "recordedAt": "2026-08-27T00:00:00.000Z"
    })
}

#[test]
fn a_pre_rename_audit_chain_still_verifies_over_its_stored_bytes() {
    let root = tempdir().expect("temporary user data");
    fs::create_dir_all(root.path().join(STAGING_DIR)).expect("staging directory");
    let first = legacy_audit_line(1, None);
    let first_hash = serde_json::from_str::<Value>(first.trim()).expect("json")["hash"]
        .as_str()
        .expect("hash")
        .to_owned();
    let second = legacy_audit_line(2, Some(&first_hash));
    fs::write(audit_path(root.path()), format!("{first}{second}")).expect("legacy audit");

    let entries = verify_chain(root.path()).expect("pre-rename chain must verify");
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].hash, first_hash);
    assert_eq!(
        entries[1].previous_hash.as_deref(),
        Some(first_hash.as_str())
    );
}

/// The chain does not fork at the rename: the canonical entry appended on
/// the upgraded install links to the LEGACY entry's stored hash, and the
/// whole file still verifies afterwards.
#[test]
fn the_next_entry_after_a_pre_rename_chain_is_canonical_and_still_links() {
    let root = tempdir().expect("temporary user data");
    fs::create_dir_all(root.path().join(STAGING_DIR)).expect("staging directory");
    let first = legacy_audit_line(1, None);
    let first_hash = serde_json::from_str::<Value>(first.trim()).expect("json")["hash"]
        .as_str()
        .expect("hash")
        .to_owned();
    fs::write(audit_path(root.path()), first).expect("legacy audit");

    let appended = append(
        root.path(),
        "install_started",
        "0.2.1",
        "2026-09-02T00:00:00.000Z",
    );
    assert_eq!(appended.sequence, 2);
    assert_eq!(appended.previous_hash.as_deref(), Some(first_hash.as_str()));

    let raw = fs::read_to_string(audit_path(root.path())).expect("audit text");
    let appended_line = raw.lines().nth(1).expect("appended line");
    assert!(
        appended_line.contains("\"schema\":\"codevalanche-desktop-update-audit-v1\""),
        "the next write must be canonical: {appended_line}"
    );
    assert_eq!(verify_chain(root.path()).expect("chain").len(), 2);
}

/// The alias is on the TAG ONLY. Rewriting a stored legacy entry to look
/// canonical without rehashing must still be refused, because the tag is
/// inside the hashed region.
#[test]
fn a_pre_rename_entry_retagged_without_rehashing_is_refused() {
    let root = tempdir().expect("temporary user data");
    fs::create_dir_all(root.path().join(STAGING_DIR)).expect("staging directory");
    let retagged =
        legacy_audit_line(1, None).replace("creator-desktop-update-audit-v1", AUDIT_SCHEMA);
    fs::write(audit_path(root.path()), retagged).expect("retagged audit");
    assert_eq!(
        verify_chain(root.path()),
        Err("update_audit_chain_invalid"),
        "the stored tag is hashed evidence, not a label"
    );
}

#[test]
fn an_unrelated_audit_schema_is_not_an_accepted_alias() {
    let root = tempdir().expect("temporary user data");
    fs::create_dir_all(root.path().join(STAGING_DIR)).expect("staging directory");
    let foreign = legacy_audit_line(1, None).replace("creator-desktop", "acme-desktop");
    // Rehash it so only the tag is wrong.
    let unsigned = canonical_from_line(foreign.trim()).expect("unsigned");
    let unsigned = format!("{unsigned}}}");
    let line = format!(
        "{},\"hash\":\"{}\"}}\n",
        unsigned.strip_suffix('}').expect("object"),
        hash_canonical(&unsigned)
    );
    fs::write(audit_path(root.path()), line).expect("foreign audit");
    assert_eq!(verify_chain(root.path()), Err("update_audit_chain_invalid"));
}

#[test]
fn a_pre_rename_rollback_receipt_is_read_and_projected_canonically() {
    let root = tempdir().expect("temporary user data");
    fs::create_dir_all(root.path().join(STAGING_DIR)).expect("staging directory");
    fs::write(
        rollback_path(root.path()),
        format!(
            "{}\n",
            serde_json::to_string_pretty(&legacy_rollback_value()).unwrap()
        ),
    )
    .expect("legacy rollback receipt");

    let record = read_rollback_record(root.path())
        .expect("a pre-rename rollback receipt is readable")
        .expect("present");
    assert_eq!(record["previousVersion"], json!("0.1.0"));
    assert_eq!(record["toVersion"], json!("0.2.0"));
    // No baseline artifact was staged beside it, so the projection says so
    // rather than pretending a revert target exists.
    assert_eq!(record["staged"], json!(false));
    // The projection never re-exports a schema tag at all.
    assert!(record.get("schema").is_none());
}

/// Every other rollback invariant survives the alias.
#[test]
fn a_pre_rename_rollback_receipt_still_fails_every_other_invariant() {
    let directory = tempdir().expect("tempdir");
    let root = directory.path();
    fs::create_dir_all(root.join(STAGING_DIR)).expect("staging directory");
    for hostile in [
        json!({ "schema": LEGACY_ROLLBACK_SCHEMA, "previousVersion": "../escape" }),
        json!({
            "schema": LEGACY_ROLLBACK_SCHEMA,
            "previousVersion": "0.1.0",
            "toVersion": "0.2.0",
            "fileName": "../Setup.exe",
            "sizeBytes": 1,
            "sha512": BASE64_STANDARD.encode([0_u8; 64])
        }),
        json!({
            "schema": LEGACY_ROLLBACK_SCHEMA,
            "previousVersion": "0.1.0",
            "toVersion": "0.2.0",
            "fileName": "Creator-Setup-0.1.0.exe",
            "sizeBytes": 0,
            "sha512": BASE64_STANDARD.encode([0_u8; 64])
        }),
        json!({
            "schema": LEGACY_ROLLBACK_SCHEMA,
            "previousVersion": "0.1.0",
            "toVersion": "0.2.0",
            "fileName": "Creator-Setup-0.1.0.exe",
            "sizeBytes": 1,
            "sha512": "not-base64"
        }),
    ] {
        fs::write(rollback_path(root), hostile.to_string()).expect("write");
        assert_eq!(
            read_rollback_record(root),
            Err("update_rollback_record_invalid"),
            "accepted {hostile}"
        );
    }
}
