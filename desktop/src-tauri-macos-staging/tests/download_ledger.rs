//! The user-browser download save flow and identity ledger.
//!
//! These tests run the whole flow on real files in a temporary directory, which
//! is possible because the ledger deliberately does not depend on anything the
//! webview engine reports about the destination — that is the gap it exists to
//! close (`wry 0.55.1` reports `None` for the completed path on macOS, and
//! Tauri documents it as "always empty, due to API limitations").

use std::path::{Path, PathBuf};

use codevalanche_webview_security::downloads::{
    classify_download_source, resolve_download_destination, sanitize_download_filename,
    DownloadIdentity, DownloadLedger, DownloadRefusal, DownloadSourceScheme, DownloadState,
};

const WORKSPACE_DIGEST: &str = "0123456789abcdef";

fn ledger_path(dir: &Path) -> PathBuf {
    dir.join("browser").join("user-browser-downloads.jsonl")
}

/// One complete download, exactly as the shell would drive it.
#[test]
fn a_download_keeps_its_destination_even_though_the_engine_reports_none() {
    let temp = tempfile::tempdir().expect("tempdir");
    let save_dir = temp.path().join("Downloads");
    std::fs::create_dir_all(&save_dir).expect("save dir");
    let (mut ledger, skipped) = DownloadLedger::open(&ledger_path(temp.path())).expect("open");
    assert_eq!(skipped, 0);

    // The page suggests something hostile.
    let suggested = "../../../etc/passwd";
    let sanitized = sanitize_download_filename(suggested);
    assert_eq!(sanitized, "passwd");
    let destination =
        resolve_download_destination(&save_dir, &sanitized, &|path| path.exists()).expect("path");

    let decision = ledger
        .record_decision(
            "d-1".to_string(),
            WORKSPACE_DIGEST,
            "https://files.example/passwd",
            "https://files.example",
            suggested,
            &destination,
            1_000,
        )
        .expect("record decision");

    // The engine writes the bytes; the shell never sees the path again.
    std::fs::write(&decision.destination, b"payload-bytes").expect("write");

    // Completion arrives with no path at all. The shell measures the file the
    // LEDGER named, which is the only authority for where it went.
    let entry = ledger.get(&decision.id).expect("entry");
    assert_eq!(entry.state, DownloadState::Decided);
    let identity = DownloadIdentity::measure(&entry.destination).expect("measure");
    assert!(ledger
        .record_completion(&decision.id, identity.clone(), 2_000)
        .expect("complete"));

    let entry = ledger.get("d-1").expect("entry");
    assert_eq!(entry.state, DownloadState::Completed);
    assert_eq!(entry.destination, save_dir.join("passwd"));
    assert_eq!(entry.suggested_filename, "../../../etc/passwd");
    assert_eq!(entry.initiating_origin, "https://files.example");
    assert_eq!(entry.workspace_digest, WORKSPACE_DIGEST);
    assert_eq!(entry.settled_at_unix_ms, Some(2_000));
    assert_eq!(entry.identity.as_ref(), Some(&identity));
    assert_eq!(identity.bytes, 13);
    assert_eq!(identity.sha256.len(), 64);
}

/// The only correlation the engine makes possible is the source URL, and it is
/// ambiguous. The ledger resolves it first-in-first-out and is explicit about it.
#[test]
fn concurrent_downloads_of_one_url_are_correlated_first_in_first_out() {
    let temp = tempfile::tempdir().expect("tempdir");
    let save_dir = temp.path().join("Downloads");
    std::fs::create_dir_all(&save_dir).expect("save dir");
    let (mut ledger, _) = DownloadLedger::open(&ledger_path(temp.path())).expect("open");

    let url = "https://files.example/report.csv";
    let exists = |path: &Path| path.exists();

    let first_name = sanitize_download_filename("report.csv");
    let first_destination =
        resolve_download_destination(&save_dir, &first_name, &exists).expect("path");
    ledger
        .record_decision(
            "d-1".to_string(),
            WORKSPACE_DIGEST,
            url,
            "https://files.example",
            "report.csv",
            &first_destination,
            1_000,
        )
        .expect("first");
    // The first file exists on disk before the second decision is made, which
    // is what makes the collision suffix real rather than theoretical.
    std::fs::write(&first_destination, b"one").expect("write");

    let second_destination =
        resolve_download_destination(&save_dir, &first_name, &exists).expect("path");
    ledger
        .record_decision(
            "d-2".to_string(),
            WORKSPACE_DIGEST,
            url,
            "https://files.example",
            "report.csv",
            &second_destination,
            1_500,
        )
        .expect("second");

    assert_eq!(first_destination, save_dir.join("report.csv"));
    assert_eq!(second_destination, save_dir.join("report (1).csv"));

    // The first "Finished" event for this url settles the OLDEST pending entry.
    let oldest = ledger.oldest_pending_for_url(url).expect("pending").id.clone();
    assert_eq!(oldest, "d-1");
    ledger
        .record_completion(
            &oldest,
            DownloadIdentity {
                bytes: 3,
                sha256: "a".repeat(64),
            },
            2_000,
        )
        .expect("complete");

    // The next one is now d-2, and d-1 is no longer pending.
    assert_eq!(ledger.oldest_pending_for_url(url).expect("pending").id, "d-2");
}

#[test]
fn the_ledger_replays_across_a_restart_and_survives_a_torn_last_line() {
    let temp = tempfile::tempdir().expect("tempdir");
    let path = ledger_path(temp.path());
    let destination = temp.path().join("Downloads").join("a.bin");

    {
        let (mut ledger, _) = DownloadLedger::open(&path).expect("open");
        ledger
            .record_decision(
                "d-1".to_string(),
                WORKSPACE_DIGEST,
                "https://files.example/a.bin",
                "https://files.example",
                "a.bin",
                &destination,
                1_000,
            )
            .expect("decision");
        ledger
            .record_completion(
                "d-1",
                DownloadIdentity {
                    bytes: 4,
                    sha256: "b".repeat(64),
                },
                1_100,
            )
            .expect("completion");
        ledger
            .record_decision(
                "d-2".to_string(),
                WORKSPACE_DIGEST,
                "https://files.example/b.bin",
                "https://files.example",
                "b.bin",
                &temp.path().join("Downloads").join("b.bin"),
                1_200,
            )
            .expect("decision");
    }

    // A crash mid-append leaves a partial JSON line.
    {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).expect("append");
        file.write_all(br#"{"event":"completed","v":1,"id":"d-2""#)
            .expect("torn write");
    }

    let (ledger, skipped) = DownloadLedger::open(&path).expect("reopen");
    assert_eq!(skipped, 1, "the torn line is skipped, not fatal");
    assert_eq!(ledger.entries().len(), 2);
    let first = ledger.get("d-1").expect("d-1");
    assert_eq!(first.state, DownloadState::Completed);
    assert_eq!(first.destination, destination);
    assert_eq!(first.identity.as_ref().map(|id| id.bytes), Some(4));
    // The torn completion never applied, so d-2 is still pending and will be
    // reconciled rather than silently reported as finished.
    assert_eq!(ledger.get("d-2").expect("d-2").state, DownloadState::Decided);
}

#[test]
fn a_settled_download_is_never_rewritten() {
    let temp = tempfile::tempdir().expect("tempdir");
    let (mut ledger, _) = DownloadLedger::open(&ledger_path(temp.path())).expect("open");
    ledger
        .record_decision(
            "d-1".to_string(),
            WORKSPACE_DIGEST,
            "https://files.example/a.bin",
            "https://files.example",
            "a.bin",
            &temp.path().join("a.bin"),
            1_000,
        )
        .expect("decision");
    assert!(ledger.record_failure("d-1", "network_error", 1_100).expect("fail"));
    // A late completion for a failed download does not overwrite the failure.
    assert!(!ledger
        .record_completion(
            "d-1",
            DownloadIdentity {
                bytes: 1,
                sha256: "c".repeat(64)
            },
            1_200
        )
        .expect("late completion"));
    let entry = ledger.get("d-1").expect("entry");
    assert_eq!(entry.state, DownloadState::Failed);
    assert_eq!(entry.failure_reason.as_deref(), Some("network_error"));
    assert_eq!(entry.identity, None);

    // And a settling event for an id nobody decided is refused outright.
    assert!(!ledger.record_cancellation("never-decided", 1_300).expect("unknown id"));
}

#[test]
fn the_save_flow_refuses_before_it_writes() {
    let temp = tempfile::tempdir().expect("tempdir");
    let never = |_: &Path| false;

    // A destination directory the user did not choose absolutely.
    assert_eq!(
        resolve_download_destination(Path::new("Downloads"), "a.txt", &never),
        Err(DownloadRefusal::DirectoryNotAbsolute)
    );

    // Source schemes outside the closed set never reach a decision.
    assert_eq!(classify_download_source("file:///C:/Windows/win.ini"), None);
    assert_eq!(
        classify_download_source("https://files.example/a"),
        Some(DownloadSourceScheme::Https)
    );

    // Every hostile suggested name still resolves inside the chosen directory.
    for hostile in [
        "../../secret",
        "..\\..\\secret",
        "/etc/shadow",
        "C:\\Windows\\System32\\drivers\\etc\\hosts",
        "a:b",
        "CON",
        "",
        "....",
    ] {
        let sanitized = sanitize_download_filename(hostile);
        let resolved =
            resolve_download_destination(temp.path(), &sanitized, &never).expect("resolved");
        assert_eq!(
            resolved.parent(),
            Some(temp.path()),
            "{hostile:?} escaped to {resolved:?}"
        );
    }
}
