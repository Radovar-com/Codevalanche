//! Integration tests for the updater-verification satellite: real files on
//! disk, tampered one dimension at a time, plus the one-shot binary driven
//! over stdin exactly as the product would drive it.
//!
//! These are the crate's OWN tests — valuable, but not conformance evidence
//! (Rust grading Rust). The independent grading lives in
//! `tests/codevalanche-rust-updater-verification.test.mts`, where every digest is
//! recomputed by `node:crypto` and every verdict is read by the shipped
//! TypeScript contract door.

use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use codevalanche_updater_verification::{
    sha512, verify_job, CheckState, RefusalCode, VerificationJob,
};

struct Fixture {
    dir: PathBuf,
    package_path: PathBuf,
    file_name: String,
    bytes: Vec<u8>,
    sha512_base64: String,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn make_fixture(tag: &str) -> Fixture {
    let dir = std::env::temp_dir().join(format!(
        "codevalanche-updater-verification-{tag}-{}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).expect("fixture dir");
    let file_name = "Codevalanche-Desktop-Setup-9.9.9.exe".to_string();
    let package_path = dir.join(&file_name);
    // Deterministic but non-degenerate bytes: a copy/offset bug cannot pass on
    // a constant pattern.
    let bytes: Vec<u8> = (0..300_000u32)
        .map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8)
        .collect();
    fs::write(&package_path, &bytes).expect("fixture written");
    let sha512_base64 = sha512::sha512_base64(&bytes);
    Fixture {
        dir,
        package_path,
        file_name,
        bytes,
        sha512_base64,
    }
}

fn make_executable_fixture(tag: &str) -> Fixture {
    let mut fixture = make_fixture(tag);
    fixture.bytes = fs::read(env!("CARGO_BIN_EXE_codevalanche-updater-verification"))
        .expect("read verifier fixture executable");
    fs::write(&fixture.package_path, &fixture.bytes).expect("write executable fixture");
    fixture.sha512_base64 = sha512::sha512_base64(&fixture.bytes);
    fixture
}

fn job_json(fixture: &Fixture) -> serde_json::Value {
    serde_json::json!({
        "packagePath": fixture.package_path.to_string_lossy(),
        "expectedPackagePath": fixture.package_path.to_string_lossy(),
        "artifactUrl": "https://updates.example.test/Codevalanche-Desktop-Setup-9.9.9.exe",
        "expectedSizeBytes": fixture.bytes.len(),
        "expectedSha512": fixture.sha512_base64,
        "manifest": {
            "version": "9.9.9",
            "files": [{
                "fileName": fixture.file_name,
                "sizeBytes": fixture.bytes.len(),
                "sha512": fixture.sha512_base64,
                "artifactUrl": "https://updates.example.test/Codevalanche-Desktop-Setup-9.9.9.exe",
            }],
        },
        "currentVersion": "9.9.8",
        "signerPolicy": { "mode": "unsigned-accepted" },
    })
}

fn parse_job(json: serde_json::Value) -> VerificationJob {
    serde_json::from_value(json).expect("job parses")
}

fn receipt_journal(path: &Path) -> Vec<serde_json::Value> {
    fs::read_to_string(path)
        .expect("receipt journal is readable")
        .lines()
        .filter(|line| !line.is_empty())
        .map(|line| serde_json::from_str(line).expect("receipt journal record parses"))
        .collect()
}

#[test]
fn admits_an_exact_package_under_unsigned_accepted_policy() {
    let fixture = make_fixture("admit");
    let verdict = verify_job(&parse_job(job_json(&fixture)));
    assert!(verdict.is_admit(), "expected admit, got {verdict:?}");
    assert_eq!(verdict.checks.size, CheckState::Pass);
    assert_eq!(verdict.checks.sha512, CheckState::Pass);
    assert_eq!(verdict.checks.manifest_binding, CheckState::Pass);
    assert_eq!(verdict.checks.version_anti_rollback, CheckState::Pass);
    // Skipped is honest; it is never allowed to read as "pass".
    assert_eq!(
        verdict.checks.authenticode,
        CheckState::SkippedUnsignedPolicy
    );
}

#[test]
fn a_single_flipped_byte_is_a_sha512_refusal() {
    let fixture = make_fixture("flip");
    let mut tampered = fixture.bytes.clone();
    tampered[150_000] ^= 0x01;
    fs::write(&fixture.package_path, &tampered).expect("tampered written");

    let verdict = verify_job(&parse_job(job_json(&fixture)));
    assert!(!verdict.is_admit());
    assert_eq!(verdict.refusal_code, Some(RefusalCode::Sha512Mismatch));
    assert_eq!(verdict.checks.size, CheckState::Pass);
    assert_eq!(verdict.checks.sha512, CheckState::Fail);
    assert_eq!(verdict.checks.manifest_binding, CheckState::NotEvaluated);
    assert_eq!(verdict.checks.authenticode, CheckState::NotEvaluated);
}

#[test]
fn a_truncated_package_is_a_size_refusal_before_any_hashing() {
    let fixture = make_fixture("truncate");
    fs::write(
        &fixture.package_path,
        &fixture.bytes[..fixture.bytes.len() - 1],
    )
    .expect("truncated written");
    let verdict = verify_job(&parse_job(job_json(&fixture)));
    assert_eq!(verdict.refusal_code, Some(RefusalCode::SizeMismatch));
    assert_eq!(verdict.checks.size, CheckState::Fail);
    assert_eq!(verdict.checks.sha512, CheckState::NotEvaluated);
}

#[test]
fn a_missing_package_is_unreadable_not_a_mismatch() {
    let fixture = make_fixture("missing");
    fs::remove_file(&fixture.package_path).expect("removed");
    let verdict = verify_job(&parse_job(job_json(&fixture)));
    assert_eq!(verdict.refusal_code, Some(RefusalCode::PackageUnreadable));
}

#[test]
fn a_manifest_that_names_a_different_digest_does_not_bind() {
    let fixture = make_fixture("manifest-digest");
    let mut json = job_json(&fixture);
    let other = format!("{}==", "B".repeat(86));
    json["manifest"]["files"][0]["sha512"] = serde_json::Value::String(other);
    let verdict = verify_job(&parse_job(json));
    assert_eq!(
        verdict.refusal_code,
        Some(RefusalCode::ManifestBindingMismatch)
    );
    assert_eq!(verdict.checks.sha512, CheckState::Pass);
    assert_eq!(verdict.checks.manifest_binding, CheckState::Fail);
}

#[test]
fn a_manifest_that_names_a_different_file_does_not_bind() {
    let fixture = make_fixture("manifest-name");
    let mut json = job_json(&fixture);
    json["manifest"]["files"][0]["fileName"] =
        serde_json::Value::String("Codevalanche-Desktop-Setup-0.0.1.exe".to_string());
    let verdict = verify_job(&parse_job(json));
    assert_eq!(
        verdict.refusal_code,
        Some(RefusalCode::ManifestBindingMismatch)
    );
}

#[test]
fn an_equal_version_is_refused_anti_rollback() {
    let fixture = make_fixture("version-equal");
    let mut json = job_json(&fixture);
    json["currentVersion"] = serde_json::Value::String("9.9.9".to_string());
    let verdict = verify_job(&parse_job(json));
    assert_eq!(verdict.refusal_code, Some(RefusalCode::VersionNotNewer));
    assert_eq!(verdict.checks.version_anti_rollback, CheckState::Fail);
    assert_eq!(verdict.checks.authenticode, CheckState::NotEvaluated);
}

#[test]
fn a_downgrade_is_refused_anti_rollback() {
    let fixture = make_fixture("version-downgrade");
    let mut json = job_json(&fixture);
    json["currentVersion"] = serde_json::Value::String("10.0.0".to_string());
    let verdict = verify_job(&parse_job(json));
    assert_eq!(verdict.refusal_code, Some(RefusalCode::VersionNotNewer));
}

// Owner 20 Oct 2026: simple numbering from 1.0.0. The installed commit-count
// build (0.2.10026) is offered 1.0.0, whatever its third number; every EXE
// after it adds one, and nothing numbered lower ever replaces it.
#[test]
fn the_simple_numbering_from_one_is_ordered_by_numbers() {
    let fixture = make_fixture("version-simple-numbering");
    for (current, offered, admitted) in [
        ("0.2.10026", "1.0.0", true),
        ("0.2.10026-dev-0123456789ab", "1.0.0", true),
        ("0.2.99999", "1.0.0", true),
        ("1.0.0", "1.0.1", true),
        ("1.0.9", "1.1.0", true),
        ("1.0.0", "0.2.99999", false),
        ("1.0.1", "1.0.0", false),
    ] {
        let mut json = job_json(&fixture);
        json["currentVersion"] = serde_json::Value::String(current.to_string());
        json["manifest"]["version"] = serde_json::Value::String(offered.to_string());
        let verdict = verify_job(&parse_job(json));
        if admitted {
            assert!(verdict.is_admit(), "{current} -> {offered}: {verdict:?}");
        } else {
            assert_eq!(verdict.refusal_code, Some(RefusalCode::VersionNotNewer), "{current} -> {offered}");
        }
    }
}

#[cfg(windows)]
#[test]
fn a_pinned_policy_refuses_an_unsigned_package() {
    let fixture = make_fixture("pinned-unsigned");
    let mut json = job_json(&fixture);
    json["signerPolicy"] = serde_json::json!({
        "mode": "pinned",
        "subjectContains": ["CN=Codevalanche Signing"],
    });
    let verdict = verify_job(&parse_job(json));
    assert_eq!(
        verdict.refusal_code,
        Some(RefusalCode::AuthenticodeUnsigned)
    );
    assert_eq!(verdict.checks.version_anti_rollback, CheckState::Pass);
    assert_eq!(verdict.checks.authenticode, CheckState::Fail);
}

/// The hashed-pin bridge (`pinned-sha256`, the shape staged-install's env pins
/// take) is a REAL signature demand: today's unsigned package refuses exactly
/// as under raw pins — hashed pins are not a softer mode.
#[cfg(windows)]
#[test]
fn a_pinned_sha256_policy_refuses_an_unsigned_package() {
    let fixture = make_fixture("pinned-sha256-unsigned");
    let mut json = job_json(&fixture);
    json["signerPolicy"] = serde_json::json!({
        "mode": "pinned-sha256",
        "subjectSha256": "a".repeat(64),
        "thumbprintSha256": "b".repeat(64),
    });
    let verdict = verify_job(&parse_job(json));
    assert_eq!(
        verdict.refusal_code,
        Some(RefusalCode::AuthenticodeUnsigned)
    );
    assert_eq!(verdict.checks.version_anti_rollback, CheckState::Pass);
    assert_eq!(verdict.checks.authenticode, CheckState::Fail);
}

#[test]
fn a_pinned_sha256_policy_missing_one_pin_is_malformed_through_the_job_door() {
    let fixture = make_fixture("pinned-sha256-half");
    let mut json = job_json(&fixture);
    json["signerPolicy"] = serde_json::json!({
        "mode": "pinned-sha256",
        "subjectSha256": "a".repeat(64),
    });
    let verdict = verify_job(&parse_job(json));
    assert_eq!(verdict.refusal_code, Some(RefusalCode::JobMalformed));
    // A malformed job evaluates NOTHING — the package was never touched.
    assert_eq!(verdict.checks.size, CheckState::NotEvaluated);
    assert_eq!(verdict.checks.authenticode, CheckState::NotEvaluated);
}

// ---------------------------------------------------------------------------
// The one-shot binary, driven exactly as the product would drive it
// ---------------------------------------------------------------------------

fn run_binary(stdin_line: &str, arguments: &[&str]) -> (i32, serde_json::Value) {
    let exe = env!("CARGO_BIN_EXE_codevalanche-updater-verification");
    let mut child = Command::new(exe)
        .args(arguments)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("binary spawns");
    // Tolerate a broken pipe: `--taxonomy` exits without reading stdin, and a
    // write that raced its exit is not a test failure.
    let _ = child
        .stdin
        .take()
        .expect("stdin piped")
        .write_all(format!("{stdin_line}\n").as_bytes());
    let output = child.wait_with_output().expect("binary exits");
    let stdout = String::from_utf8(output.stdout).expect("stdout is UTF-8");
    let line = stdout.lines().next().unwrap_or_default();
    let value: serde_json::Value = serde_json::from_str(line)
        .unwrap_or_else(|error| panic!("verdict line is not JSON ({error}): {stdout:?}"));
    (output.status.code().unwrap_or(-1), value)
}

#[test]
fn the_binary_refuses_identical_bytes_from_a_different_path() {
    let fixture = make_fixture("wrong-path");
    let mut json = job_json(&fixture);
    json["expectedPackagePath"] = serde_json::Value::String(
        fixture
            .dir
            .join("9.9.9")
            .join(&fixture.file_name)
            .to_string_lossy()
            .into_owned(),
    );
    let (code, verdict) = run_binary(&json.to_string(), &[]);

    assert_eq!(code, 1);
    assert_eq!(verdict["refusalCode"], "manifest_binding_mismatch");
    assert_eq!(verdict["checks"]["size"], "pass");
    assert_eq!(verdict["checks"]["sha512"], "pass");
    assert_eq!(verdict["checks"]["manifest_binding"], "fail");
}

#[test]
fn the_binary_refuses_a_manifest_bound_to_a_different_feed_artifact() {
    let fixture = make_fixture("wrong-feed-artifact");
    let mut json = job_json(&fixture);
    json["artifactUrl"] =
        serde_json::Value::String("https://updates.example.test/Codevalanche.exe".to_string());
    json["manifest"]["files"][0]["artifactUrl"] =
        serde_json::Value::String("https://mirror.example.test/Codevalanche.exe".to_string());
    let (code, verdict) = run_binary(&json.to_string(), &[]);

    assert_eq!(code, 1);
    assert_eq!(verdict["refusalCode"], "manifest_binding_mismatch");
    assert_eq!(verdict["checks"]["manifest_binding"], "fail");
}

#[test]
fn the_binary_admits_and_exits_zero() {
    let fixture = make_fixture("bin-admit");
    let (code, verdict) = run_binary(&job_json(&fixture).to_string(), &[]);
    assert_eq!(verdict["verdict"], "admit", "{verdict}");
    assert_eq!(code, 0);
}

#[cfg(windows)]
#[test]
fn handoff_opens_the_locked_exact_file_and_reports_its_identity() {
    let fixture = make_executable_fixture("handoff-open");
    let (code, line) = run_binary(&job_json(&fixture).to_string(), &["--handoff", "open"]);
    assert_eq!(code, 0, "{line}");
    assert_eq!(line["verification"]["verdict"], "admit", "{line}");
    assert_eq!(line["handoff"]["status"], "spawned", "{line}");
    assert_eq!(line["handoff"]["action"], "open", "{line}");
    assert_eq!(line["handoff"]["identity"]["linkCount"], 1, "{line}");
    assert_eq!(
        line["handoff"]["identity"]["sizeBytes"],
        fixture.bytes.len(),
        "{line}"
    );
    assert!(line["handoff"]["processId"]
        .as_u64()
        .is_some_and(|pid| pid > 0));
}

#[cfg(windows)]
#[test]
fn handoff_installs_the_locked_exact_file_with_the_fixed_native_action() {
    let fixture = make_executable_fixture("handoff-install");
    let (code, line) = run_binary(&job_json(&fixture).to_string(), &["--handoff", "install"]);
    assert_eq!(code, 0, "{line}");
    assert_eq!(line["verification"]["verdict"], "admit", "{line}");
    assert_eq!(line["handoff"]["status"], "spawned", "{line}");
    assert_eq!(line["handoff"]["action"], "install", "{line}");
    assert_eq!(line["handoff"]["identity"]["linkCount"], 1, "{line}");
    assert!(line["handoff"]["processId"]
        .as_u64()
        .is_some_and(|pid| pid > 0));
}

#[cfg(windows)]
#[test]
fn handoff_refuses_an_extensionless_locked_file_beside_an_executable_without_spawning() {
    let mut fixture = make_executable_fixture("handoff-extensionless");
    let extensionless = fixture.dir.join("Payload");
    let adjacent_executable = fixture.dir.join("Payload.exe");
    fs::copy(&fixture.package_path, &extensionless).expect("extensionless locked payload");
    fs::copy(&fixture.package_path, &adjacent_executable).expect("adjacent executable");
    fixture.package_path = extensionless;
    fixture.file_name = "Payload".to_string();
    fixture.bytes = fs::read(&fixture.package_path).expect("extensionless payload bytes");
    fixture.sha512_base64 = sha512::sha512_base64(&fixture.bytes);

    let (code, line) = run_binary(&job_json(&fixture).to_string(), &["--handoff", "open"]);
    assert_eq!(code, 1, "{line}");
    assert_eq!(line["handoff"]["status"], "refused", "{line}");
    assert_eq!(
        line["handoff"]["error"], "installer_name_untrusted",
        "{line}"
    );
    assert!(line["handoff"]["processId"].is_null(), "{line}");
}

#[cfg(windows)]
#[test]
fn handoff_persists_spawned_identity_when_stdout_breaks_after_launch() {
    let fixture = make_executable_fixture("handoff-broken-stdout");
    let operation_id = "a".repeat(64);
    let receipt_path = fixture
        .dir
        .join(format!(".codevalanche-handoff-{operation_id}.json"));
    let exe = env!("CARGO_BIN_EXE_codevalanche-updater-verification");
    let mut child = Command::new(exe)
        .args([
            "--handoff",
            "open",
            "--receipt",
            receipt_path.to_string_lossy().as_ref(),
            "--operation-id",
            operation_id.as_str(),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("binary spawns");
    drop(child.stdout.take());
    child
        .stdin
        .take()
        .expect("stdin piped")
        .write_all(format!("{}\n", job_json(&fixture)).as_bytes())
        .expect("job written");
    let status = child.wait().expect("binary exits");
    assert_eq!(status.code(), Some(2), "stdout failure is a distinct exit");
    let journal = receipt_journal(&receipt_path);
    assert_eq!(journal.len(), 2, "prepared and spawned records are durable");
    assert_eq!(journal[0]["state"], "prepared");
    assert!(journal[0]["processId"].is_null());
    let receipt = &journal[1];
    assert_eq!(receipt["schema"], "codevalanche.updater-handoff-receipt@1");
    assert_eq!(receipt["operationId"], operation_id);
    assert_eq!(receipt["state"], "spawned");
    assert_eq!(receipt["action"], "open");
    assert_eq!(receipt["identity"]["linkCount"], 1);
    assert_eq!(
        receipt["packagePath"],
        fixture.package_path.to_string_lossy().as_ref()
    );
    assert_eq!(receipt["expectedSizeBytes"], fixture.bytes.len());
    assert_eq!(receipt["expectedSha512"], fixture.sha512_base64);
    assert_eq!(receipt["verification"]["verdict"], "admit");
    assert!(receipt["processId"].as_u64().is_some_and(|pid| pid > 0));
}

#[cfg(windows)]
#[test]
fn reconciliation_keeps_prepared_operation_pending_instead_of_launching_again() {
    let fixture = make_executable_fixture("handoff-reconcile-prepared");
    let operation_id = "b".repeat(64);
    let receipt_path = fixture
        .dir
        .join(format!(".codevalanche-handoff-{operation_id}.json"));
    let receipt_text = receipt_path.to_string_lossy().into_owned();
    let args = [
        "--handoff",
        "open",
        "--receipt",
        receipt_text.as_str(),
        "--operation-id",
        operation_id.as_str(),
    ];
    let (code, _) = run_binary(&job_json(&fixture).to_string(), &args);
    assert_eq!(code, 0);
    let receipt = receipt_journal(&receipt_path)
        .into_iter()
        .next()
        .expect("prepared record");
    fs::write(&receipt_path, format!("{}\n", receipt)).unwrap();
    let reconcile_args = [
        "--handoff",
        "open",
        "--reconcile-handoff",
        "--receipt",
        receipt_text.as_str(),
        "--operation-id",
        operation_id.as_str(),
    ];
    let (code, line) = run_binary(&job_json(&fixture).to_string(), &reconcile_args);
    assert_eq!(code, 1, "{line}");
    assert_eq!(line["handoff"]["status"], "pending", "{line}");
    assert_eq!(line["handoff"]["error"], "handoff_pending", "{line}");
    assert!(line["handoff"]["processId"].is_null(), "{line}");
}

#[cfg(windows)]
#[test]
fn reconciliation_treats_a_partial_spawned_tail_as_pending_not_a_new_launch() {
    let fixture = make_executable_fixture("handoff-reconcile-partial-tail");
    let operation_id = "d".repeat(64);
    let receipt_path = fixture
        .dir
        .join(format!(".codevalanche-handoff-{operation_id}.json"));
    let receipt_text = receipt_path.to_string_lossy().into_owned();
    let args = [
        "--handoff",
        "open",
        "--receipt",
        receipt_text.as_str(),
        "--operation-id",
        operation_id.as_str(),
    ];
    let (code, _) = run_binary(&job_json(&fixture).to_string(), &args);
    assert_eq!(code, 0);
    let prepared = receipt_journal(&receipt_path)
        .into_iter()
        .next()
        .expect("prepared record");
    fs::write(
        &receipt_path,
        format!("{}\n{{\"state\":\"spawned\"", prepared),
    )
    .unwrap();
    let reconcile_args = [
        "--handoff",
        "open",
        "--reconcile-handoff",
        "--receipt",
        receipt_text.as_str(),
        "--operation-id",
        operation_id.as_str(),
    ];

    let (code, line) = run_binary(&job_json(&fixture).to_string(), &reconcile_args);

    assert_eq!(code, 1, "{line}");
    assert_eq!(line["handoff"]["status"], "pending", "{line}");
    assert_eq!(line["handoff"]["error"], "handoff_pending", "{line}");
    assert!(line["handoff"]["processId"].is_null(), "{line}");
}

#[cfg(windows)]
#[test]
fn reconciliation_rejects_mutable_receipt_size_that_disagrees_with_locked_job() {
    let fixture = make_executable_fixture("handoff-reconcile-size");
    let operation_id = "c".repeat(64);
    let receipt_path = fixture
        .dir
        .join(format!(".codevalanche-handoff-{operation_id}.json"));
    let receipt_text = receipt_path.to_string_lossy().into_owned();
    let args = [
        "--handoff",
        "open",
        "--receipt",
        receipt_text.as_str(),
        "--operation-id",
        operation_id.as_str(),
    ];
    let (code, _) = run_binary(&job_json(&fixture).to_string(), &args);
    assert_eq!(code, 0);
    let mut receipt = receipt_journal(&receipt_path)
        .into_iter()
        .next()
        .expect("prepared record");
    receipt["expectedSizeBytes"] = serde_json::json!(999);
    receipt["identity"]["sizeBytes"] = serde_json::json!(999);
    fs::write(&receipt_path, format!("{}\n", receipt)).unwrap();
    let reconcile_args = [
        "--handoff",
        "open",
        "--reconcile-handoff",
        "--receipt",
        receipt_text.as_str(),
        "--operation-id",
        operation_id.as_str(),
    ];
    let (code, line) = run_binary(&job_json(&fixture).to_string(), &reconcile_args);
    assert_eq!(code, 1, "{line}");
    assert_eq!(line["handoff"]["status"], "refused", "{line}");
    assert_eq!(
        line["handoff"]["error"], "handoff_receipt_identity_mismatch",
        "{line}"
    );
    assert!(line["handoff"]["processId"].is_null(), "{line}");
}

#[cfg(windows)]
#[test]
fn reconciliation_refuses_a_receipt_pid_whose_live_image_is_not_the_locked_installer() {
    let fixture = make_executable_fixture("handoff-reconcile-process-image");
    let operation_id = "e".repeat(64);
    let receipt_path = fixture
        .dir
        .join(format!(".codevalanche-handoff-{operation_id}.json"));
    let receipt_text = receipt_path.to_string_lossy().into_owned();
    let args = [
        "--handoff",
        "open",
        "--receipt",
        receipt_text.as_str(),
        "--operation-id",
        operation_id.as_str(),
    ];
    let (code, _) = run_binary(&job_json(&fixture).to_string(), &args);
    assert_eq!(code, 0);
    let mut journal = receipt_journal(&receipt_path);
    assert_eq!(journal.len(), 2);
    journal[1]["processId"] = serde_json::json!(std::process::id());
    fs::write(
        &receipt_path,
        journal
            .iter()
            .map(|record| format!("{}\n", record))
            .collect::<String>(),
    )
    .unwrap();
    let reconcile_args = [
        "--handoff",
        "open",
        "--reconcile-handoff",
        "--receipt",
        receipt_text.as_str(),
        "--operation-id",
        operation_id.as_str(),
    ];

    let (code, line) = run_binary(&job_json(&fixture).to_string(), &reconcile_args);

    assert_eq!(code, 1, "{line}");
    assert_eq!(line["handoff"]["status"], "refused", "{line}");
    assert_eq!(
        line["handoff"]["error"], "handoff_process_image_unverified",
        "{line}"
    );
    assert!(line["handoff"]["processId"].is_null(), "{line}");
}

#[cfg(windows)]
#[test]
fn reconciliation_requires_the_recomputed_verification_to_still_be_admitted() {
    let fixture = make_executable_fixture("handoff-reconcile-admission");
    let operation_id = "f".repeat(64);
    let receipt_path = fixture
        .dir
        .join(format!(".codevalanche-handoff-{operation_id}.json"));
    let receipt_text = receipt_path.to_string_lossy().into_owned();
    let args = [
        "--handoff",
        "open",
        "--receipt",
        receipt_text.as_str(),
        "--operation-id",
        operation_id.as_str(),
    ];
    let (code, _) = run_binary(&job_json(&fixture).to_string(), &args);
    assert_eq!(code, 0);
    let mut rollback_job = job_json(&fixture);
    rollback_job["currentVersion"] = serde_json::json!("9.9.9");
    let reconcile_args = [
        "--handoff",
        "open",
        "--reconcile-handoff",
        "--receipt",
        receipt_text.as_str(),
        "--operation-id",
        operation_id.as_str(),
    ];

    let (code, line) = run_binary(&rollback_job.to_string(), &reconcile_args);

    assert_eq!(code, 1, "{line}");
    assert_eq!(line["verification"]["verdict"], "refuse", "{line}");
    assert_eq!(line["handoff"]["error"], "verification_refused", "{line}");
    assert!(line["handoff"]["processId"].is_null(), "{line}");
}

#[cfg(windows)]
#[test]
fn handoff_refuses_a_multilink_package_before_process_creation() {
    let fixture = make_executable_fixture("handoff-hardlink");
    let alias_dir = fixture.dir.join("alias");
    fs::create_dir_all(&alias_dir).expect("alias dir");
    let alias = alias_dir.join(&fixture.file_name);
    fs::hard_link(&fixture.package_path, &alias).expect("hardlink fixture");
    let mut json = job_json(&fixture);
    json["packagePath"] = serde_json::Value::String(alias.to_string_lossy().into_owned());
    json["expectedPackagePath"] = serde_json::Value::String(alias.to_string_lossy().into_owned());

    let (code, line) = run_binary(&json.to_string(), &["--handoff", "open"]);
    assert_eq!(code, 1, "{line}");
    assert_eq!(line["handoff"]["status"], "refused", "{line}");
    assert_eq!(
        line["handoff"]["error"], "package_identity_untrusted",
        "{line}"
    );
    assert!(line["handoff"]["processId"].is_null(), "{line}");
}

#[cfg(windows)]
#[test]
fn handoff_refuses_a_parent_junction_even_when_it_resolves_to_the_expected_file() {
    let fixture = make_executable_fixture("handoff-junction");
    let junction = fixture.dir.with_extension("junction");
    let status = Command::new("cmd.exe")
        .args([
            "/d",
            "/c",
            "mklink",
            "/J",
            junction.to_string_lossy().as_ref(),
            fixture.dir.to_string_lossy().as_ref(),
        ])
        .status()
        .expect("mklink runs");
    assert!(status.success(), "mklink /J failed");
    let junction_package = junction.join(&fixture.file_name);
    let mut json = job_json(&fixture);
    json["packagePath"] =
        serde_json::Value::String(junction_package.to_string_lossy().into_owned());
    json["expectedPackagePath"] =
        serde_json::Value::String(junction_package.to_string_lossy().into_owned());

    let (code, line) = run_binary(&json.to_string(), &["--handoff", "open"]);
    let _ = fs::remove_dir(&junction);
    assert_eq!(code, 1, "{line}");
    assert_eq!(line["handoff"]["status"], "refused", "{line}");
    assert_eq!(
        line["handoff"]["error"], "package_identity_untrusted",
        "{line}"
    );
    assert!(line["handoff"]["processId"].is_null(), "{line}");
}

#[test]
fn the_binary_refuses_a_tampered_package_and_exits_one() {
    let fixture = make_fixture("bin-refuse");
    let mut tampered = fixture.bytes.clone();
    tampered[7] ^= 0xff;
    fs::write(&fixture.package_path, &tampered).expect("tampered written");
    let (code, verdict) = run_binary(&job_json(&fixture).to_string(), &[]);
    assert_eq!(verdict["verdict"], "refuse", "{verdict}");
    assert_eq!(verdict["refusalCode"], "sha512_mismatch", "{verdict}");
    assert_eq!(code, 1);
}

#[test]
fn the_binary_refuses_a_malformed_frame_with_nothing_evaluated() {
    let (code, verdict) = run_binary("this is not json", &[]);
    assert_eq!(verdict["verdict"], "refuse", "{verdict}");
    assert_eq!(verdict["refusalCode"], "job_malformed", "{verdict}");
    assert_eq!(verdict["checks"]["size"], "not_evaluated", "{verdict}");
    assert_eq!(
        verdict["checks"]["authenticode"], "not_evaluated",
        "{verdict}"
    );
    assert_eq!(code, 1);
}

#[test]
fn the_binary_publishes_its_taxonomy() {
    let (code, taxonomy) = run_binary("", &["--taxonomy"]);
    assert_eq!(code, 0);
    let codes = taxonomy["refusalCodes"]
        .as_array()
        .expect("refusalCodes is an array");
    assert_eq!(codes.len(), 9, "{taxonomy}");
    assert!(codes.iter().any(|c| c == "version_not_newer"), "{taxonomy}");
    assert_eq!(
        taxonomy["checkStates"]
            .as_array()
            .expect("checkStates is an array")
            .len(),
        4,
        "{taxonomy}"
    );
}

// Keep `Path` in use for non-Windows builds where the pinned-unsigned test is
// compiled out.
#[allow(dead_code)]
fn _keep(_: &Path) {}

#[cfg(unix)]
#[test]
fn non_unicode_cli_arguments_return_typed_refusals() -> Result<(), Box<dyn std::error::Error>> {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;

    let receipt = std::env::temp_dir()
        .join(OsString::from_vec(b"nonunicode-\xff".to_vec()));
    for taxonomy in [false, true] {
        let mut command = Command::new(env!("CARGO_BIN_EXE_codevalanche-updater-verification"));
        command.arg("--receipt").arg(&receipt).stdin(Stdio::null());
        if taxonomy {
            command.arg("--taxonomy");
        }
        let output = command.output()?;
        assert_eq!(
            output.status.code(),
            Some(1),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let response: serde_json::Value = serde_json::from_slice(&output.stdout)?;
        assert_eq!(
            response.get("verdict").and_then(serde_json::Value::as_str),
            Some("refuse")
        );
        assert_eq!(
            response
                .get("refusalCode")
                .and_then(serde_json::Value::as_str),
            Some("job_malformed")
        );
        assert!(response
            .get("detail")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|detail| detail.contains("command-line argument")));
        assert!(!String::from_utf8_lossy(&output.stderr).contains("panicked"));
    }
    Ok(())
}
