use super::*;
use std::sync::mpsc;
use std::time::Duration;

// -- Format parity ------------------------------------------------------
//
// The expected strings below are CAPTURED, not derived: they are the exact
// output of `formatElectronMainLog` from the Electron main-logger.cjs (since deleted),
// run under node on 2026-08-30 with these inputs:
//
//   formatElectronMainLog('info', 'boot.sidecar.spawn',
//     { outcome: 'ok', pid: 4242 },
//     { utc: '2026-08-30T12:00:00.123Z', elapsedMs: 1234.5 })
//   formatElectronMainLog('error',
//     'boot_failed:sidecar_readiness_failed:http_503', undefined,
//     { utc: '2026-08-30T12:00:00.123Z', elapsedMs: 0 })
//   formatElectronMainLog('info', 'x'.repeat(5000), undefined,
//     { utc: '2026-08-30T12:00:00.123Z', elapsedMs: 2.25 })  // length 4096

#[test]
fn a_line_with_details_matches_the_captured_electron_line() {
    let line = format_line(
        Level::Info,
        "boot.sidecar.spawn",
        Some(&serde_json::json!({ "outcome": "ok", "pid": 4242 })),
        "2026-08-30T12:00:00.123Z",
        1234.5,
    );
    assert_eq!(
        line,
        "2026-08-30T12:00:00.123Z +1234.500ms [info] [codevalanche-desktop] \
             boot.sidecar.spawn {\"outcome\":\"ok\",\"pid\":4242}\n"
    );
}

#[test]
fn a_bare_error_line_preserves_the_captured_message_and_adds_its_code() {
    let line = format_line(
        Level::Error,
        "boot_failed:sidecar_readiness_failed:http_503",
        None,
        "2026-08-30T12:00:00.123Z",
        0.0,
    );
    assert_eq!(
        line,
        "2026-08-30T12:00:00.123Z +0.000ms [error] [codevalanche-desktop] \
             boot_failed:sidecar_readiness_failed:http_503 {\"code\":\"boot_failed\"}\n"
    );
}

#[test]
fn an_oversized_body_is_capped_at_the_electron_line_length() {
    let line = format_line(
        Level::Info,
        &"x".repeat(5000),
        None,
        "2026-08-30T12:00:00.123Z",
        2.25,
    );
    // Captured: line3.length === 4096, newline included.
    assert_eq!(line.len(), MAX_LINE_LENGTH);
    assert!(line.starts_with("2026-08-30T12:00:00.123Z +2.250ms [info] [codevalanche-desktop] x"));
    assert!(line.ends_with("x\n"));
}

#[test]
fn truncation_never_splits_a_multibyte_character() {
    let message = "é".repeat(4000);
    let line = format_line(Level::Info, &message, None, "2026-08-30T12:00:00.123Z", 0.0);
    assert!(line.len() <= MAX_LINE_LENGTH);
    // Would panic on a broken boundary; the assertion is that it parses.
    assert!(line.chars().count() > 0);
}

// -- Redaction ----------------------------------------------------------

#[test]
fn bearer_tokens_and_secret_env_assignments_are_redacted() {
    assert_eq!(
        redact_text("auth failed for Bearer abc.def.ghi retrying"),
        "auth failed for Bearer [REDACTED] retrying"
    );
    assert_eq!(
        redact_text("spawn env ANTHROPIC_API_KEY=sk-ant-123 PORT=4242"),
        "spawn env ANTHROPIC_API_KEY=[REDACTED] PORT=4242"
    );
    // Lower-case identifiers are NOT the env rule's shape and pass through.
    assert_eq!(redact_text("monkey=banana"), "monkey=banana");
    assert_eq!(
        redact_text("APIKEY=legacy-secret PORT=4242"),
        "APIKEY=[REDACTED] PORT=4242"
    );
}

#[test]
fn quoted_credentials_never_reach_either_log_sink() {
    for message in [
        "spawn API_KEY=\"opaque credential with spaces\" PORT=4242",
        "spawn API_TOKEN='opaque credential with spaces' PORT=4242",
        "spawn API_TOKEN = \"opaque credential with spaces\" PORT=4242",
        r#"spawn clientSecret="opaque \"credential\" with spaces" PORT=4242"#,
        "spawn API_TOKEN='opaque ''credential'' with spaces' PORT=4242",
        "spawn API_KEY=\"opaque \"credential PORT=4242",
        "spawn API_TOKEN='opaque 'credential PORT=4242",
        "HTTP Authorization: Bearer\t\topaque-credential PORT=4242",
    ] {
        let line = format_line(
            Level::Warn,
            message,
            Some(&serde_json::json!({"error": message})),
            "2026-10-17T12:00:00.000Z",
            0.0,
        );
        assert!(!line.contains("opaque"), "credential leaked: {line}");
        assert!(
            !line.contains("credential"),
            "credential tail leaked: {line}"
        );
        assert!(
            line.contains("PORT=4242"),
            "safe diagnostic was lost: {line}"
        );
    }
}

#[test]
fn bare_provider_tokens_are_redacted_wherever_they_appear() {
    // Throwaway, shape-only values: none of these is a real credential.
    let cases = [
        (
            "key sk-abcdefghijklmnop rejected",
            "key [REDACTED] rejected",
        ),
        ("sk-ant-api03-abcdefgh,next", "[REDACTED],next"),
        (
            "push with ghp_abcdefghijklmnopqrst failed",
            "push with [REDACTED] failed",
        ),
        (
            "token=github_pat_11ABCDEFGH0123456789_xyz;",
            "token=[REDACTED];",
        ),
        (
            "url?key=AIzaSyAbcdefghijklmnop12 ok",
            "url?key=[REDACTED] ok",
        ),
        ("slack xoxb-1234567890-abcdef end", "slack [REDACTED] end"),
        ("slack xoxa-1234567890-abcdef", "slack [REDACTED]"),
        ("slack xoxp-1234567890-abcdef", "slack [REDACTED]"),
        ("slack xoxo-1234567890-abcdef", "slack [REDACTED]"),
        ("slack xoxs-1234567890-abcdef", "slack [REDACTED]"),
        ("slack xoxr-1234567890-abcdef", "slack [REDACTED]"),
        ("slack xoxe-1234567890-abcdef", "slack [REDACTED]"),
        (
            "oauth gho_abcdefghijklmnopqrst done",
            "oauth [REDACTED] done",
        ),
        ("app ghu_abcdefghijklmnopqrst done", "app [REDACTED] done"),
        (
            "install ghs_abcdefghijklmnopqrst done",
            "install [REDACTED] done",
        ),
        (
            "refresh ghr_abcdefghijklmnopqrst done",
            "refresh [REDACTED] done",
        ),
        (
            "\"err\":\"AIzaSyAbcdefghijklmnop12\"",
            "\"err\":\"[REDACTED]\"",
        ),
    ];
    for (input, expected) in cases {
        assert_eq!(redact_text(input), expected, "input: {input}");
    }
    let redacted =
        redact_value(&serde_json::json!({ "error": "denied for ghp_abcdefghijklmnopqrst" }));
    assert_eq!(redacted["error"], "denied for [REDACTED]");
}

#[test]
fn ordinary_words_that_merely_start_like_a_token_prefix_stay_readable() {
    for text in [
        "task-runner started",
        "risk-free sk-short",
        "desk-top-layout-abcdefghijkl",
        "ghp_ alone",
        "gho_short ghs_short",
        "ghx_abcdefghijklmnopqrst",
        "xoxz-1234567890-abcdef",
        "AIzashort",
        "github_pat_short",
    ] {
        assert_eq!(redact_text(text), text, "input: {text}");
    }
}

#[test]
fn secret_named_detail_keys_are_redacted_wholesale() {
    let redacted = redact_value(&serde_json::json!({
        "apiKey": "sk-live-1234",
        "refresh_token": "abcd",
        "pid": 7,
        "nested": { "authorization": "Bearer zzz" },
    }));
    assert_eq!(redacted["apiKey"], "[REDACTED]");
    assert_eq!(redacted["refresh_token"], "[REDACTED]");
    assert_eq!(redacted["pid"], 7);
    assert_eq!(redacted["nested"]["authorization"], "[REDACTED]");
}

// -- Rotation -----------------------------------------------------------

#[test]
fn production_file_sink_uses_twenty_mib_and_five_generations() {
    let directory = tempfile::tempdir().expect("tempdir");
    let sink = FileSink::open(directory.path()).expect("sink");
    assert_eq!(sink.max_bytes, 20 * 1024 * 1024);
    assert_eq!(sink.max_files, 5);
}

#[test]
fn appends_rotate_into_the_numbered_chain_and_stay_capped() {
    let directory = tempfile::tempdir().expect("tempdir");
    let mut sink = FileSink::open_with(directory.path(), 120, 5).expect("sink");
    let line_a = format!("{}\n", "a".repeat(99));
    let line_b = format!("{}\n", "b".repeat(99));
    let line_c = format!("{}\n", "c".repeat(99));
    let line_d = format!("{}\n", "d".repeat(99));
    let line_e = format!("{}\n", "e".repeat(99));
    sink.append(&line_a);
    sink.append(&line_b); // would exceed 120 -> main.log rotates to .1
    sink.append(&line_c);
    sink.append(&line_d);
    sink.append(&line_e);

    let live = fs::read_to_string(directory.path().join("main.log")).expect("main.log");
    let first = fs::read_to_string(directory.path().join("main.log.1")).expect("main.log.1");
    let second = fs::read_to_string(directory.path().join("main.log.2")).expect("main.log.2");
    let third = fs::read_to_string(directory.path().join("main.log.3")).expect("main.log.3");
    let fourth = fs::read_to_string(directory.path().join("main.log.4")).expect("main.log.4");
    assert_eq!(live, line_e);
    assert_eq!(first, line_d);
    assert_eq!(second, line_c);
    assert_eq!(third, line_b);
    assert_eq!(fourth, line_a);
    for name in [
        "main.log",
        "main.log.1",
        "main.log.2",
        "main.log.3",
        "main.log.4",
    ] {
        assert!(
            file_size(&directory.path().join(name)) <= 120,
            "{name} over cap"
        );
    }
    assert!(
        !directory.path().join("main.log.5").exists(),
        "the chain must stop at maxFiles - 1"
    );
}

#[test]
fn an_oversized_file_left_by_the_previous_run_rotates_at_open() {
    let directory = tempfile::tempdir().expect("tempdir");
    let stale = format!("{}\n", "old".repeat(100));
    fs::write(directory.path().join("main.log"), &stale).expect("stale write");
    let sink = FileSink::open_with(directory.path(), 120, 3).expect("sink");
    assert_eq!(sink.current_bytes, 0, "the live file must start fresh");
    assert!(!directory.path().join("main.log").exists());
    // The retained copy is tail-bounded to the cap, starting after a line
    // break — here the single oversized line has no break inside the tail,
    // so nothing is retained. The invariant is the cap, not the content.
    assert!(file_size(&directory.path().join("main.log.1")) <= 120);
}

#[test]
fn an_oversized_retained_generation_is_bounded_at_open() {
    // The the reference profile on 2026-09-04: main.log 486 KB, main.log.1
    // 981,498,116 bytes. The live file was nowhere near the cap, so
    // nothing rotated, so nothing ever bounded the retained generation.
    let directory = tempfile::tempdir().expect("tempdir");
    fs::write(directory.path().join("main.log"), b"live\n").expect("live write");
    let stale: String = (0..40).map(|index| format!("stale-{index}\n")).collect();
    fs::write(directory.path().join("main.log.1"), &stale).expect("stale write");
    assert!(file_size(&directory.path().join("main.log.1")) > 120);

    let sink = FileSink::open_with(directory.path(), 120, 5).expect("sink");

    assert_eq!(sink.current_bytes, 5, "the live file is untouched");
    assert_eq!(
        fs::read_to_string(directory.path().join("main.log")).expect("main.log"),
        "live\n"
    );
    let retained = fs::read_to_string(directory.path().join("main.log.1")).expect("main.log.1");
    assert!(
        retained.len() <= 120,
        "retained is {} bytes",
        retained.len()
    );
    assert!(retained.starts_with("stale-"), "starts on a line boundary");
    assert!(
        retained.ends_with("stale-39\n"),
        "keeps the most recent tail"
    );
}

#[test]
fn bound_file_tail_keeps_whole_lines_from_the_end() {
    let directory = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("main.log.1");
    fs::write(&path, b"first line\nsecond line\nthird line\n").expect("seed");
    // A 15-byte bound lands mid-"second line": the partial line is
    // dropped and the retained content starts on a line boundary.
    assert!(bound_file_tail(&path, 15));
    let retained = fs::read_to_string(&path).expect("read");
    assert_eq!(retained, "third line\n");
}

// -- Fail-open ----------------------------------------------------------

#[test]
fn an_unwritable_logs_directory_degrades_instead_of_failing() {
    let directory = tempfile::tempdir().expect("tempdir");
    // Occupy the logs path with a FILE so create_dir_all must fail.
    let logs_dir = directory.path().join("logs");
    fs::write(&logs_dir, b"not a directory").expect("blocker");
    assert!(
        FileSink::open_with(&logs_dir, 120, 3).is_err(),
        "open must report the failure so init can degrade"
    );
    // And the degraded global path: no sink is configured in this test
    // process, so this exercises exactly the stderr-only branch. The
    // assertion is that it returns instead of panicking.
    log(
        Level::Error,
        "fail-open probe",
        Some(serde_json::json!({ "reachable": true })),
    );
}

#[test]
fn a_failed_rotation_retains_the_current_line_within_the_active_budget() {
    let directory = tempfile::tempdir().expect("tempdir");
    let mut sink = FileSink::open_with(directory.path(), 120, 3).expect("sink");
    let first = format!("{}\n", "a".repeat(99));
    let current = format!("{}\n", "b".repeat(99));
    sink.append(&first);
    // A file sits at `.1`, and a NON-EMPTY DIRECTORY squats on `.2`: the
    // oldest-slot removal quietly fails (remove_file on a directory), and
    // the `.1` -> `.2` rename then fails against the surviving directory.
    fs::write(directory.path().join("main.log.1"), b"occupied\n").expect("occupy .1");
    fs::create_dir_all(directory.path().join("main.log.2").join("blocker")).expect("blocker dir");
    sink.append(&current);
    // The current record survives, while the obstructed rotation cannot
    // allow the active file to exceed its configured budget.
    let live = fs::read_to_string(directory.path().join("main.log")).expect("main.log");
    assert_eq!(live, current);
    let occupied = fs::read_to_string(directory.path().join("main.log.1")).expect("main.log.1");
    assert_eq!(occupied, "occupied\n");
}

#[test]
fn enqueue_returns_while_the_worker_is_blocked_in_file_io() {
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let worker = MainLogWorker::spawn_with_writer(move |_| {
        entered_tx.send(()).expect("entered signal");
        release_rx.recv().expect("release worker");
    })
    .expect("worker");
    worker.enqueue("first line\n".to_owned());
    entered_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("worker reached blocked I/O");

    let started = std::time::Instant::now();
    assert_eq!(
        worker.enqueue("second line\n".to_owned()),
        EnqueueResult::Queued
    );
    assert!(
        started.elapsed() < Duration::from_millis(250),
        "enqueue waited for worker I/O"
    );
    release_tx.send(()).expect("release first write");
    release_tx.send(()).expect("release second write");
}

#[test]
fn saturated_queue_stays_bounded_and_coalesces_dropped_lines() {
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let written = std::sync::Arc::new(Mutex::new(Vec::new()));
    let written_by_worker = std::sync::Arc::clone(&written);
    let mut first = true;
    let mut worker = MainLogWorker::spawn_with_writer_and_capacity(1, move |line| {
        if first {
            first = false;
            entered_tx.send(()).expect("entered");
            release_rx.recv().expect("release");
        }
        written_by_worker.lock().expect("written").push(line);
    })
    .expect("worker");

    assert_eq!(worker.enqueue("one\n".into()), EnqueueResult::Queued);
    entered_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("blocked");
    assert_eq!(worker.enqueue("two\n".into()), EnqueueResult::Queued);
    assert_eq!(worker.enqueue("three\n".into()), EnqueueResult::Dropped);
    assert_eq!(worker.enqueue("four\n".into()), EnqueueResult::Dropped);
    assert_eq!(worker.pending_capacity(), 1);
    assert_eq!(worker.dropped_lines(), 2);

    release_tx.send(()).expect("release");
    worker.flush().expect("flush");
    worker.shutdown().expect("shutdown");
    let written = written.lock().expect("written");
    assert_eq!(written[0], "one\n");
    assert!(written[1].contains("dropped 2 main-log lines"));
    assert_eq!(written[2], "two\n");
}

#[test]
fn shutdown_drains_every_queued_line_in_order() {
    let written = std::sync::Arc::new(Mutex::new(Vec::new()));
    let written_by_worker = std::sync::Arc::clone(&written);
    let mut worker = MainLogWorker::spawn_with_writer_and_capacity(4, move |line| {
        written_by_worker.lock().expect("written").push(line);
    })
    .expect("worker");
    for line in ["one\n", "two\n", "three\n"] {
        assert_eq!(worker.enqueue(line.into()), EnqueueResult::Queued);
    }
    worker.shutdown().expect("shutdown");
    assert_eq!(
        *written.lock().expect("written"),
        vec!["one\n", "two\n", "three\n"]
    );
}

#[test]
fn installing_a_worker_is_idempotent() {
    let directory = tempfile::tempdir().expect("tempdir");
    let slot = Mutex::new(None);
    assert!(install_main_log_worker(&slot, directory.path().to_path_buf()).expect("first"));
    assert!(!install_main_log_worker(&slot, directory.path().to_path_buf()).expect("second"));
    let mut worker = slot.lock().expect("slot").take().expect("worker");
    worker.shutdown().expect("shutdown");
}

// -- Boot-event shape ---------------------------------------------------

#[test]
fn boot_events_carry_the_electron_timeline_shape() {
    // The shape is proven through the pure pieces: schema constant and the
    // detail merge used by boot_event.
    assert_eq!(BOOT_TIMELINE_SCHEMA, "codevalanche.desktop.boot-timeline@1");
    let line = format_line(
        Level::Info,
        "boot.sidecar.health",
        Some(&serde_json::json!({
            "schema": BOOT_TIMELINE_SCHEMA,
            "event": "sidecar.health",
            "utc": "2026-08-30T12:00:00.123Z",
            "elapsedMs": 41.5,
            "outcome": "ok",
        })),
        "2026-08-30T12:00:00.123Z",
        41.5,
    );
    assert!(line.contains("boot.sidecar.health"));
    assert!(line.contains("\"schema\":\"codevalanche.desktop.boot-timeline@1\""));
    assert!(line.contains("\"outcome\":\"ok\""));
}

#[test]
fn astra54_private_text_and_user_content_do_not_reach_formatted_lines() {
    let values = [
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJGQUtFNTQifQ.Fake54abcdefghijklmnop",
        "-----BEGIN PRIVATE KEY-----\nFake54PemBodyabcdefghijk\n-----END PRIVATE KEY-----",
        "https://user:urlPassword54@example.org/path?refresh_token=oauth54",
        "fake54@example.org",
        "C:\\Users\\Maria O'Ștefănescu\\app\\state.json",
    ];
    for value in values {
        let line = format_line(Level::Error, value, None, "2026-10-25T00:00:00.000Z", 1.0);
        assert!(!line.contains(value), "private text survived");
        for fragment in [
            "urlPassword54",
            "oauth54",
            "Ștefănescu",
            "Fake54PemBodyabcdefghijk",
        ] {
            assert!(!line.contains(fragment), "private fragment survived");
        }
    }
    for field in [
        "prompt",
        "conversationContent",
        "fileContents",
        "requestBody",
        "responseBody",
        "newSensitiveToken",
    ] {
        let details = serde_json::json!({field: "private file bytes 54"});
        let line = format_line(
            Level::Info,
            "probe",
            Some(&details),
            "2026-10-25T00:00:00.000Z",
            1.0,
        );
        assert!(
            !line.contains("private file bytes 54"),
            "sensitive field survived"
        );
    }
}

#[test]
fn astra54_an_hour_of_errors_with_obstructed_rotation_is_bounded() {
    let dir = tempfile::tempdir().unwrap();
    let mut sink = FileSink::open_with(dir.path(), 512, 3).unwrap();
    fs::create_dir_all(dir.path().join("main.log.2/blocker")).unwrap();
    fs::write(dir.path().join("main.log.1"), "occupied\n").unwrap();
    for second in 0..3600 {
        sink.append(&format!("error {second} {}\n", "x".repeat(80)));
    }
    assert!(file_size(&dir.path().join("main.log")) <= 512);
}

#[test]
fn astra54_oversized_record_is_bounded_on_its_first_write() {
    let dir = tempfile::tempdir().unwrap();
    let mut sink = FileSink::open_with(dir.path(), 128, 3).unwrap();
    sink.append(&"ă".repeat(1000));
    assert!(file_size(&dir.path().join("main.log")) <= 128);
}

#[test]
fn astra54_errors_keep_a_stable_code_despite_private_details() {
    let first = format_line(Level::Error, "boot_failed:first", None, "utc", 1.0);
    let second = format_line(Level::Error, "boot_failed:second", None, "utc", 1.0);
    assert!(first.contains("\"code\":\"boot_failed\""));
    assert!(second.contains("\"code\":\"boot_failed\""));
    let explicit = format_line(
        Level::Warn,
        "failed",
        Some(&serde_json::json!({"code":"disk_unavailable"})),
        "utc",
        1.0,
    );
    assert!(explicit.contains("\"code\":\"disk_unavailable\""));
}

#[test]
#[cfg(unix)]
fn astra54_failed_truncation_does_not_reset_the_size_counter() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let mut sink = FileSink::open_with(dir.path(), 128, 3).unwrap();
    sink.append(&format!("{}\n", "a".repeat(99)));
    fs::create_dir_all(dir.path().join("main.log.2/blocker")).unwrap();
    fs::write(dir.path().join("main.log.1"), "occupied\n").unwrap();
    fs::set_permissions(&sink.path, fs::Permissions::from_mode(0o400)).unwrap();
    sink.append(&format!("{}\n", "b".repeat(99)));
    fs::set_permissions(&sink.path, fs::Permissions::from_mode(0o600)).unwrap();
    sink.append(&format!("{}\n", "c".repeat(99)));
    assert!(file_size(&sink.path) <= 128);
}

#[test]
fn astra54_large_errors_keep_their_code_within_the_line_budget() {
    let message = format!("boot_failed:{}", "x".repeat(5000));
    let line = format_line(Level::Error, &message, None, "utc", 1.0);
    assert!(line.len() <= MAX_LINE_LENGTH);
    assert!(line.contains("\"code\":\"boot_failed\""));
    let details = serde_json::json!({"code":"disk_failed", "details":"x".repeat(10000)});
    let line = format_line(Level::Error, &message, Some(&details), "utc", 1.0);
    assert!(line.len() <= MAX_LINE_LENGTH);
    assert!(line.contains("\"code\":\"disk_failed\""));
}

#[test]
fn astra54_truncated_details_never_restore_a_secret_shaped_error_code() {
    let key = "sk-proj-Fake54abcdefghijklmnop123456";
    let details = serde_json::json!({"code":key,"padding":"x".repeat(5000)});
    let line = format_line(Level::Error, "boot_failed", Some(&details), "utc", 0.0);
    assert!(!line.contains(key));
}

#[test]
fn astra54_sensitive_field_names_are_also_private_text() {
    let details = serde_json::json!({"prompt fake54@example.org":"private"});
    let line = format_line(Level::Info, "probe", Some(&details), "utc", 0.0);
    assert!(!line.contains("fake54@example.org"));
}

#[test]
fn shell_secret_headers_cookies_and_capability_links_are_redacted() {
    // Security review 1.1.17, finding 6. Throwaway, shape-only values.
    for (message, leaked) in [
        ("x-codevalanche-desktop-launch-token: 0f0f0f0fdeadbeef PORT=4242", "deadbeef"),
        ("Cookie: codevalanche_session=abc123secret; other=v2secret PORT=4242", "secret"),
        ("Authorization: Basic dXNlcjpzZWNyZXQ= PORT=4242", "dXNlcjpzZWNyZXQ"),
        ("GET /x?__codevalanche_proxy_capability=cap0secret&y=1 PORT=4242", "cap0secret"),
    ] {
        let line = redact_text(message);
        assert!(!line.contains(leaked), "leaked: {line}");
        assert!(line.contains("PORT=4242"), "safe diagnostic was lost: {line}");
    }
    assert!(is_secret_key("credentials"));
    assert!(is_secret_key("pairingCode"));
    assert!(is_secret_key("key"));
    assert!(!is_secret_key("keymap"));
}

/// The shared vendor list (`codevalanche-redaction`) reaches the app log too.
/// Fake tokens are assembled at run time so no scanner stops at this file.
#[test]
fn the_app_log_masks_every_shared_vendor_shape() {
    for token in [
        format!("{}{}", "AKIA", "ABCD1234EFGH5678"),
        format!("{}{}", "glpat-", "x1Y2".repeat(6)),
        format!("{}{}", "hf_", "a1B2".repeat(9)),
        format!("{}{}", "github_pat_", "A1b2".repeat(10)),
    ] {
        assert_eq!(redact_text(&format!("push {token} now")), "push [REDACTED] now", "{token}");
    }
}
