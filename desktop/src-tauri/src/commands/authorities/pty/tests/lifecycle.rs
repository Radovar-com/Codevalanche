//! PTY tests: ended sessions, replay, a real host's whole lifecycle and app shutdown.

use super::*;

#[test]
fn a_new_authority_records_the_open_sessions_of_a_previous_instance_as_ended() {
    let directory = tempdir().expect("tempdir");
    let session_id = "pty_previous_instance";
    {
        let (previous, _frames) = authority(directory.path());
        previous.transcripts.lock().expect("transcripts").open(
            session_id,
            TranscriptOpen {
                started_at: "2026-08-30T09:00:00.000Z",
                shell: "powershell",
                cwd: "C:\\work",
                workspace_root: "C:\\work",
                workspace_id: None,
                owner: json!({ "kind": "user", "seam": "user_terminal_ui", "agentId": null, "agentLabel": null, "agentRunId": null }),
            },
        );
    }
    // #172: the app restarted; the PTY ended with the instance that ran it.
    let (next, _frames) = authority(directory.path());
    let transcript = next
        .transcripts
        .lock()
        .expect("transcripts")
        .read(session_id)
        .expect("transcript");
    assert!(transcript["endedAt"].is_string(), "{transcript}");
    assert_eq!(transcript["exitCode"], Value::Null);
}

#[test]
fn an_ended_session_replays_from_its_attested_transcript() {
    let directory = tempdir().expect("tempdir");
    let (authority, _frames) = authority(directory.path());
    let session_id = "pty_ended";
    let output = "finished while detached café";
    let produced = output.len() as u64;
    {
        let mut transcripts = authority.transcripts.lock().expect("transcripts");
        transcripts.open(
            session_id,
            TranscriptOpen {
                started_at: "2026-08-30T09:00:00.000Z",
                shell: "powershell",
                cwd: "C:\\work",
                workspace_root: "C:\\work",
                workspace_id: None,
                owner: json!({ "kind": "user", "seam": "user_terminal_ui", "agentId": null, "agentLabel": null, "agentRunId": null }),
            },
        );
        transcripts.append(session_id, output, produced);
        transcripts.close(session_id, "2026-08-30T09:00:01.000Z", Some(0), produced, false);
    }
    authority
        .state
        .lock()
        .expect("state")
        .ended
        .push_back(json!({
            "sessionId": session_id,
            "closedByUser": false,
            "producedBytes": produced,
        }));

    let replay = authority.invoke(
        "pty.replay",
        &json!({ "sessionId": session_id, "fromOffset": 0 }),
    );
    assert_eq!(replay["replay"]["status"], json!("exact"));
    assert_eq!(replay["replay"]["data"], json!(output));
    assert_eq!(replay["replay"]["fromOffset"], json!(0));
    assert_eq!(replay["replay"]["toOffset"], json!(produced));
    assert_eq!(replay["replay"]["producedBytes"], json!(produced));

    let unaligned = authority.invoke(
        "pty.replay",
        &json!({ "sessionId": session_id, "fromOffset": produced - 1 }),
    );
    assert_eq!(unaligned["replay"]["status"], json!("unaligned_cursor"));
    assert_eq!(unaligned["replay"]["data"], json!(""));
    assert!(unaligned["replay"]["fromOffset"].is_null());
    assert!(unaligned["replay"]["toOffset"].is_null());

    let ahead = authority.invoke(
        "pty.replay",
        &json!({ "sessionId": session_id, "fromOffset": produced + 1 }),
    );
    assert_eq!(ahead["replay"]["status"], json!("ahead_of_production"));
    assert_eq!(ahead["replay"]["data"], json!(""));

    authority.state.lock().expect("state").ended[0]["producedBytes"] = json!(produced + 1);
    let mismatched = authority.invoke(
        "pty.replay",
        &json!({ "sessionId": session_id, "fromOffset": 0 }),
    );
    assert_eq!(mismatched["replay"]["status"], json!("unknown_session"));
    assert_eq!(mismatched["replay"]["data"], json!(""));
}

/// Astra's audit (4 Dec): the last frame of a session did not reach the disk
/// (the writer was behind a slow disk and its queue was full) and the session
/// then ended with no later frame. What was written must stay readable on
/// reconnect, with the missing tail named, never "unknown session".
/// Re-check (4 Dec): the same after the app restarts, with nothing put into the
/// new instance's memory by hand: the restart itself must list the session.
#[test]
fn an_ended_session_whose_last_frame_was_lost_still_replays_what_was_written() {
    let directory = tempdir().expect("tempdir");
    let session_id = "pty_lost_tail";
    let written = "build started
";
    let lost = "build finished
";
    let produced = (written.len() + lost.len()) as u64;
    {
        let (previous, _frames) = authority(directory.path());
        let mut transcripts = previous.transcripts.lock().expect("transcripts");
        transcripts.open(
            session_id,
            TranscriptOpen {
                started_at: "2026-12-04T09:00:00.000Z",
                shell: "powershell",
                cwd: r"C:\work",
                workspace_root: r"C:\work",
                workspace_id: None,
                owner: json!({ "kind": "user", "seam": "user_terminal_ui", "agentId": null, "agentLabel": null, "agentRunId": null }),
            },
        );
        transcripts.append(session_id, written, written.len() as u64);
        // What the journal does when the last frame found no room in its
        // queue and the session then ended on its own.
        transcripts.close(session_id, "2026-12-04T09:00:01.000Z", Some(0), produced, false);
    }
    // The app restarted.
    let (next, _frames) = authority(directory.path());
    let listed = next.invoke("pty.list", &Value::Null);
    let ended = listed["ended"].as_array().expect("ended list");
    assert_eq!(ended.len(), 1, "{listed}");
    assert_eq!(ended[0]["sessionId"], json!(session_id));
    assert_eq!(ended[0]["exitCode"], json!(0));
    assert_eq!(ended[0]["producedBytes"], json!(produced));

    let replay = next.invoke("pty.replay", &json!({ "sessionId": session_id, "fromOffset": 0 }));
    assert_eq!(replay["replay"]["status"], json!("gap"), "{replay}");
    assert_eq!(replay["replay"]["data"], json!(written), "{replay}");
    assert_eq!(replay["replay"]["missingBytes"], json!(lost.len()), "{replay}");
    assert_eq!(replay["replay"]["toOffset"], json!(produced), "{replay}");
    assert_eq!(replay["replay"]["producedBytes"], json!(produced), "{replay}");

    // A cursor already past what was written gets the gap, no bytes.
    let past = next.invoke(
        "pty.replay",
        &json!({ "sessionId": session_id, "fromOffset": written.len() as u64 + 3 }),
    );
    assert_eq!(past["replay"]["status"], json!("gap"), "{past}");
    assert_eq!(past["replay"]["data"], json!(""), "{past}");
    assert_eq!(past["replay"]["missingBytes"], json!(lost.len() - 3), "{past}");
    let at_end = next.invoke("pty.replay", &json!({ "sessionId": session_id, "fromOffset": produced }));
    assert_eq!(at_end["replay"]["status"], "exact");
    assert_eq!(at_end["replay"]["missingBytes"], 0);
    let ahead = next.invoke("pty.replay", &json!({ "sessionId": session_id, "fromOffset": produced + 1 }));
    assert_eq!(ahead["replay"]["status"], "ahead_of_production");
    assert!(ahead["replay"]["toOffset"].is_null());

    // And again after a second restart: it stays listed, once.
    drop(next);
    let (again, _frames) = authority(directory.path());
    assert_eq!(again.invoke("pty.list", &Value::Null)["ended"].as_array().map(Vec::len), Some(1));
}

#[test]
fn ordinary_quit_waits_for_accepted_terminal_output_past_three_seconds() {
    let directory = tempdir().unwrap();
    let (authority, _frames) = authority(directory.path());
    let authority = Arc::new(authority);
    let mut disk = authority.transcripts.store().lock().unwrap();
    disk.open("pty_slow_quit", TranscriptOpen {
        started_at: "2026-12-04T10:00:00.000Z", shell: "powershell", cwd: r"C:\work",
        workspace_root: r"C:\work", workspace_id: None, owner: json!({"kind":"user"}),
    });
    authority.transcripts.append("pty_slow_quit", "done", 4);
    authority.transcripts.close("pty_slow_quit", "2026-12-04T10:01:00.000Z", Some(0), 4, false);
    let (started, entered) = mpsc::channel();
    let (done, finished) = mpsc::channel();
    let closing = authority.clone();
    let worker = std::thread::spawn(move || {
        started.send(()).unwrap();
        closing.shutdown();
        done.send(closing.drain_for_quit()).unwrap();
    });
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(matches!(finished.recv_timeout(Duration::from_millis(3100)), Err(mpsc::RecvTimeoutError::Timeout)));
    drop(disk);
    finished.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
    worker.join().unwrap();
    assert_eq!(authority.transcripts.store().lock().unwrap().read("pty_slow_quit").unwrap()["data"], "done");
}

/// LIVE ROUND TRIP against the real `codevalanche-pty-host.exe`.
///
/// Point `CODEVALANCHE_PTY_HOST_PACKAGE_DIR` at a directory holding the
/// shipped host (the repo builds one into
/// `.creator/pty-host-package/`) and this exercises the whole client:
/// handshake, open, a real ConPTY spawn, a write the host accepts, the
/// session directory, and a close that collects the tree.
///
/// Without the binary it does NOT skip — a test that asserts nothing is a
/// dark test. It asserts the fail-closed path instead, which is the real
/// behaviour of an installation missing its native component.
#[test]
fn a_real_pty_host_completes_the_whole_session_lifecycle() {
    let directory = tempdir().expect("tempdir");
    let package_dir = std::env::var("CODEVALANCHE_PTY_HOST_PACKAGE_DIR")
        .ok()
        .map(PathBuf::from)
        .filter(|path| path.join(crate::platform::pty::host_executable_name()).is_file());

    let (sender, frames) = mpsc::channel();
    let sink: FrameSink = Arc::new(move |frame| {
        let _ = sender.send(frame);
    });
    let authority = PtyAuthorityImpl::new(PtyConfig {
        transcript_root: Some(directory.path().join("pty-transcripts")),
        packaged_native_dir: package_dir.clone(),
        frame_sink: sink,
        // The PRODUCTION redactor, so this is an end-to-end redaction proof
        // through a real ConPTY and not a test of the fallback.
        redactor_factory: super::super::super::pty_redaction::production_redactor_factory(),
        workspace_roots: admit_every_root(),
    });

    let workspace = directory.path().join("workspace");
    std::fs::create_dir_all(&workspace).expect("workspace");
    let root = workspace.to_string_lossy().into_owned();
    let planned = authority.invoke("pty.plan", &json!({ "workspaceRoot": root }));
    let session_id = planned["sessionId"]
        .as_str()
        .expect("session id")
        .to_owned();

    let started = authority.invoke(
        "pty.start",
        &json!({ "sessionId": session_id, "approved": true, "cols": 80, "rows": 24 }),
    );

    let Some(_package_dir) = package_dir else {
        assert_eq!(
            started["error"],
            json!("codevalanche_pty_native_unavailable"),
            "without the host the only honest answer is a typed refusal"
        );
        return;
    };

    assert_eq!(started["ok"], json!(true), "live start failed: {started}");
    let pid = started["pid"].as_u64().expect("pid");
    assert!(pid > 0, "the host reported no pid for a live session");
    // The environment receipt is names and counts; no value crossed.
    let receipt = started["environment"].to_string();
    assert!(!receipt.contains("sk-"), "a value reached the receipt");
    assert!(started["environment"]["withheldCount"].as_u64().is_some());

    // The directory reports the live session with the stamped owner.
    let listed = authority.invoke("pty.list", &Value::Null);
    let sessions = listed["sessions"].as_array().expect("sessions");
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0]["pid"].as_u64(), Some(pid));
    assert_eq!(sessions[0]["owner"]["kind"], json!("user"));

    // A write the host accepts, and a resize it acknowledges.
    //
    // The command prints a token matching a high-confidence SHAPE. The shell
    // echoes the typed line back AND prints the result, so the token crosses
    // the real ConPTY twice — and neither copy may reach the renderer.
    let token_body = "0123456789abcdefghijklmnop";
    let wrote = authority.invoke(
        "pty.write",
        &json!({ "sessionId": session_id, "data": format!("echo sk-{token_body}\r\n") }),
    );
    assert_eq!(wrote["ok"], json!(true), "the host refused a live write");
    let resized = authority.invoke(
        "pty.resize",
        &json!({ "sessionId": session_id, "cols": 100, "rows": 30 }),
    );
    assert_eq!(resized["ok"], json!(true));
    assert_eq!(resized["cols"], json!(100));

    // Wait for the observable redaction outcome, not for a guessed amount
    // of wall time. A loaded Windows host can take longer than 2.5 seconds
    // to initialize PowerShell after `opened`.
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    let mut published = String::new();
    while std::time::Instant::now() < deadline
        && !published.contains(super::super::super::pty_redaction::PLACEHOLDER)
    {
        if let Ok(frame) = frames.recv_timeout(Duration::from_millis(250)) {
            if frame["type"] == json!("data") {
                published.push_str(frame["data"].as_str().unwrap_or_default());
            }
        }
    }
    // Real output flows — the fail-closed notice must NOT be what we get.
    assert!(
        !published.contains("Output withheld"),
        "the production redactor failed closed on live output"
    );
    assert!(
        !published.is_empty(),
        "the live shell published nothing at all"
    );
    // And the credential-shaped token never reached the renderer, in either
    // the echoed command line or the command's own output.
    assert!(
        !published.contains(token_body),
        "a credential-shaped token survived the real PTY: {published}"
    );
    assert!(
        published.contains(super::super::super::pty_redaction::PLACEHOLDER),
        "nothing was redacted, so the token was never seen: {published}"
    );

    let closed = authority.invoke("pty.close", &json!({ "sessionId": session_id }));
    assert_eq!(closed["closed"], json!(true));
    assert_eq!(closed["pid"].as_u64(), Some(pid));

    // The session leaves the live half and lands in the ended directory,
    // carrying the owner it was created with.
    let listed = authority.invoke("pty.list", &Value::Null);
    assert_eq!(listed["sessions"].as_array().map(Vec::len), Some(0));
    let ended = listed["ended"].as_array().expect("ended");
    assert_eq!(ended.len(), 1);
    assert_eq!(ended[0]["state"], json!("ended"));
    assert_eq!(ended[0]["owner"]["kind"], json!("user"));
    assert_eq!(ended[0]["closedByUser"], json!(true));

    // And the durable transcript exists for the session that just ran.
    let transcript = authority
        .transcripts
        .lock()
        .expect("transcripts")
        .read(&session_id)
        .expect("the session that just ran left a transcript");
    assert_eq!(transcript["sessionId"], json!(session_id));
}

#[test]
fn a_natural_child_exit_moves_to_ended_and_remains_replayable() {
    let directory = tempdir().expect("tempdir");
    let package_dir = std::env::var("CODEVALANCHE_PTY_HOST_PACKAGE_DIR")
        .ok()
        .map(PathBuf::from)
        .filter(|path| path.join(crate::platform::pty::host_executable_name()).is_file());
    let (sender, frames) = mpsc::channel();
    let sink: FrameSink = Arc::new(move |frame| {
        let _ = sender.send(frame);
    });
    let authority = PtyAuthorityImpl::new(PtyConfig {
        transcript_root: Some(directory.path().join("pty-transcripts")),
        packaged_native_dir: package_dir.clone(),
        frame_sink: sink,
        redactor_factory: super::super::super::pty_redaction::production_redactor_factory(),
        workspace_roots: admit_every_root(),
    });
    let workspace = directory.path().join("workspace");
    std::fs::create_dir_all(&workspace).expect("workspace");
    let planned = authority.invoke(
        "pty.plan",
        &json!({ "workspaceRoot": workspace.to_string_lossy() }),
    );
    let session_id = planned["sessionId"]
        .as_str()
        .expect("session id")
        .to_owned();
    let started = authority.invoke(
        "pty.start",
        &json!({ "sessionId": session_id, "approved": true, "cols": 80, "rows": 24 }),
    );
    let Some(_package_dir) = package_dir else {
        assert_eq!(
            started["error"],
            json!("codevalanche_pty_native_unavailable")
        );
        return;
    };
    assert_eq!(started["ok"], json!(true), "live start failed: {started}");

    let marker = "NATURAL-EXIT-DETACHED";
    let wrote = authority.invoke(
        "pty.write",
        &json!({
            "sessionId": session_id,
            "data": format!("Write-Output '{marker}'; exit 7\r\n"),
        }),
    );
    assert_eq!(wrote["ok"], json!(true));

    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    let mut listed = authority.invoke("pty.list", &Value::Null);
    while std::time::Instant::now() < deadline
        && listed["sessions"]
            .as_array()
            .is_some_and(|sessions| !sessions.is_empty())
    {
        std::thread::sleep(Duration::from_millis(50));
        listed = authority.invoke("pty.list", &Value::Null);
    }
    assert_eq!(
        listed["sessions"].as_array().map(Vec::len),
        Some(0),
        "the dead shell remained advertised as live: {listed}",
    );
    let ended = listed["ended"].as_array().expect("ended");
    let record = ended
        .iter()
        .find(|record| record["sessionId"] == json!(session_id))
        .expect("natural exit record");
    assert_eq!(record["closedByUser"], json!(false));
    assert_eq!(record["exitCode"], json!(7));

    let replay = authority.invoke(
        "pty.replay",
        &json!({ "sessionId": session_id, "fromOffset": 0 }),
    );
    assert_eq!(replay["replay"]["status"], json!("exact"));
    assert!(
        replay["replay"]["data"]
            .as_str()
            .is_some_and(|data| data.contains(marker)),
        "the detached ending was not replayed: {replay}",
    );

    let transcript = authority
        .transcripts
        .lock()
        .expect("transcripts")
        .read(&session_id)
        .unwrap_or(Value::Null);
    assert!(
        transcript["data"]
            .as_str()
            .is_some_and(|data| data.contains(marker)),
        "the detached ending was not persisted: {transcript}",
    );
    assert!(transcript["endedAt"].is_string());

    // Natural settlement records `ended` before reaping the one-session host
    // and emitting its exit frame. Wait for that observable event within the
    // existing lifecycle deadline rather than racing a nonblocking snapshot.
    let exit = loop {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        let frame = frames.recv_timeout(remaining).expect("exit event");
        if frame["type"] == json!("exit") { break frame; }
    };
    assert_eq!(exit["closedByUser"], json!(false));
    assert_eq!(exit["exitCode"], json!(7));
}

#[test]
fn app_shutdown_settles_the_live_session_and_its_transcript_once() {
    let directory = tempdir().expect("tempdir");
    let package_dir = std::env::var("CODEVALANCHE_PTY_HOST_PACKAGE_DIR")
        .ok()
        .map(PathBuf::from)
        .filter(|path| path.join(crate::platform::pty::host_executable_name()).is_file());
    let (sender, frames) = mpsc::channel();
    let sink: FrameSink = Arc::new(move |frame| {
        let _ = sender.send(frame);
    });
    let authority = PtyAuthorityImpl::new(PtyConfig {
        transcript_root: Some(directory.path().join("pty-transcripts")),
        packaged_native_dir: package_dir.clone(),
        frame_sink: sink,
        redactor_factory: super::super::super::pty_redaction::production_redactor_factory(),
        workspace_roots: admit_every_root(),
    });
    let workspace = directory.path().join("workspace");
    std::fs::create_dir_all(&workspace).expect("workspace");
    let planned = authority.invoke(
        "pty.plan",
        &json!({ "workspaceRoot": workspace.to_string_lossy() }),
    );
    let session_id = planned["sessionId"]
        .as_str()
        .expect("session id")
        .to_owned();
    let started = authority.invoke(
        "pty.start",
        &json!({ "sessionId": session_id, "approved": true, "cols": 80, "rows": 24 }),
    );
    let Some(_package_dir) = package_dir else {
        assert_eq!(
            started["error"],
            json!("codevalanche_pty_native_unavailable")
        );
        return;
    };
    assert_eq!(started["ok"], json!(true), "live start failed: {started}");

    let marker = "APP-SHUTDOWN-TRANSCRIPT";
    assert_eq!(
        authority.invoke(
            "pty.write",
            &json!({ "sessionId": session_id, "data": format!("Write-Output '{marker}'\r\n") }),
        )["ok"],
        json!(true),
    );
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let mut replay = authority.invoke(
        "pty.replay",
        &json!({ "sessionId": session_id, "fromOffset": 0 }),
    );
    while std::time::Instant::now() < deadline
        && !replay["replay"]["data"]
            .as_str()
            .is_some_and(|data| data.contains(marker))
    {
        std::thread::sleep(Duration::from_millis(50));
        replay = authority.invoke(
            "pty.replay",
            &json!({ "sessionId": session_id, "fromOffset": 0 }),
        );
    }
    assert!(
        replay["replay"]["data"]
            .as_str()
            .is_some_and(|data| data.contains(marker)),
        "the live marker never reached the authority: {replay}",
    );

    authority.shutdown();
    authority.shutdown();

    let listed = authority.invoke("pty.list", &Value::Null);
    assert_eq!(listed["sessions"].as_array().map(Vec::len), Some(0));
    let ended = listed["ended"].as_array().expect("ended");
    assert_eq!(
        ended.len(),
        1,
        "shutdown recorded the session more than once"
    );
    assert_eq!(ended[0]["sessionId"], json!(session_id));
    assert_eq!(ended[0]["closedByUser"], json!(true));

    let transcript = authority
        .transcripts
        .lock()
        .expect("transcripts")
        .read(&session_id)
        .unwrap_or(Value::Null);
    assert!(transcript["data"]
        .as_str()
        .is_some_and(|data| data.contains(marker)),);
    assert!(transcript["endedAt"].is_string());

    let exits: Vec<Value> = frames
        .try_iter()
        .filter(|frame| frame["type"] == json!("exit"))
        .collect();
    assert_eq!(
        exits.len(),
        1,
        "shutdown emitted exit more than once: {exits:?}"
    );
    assert_eq!(exits[0]["closedByUser"], json!(true));
}

#[test]
fn an_unknown_path_is_refused_rather_than_guessed_at() {
    let directory = tempdir().expect("tempdir");
    let (authority, _frames) = authority(directory.path());
    assert_eq!(
        authority.invoke("pty.exec", &json!({}))["error"],
        json!("codevalanche_pty_unauthorized_sender")
    );
    // Owner, 12 Oct 2026: the process tree and the saved-transcript list,
    // read and export left with the bottom panel. Their old paths are now
    // just unknown paths, even with a well-formed session id.
    for retired in [
        "pty.tree",
        "pty.transcriptList",
        "pty.transcriptRead",
        "pty.transcriptExport",
    ] {
        assert_eq!(
            authority.invoke(retired, &json!({ "sessionId": "pty_1" }))["error"],
            json!("codevalanche_pty_unauthorized_sender"),
            "{retired} still answers"
        );
    }
}
