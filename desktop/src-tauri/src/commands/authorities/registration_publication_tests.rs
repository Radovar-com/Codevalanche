//! Startup connections publication: `register_all` runs on the main/UI
//! thread, so the publication must never run on the caller.
use super::tests::headless_config;
use super::*;
use serde_json::json;
use tempfile::tempdir;

/// `register_all` runs on the main/UI thread. A sidecar that accepts the
/// publication and never answers must not hold registration for the
/// private read timeout (10 s per round trip, five round trips).
#[test]
fn registration_returns_without_waiting_for_the_connections_publication() {
    use std::io::Read;
    let directory = tempdir().expect("tempdir");
    let mut config = headless_config(directory.path().join("profile"));
    // The HTTP publication exists only for a payload that ships Node
    // (`connections_runtime::serves_in_process`); without Node the shell's own
    // authority answers in process and there is no sidecar to wait on. Name a
    // Node so this keeps guarding the one path that can block. Nothing here
    // starts it: the bridge spawns only on an explicit enable.
    config.node_executable = Some(std::path::PathBuf::from("node-payload-fixture"));
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("silent sidecar");
    config.sidecar_origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let (seen, requests) = std::sync::mpsc::channel::<String>();
    let _silent_sidecar = std::thread::spawn(move || {
        let mut held = Vec::new();
        for socket in listener.incoming() {
            let Ok(mut socket) = socket else { break };
            let mut request = Vec::new();
            let mut byte = [0];
            while !request.ends_with(b"\r\n\r\n") && request.len() <= 8192 && socket.read_exact(&mut byte).is_ok() {
                request.push(byte[0]);
            }
            let request = String::from_utf8_lossy(&request).to_ascii_lowercase();
            let line = request.lines().next().unwrap_or_default().to_owned();
            if line.starts_with("post /api/codevalanche/auth/desktop/oidc http/1.1") {
                // Registration's own OIDC discovery is synchronous by
                // design (as in the fixture above): answered at once.
                use std::io::Write;
                let length = request.lines().find_map(|l| l.strip_prefix("content-length: "))
                    .and_then(|l| l.trim().parse::<usize>().ok()).unwrap_or(0).min(8192);
                let _ = socket.read_exact(&mut vec![0; length]);
                let body = r#"{"ok":false,"error":"route_not_found"}"#;
                let _ = write!(socket, "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}", body.len(), body);
                continue;
            }
            if seen.send(line).is_err() { break; }
            // Never answered: the caller can only leave on its timeout.
            held.push(socket);
        }
    });

    let started = std::time::Instant::now();
    let registered = register_all(&HostAuthorities::default(), config);
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(5),
        "registration waited {elapsed:?} on the connections publication"
    );

    // The publication still starts — on its own thread, not the caller's.
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        match requests.recv_timeout(remaining) {
            Ok(line) if line.starts_with("post /api/codevalanche-desktop/secrets/connections/reload http/1.1") => break,
            Ok(_) => continue,
            Err(_) => panic!("the startup connections publication never reached the sidecar"),
        }
    }
    registered.shutdown();
}

/// The extracted startup publication: same authority, same publication
/// frames, on a named thread distinct from the caller, joinable here so
/// the outcome is deterministic.
#[test]
fn the_startup_publication_runs_on_its_own_named_thread() {
    let directory = tempdir().expect("tempdir");
    let profile = directory.path().join("profile");
    std::fs::create_dir_all(&profile).unwrap();
    let operations = Arc::new(Mutex::new(Vec::<(String, Option<String>)>::new()));
    let recorded = operations.clone();
    let (release, gate) = std::sync::mpsc::channel::<()>();
    let gate = Mutex::new(gate);
    let incarnation = "9b69b583-69c2-4589-aad7-204dfc30c3dc";
    let transport: connections_publication::ConnectionsTransport = Arc::new(move |frame: &Value| {
        let operation = frame["operation"].as_str().unwrap_or_default().to_owned();
        if operation == "challenge" {
            // Blocks until the test releases it, AFTER the spawn returned.
            gate.lock().unwrap().recv().expect("released");
        }
        recorded.lock().unwrap().push((operation.clone(), std::thread::current().name().map(str::to_owned)));
        let mut answer = json!({"ok":true,"incarnationId":incarnation});
        match operation.as_str() {
            "challenge" => {}
            "inventory" => {
                for key in ["storeEpoch", "storeRevision", "metadataRevision"] { answer[key] = frame[key].clone(); }
                answer["state"] = json!("current");
            }
            "status" => {
                answer = json!({"ok":true,"incarnationId":incarnation,"connectionId":frame["connectionId"],"storeEpoch":null,"storeRevision":null,"mutationId":null,"activationId":null,"state":"cold"});
            }
            "snapshot" => {
                answer["storeEpoch"] = frame["storeEpoch"].clone();
                answer["storeRevision"] = frame["storeRevision"].clone();
                answer["state"] = json!("ready");
            }
            _ => return None,
        }
        Some(answer)
    });
    let security = Arc::new(
        security_state::SecurityStateAuthorityImpl::new(security_state::SecurityStateConfig {
            user_data_path: profile.clone(),
            safe_reset: Arc::new(safe_reset::SafeResetAuthorityImpl::new(
                safe_reset::SafeResetConfig::unavailable(safe_reset::SafeResetRoots {
                    state_root: profile.clone(),
                    workspace_storage_root: profile.join("workspaces"),
                    allowed_external_roots: vec![profile.clone()],
                    legacy_settings: None,
                }),
            )),
            sidecar_state: security_state::unknown_sidecar_state(),
            reload_secrets: security_state::restart_required_reloader(),
        })
        .with_connections_transport(transport),
    );

    let started = std::time::Instant::now();
    let handle = spawn_connections_republish(security).expect("spawned");
    assert!(started.elapsed() < Duration::from_secs(1), "the spawn waited on the blocked transport");
    assert!(operations.lock().unwrap().is_empty(), "nothing ran on the caller");
    release.send(()).unwrap();
    assert!(handle.join().expect("joined"), "the empty profile publishes its snapshot");

    let operations = operations.lock().unwrap();
    assert_eq!(
        operations.iter().map(|(operation, _)| operation.as_str()).collect::<Vec<_>>(),
        ["challenge", "inventory", "status", "snapshot", "inventory"],
    );
    assert!(operations.iter().all(|(_, thread)| thread.as_deref() == Some("codevalanche-connections-republish")));
    // An empty profile: no store is created and no key is minted.
    assert!(!security_state_store_exists(&profile));
    assert!(!profile.join("Local State").exists(), "startup minted DPAPI custody for an empty profile");
}

fn security_state_store_exists(profile: &std::path::Path) -> bool {
    secrets_store::store_path(profile).exists()
}
