// Failure/cancellation contracts use synthetic profiles and in-process transports only.
struct CancelOnToolResponse {
    inner: Arc<Transport>,
    cancelled: crate::Cancellation,
}
impl HttpTransport for CancelOnToolResponse {
    fn execute(&self, request: crate::HttpRequest) -> Result<HttpResponse, TransportError> {
        let tool = serde_json::from_slice::<Value>(&request.body)
            .ok()
            .is_some_and(|v| v["method"] == "tools/call");
        let response = self.inner.execute(request)?;
        if tool {
            self.cancelled.cancel();
        }
        Ok(response)
    }
}

#[test]
fn services_review_supabase_cancellation_during_write_completion_never_returns_success_or_replays()
{
    let (_dir, mut c, t) = context();
    let s = Services::new();
    s.store_connector(&c, "supabase", supabase_record())
        .unwrap();
    mcp_responses(
        &t,
        json!([{"id":"abcdefghijklmnopqrst","name":"Synthetic"}]),
    );
    s.bind_supabase_project(&c, &c.user_data, "abcdefghijklmnopqrst")
        .unwrap();
    s.set_supabase_changes(&c, &c.user_data, true).unwrap();
    let cancelled = crate::Cancellation::new();
    c.transport = Arc::new(CancelOnToolResponse {
        inner: t.clone(),
        cancelled: cancelled.clone(),
    });
    mcp_responses(&t, json!("ambiguous write completed upstream"));
    let confirm = |_: &Value| Ok(true);
    let answer = s.execute_supabase_tool(
        &c,
        &c.user_data,
        "supabase_change",
        json!({"query":"delete from synthetic"}),
        SupabaseToolOptions {
            confirm: Some(&confirm),
            cancelled: Some(&cancelled),
            ..Default::default()
        },
    );
    assert_eq!(answer.unwrap_err(), "supabase_request_failed");
    assert_eq!(
        t.requests.lock().unwrap().len(),
        6,
        "one initialize, one ready and one tool send; no retry"
    );
    s.set_supabase_changes(&c, &c.user_data, false).unwrap();
}

fn review_registry_document(c: &Context) -> Value {
    let mut document = registry::defaults();
    document["entries"].as_array_mut().unwrap().push(registry::create("Transaction", "", json!({"type":"http","url":"https://example.com/OLD_PRIVATE_URL","headers":{"Authorization":"Bearer OLD_PRIVATE_HEADER"}}), "user", None, "generic", None, c.now_ms));
    document
}
fn review_pair(c: &Context) -> (Vec<u8>, Option<Vec<u8>>) {
    (
        std::fs::read(registry::path(c)).unwrap(),
        crate::storage::read_bytes(
            &c.user_data.join("harness-private/plugin-secrets.json"),
            32 * 1024 * 1024,
        )
        .unwrap(),
    )
}
fn review_journal(c: &Context, before: &(Vec<u8>, Option<Vec<u8>>)) -> PathBuf {
    let path = c
        .user_data
        .join("harness-private/plugin-registry-transaction.json");
    let payload = json!({"registryPath":registry::path(c).to_string_lossy(),"public":STANDARD.encode(&before.0),"private":before.1.as_ref().map(|bytes| STANDARD.encode(bytes))});
    crate::storage::write_json_atomic(&path, &json!({"format":"codevalanche.plugin-registry-transaction/1","undo":seal(c,&payload.to_string()).unwrap()})).unwrap();
    path
}

#[cfg(windows)]
#[test]
fn services_review_registry_public_write_failure_restores_exact_old_private_pair() {
    use std::os::windows::fs::OpenOptionsExt;
    for remove in [false, true] {
        let (_dir, c, _) = context();
        let document = review_registry_document(&c);
        registry::write_locked(&c, &document).unwrap();
        let before = review_pair(&c);
        let projection = Services::new()
            .prepare_launch(&c, "codex", None, None, None)
            .unwrap();
        // Readable existing public file, but Windows refuses its atomic replacement.
        let held = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(registry::path(&c))
            .unwrap();
        let mut changed = document;
        if remove {
            registry::remove(&mut changed, "mcp:user:transaction");
        } else {
            changed["entries"][2]["mcp"]["url"] = "https://example.com/NEW_PRIVATE_URL".into();
            changed["entries"][2]["mcp"]["headers"]["Authorization"] =
                "Bearer NEW_PRIVATE_HEADER".into();
        }
        assert!(registry::write_locked(&c, &changed).is_err());
        assert_eq!(
            review_pair(&c),
            before,
            "failed public write must preserve both exact old files, remove={remove}"
        );
        drop(held);
        assert_eq!(
            Services::new()
                .prepare_launch(&c, "codex", None, None, None)
                .unwrap(),
            projection
        );
    }
}

#[test]
fn services_review_registry_interrupted_commit_recovers_old_bytes_on_reopen() {
    for phase in ["private_replaced", "private_deleted", "both_replaced"] {
        let (_dir, c, _) = context();
        let document = review_registry_document(&c);
        registry::write_locked(&c, &document).unwrap();
        let before = review_pair(&c);
        let projection = Services::new()
            .prepare_launch(&c, "codex", None, None, None)
            .unwrap();
        let mut changed = document;
        if phase == "private_deleted" {
            registry::remove(&mut changed, "mcp:user:transaction");
        } else {
            changed["entries"][2]["mcp"]["url"] = "https://example.com/NEW_PRIVATE_URL".into();
        }
        registry::write_locked(&c, &changed).unwrap();
        if phase != "both_replaced" {
            crate::storage::write_bytes_atomic(&registry::path(&c), &before.0).unwrap();
        }
        let journal = review_journal(&c, &before);
        let bytes = std::fs::read_to_string(&journal).unwrap();
        assert!(!bytes.contains("OLD_PRIVATE") && !bytes.contains("NEW_PRIVATE"));
        // This fresh owner models reopening after a process stops between durable steps.
        let reopened = Services::new()
            .prepare_launch(&c, "codex", None, None, None)
            .unwrap();
        assert_eq!(reopened, projection, "interrupted phase {phase}");
        assert_eq!(
            review_pair(&c),
            before,
            "exact byte recovery at phase {phase}"
        );
        assert!(!journal.exists());
    }
}

#[test]
fn services_review_native_identity_cancellation_interrupts_headers_and_body() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        time::{Duration, Instant},
    };
    for body_started in [false, true] {
        let (_dir, mut c, _) = context();
        c.env.insert("NODE_ENV".into(), "test".into());
        c.transport = Arc::new(crate::transport::NativeTransport::new().unwrap());
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}/mcp", listener.local_addr().unwrap());
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut byte = [0; 1];
            while !request.ends_with(b"\r\n\r\n") {
                assert_eq!(socket.read(&mut byte).unwrap(), 1);
                request.push(byte[0]);
            }
            if body_started {
                socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 40000\r\nConnection: close\r\n\r\n{",
                    )
                    .unwrap();
                socket.flush().unwrap();
            }
            entered_tx.send(()).unwrap();
            match socket.read(&mut byte) {
                Ok(0) => (),
                Err(e) if [std::io::ErrorKind::ConnectionReset, std::io::ErrorKind::ConnectionAborted].contains(&e.kind()) => (),
                other => panic!("cancel must close the actual socket, got {other:?}, body_started={body_started}"),
            }
        });
        let cancel = crate::Cancellation::new();
        let signal = cancel.clone();
        let worker = std::thread::spawn(move || {
            oauth::request_cancellable(
                &c,
                "GET",
                &endpoint,
                BTreeMap::new(),
                Vec::new(),
                15000,
                "identity_admin",
                &signal,
            )
        });
        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("native request reached synthetic server");
        let started = Instant::now();
        cancel.cancel();
        assert!(matches!(worker.join().unwrap(), Err(error) if error == "request_cancelled"));
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "cancel waited for the request budget, body_started={body_started}"
        );
        server.join().unwrap();
    }
}

#[test]
fn services_review_registry_crash_worker() {
    let Some(root) = std::env::var_os("FN2_SERVICES_CRASH_ROOT") else {
        return;
    };
    let root = std::fs::canonicalize(root).unwrap();
    let allowed = std::fs::canonicalize(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../test-results/fn2/tmp"),
    )
    .unwrap();
    assert!(
        root.starts_with(allowed),
        "synthetic worktree profile required"
    );
    let phase = std::env::var("FN2_SERVICES_CRASH_PHASE").unwrap();
    let remove = std::env::var("FN2_SERVICES_CRASH_REMOVE").unwrap() == "true";
    let c = Context::new(
        root,
        BTreeMap::new(),
        1_800_000_000_000,
        Arc::new(Transport::default()),
        Arc::new(Custody),
    )
    .unwrap();
    let lock = lock_for(registry::path(&c));
    let _guard = lock.lock().unwrap();
    let mut document = registry::read_locked(&c, false).unwrap();
    if remove {
        registry::remove(&mut document, "mcp:user:transaction");
    } else {
        document["entries"][2]["mcp"]["url"] = "https://example.com/CRASH_NEW_URL".into();
    }
    // Test-only observer is absent from production. Exit bypasses unwinding and
    // all rollback code after an actual durable transaction step in this process.
    registry::TRANSACTION_OBSERVER.with(|observer| {
        *observer.borrow_mut() = Some(Box::new(move |reached| {
            if reached == phase {
                std::process::exit(79);
            }
        }))
    });
    registry::write_locked(&c, &document).unwrap();
    panic!("requested crash checkpoint was not reached");
}

#[test]
fn services_review_registry_actual_process_crash_recovers_each_durable_boundary() {
    use std::{process::Command, sync::atomic::AtomicBool, time::Duration};
    for remove in [false, true] {
        for phase in ["journal", "private", "public"] {
            let (_dir, c, _) = context();
            let document = review_registry_document(&c);
            registry::write_locked(&c, &document).unwrap();
            let before = review_pair(&c);
            let projection = Services::new()
                .prepare_launch(&c, "codex", None, None, None)
                .unwrap();
            let mut command = Command::new(std::env::current_exe().unwrap());
            command
                .args([
                    "--exact",
                    "services::tests::services_review_registry_crash_worker",
                    "--nocapture",
                ])
                .env("FN2_SERVICES_CRASH_ROOT", &c.user_data)
                .env("FN2_SERVICES_CRASH_PHASE", phase)
                .env("FN2_SERVICES_CRASH_REMOVE", remove.to_string());
            let output = codevalanche_process_supervisor::bounded_exchange::run_with_input(
                &mut command,
                &[],
                Duration::from_secs(15),
                16384,
                &AtomicBool::new(false),
            )
            .unwrap();
            assert_eq!(
                output.status_code,
                Some(79),
                "worker did not exit at {phase}, remove={remove}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            assert!(c
                .user_data
                .join("harness-private/plugin-registry-transaction.json")
                .is_file());
            assert_eq!(
                Services::new()
                    .prepare_launch(&c, "codex", None, None, None)
                    .unwrap(),
                projection
            );
            assert!(
                review_pair(&c) == before,
                "old bytes changed after process crash at {phase}, remove={remove}"
            );
            // Recovery is idempotent and a subsequent successful mutation commits.
            assert!(review_pair(&c) == before);
            let mut next = registry::read(&c).unwrap();
            registry::remove(&mut next, "mcp:user:transaction");
            registry::write_locked(&c, &next).unwrap();
            assert!(!c
                .user_data
                .join("harness-private/plugin-registry-transaction.json")
                .exists());
            assert!(review_pair(&c).1.is_none());
        }
    }
}

#[cfg(windows)]
#[test]
fn services_review_registry_failed_recovery_keeps_journal_and_refuses_mixed_pair() {
    use std::os::windows::fs::OpenOptionsExt;
    let (_dir, c, _) = context();
    let mut document = review_registry_document(&c);
    registry::write_locked(&c, &document).unwrap();
    let before = review_pair(&c);
    document["entries"][2]["mcp"]["url"] = "https://example.com/RECOVERY_BLOCKED_NEW".into();
    registry::write_locked(&c, &document).unwrap();
    crate::storage::write_bytes_atomic(&registry::path(&c), &before.0).unwrap();
    let journal = review_journal(&c, &before);
    let held = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(c.user_data.join("harness-private/plugin-secrets.json"))
        .unwrap();
    assert_eq!(registry::read(&c).unwrap_err(), "plugin_policy_unreadable");
    assert!(
        journal.exists(),
        "failed recovery must retain its undo authority"
    );
    drop(held);
    registry::read(&c).unwrap();
    assert!(review_pair(&c) == before);
    assert!(!journal.exists());
}

#[test]
fn services_review_registry_incomplete_first_creation_restores_absence() {
    let (_dir, c, _) = context();
    registry::write_locked(&c, &review_registry_document(&c)).unwrap();
    let journal = c
        .user_data
        .join("harness-private/plugin-registry-transaction.json");
    let undo =
        json!({"registryPath":registry::path(&c).to_string_lossy(),"public":null,"private":null});
    crate::storage::write_json_atomic(&journal, &json!({"format":"codevalanche.plugin-registry-transaction/1","undo":seal(&c,&undo.to_string()).unwrap()})).unwrap();
    assert_eq!(registry::read(&c).unwrap(), registry::defaults());
    assert!(!registry::path(&c).exists());
    assert!(!c
        .user_data
        .join("harness-private/plugin-secrets.json")
        .exists());
    assert!(!journal.exists());
}

struct ReviewNativeSupabaseFixture {
    native: crate::transport::NativeTransport,
    endpoint: String,
    methods: Mutex<Vec<String>>,
}
impl ReviewNativeSupabaseFixture {
    fn mapped(&self, mut request: crate::HttpRequest) -> crate::HttpRequest {
        assert_eq!(request.purpose, "identity_admin");
        assert_eq!(request.max_bytes, 1048576);
        let method = serde_json::from_slice::<Value>(&request.body)
            .ok()
            .and_then(|value| value["method"].as_str().map(str::to_owned))
            .unwrap_or_else(|| "refresh".into());
        self.methods.lock().unwrap().push(method);
        // Only this synthetic fixture maps the fixed SaaS URL to a test server.
        request.url = self.endpoint.clone();
        request.purpose = "loopback_identity";
        request
    }
}
impl HttpTransport for ReviewNativeSupabaseFixture {
    fn execute(&self, request: crate::HttpRequest) -> Result<HttpResponse, TransportError> {
        self.native.execute(self.mapped(request))
    }
    fn stream_cancellable(
        &self,
        request: crate::HttpRequest,
        cancel: crate::Cancellation,
    ) -> Result<crate::HttpStreamResponse, TransportError> {
        self.native.stream_cancellable(self.mapped(request), cancel)
    }
}

#[test]
fn services_review_supabase_native_abort_releases_binding_and_refresh_ownership_without_replay() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::atomic::{AtomicUsize, Ordering},
        time::{Duration, Instant},
    };
    for refresh in [false, true] {
        let (_dir, mut c, t) = context();
        let s = Services::new();
        s.store_connector(&c, "supabase", supabase_record())
            .unwrap();
        mcp_responses(
            &t,
            json!([{"id":"abcdefghijklmnopqrst","name":"Synthetic"}]),
        );
        s.bind_supabase_project(&c, &c.user_data, "abcdefghijklmnopqrst")
            .unwrap();
        s.set_supabase_changes(&c, &c.user_data, true).unwrap();
        if refresh {
            let mut record = supabase_record();
            record["expiresAt"] = "2020-01-01T00:00:00.000Z".into();
            record["refreshToken"] = "SYNTHETIC_REFRESH".into();
            s.store_connector(&c, "supabase", record).unwrap();
        }
        let tokens_path = c.user_data.join("harness-private/connector-tokens.json");
        let old_tokens = std::fs::read(&tokens_path).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let transport = Arc::new(ReviewNativeSupabaseFixture {
            native: crate::transport::NativeTransport::new().unwrap(),
            endpoint: format!("http://{}/mcp", listener.local_addr().unwrap()),
            methods: Mutex::new(Vec::new()),
        });
        c.transport = transport.clone();
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            for index in 0..if refresh { 1 } else { 3 } {
                let (mut socket, _) = listener.accept().unwrap();
                socket.set_nonblocking(false).unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                let mut byte = [0; 1];
                while !request.ends_with(b"\r\n\r\n") {
                    assert_eq!(socket.read(&mut byte).unwrap(), 1);
                    request.push(byte[0]);
                }
                let headers = String::from_utf8(request).unwrap();
                let length: usize = headers
                    .lines()
                    .find_map(|line| {
                        line.split_once(':')
                            .filter(|(key, _)| key.eq_ignore_ascii_case("content-length"))
                            .map(|(_, value)| value.trim().parse().unwrap())
                    })
                    .unwrap_or(0);
                let mut body = vec![0; length];
                socket.read_exact(&mut body).unwrap();
                if !refresh && index < 2 {
                    let body = if index == 0 {
                        json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}})
                            .to_string()
                    } else {
                        String::new()
                    };
                    write!(
                        socket,
                        "HTTP/1.1 {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        if index == 0 { "200 OK" } else { "202 Accepted" },
                        body.len(),
                        body
                    )
                    .unwrap();
                } else {
                    if !refresh {
                        assert_eq!(
                            serde_json::from_slice::<Value>(&body).unwrap()["method"],
                            "tools/call"
                        );
                    }
                    // The write is dispatched, then its body stalls. Refresh stalls
                    // before headers to cover both cancellation ownership paths.
                    if !refresh {
                        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 40000\r\nConnection: close\r\n\r\n{").unwrap();
                    }
                    socket.flush().unwrap();
                    entered_tx.send(()).unwrap();
                    match socket.read(&mut byte) {
                        Ok(0) => (),
                        Err(error)
                            if [
                                std::io::ErrorKind::ConnectionReset,
                                std::io::ErrorKind::ConnectionAborted,
                            ]
                            .contains(&error.kind()) =>
                        {
                            ()
                        }
                        other => panic!("cancellation did not close Supabase socket: {other:?}"),
                    }
                }
            }
        });
        let c = Arc::new(c);
        let cancel = crate::Cancellation::new();
        let dispatches = Arc::new(AtomicUsize::new(0));
        let worker = {
            let c = c.clone();
            let s = s.clone();
            let signal = cancel.clone();
            let dispatches = dispatches.clone();
            std::thread::spawn(move || {
                let confirm = |_: &Value| Ok(true);
                let mut dispatch = || {
                    dispatches.fetch_add(1, Ordering::AcqRel);
                };
                s.execute_supabase_tool(
                    &c,
                    &c.user_data,
                    "supabase_change",
                    json!({"query":"delete from synthetic"}),
                    SupabaseToolOptions {
                        confirm: Some(&confirm),
                        cancelled: Some(&signal),
                        on_dispatch: Some(&mut dispatch),
                        ..Default::default()
                    },
                )
            })
        };
        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("native Supabase request reached fixture");
        let mutate = if refresh {
            None
        } else {
            let s = s.clone();
            let c = c.clone();
            Some(std::thread::spawn(move || {
                s.set_supabase_changes(&c, &c.user_data, false)
            }))
        };
        let started = Instant::now();
        cancel.cancel();
        assert_eq!(
            worker.join().unwrap().unwrap_err(),
            "supabase_request_failed"
        );
        if let Some(mutate) = mutate {
            mutate.join().unwrap().unwrap();
        }
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "cancel held native service ownership until a timeout"
        );
        assert_eq!(dispatches.load(Ordering::Acquire), usize::from(!refresh));
        assert_eq!(
            *transport.methods.lock().unwrap(),
            if refresh {
                vec!["refresh"]
            } else {
                vec!["initialize", "notifications/initialized", "tools/call"]
            }
        );
        assert_eq!(
            std::fs::read(tokens_path).unwrap(),
            old_tokens,
            "cancelled refresh must not overwrite credentials"
        );
        server.join().unwrap();
    }
}

#[test]
fn services_review_cancellable_native_mcp_preserves_chunked_response_limit_error() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        time::Duration,
    };
    let (_dir, mut c, _) = context();
    c.env.insert("NODE_ENV".into(), "test".into());
    c.transport = Arc::new(crate::transport::NativeTransport::new().unwrap());
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/mcp", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        socket.set_nonblocking(false).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut headers = Vec::new();
        let mut byte = [0; 1];
        while !headers.ends_with(b"\r\n\r\n") {
            assert_eq!(socket.read(&mut byte).unwrap(), 1);
            headers.push(byte[0]);
        }
        socket.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n100001\r\n").unwrap();
        let _ = socket.write_all(&vec![b'x'; 1048577]);
        let _ = socket.write_all(b"\r\n0\r\n\r\n");
    });
    let result = oauth::request_cancellable(
        &c,
        "GET",
        &endpoint,
        BTreeMap::new(),
        Vec::new(),
        15000,
        "identity_admin",
        &crate::Cancellation::new(),
    );
    assert_eq!(result.err().unwrap(), "response_too_large");
    server.join().unwrap();
}
