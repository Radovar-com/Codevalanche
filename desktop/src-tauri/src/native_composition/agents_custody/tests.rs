use super::*;
use base64::{
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD},
    Engine as _,
};
use codevalanche_agent_runtime::{JournalConfig, RuntimeStore};
use std::{
    io::{Read, Write},
    net::TcpListener,
    path::Path,
    thread,
};

const URL: &str = "https://api.example.com/check";
fn prompt() -> Prompt {
    Prompt::new(
        Subject {
            tenant_id: "tenant".into(),
            user_id: "fixture-user".into(),
            workspace_id: "fixture-workspace".into(),
            conversation_id: "chat".into(),
            run_id: "run-proof".into(),
        },
        "Codex".into(),
        &json!({"url": URL, "purpose": "Check access"}),
    )
    .unwrap()
}

fn frame(card: &Value, bytes: &[u8]) -> Zeroizing<Vec<u8>> {
    let encoded = serde_json::to_vec(card).unwrap();
    let mut packet = Zeroizing::new(Vec::with_capacity(4 + encoded.len() + bytes.len()));
    packet.extend_from_slice(&(encoded.len() as u32).to_be_bytes());
    packet.extend_from_slice(&encoded);
    packet.extend_from_slice(bytes);
    packet
}

fn presented(desk: &Desk, subject: &Subject) -> Value {
    let start = Instant::now();
    loop {
        if let Some(card) = desk.read(subject) {
            return card;
        }
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "no pending request"
        );
        thread::yield_now();
    }
}

fn scan(bytes: &[u8], forms: &[String]) {
    for form in forms {
        for encoded in [
            form.as_bytes().to_vec(),
            form.encode_utf16().flat_map(u16::to_le_bytes).collect(),
        ] {
            assert!(
                !bytes.windows(encoded.len()).any(|data| data == encoded),
                "test value escaped"
            );
        }
    }
}

fn profile_tree(dir: &Path, forms: &[String]) -> usize {
    let mut count = 0;
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        scan(path.to_string_lossy().as_bytes(), forms);
        let kind = path.symlink_metadata().unwrap().file_type();
        if kind.is_dir() {
            count += profile_tree(&path, forms);
        } else {
            assert!(kind.is_file());
            scan(&std::fs::read(path).unwrap(), forms);
            count += 1;
        }
    }
    count
}

#[test]
fn only_the_shown_request_can_consume_one_answer() {
    let desk = Desk::new();
    let p = prompt();
    let rx = desk.open(&p).unwrap();
    assert!(desk.open(&prompt()).is_none());
    let card = presented(&desk, &p.subject);
    let mut wrong = p.subject.clone();
    wrong.conversation_id.push('2');
    assert!(desk.read(&wrong).is_none());
    for k in [
        "requestId",
        "purpose",
        "url",
        "tenantId",
        "userId",
        "workspaceId",
        "conversationId",
        "runId",
        "agent",
        "status",
    ] {
        let mut modified = card.clone();
        modified[k] = json!("different");
        assert!(!desk.answer(&frame(&modified, b"example")));
    }
    for invalid in [b"bad\nexample".as_slice(), b"bad\r", &[b'x'; 4097]] {
        assert!(!desk.answer(&frame(&card, invalid)));
    }
    assert!(desk.answer(&frame(&card, b"demo-key")));
    assert!(!desk.answer(&frame(&card, b"anonymous")));
    assert!(rx.try_recv().unwrap().is_some());
    assert_eq!(desk.read(&p.subject), Some(p.card("allowed")));
    let next = prompt();
    let _next_rx = desk.open(&next).unwrap();
    assert!(!desk.answer(&frame(&card, b"example")));
    assert!(!desk.alive(&p));
    assert_ne!(p.request_id, next.request_id);
}

#[test]
fn decline_stop_finish_shutdown_and_revocation_send_nothing() {
    for scenario in ["decline", "stop", "finished", "closed", "revoked"] {
        let desk = Desk::new();
        let p = prompt();
        let active = AtomicBool::new(true);
        let authorized = AtomicBool::new(true);
        thread::scope(|s| {
            let waiter = s.spawn(|| {
                request_once(
                    &desk,
                    &p,
                    &|| active.load(Ordering::Acquire),
                    &|| authorized.load(Ordering::Acquire),
                    |_, _, _| panic!("unexpected send"),
                )
            });
            let card = presented(&desk, &p.subject);
            match scenario {
                "decline" => assert!(desk.answer(&frame(&card, &[]))),
                "stop" => active.store(false, Ordering::Release),
                "finished" => desk.forget("run-proof"),
                "closed" => desk.shutdown(),
                "revoked" => {
                    authorized.store(false, Ordering::Release);
                    assert!(desk.answer(&frame(&card, b"only-in-memory")));
                }
                _ => unreachable!(),
            }
            assert!(!waiter.join().unwrap());
            assert!(!desk.answer(&frame(&card, b"late")));
            if scenario == "decline" {
                assert_eq!(desk.read(&p.subject), Some(p.card("declined")));
            }
            if scenario == "closed" {
                assert!(desk.open(&prompt()).is_none());
            }
        });
    }
}

#[test]
fn allow_once_uses_a_local_echo_only_and_leaves_no_value_in_the_profile() {
    let profile = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let now = "2026-12-27T13:00:00.000Z";
    let open = || RuntimeStore::open(JournalConfig {
        root_dir: profile.path().join("journal"),
        owner_id: "fixture-user".into(),
        external_key: None,
        created_at: now.into(),
    })
    .unwrap();
    let store = open();
    store
        .append(
            "run-proof",
            "run.started",
            &json!({"actor":{"id":"fixture-user","kind":"local_user"},
        "workspace":{"id":"fixture-workspace"},"permissionSnapshot":[]}),
            now,
        )
        .unwrap();
    // Journal evidence belongs to the tool that was actually admitted.
    let tool = json!({"toolCallId":"tool_fixture","capabilityId":"external_agent.run",
        "providerId":"external-agent"});
    let mut request = tool.clone();
    request["input"] = json!({"prompt":"Check access"});
    request["cancelPolicy"] = json!("reversible");
    store.append("run-proof", "tool.requested", &request, now).unwrap();
    store.append("run-proof", "tool.started", &tool, now).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let address = listener.local_addr().unwrap();
    let unique = format!("fixture+/=%?x{}", uuid::Uuid::new_v4());
    let encoded = url::form_urlencoded::byte_serialize(unique.as_bytes()).collect::<String>();
    let forms = vec![
        unique.clone(),
        STANDARD.encode(&unique),
        URL_SAFE.encode(&unique),
        STANDARD_NO_PAD.encode(&unique),
        URL_SAFE_NO_PAD.encode(&unique),
        encoded.clone(),
        encoded
            .replace("%2B", "%2b")
            .replace("%2F", "%2f")
            .replace("%3D", "%3d")
            .replace("%3F", "%3f"),
    ];
    let desk = Desk::new();
    let p = prompt();
    let answer = thread::scope(|s| {
        let echo = s.spawn(|| {
            let start = Instant::now();
            let mut socket = loop {
                if let Ok((socket, _)) = listener.accept() {
                    break socket;
                }
                assert!(start.elapsed() < Duration::from_secs(5));
                thread::yield_now();
            };
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut packet = Vec::new();
            while !packet.ends_with(b"\r\n\r\n") {
                assert!(packet.len() < 8192);
                let mut byte = [0];
                socket.read_exact(&mut byte).unwrap();
                packet.push(byte[0]);
            }
            assert!(String::from_utf8_lossy(&packet)
                .contains(&format!("Authorization: Bearer {unique}\r\n")));
            let body = forms.join("|");
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(reply.as_bytes()).unwrap();
        });
        let waiter = s.spawn(|| {
            request_once(&desk, &p, &|| true, &|| true, |url, bytes, live| {
                transport::send_test(url, bytes, live, address)
            })
        });
        let card = presented(&desk, &p.subject);
        assert!(desk.answer(&frame(&card, unique.as_bytes())));
        assert!(!desk.answer(&frame(&card, unique.as_bytes())));
        let reply = result(waiter.join().unwrap());
        echo.join().unwrap();
        assert!(listener.accept().is_err());
        reply
    });
    assert_eq!(answer["success"], true);
    assert!(answer["contentItems"][0]["text"]
        .as_str()
        .unwrap()
        .contains("[redacted]"));
    scan(&serde_json::to_vec(&answer).unwrap(), &forms);
    scan(&serde_json::to_vec(&desk.read(&p.subject)).unwrap(), &forms);
    store.append("run-proof","evidence.added",&json!({"kind":"fixture_native_event","toolCallId":"tool_fixture",
        "providerId":"external-agent","capabilityId":"external_agent.run","content":answer.to_string()}),now).unwrap();
    scan(
        &serde_json::to_vec(&store.read_run("run-proof").unwrap()).unwrap(),
        &forms,
    );
    drop(store);
    let reopened = open();
    let saved = reopened.read_run("run-proof").unwrap();
    assert!(saved.iter().any(|entry| entry["kind"] == "evidence.added"
        && entry["payload"]["content"] == answer.to_string()));
    assert!(!saved.iter().any(|entry| entry["kind"] == "user_question.answered"));
    scan(&serde_json::to_vec(&saved).unwrap(), &forms);
    drop(reopened);
    let files = profile_tree(profile.path(), &forms);
    assert!(files > 0);
    eprintln!("custody fixture files scanned: {files}");
}
