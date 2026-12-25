//! FN6's ten paths and sixteen methods, bodies, sessions and live authority
//! through the production proxy (split out of fn6_ingress_http.rs by topic).
use super::*;

#[test]
fn flag_off_refuses_all_ten_paths_and_sixteen_methods_without_waking_node() {
    // With the gate off no native owner is reached. Since 4573255777 the
    // proxy refuses the request itself; it once relayed each one to Node.
    let profile = Profile::new();
    let domain = Domain::new(&profile);
    let _mount = mounted(&profile, &domain);
    let proxy = Proxy::local(&profile, false);
    let rows = cases(&domain);
    assert_eq!(rows.len(), 16);
    assert_eq!(
        rows.iter().map(|r| r.route).collect::<BTreeSet<_>>().len(),
        10
    );
    for row in &rows {
        let answer = proxy.call(row.method, &row.path, &row.body);
        assert!(answer.refused_natively(), "{} {}: {}", row.method, row.path, answer.status);
    }
    assert_eq!(proxy.launches.load(Ordering::SeqCst), 0, "a refusal woke Node");
    assert!(proxy.seen.lock().unwrap().is_empty(), "a request reached Node");
    assert!(domain.host.calls.lock().unwrap().is_empty());
    assert!(domain.provider.identities.lock().unwrap().is_empty());
    assert!(proxy.answers().is_empty());
}

#[test]
fn flag_on_mount_answers_all_ten_paths_and_sixteen_methods_without_waking_node() {
    let profile = Profile::new();
    let domain = Domain::new(&profile);
    let _mount = mounted(&profile, &domain);
    let proxy = Proxy::local(&profile, true);
    let rows = cases(&domain);
    let mut expected = BTreeMap::new();
    for row in &rows {
        let answer = proxy.call(row.method, &row.path, &row.body);
        assert_native(&answer);
        if let Some(status) = row.status {
            assert_eq!(
                answer.status,
                status,
                "{} {}: {}",
                row.method,
                row.path,
                String::from_utf8_lossy(&answer.body)
            );
        } else {
            assert!((200..600).contains(&answer.status));
        }
        assert!(answer.json().get("ok").is_some());
        *expected.entry(row.route).or_insert(0) += 1;
    }
    assert_eq!(proxy.answers(), expected);
    assert!(proxy.relays().is_empty());
    proxy.zero_node();
    let calls = domain.host.calls.lock().unwrap();
    assert_eq!(calls.len(), 16);
    for (call, row) in calls.iter().zip(&rows) {
        assert_eq!(call.method, row.method);
        assert_eq!(call.path, row.path.split('?').next().unwrap());
        assert_eq!(call.body, row.body);
        assert_eq!(call.tenant, "local-dev");
        assert_eq!(call.user, "local-user");
        assert!(!call.action.is_empty());
    }
    let identities = domain.provider.identities.lock().unwrap();
    assert_eq!(identities.len(), 16);
    for identity in identities.iter() {
        assert_eq!(identity.tenant_id, "local-dev");
        assert_eq!(identity.user_id, "local-user");
        assert_eq!(identity.provider, "codevalanche-desktop");
        assert_eq!(identity.source, "local-dev");
        assert!(!identity.jti.is_empty());
        assert!(identity.expires_at_ms > identity.issued_at_ms);
    }
}

#[test]
fn static_preview_start_status_logs_proof_and_stop_share_one_runtime_over_http() {
    let profile = Profile::new();
    let domain = Domain::new(&profile);
    let _mount = mounted(&profile, &domain);
    let proxy = Proxy::local(&profile, true);
    let path = domain.path("preview");
    let start = json!({"action":"start","permissionGrant":{"kind":"codevalanche-studio-preview-start-approval:v2","verified":true,"workspaceId":domain.id(),"category":"browser_preview","source":"user_approved_once"}});
    let body = serde_json::to_vec(&start).unwrap();
    let initial = proxy.call("POST", &path, &body);
    assert_native(&initial);
    assert_eq!(initial.status, 200);
    let launch = initial.json()["session"]["launchId"]
        .as_str()
        .unwrap()
        .to_string();
    let mut running = Value::Null;
    wait_until(|| {
        let response = proxy.get(&path);
        assert_native(&response);
        let session = response.json()["session"].clone();
        if session["status"] == "failed" {
            panic!("native static preview failed: {session}")
        }
        if session["status"] == "running" {
            running = session;
            true
        } else {
            false
        }
    });
    assert_eq!(running["launchId"], launch);
    assert_eq!(
        domain
            .services
            .preview
            .session(&domain.context, domain.id())
            .unwrap()["launchId"],
        launch
    );
    assert_eq!(running["runtimeKind"], "static");
    assert_eq!(running["pid"], Value::Null);
    let port = running["port"].as_u64().unwrap() as u16;
    let mut page = TcpStream::connect(("127.0.0.1", port)).unwrap();
    write!(
        page,
        "GET / HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    let page = Answer::read(page);
    assert_eq!(page.status, 200);
    assert!(String::from_utf8_lossy(&page.body).contains("FN6 native HTTP proof"));
    assert!(String::from_utf8_lossy(&page.body).contains("data-codevalanchev2-preview-inspector"));
    let logs = proxy.get(&domain.path("preview/logs?lines=20"));
    assert_native(&logs);
    assert_eq!(logs.json()["launch"]["launchId"], launch);
    assert_eq!(logs.json()["launch"]["workspaceId"], domain.id());
    let proof = proxy.get(&domain.path("visual-proof"));
    assert_native(&proof);
    assert_eq!(proof.json()["web"], true);
    assert_eq!(proof.json()["url"], running["url"]);
    let proof = proxy.call("POST", &domain.path("visual-proof"), br#"{"enabled":true}"#);
    assert_eq!(proof.json()["status"], "ready");
    assert_eq!(proof.json()["launchId"], launch);
    assert_eq!(
        proxy.call("POST", &path, &body).json()["session"]["launchId"],
        launch
    );
    let stopped = proxy.call("POST", &path, br#"{"action":"stop"}"#);
    assert_native(&stopped);
    assert_eq!(stopped.json()["session"]["status"], "stopped");
    assert_ne!(stopped.json()["session"]["launchId"], launch);
    assert_eq!(proxy.get(&path).json()["session"]["status"], "stopped");
    assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
    assert_eq!(
        *domain.hooks.human.lock().unwrap(),
        vec!["preview_start", "preview_start", "preview_stop"]
    );
    assert_eq!(*domain.hooks.disposed.lock().unwrap(), vec![domain.id()]);
    assert_eq!(domain.nodes.0.load(Ordering::SeqCst), 0);
    assert_eq!(domain.processes.0.load(Ordering::SeqCst), 0);
    proxy.zero_node();
    let vercel = proxy.get("/api/codevalanche-desktop/vercel");
    assert_native(&vercel);
    assert_eq!(vercel.status, 200);
    assert_eq!(
        vercel.json(),
        json!({"ok":true,"installed":true,"encryptionAvailable":false,"authenticated":false,"scopes":[],"projects":[],"link":null})
    );
    proxy.zero_node();
}

#[test]
fn json_bytes_chunked_framing_head_and_options_keep_native_contracts() {
    let profile = Profile::new();
    let domain = Domain::new(&profile);
    let _mount = mounted(&profile, &domain);
    let proxy = Proxy::local(&profile, true);
    let path = domain.path("preview?expectedWorkspaceId=unrelated-screen");
    let body = " \r\n{ \"action\" : \"stop\", \"note\" : \"șir 中文\" } \n".as_bytes();
    let answer = proxy.call("POST", &path, body);
    assert_eq!(answer.status, 409);
    assert_native(&answer);
    let chunks: Vec<_> = body.chunks(3).collect();
    let answer = proxy.chunked(&path, &chunks);
    assert_eq!(answer.status, 409);
    assert_native(&answer);
    let calls = domain.host.calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].body, body);
    assert_eq!(calls[1].body, body);
    assert_eq!(
        calls[0]
            .query
            .get("expectedWorkspaceId")
            .map(String::as_str),
        Some("unrelated-screen")
    );
    drop(calls);
    let path = domain.path("preview");
    let head = proxy.call("HEAD", &path, &[]);
    assert_eq!(head.status, 200);
    assert!(head.body.is_empty());
    assert!(!head.refused_natively());
    let options = proxy.call("OPTIONS", &path, &[]);
    assert_eq!(options.status, 204);
    assert!(options.body.is_empty());
    assert_eq!(
        options.headers.get("allow").map(String::as_str),
        Some("GET, HEAD, OPTIONS, POST")
    );
    assert!(!options.refused_natively());
    assert_eq!(
        domain.host.calls.lock().unwrap().last().unwrap().method,
        "HEAD"
    );
    proxy.zero_node();
}

#[test]
fn body_ceiling_is_native_at_the_limit_and_one_byte_over_is_refused_without_node() {
    let profile = Profile::new();
    let domain = Domain::new(&profile);
    let _mount = mounted(&profile, &domain);
    let proxy = Proxy::local(&profile, true);
    let path = domain.path("preview");
    let prefix = b"{\"action\":\"unsupported\",\"padding\":\"";
    let suffix = b"\"}";
    let mut body = prefix.to_vec();
    body.resize(BODY_CEILING - suffix.len(), b'x');
    body.extend_from_slice(suffix);
    assert_eq!(body.len(), BODY_CEILING);
    let answer = proxy.call("POST", &path, &body);
    assert_native(&answer);
    assert_eq!(answer.status, 400);
    {
        let calls = domain.host.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert!(
            calls[0].body == body,
            "native body bytes changed at BODY_CEILING"
        );
    }
    proxy.zero_node();
    body.push(b' ');
    // One byte over: refused here with 413, never read on into Node (it once
    // relayed with every byte). The proxy may close before the client's last
    // bytes are read, which Windows reports to the client as a reset, so the
    // answer is checked whenever it arrives and the counters always.
    let over = |chunked: bool| {
        let mut stream = if chunked {
            proxy.connect("POST", &path, "Transfer-Encoding: chunked\r\nContent-Type: application/json\r\n", true)
        } else {
            let length = format!("Content-Length: {}\r\nContent-Type: application/json\r\n", body.len());
            proxy.connect("POST", &path, &length, true)
        };
        if chunked {
            for chunk in body.chunks(65537) {
                let _ = write!(stream, "{:x}\r\n", chunk.len());
                let _ = stream.write_all(chunk);
                let _ = stream.write_all(b"\r\n");
            }
            let _ = stream.write_all(b"0\r\n\r\n");
        } else {
            let _ = stream.write_all(&body);
        }
        let mut raw = Vec::new();
        let _ = stream.read_to_end(&mut raw);
        if !raw.is_empty() {
            assert!(raw.starts_with(b"HTTP/1.1 413 "), "{}", String::from_utf8_lossy(&raw));
        }
    };
    over(false);
    over(true);
    assert_eq!(
        domain.host.calls.lock().unwrap().len(),
        1,
        "over-limit bodies must never reach the native handler"
    );
    proxy.zero_node();
    assert_eq!(proxy.relays().get("extension_body_large"), Some(&2));
}

#[test]
fn signed_out_expired_and_fenced_sessions_never_resolve_a_native_factory() {
    let profile = Profile::new();
    let domain = Domain::new(&profile);
    let _mount = mounted(&profile, &domain);
    let path = domain.path("preview");
    let empty = Proxy::start(
        &profile,
        true,
        SessionCookieJar::new(SessionAuthority::Accounts),
    );
    assert!(empty.get(&path).refused_natively());
    assert_eq!(empty.relays().get("session_absent"), Some(&1));
    assert!(domain.provider.identities.lock().unwrap().is_empty());
    let expired = SessionCookieJar::new(SessionAuthority::Accounts);
    expired.adopt(
        mint_local_owner_cookie(SECRET, now_ms() - 7_200_000, 3_600_000)
            .unwrap()
            .value,
        None,
    );
    let expired = Proxy::start(&profile, true, expired);
    assert!(expired.get(&path).refused_natively());
    assert_eq!(expired.relays().get("session_invalid"), Some(&1));
    assert!(domain.provider.identities.lock().unwrap().is_empty());
    let fenced = Proxy::local(&profile, true);
    let _fence = fenced.jar.fence_revocation();
    assert!(fenced.get(&path).refused_natively());
    assert_eq!(fenced.relays().get("session_fenced"), Some(&1));
    assert!(domain.provider.identities.lock().unwrap().is_empty());
    assert!(domain.host.calls.lock().unwrap().is_empty());
    let gate = Proxy::local(&profile, true);
    let denied = Answer::read(gate.connect("GET", &path, "Content-Length: 0\r\n", false));
    assert_eq!(denied.status, 403);
    gate.zero_node();
    assert!(domain.provider.identities.lock().unwrap().is_empty());
}

#[test]
fn mismatched_actor_or_profile_relays_before_dispatch_and_private_io() {
    let profile = Profile::new();
    let domain = Domain::new(&profile);
    let _mount = mounted(&profile, &domain);
    let proxy = Proxy::local(&profile, true);
    let before = snapshot(profile._temp.path());
    for mode in [1, 2, 3] {
        domain.provider.mode.store(mode, Ordering::SeqCst);
        let answer = proxy.get(&domain.path("preview"));
        assert!(answer.refused_natively());
        assert!(!String::from_utf8_lossy(&answer.body).contains(PRIVATE));
        assert!(domain.host.calls.lock().unwrap().is_empty());
        assert_eq!(domain.root_checks.load(Ordering::SeqCst), 0);
        assert_eq!(domain.processes.0.load(Ordering::SeqCst), 0);
        assert_eq!(domain.nodes.0.load(Ordering::SeqCst), 0);
    }
    assert_eq!(proxy.relays().get("fn6_context_binding"), Some(&3));
    assert!(
        snapshot(profile._temp.path()) == before,
        "a rejected binding changed private fixture files"
    );
}

#[test]
fn missing_mount_factory_and_old_lease_drop_preserve_relay_before_action() {
    let profile = Profile::new();
    let first = Domain::new(&profile);
    let proxy = Proxy::local(&profile, true);
    let path = "/api/codevalanche-desktop/vercel";
    assert!(proxy.get(path).refused_natively());
    assert_eq!(proxy.relays().get("fn6_context_unavailable"), Some(&1));
    let old = mounted(&profile, &first);
    assert!(!proxy.get(path).refused_natively());
    let second = Domain::new(&profile);
    let new = mounted(&profile, &second);
    drop(old);
    assert!(ingress::is_mounted(&profile.user_data));
    let a = proxy.get(path);
    assert_native(&a);
    assert_eq!(first.host.calls.lock().unwrap().len(), 1);
    assert_eq!(second.host.calls.lock().unwrap().len(), 1);
    second.provider.mode.store(4, Ordering::SeqCst);
    assert!(proxy.get(path).refused_natively());
    assert_eq!(
        proxy.relays().get("fn6_fixture_factory_unavailable"),
        Some(&1)
    );
    assert_eq!(second.host.calls.lock().unwrap().len(), 1);
    drop(new);
    assert!(!ingress::is_mounted(&profile.user_data));
    assert!(proxy.get(path).refused_natively());
    assert_eq!(proxy.relays().get("fn6_context_unavailable"), Some(&2));
}

#[test]
fn live_authority_refusals_and_an_error_after_a_native_write_are_not_replayed() {
    let profile = Profile::new();
    let domain = Domain::new(&profile);
    let _mount = mounted(&profile, &domain);
    let proxy = Proxy::local(&profile, true);
    let path = domain.path("preview");
    domain.host.mode.store(1, Ordering::SeqCst);
    let denied = proxy.get(&path);
    assert_native(&denied);
    assert_eq!(denied.status, 403);
    assert_eq!(denied.json()["code"], "fn6_fixture_denied");
    domain.host.mode.store(2, Ordering::SeqCst);
    let answer = proxy.call("POST", &path, br#"{"action":"stop"}"#);
    assert_native(&answer);
    assert_eq!(answer.status, 409);
    assert_eq!(answer.json()["code"], "fn6_fixture_after_write");
    assert_eq!(
        fs::read(&domain.host.effect_file).unwrap(),
        b"native-effect-once"
    );
    assert_eq!(domain.host.effects.load(Ordering::SeqCst), 1);
    assert_eq!(domain.host.calls.lock().unwrap().len(), 2);
    assert!(proxy.relays().is_empty());
    proxy.zero_node();
}

#[test]
fn session_change_discards_a_read_but_keeps_the_native_write_outcome() {
    for write in [false, true] {
        let profile = Profile::new();
        let domain = Domain::new(&profile);
        let _mount = mounted(&profile, &domain);
        let proxy = Proxy::local(&profile, true);
        let gate = Gate::new();
        *domain.host.gate.lock().unwrap() = Some(gate.clone());
        if write {
            domain.host.mode.store(2, Ordering::SeqCst);
        }
        let path = domain.path("preview");
        let answer = thread::scope(|scope| {
            let _release = Release(gate.clone());
            let pending = scope.spawn(|| {
                if write {
                    proxy.call("POST", &path, br#"{"action":"stop"}"#)
                } else {
                    proxy.get(&path)
                }
            });
            gate.wait_entered();
            let _fence = proxy.jar.fence_revocation();
            gate.release();
            pending.join().unwrap()
        });
        assert_eq!(domain.host.calls.lock().unwrap().len(), 1);
        if write {
            assert_native(&answer);
            assert_eq!(answer.status, 409);
            assert_eq!(domain.host.effects.load(Ordering::SeqCst), 1);
            proxy.zero_node();
        } else {
            assert!(answer.refused_natively());
            // The read is refused under the fence the sign-out took, and
            // nothing reaches Node (it once relayed with `state_changed`).
            assert_eq!(proxy.relays(), BTreeMap::from([("session_fenced", 1)]));
            proxy.zero_node();
        }
    }
}
