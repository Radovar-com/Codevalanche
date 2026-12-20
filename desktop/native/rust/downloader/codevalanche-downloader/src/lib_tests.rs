use super::*;
use codevalanche_download_protocol::DOWNLOAD_PROTOCOL_VERSION;

fn request(digest: &str, size: u64, url: &str) -> DownloadRequest {
    DownloadRequest {
        protocol_version: DOWNLOAD_PROTOCOL_VERSION,
        url: url.to_string(),
        expected_sha256: digest.to_string(),
        expected_size_bytes: size,
        staging_dir: "staging".to_string(),
        destination_path: "out.bin".to_string(),
    }
}

const VALID: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

#[test]
fn a_destination_published_after_the_last_check_is_never_overwritten() {
    let root = std::env::temp_dir().join(format!(
        "codevalanche-publish-race-{}-{}",
        std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
    ));
    fs::create_dir_all(&root).expect("fixture directory");
    let first_bytes = b"first verified artifact";
    let second_bytes = b"second verified artifact";
    let first_path = root.join("first.part");
    let second_path = root.join("second.part");
    let destination = root.join("published.bin");
    fs::write(&first_path, first_bytes).expect("first staged artifact");
    fs::write(&second_path, second_bytes).expect("second staged artifact");
    let first = verify_staged_artifact(
        &first_path,
        &ExpectedDigest::Sha256(Sha256Digest::parse(&codevalanche_sha256::sha256_hex(first_bytes)).unwrap()),
        first_bytes.len() as u64,
    ).expect("first artifact verifies");
    let second = verify_staged_artifact(
        &second_path,
        &ExpectedDigest::Sha256(Sha256Digest::parse(&codevalanche_sha256::sha256_hex(second_bytes)).unwrap()),
        second_bytes.len() as u64,
    ).expect("second artifact verifies");
    let (ready, start_racer) = std::sync::mpsc::channel();
    let (completed, resume_first) = std::sync::mpsc::channel();
    BEFORE_PUBLISH.with(|hook| *hook.borrow_mut() = Some((ready, resume_first)));
    let racing_destination = destination.clone();
    let racer = std::thread::spawn(move || {
        start_racer.recv_timeout(std::time::Duration::from_secs(5)).expect("first publisher reached its final check");
        let outcome = publish(second, &racing_destination);
        completed.send(()).expect("first publisher remains alive");
        outcome
    });
    let first_outcome = publish(first, &destination);
    let second_outcome = racer.join().expect("racing publisher finishes");
    let published = fs::read(&destination).expect("published artifact");
    let first_is_still_staged = first_path.exists();
    fs::remove_dir_all(&root).expect("clean fixture");

    assert!(second_outcome.is_ok(), "second publisher: {second_outcome:?}");
    assert!(matches!(first_outcome, Err((RefusalCode::DestinationOccupied, _))),
        "the losing publisher must refuse: {first_outcome:?}");
    assert_eq!(published, second_bytes, "the first publication must survive the racing writer");
    assert!(first_is_still_staged, "the losing artifact remains available for retry");
}

fn update_request(if_range: Option<&str>) -> DownloadSha512Request {
    DownloadSha512Request {
        protocol_version: DOWNLOAD_PROTOCOL_VERSION,
        url: "http://127.0.0.1:1/update.exe".to_string(),
        expected_sha512: format!("{}==", "A".repeat(86)),
        if_range: if_range.map(str::to_string),
        expected_size_bytes: 10,
        staging_dir: "staging".to_string(),
        destination_path: "update.exe".to_string(),
    }
}

#[test]
fn a_job_refuses_an_unsupported_protocol_version_before_anything_else() {
    let mut req = request(VALID, 10, "http://127.0.0.1:1/a");
    req.protocol_version = DOWNLOAD_PROTOCOL_VERSION + 1;
    let error = DownloadJob::from_request(&req).expect_err("must refuse");
    assert_eq!(error.code, FatalCode::ProtocolVersionUnsupported);
}

#[test]
fn a_job_cannot_be_built_without_a_well_formed_digest() {
    let empty = DownloadJob::from_request(&request("", 10, "http://127.0.0.1:1/a"))
        .expect_err("must refuse");
    assert_eq!(empty.code, FatalCode::DigestMissing);

    let malformed = DownloadJob::from_request(&request("deadbeef", 10, "http://127.0.0.1:1/a"))
        .expect_err("must refuse");
    assert_eq!(malformed.code, FatalCode::DigestMalformed);
}

#[test]
fn a_job_refuses_a_zero_expected_size() {
    let error = DownloadJob::from_request(&request(VALID, 0, "http://127.0.0.1:1/a"))
        .expect_err("must refuse");
    assert_eq!(error.code, FatalCode::ExpectedSizeInvalid);
}

#[test]
fn https_is_a_typed_fatal_rather_than_a_silent_cleartext_downgrade() {
    let error = DownloadJob::from_request(&request(VALID, 10, "https://example.com/a"))
        .expect_err("must refuse");
    assert_eq!(error.code, FatalCode::SchemeUnsupported);
    assert!(error.detail.contains("TLS"), "{}", error.detail);
}

#[test]
fn the_staging_file_is_addressed_by_the_expected_digest() {
    let job = DownloadJob::from_request(&request(VALID, 10, "http://127.0.0.1:1/a"))
        .expect("valid job");
    let name = job.staging_path();
    let name = name
        .file_name()
        .expect("file name")
        .to_string_lossy()
        .to_string();
    assert_eq!(name, format!("{VALID}.part"));
}

#[test]
fn disk_capacity_exhaustion_is_an_explicit_storage_refusal() {
    let error = std::io::Error::from(std::io::ErrorKind::StorageFull);
    let outcome = storage_refusal("staging write failed", error, Path::new("missing.part"));
    let DownloadOutcome::Refused {
        code,
        detail,
        staging,
    } = outcome
    else {
        panic!("disk-full must never publish")
    };
    assert_eq!(code, RefusalCode::StorageFailed);
    assert!(detail.contains("StorageFull"), "{detail}");
    assert_eq!(staging, StagingDisposition::Absent);
}

#[test]
fn an_if_range_value_cannot_inject_an_http_header() {
    let error =
        DownloadJob::from_sha512_request(&update_request(Some("\"etag\"\r\nX-Evil: yes")))
            .expect_err("control bytes must be refused before the socket opens");
    assert_eq!(error.code, FatalCode::RequestMalformed);

    let admitted = DownloadJob::from_sha512_request(&update_request(Some("\"etag\"")))
        .expect("a normal strong ETag is an admitted validator");
    assert_eq!(admitted.if_range.as_deref(), Some("\"etag\""));
}

#[test]
fn sha512_inspection_reports_absent_partial_and_verified_publication() {
    let root = PathBuf::from("target").join(format!(
        "codevalanche-downloader-inspect-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(&root).expect("create fixture root");
    let published_bytes = b"0123456789";
    let mut request = update_request(None);
    request.expected_sha512 = codevalanche_sha256::sha512::sha512_base64(published_bytes);
    let job = Sha512StagingJob::from_request_parts(
        request.protocol_version,
        &request.expected_sha512,
        request.expected_size_bytes,
        root.join("staging").to_string_lossy().as_ref(),
        root.join("installer.part").to_string_lossy().as_ref(),
    )
    .expect("valid staging job");

    assert_eq!(
        inspect_sha512_staging(&job).expect("absence is inspectable"),
        Sha512Inspection::Absent
    );
    fs::create_dir_all(&job.staging_dir).expect("create staging");
    fs::write(job.staging_path(), b"1234").expect("write partial");
    assert_eq!(
        inspect_sha512_staging(&job).expect("partial is inspectable"),
        Sha512Inspection::Partial { bytes: 4 }
    );
    fs::remove_file(job.staging_path()).expect("remove partial before publication");
    fs::write(&job.destination_path, published_bytes).expect("write published artifact");
    assert_eq!(
        inspect_sha512_staging(&job).expect("verified publication is inspectable"),
        Sha512Inspection::Published { bytes: 10 }
    );
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn sha512_clear_removes_only_the_addressed_staging_and_destination_files() {
    let root = PathBuf::from("target").join(format!(
        "codevalanche-downloader-clear-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(&root).expect("create fixture root");
    let request = update_request(None);
    let job = Sha512StagingJob::from_request_parts(
        request.protocol_version,
        &request.expected_sha512,
        request.expected_size_bytes,
        root.join("staging").to_string_lossy().as_ref(),
        root.join("installer.part").to_string_lossy().as_ref(),
    )
    .expect("valid staging job");
    fs::create_dir_all(&job.staging_dir).expect("create staging");
    fs::write(job.staging_path(), b"partial").expect("write partial");
    fs::write(&job.destination_path, b"published").expect("write destination");
    let unrelated = root.join("keep.txt");
    fs::write(&unrelated, b"keep").expect("write unrelated");

    assert_eq!(
        clear_sha512_staging(&job).expect("clear succeeds"),
        StagingDisposition::Removed
    );
    assert!(!job.staging_path().exists());
    assert!(!job.destination_path.exists());
    assert!(unrelated.exists());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn sweep_entry_io_failure_cannot_claim_withdrawn_staging_was_removed() {
    let root = PathBuf::from("target").join(format!("sweep-entry-failure-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(root.join("0.2.0")).unwrap();
    fs::write(root.join("0.2.0/download.json"), b"ready_to_install").unwrap();
    let job = UpdateStagingSweepJob::from_request(&UpdateStagingSweepRequest {
        protocol_version: DOWNLOAD_PROTOCOL_VERSION,
        staging_root: root.to_string_lossy().into_owned(),
        keep_version: String::new(),
    }).unwrap();
    SWEEP_ENTRY_IO_FAILURE.with(|flag| flag.set(true));
    let outcome = sweep_update_staging(&job);
    SWEEP_ENTRY_IO_FAILURE.with(|flag| flag.set(false));
    assert!(outcome.is_err(), "incomplete enumeration was reported as swept: {outcome:?}");
    assert!(root.join("0.2.0/download.json").is_file());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn the_sweep_keeps_the_candidate_and_removes_every_other_version_directory() {
    let root = PathBuf::from("target").join(format!(
        "codevalanche-downloader-sweep-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(&root).expect("create staging root");
    for version in ["0.1.96", "0.1.97", "0.1.99"] {
        let directory = root.join(version);
        fs::create_dir_all(&directory).expect("create version directory");
        fs::write(directory.join("Setup.exe"), vec![0x41; 2048]).expect("write installer");
    }
    // A receipt file whose NAME passes the version shape, and a directory
    // whose name does not. Neither is a version directory.
    fs::write(root.join("0.1.95.json"), b"{}\n").expect("write receipt");
    fs::write(root.join("update-check-audit.jsonl"), b"{}\n").expect("write audit trail");
    fs::create_dir_all(root.join("not a version!")).expect("create foreign directory");

    let job = UpdateStagingSweepJob::from_request(&UpdateStagingSweepRequest {
        protocol_version: DOWNLOAD_PROTOCOL_VERSION,
        staging_root: root.to_string_lossy().to_string(),
        keep_version: "0.1.99".to_string(),
    })
    .expect("valid sweep job");

    let sweep = sweep_update_staging(&job).expect("the sweep runs");
    assert_eq!(sweep.removed_versions, vec!["0.1.96", "0.1.97"]);
    assert!(sweep.reclaimed_bytes >= 4096, "{}", sweep.reclaimed_bytes);
    assert!(root.join("0.1.99").join("Setup.exe").exists());
    assert!(root.join("0.1.95.json").exists());
    assert!(root.join("update-check-audit.jsonl").exists());
    assert!(root.join("not a version!").exists());

    let reasons: Vec<(String, StagingSweepSkipReason)> = sweep
        .skipped_entries
        .iter()
        .map(|skip| (skip.name.clone(), skip.reason))
        .collect();
    assert!(reasons.contains(&(
        "0.1.95.json".to_string(),
        StagingSweepSkipReason::NotADirectory
    )));
    assert!(reasons.contains(&(
        "not a version!".to_string(),
        StagingSweepSkipReason::NotAVersionName
    )));

    // Idempotent: a second sweep of the same root removes nothing more.
    let again = sweep_update_staging(&job).expect("the sweep runs again");
    assert!(again.removed_versions.is_empty());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn an_absent_staging_root_is_nothing_to_reclaim_rather_than_a_failure() {
    let root = PathBuf::from("target").join(format!(
        "codevalanche-downloader-sweep-absent-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&root);
    let job = UpdateStagingSweepJob::from_request(&UpdateStagingSweepRequest {
        protocol_version: DOWNLOAD_PROTOCOL_VERSION,
        staging_root: root.to_string_lossy().to_string(),
        keep_version: String::new(),
    })
    .expect("valid sweep job");
    assert_eq!(
        sweep_update_staging(&job).expect("absence sweeps clean"),
        UpdateStagingSweep::default()
    );
}

#[test]
fn a_keep_version_that_could_never_match_is_a_fatal_not_a_sweep_of_everything() {
    for hostile in ["../0.1.99", "0.1.99/..", ".", "", " 0.1.99"] {
        let request = UpdateStagingSweepRequest {
            protocol_version: DOWNLOAD_PROTOCOL_VERSION,
            staging_root: "staging".to_string(),
            keep_version: hostile.to_string(),
        };
        if hostile.is_empty() {
            // The one legitimate "keep nothing": said explicitly.
            assert!(UpdateStagingSweepJob::from_request(&request)
                .expect("empty keeps nothing")
                .keep_version
                .is_none());
            continue;
        }
        let fatal = UpdateStagingSweepJob::from_request(&request)
            .expect_err("a keepVersion that cannot match must not silently keep nothing");
        assert_eq!(fatal.code, FatalCode::RequestMalformed);
    }
}

#[test]
fn the_version_name_gate_admits_no_separator_and_no_climb() {
    for admitted in ["0.1.99", "1.0.0-beta.2", "2026_09_11", "v3+build"] {
        assert!(is_update_staging_version_name(admitted), "{admitted}");
    }
    for refused in [
        "",
        ".",
        "..",
        "../x",
        "a/b",
        "a\\b",
        "C:",
        ".hidden",
        "a b",
        &"9".repeat(65),
    ] {
        assert!(!is_update_staging_version_name(refused), "{refused}");
    }
}

/// A child forked by another thread holds a copy of every descriptor until it
/// execs. Such a copy must not keep a finished download's staging lock, or a
/// retry is refused as "already in progress".
#[test]
fn z9_p18_a_copied_staging_lock_descriptor_does_not_keep_the_download_locked() {
    let root = std::env::temp_dir().join(format!(
        "codevalanche-staging-lock-copy-{}-{}",
        std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
    ));
    fs::create_dir_all(&root).expect("fixture directory");
    let lock_path = root.join("model.lock");
    let first = lock_staging(&lock_path).ok().expect("first lock");
    let inherited = first.0.try_clone().expect("copied descriptor");
    drop(first);
    assert!(
        lock_staging(&lock_path).is_ok(),
        "a copied descriptor must not extend the staging lock"
    );
    drop(inherited);
    let _ = fs::remove_dir_all(&root);
}
