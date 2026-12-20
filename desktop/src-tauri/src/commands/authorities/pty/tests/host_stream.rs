//! PTY tests: UTF-8 across native frames, redaction holds and output after settlement.

use super::*;

fn assert_host_utf8_stream(
    chunks: &[(&[u8], u64)],
    redactor: Box<dyn Redactor>,
    expected: &str,
    dropped_bytes: u64,
    redaction_failed_bytes: u64,
) {
    let directory = tempdir().expect("tempdir");
    let transcripts = TranscriptJournal::new(TranscriptStore::new(Some(
        directory.path().join("transcripts"),
    )));
    transcripts.store().lock().expect("transcripts").open(
        "pty_utf8",
        TranscriptOpen {
            started_at: "2026-08-30T09:00:00.000Z",
            shell: "powershell",
            cwd: "C:\\work",
            workspace_root: "C:\\work",
            workspace_id: None,
            owner: json!({ "kind": "user" }),
        },
    );
    let runtime = Arc::new(Mutex::new(SessionRuntime {
        replay: ReplayLog::new(super::super::super::pty_replay::DEFAULT_MAX_RETAINED_BYTES),
        utf8_pending: Vec::new(),
        redactor,
        redaction_notice_shown: false,
        redacted_spans: 0,
        redaction_failed_bytes: 0,
        dropped_bytes: 0,
        dropped_chunks: 0,
        closing_by_user: false,
        exit: None,
    }));
    let (sender, frames) = mpsc::channel();
    let sink: FrameSink = Arc::new(move |frame| {
        let _ = sender.send(frame);
    });
    for (bytes, dropped_before) in chunks {
        assert_eq!(
            PtyAuthorityImpl::handle_host_frame(
                "pty_utf8",
                &runtime,
                &transcripts,
                &sink,
                json!({
                    "type": "output",
                    "dataBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
                    "droppedBefore": dropped_before,
                }),
            ),
            None,
        );
    }
    let settlement = PtyAuthorityImpl::settle("pty_utf8", &runtime, &transcripts, Some(0), false)
        .expect("settlement");
    PtyAuthorityImpl::emit_settlement(&sink, settlement);
    let published: Vec<Value> = frames.try_iter().collect();
    let live: String = published
        .iter()
        .filter_map(|frame| frame["data"].as_str())
        .collect();
    assert_eq!(live, expected, "live terminal output");
    let mut offset = 0;
    for frame in published.iter().filter(|frame| frame["type"] == "data") {
        assert_eq!(frame["fromOffset"], json!(offset));
        offset += frame["data"].as_str().unwrap().len();
        assert_eq!(frame["toOffset"], json!(offset));
    }
    let exit = published.last().expect("exit frame");
    assert_eq!(exit["type"], json!("exit"));
    assert_eq!(exit["totalDrops"]["droppedBytes"], json!(dropped_bytes));
    assert_eq!(exit["redactionFailedBytes"], json!(redaction_failed_bytes));
    let replay = runtime.lock().expect("runtime").replay.resolve(0);
    assert_eq!(replay.data, expected, "replayed terminal output");
    assert_eq!(replay.produced_bytes, expected.len() as u64);
    transcripts.drained(Duration::from_secs(5));
    let transcript = transcripts
        .store()
        .lock()
        .expect("transcripts")
        .read("pty_utf8")
        .expect("transcript");
    assert_eq!(transcript["data"], json!(expected), "durable transcript");
    assert_eq!(transcript["producedBytes"], json!(expected.len()));
    assert!(transcript["endedAt"].is_string());
}

#[test]
fn host_utf8_split_character_preserves_both_frames_and_ascii_neighbors() {
    assert_host_utf8_stream(
        &[(b"before \xE2\x82", 0), (b"\xAC after", 0)],
        Box::new(PassThroughRedactor),
        "before \u{20ac} after",
        0,
        0,
    );
}

#[test]
fn host_utf8_emoji_can_span_four_native_frames() {
    assert_host_utf8_stream(
        &[
            (b"before \xF0", 0),
            (b"\x9F", 0),
            (b"\x98", 0),
            (b"\x80 after", 0),
        ],
        Box::new(PassThroughRedactor),
        "before \u{1f600} after",
        0,
        0,
    );
}

#[test]
fn host_utf8_malformed_bytes_preserve_valid_neighbors_and_recover() {
    assert_host_utf8_stream(
        &[(b"before \xFF \xE2", 0), (b"(\xA1 after", 0), (b" next", 0)],
        Box::new(PassThroughRedactor),
        "before \u{fffd} \u{fffd}(\u{fffd} after next",
        0,
        0,
    );
}

#[test]
fn host_utf8_incomplete_terminal_suffix_is_flushed_before_redactor_drain() {
    assert_host_utf8_stream(
        &[(b"before \xF0\x9F", 0)],
        Box::new(HoldUntilDrain {
            held: String::new(),
        }),
        "before \u{fffd}",
        0,
        0,
    );
}

#[test]
fn host_utf8_native_drop_breaks_partial_character_and_remains_accounted() {
    assert_host_utf8_stream(
        &[(b"before \xE2\x82", 0), (b"\xAC after", 7)],
        Box::new(PassThroughRedactor),
        "before \u{fffd}\u{fffd} after",
        7,
        0,
    );
}

#[test]
fn host_utf8_native_drop_is_accounted_while_output_is_only_a_partial_character() {
    assert_host_utf8_stream(
        &[(b"\xE2", 7), (b"\x82\xAC", 0)],
        Box::new(PassThroughRedactor),
        "\u{20ac}",
        7,
        0,
    );
}

#[test]
fn host_utf8_split_secret_still_passes_through_streaming_redaction() {
    use super::super::super::pty_redaction::{Secret, SecretRedactor};

    assert_host_utf8_stream(
        &[(b"before private-\xE2\x82", 0), (b"\xAC-token after", 0)],
        Box::new(SecretRedactor::new(vec![Secret::new(
            "API_KEY",
            "private-\u{20ac}-token",
        )])),
        "before [redacted:secret] after",
        0,
        0,
    );
}

#[test]
fn host_utf8_fail_closed_counts_source_bytes_including_an_incomplete_tail() {
    assert_host_utf8_stream(
        &[(b"\xFF\xE2\x82", 7)],
        Box::new(FailClosedRedactor),
        REDACTION_FAILED_NOTICE,
        10,
        3,
    );
}

#[test]
fn host_utf8_pending_characters_never_cross_sessions() {
    let runtime = || {
        Arc::new(Mutex::new(SessionRuntime {
            replay: ReplayLog::new(super::super::super::pty_replay::DEFAULT_MAX_RETAINED_BYTES),
            utf8_pending: Vec::new(),
            redactor: Box::new(PassThroughRedactor),
            redaction_notice_shown: false,
            redacted_spans: 0,
            redaction_failed_bytes: 0,
            dropped_bytes: 0,
            dropped_chunks: 0,
            closing_by_user: false,
            exit: None,
        }))
    };
    let first = runtime();
    let second = runtime();
    let transcripts = TranscriptJournal::new(TranscriptStore::new(None));
    let (sender, frames) = mpsc::channel();
    let sink: FrameSink = Arc::new(move |frame| {
        let _ = sender.send(frame);
    });
    for (id, runtime, bytes) in [
        ("first", &first, b"\xE2".as_slice()),
        ("second", &second, b"\x82\xAC".as_slice()),
    ] {
        PtyAuthorityImpl::handle_host_frame(
            id,
            runtime,
            &transcripts,
            &sink,
            json!({
                "type": "output",
                "dataBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
                "droppedBefore": 0,
            }),
        );
    }
    for (id, runtime) in [("first", &first), ("second", &second)] {
        let settlement = PtyAuthorityImpl::settle(id, runtime, &transcripts, Some(0), false)
            .expect("settlement");
        PtyAuthorityImpl::emit_settlement(&sink, settlement);
    }
    let published: Vec<Value> = frames.try_iter().collect();
    for (id, runtime, expected) in [
        ("first", &first, "\u{fffd}"),
        ("second", &second, "\u{fffd}\u{fffd}"),
    ] {
        let live: String = published
            .iter()
            .filter(|frame| frame["sessionId"] == id)
            .filter_map(|frame| frame["data"].as_str())
            .collect();
        assert_eq!(live, expected, "session {id}");
        assert_eq!(runtime.lock().unwrap().replay.resolve(0).data, expected);
    }
}

#[test]
fn a_trailing_redactor_hold_is_published_and_persisted_before_exit() {
    let directory = tempdir().expect("tempdir");
    let transcripts = TranscriptJournal::new(TranscriptStore::new(Some(
        directory.path().join("transcripts"),
    )));
    transcripts.store().lock().expect("transcripts").open(
        "pty_tail",
        TranscriptOpen {
            started_at: "2026-08-30T09:00:00.000Z",
            shell: "powershell",
            cwd: "C:\\work",
            workspace_root: "C:\\work",
            workspace_id: None,
            owner: json!({ "kind": "user" }),
        },
    );

    let runtime = Arc::new(Mutex::new(SessionRuntime {
        replay: ReplayLog::new(super::super::super::pty_replay::DEFAULT_MAX_RETAINED_BYTES),
        utf8_pending: Vec::new(),
        redactor: Box::new(HoldUntilDrain {
            held: String::new(),
        }),
        redaction_notice_shown: false,
        redacted_spans: 0,
        redaction_failed_bytes: 0,
        dropped_bytes: 0,
        dropped_chunks: 0,
        closing_by_user: false,
        exit: None,
    }));
    let (sender, frames) = mpsc::channel();
    let sink: FrameSink = Arc::new(move |frame| {
        let _ = sender.send(frame);
    });

    PtyAuthorityImpl::publish("pty_tail", &runtime, &transcripts, &sink, b"tail text", 0);
    assert!(
        frames.try_recv().is_err(),
        "the redactor still holds the tail"
    );
    let settlement = PtyAuthorityImpl::settle("pty_tail", &runtime, &transcripts, Some(0), false)
        .expect("first settlement");
    PtyAuthorityImpl::emit_settlement(&sink, settlement);
    assert!(
        PtyAuthorityImpl::settle("pty_tail", &runtime, &transcripts, Some(99), true,).is_none(),
        "a late competing settlement must not duplicate the tail or exit",
    );

    let data = frames
        .recv_timeout(Duration::from_secs(1))
        .expect("drained data frame before exit");
    assert_eq!(data["type"], json!("data"));
    assert_eq!(data["data"], json!("tail text"));
    assert_eq!(data["fromOffset"], json!(0));
    assert_eq!(data["toOffset"], json!(9));
    let exit = frames
        .recv_timeout(Duration::from_secs(1))
        .expect("exit frame after drained data");
    assert_eq!(exit["type"], json!("exit"));
    assert_eq!(exit["redactedSpans"], json!(1));
    assert!(
        frames.try_recv().is_err(),
        "settlement emitted more than once"
    );

    transcripts.drained(Duration::from_secs(5));

    let transcript = transcripts
        .store()
        .lock()
        .expect("transcripts")
        .read("pty_tail")
        .expect("transcript");
    assert_eq!(transcript["data"], json!("tail text"));
    assert_eq!(transcript["producedBytes"], json!(9));
    assert!(transcript["endedAt"].is_string());

    let replay = runtime.lock().expect("runtime").replay.resolve(0);
    assert_eq!(replay.data, "tail text");
    assert_eq!(replay.produced_bytes, 9);
}

#[test]
fn output_arriving_after_settlement_never_reopens_the_stream() {
    let directory = tempdir().expect("tempdir");
    let transcripts = TranscriptJournal::new(TranscriptStore::new(Some(
        directory.path().join("transcripts"),
    )));
    transcripts.store().lock().expect("transcripts").open(
        "pty_settled",
        TranscriptOpen {
            started_at: "2026-08-30T09:00:00.000Z",
            shell: "powershell",
            cwd: "C:\\work",
            workspace_root: "C:\\work",
            workspace_id: None,
            owner: json!({ "kind": "user" }),
        },
    );
    let runtime = Arc::new(Mutex::new(SessionRuntime {
        replay: ReplayLog::new(super::super::super::pty_replay::DEFAULT_MAX_RETAINED_BYTES),
        utf8_pending: Vec::new(),
        redactor: Box::new(PassThroughRedactor),
        redaction_notice_shown: false,
        redacted_spans: 0,
        redaction_failed_bytes: 0,
        dropped_bytes: 0,
        dropped_chunks: 0,
        closing_by_user: false,
        exit: None,
    }));
    let (sender, frames) = mpsc::channel();
    let sink: FrameSink = Arc::new(move |frame| {
        let _ = sender.send(frame);
    });

    PtyAuthorityImpl::publish("pty_settled", &runtime, &transcripts, &sink, b"before", 0);
    let settlement =
        PtyAuthorityImpl::settle("pty_settled", &runtime, &transcripts, Some(0), false)
            .expect("settlement");
    // Models an output frame that was already waiting for SessionRuntime
    // when settlement won the lock.
    PtyAuthorityImpl::publish("pty_settled", &runtime, &transcripts, &sink, b"after", 0);
    PtyAuthorityImpl::emit_settlement(&sink, settlement);

    let published: Vec<Value> = frames.try_iter().collect();
    assert_eq!(
        published
            .iter()
            .map(|frame| frame["type"].as_str().unwrap_or_default())
            .collect::<Vec<_>>(),
        vec!["data", "exit"],
    );
    assert_eq!(published[0]["data"], json!("before"));

    let runtime = runtime.lock().expect("runtime");
    let replay = runtime.replay.resolve(0);
    assert_eq!(replay.data, "before");
    assert_eq!(replay.produced_bytes, 6);
    drop(runtime);
    transcripts.drained(Duration::from_secs(5));
    let transcript = transcripts
        .store()
        .lock()
        .expect("transcripts")
        .read("pty_settled")
        .expect("transcript");
    assert_eq!(transcript["data"], json!("before"));
    assert_eq!(transcript["producedBytes"], json!(6));
}

#[test]
fn a_close_latch_wins_when_native_exit_arrives_during_teardown() {
    let runtime = Arc::new(Mutex::new(SessionRuntime {
        replay: ReplayLog::new(super::super::super::pty_replay::DEFAULT_MAX_RETAINED_BYTES),
        utf8_pending: Vec::new(),
        redactor: Box::new(PassThroughRedactor),
        redaction_notice_shown: false,
        redacted_spans: 0,
        redaction_failed_bytes: 0,
        dropped_bytes: 0,
        dropped_chunks: 0,
        closing_by_user: true,
        exit: None,
    }));
    let transcripts = TranscriptJournal::new(TranscriptStore::new(None));

    let settlement =
        PtyAuthorityImpl::settle("pty_close_race", &runtime, &transcripts, Some(7), false)
            .expect("settlement");
    assert_eq!(settlement.exit_frame["closedByUser"], json!(true));
    assert_eq!(settlement.exit_frame["exitCode"], json!(7));
    assert_eq!(
        runtime
            .lock()
            .expect("runtime")
            .exit
            .as_ref()
            .map(|exit| exit.closed_by_user),
        Some(true),
    );
}
