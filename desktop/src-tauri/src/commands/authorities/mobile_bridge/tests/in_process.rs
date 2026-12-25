//! The seam to the Rust bridge host (`in_process_host.rs`): with
//! `in_process_host` set, the authority needs no Node at all, and the slot,
//! leases and supervision above it work unchanged.

use super::*;

#[derive(Default)]
struct FakeLog {
    calls: Mutex<Vec<(String, Value)>>,
    killed: AtomicBool,
    shut_down: AtomicU64,
}

/// Answers like host.mjs (the shapes the shell's validator accepts).
struct FakeRustHost {
    log: Arc<FakeLog>,
    ready: bool,
}

impl FakeRustHost {
    fn state(&self) -> Value {
        json!({
            "ok": true,
            "status": if self.ready { "ready" } else { "stopped" },
            "port": 7788,
            "endpoints": [],
            "deviceCount": 0,
            "lastAuditAt": null,
            "transport": "lan",
            "boundHost": "127.0.0.1",
            "pairing": "requires_tls",
        })
    }
}

impl InProcessBridgeHost for FakeRustHost {
    fn call(&mut self, method: &str, params: Value, _timeout: Duration) -> Result<Value, HostProcessError> {
        self.log.calls.lock().unwrap().push((method.to_owned(), params));
        Ok(match method {
            "start" => {
                self.ready = true;
                self.state()
            }
            "getState" | "openRegistry" => self.state(),
            "revokeDevice" => json!({ "ok": true, "deviceCount": 0, "accessAlreadyRevoked": true, "pushTokenRemoved": false }),
            _ => json!({ "ok": false, "error": "mobile_bridge_request_invalid" }),
        })
    }

    fn kill_switch(&self) -> Arc<dyn Fn() + Send + Sync> {
        let log = Arc::clone(&self.log);
        Arc::new(move || log.killed.store(true, Ordering::SeqCst))
    }

    fn shutdown(&mut self) {
        self.ready = false;
        self.log.shut_down.fetch_add(1, Ordering::SeqCst);
    }

    fn has_exited(&self) -> bool {
        false
    }
}

fn rust_hosted_config(profile: &Path, log: &Arc<FakeLog>) -> MobileBridgeConfig {
    let log = Arc::clone(log);
    MobileBridgeConfig {
        in_process_host: Some(Arc::new(move || {
            Ok(Box::new(FakeRustHost { log: Arc::clone(&log), ready: false }) as Box<dyn InProcessBridgeHost>)
        })),
        ..profile_config(profile)
    }
}

#[test]
fn with_the_switch_on_the_bridge_comes_up_without_node_and_goes_down_on_disable() {
    let profile = tempfile::tempdir().expect("profile");
    let log = Arc::new(FakeLog::default());
    let authority = authority_for_test(rust_hosted_config(profile.path(), &log), free_port());
    *authority.core.slot.lock().expect("slot") = Slot::Disabled;
    authority.core.access_enabled.store(false, Ordering::SeqCst);

    assert_eq!(
        authority.invoke("mobileBridge.enable", &Value::Null),
        json!({ "ok": true, "accessEnabled": true })
    );
    let state = wait_for_ready(&authority);
    assert_eq!(state["status"], json!("ready"), "{state}");
    // The same contract the Node host answered: the adapter accepts it.
    assert!(
        crate::commands::mobile_bridge::validate_response("mobileBridge.getState", &state).is_ok(),
        "{state}"
    );
    assert_eq!(authority.host_pid(), None, "no child process exists to report");
    {
        let calls = log.calls.lock().unwrap();
        let (method, params) = &calls[0];
        assert_eq!(method, "start");
        // The start frame carries what host.mjs got over the pipe.
        assert_eq!(params["launchToken"], json!("test"));
        assert!(params["registryPath"].as_str().unwrap().ends_with("devices.json"));
        assert!(params.get("tls").is_none(), "no certificate minter, no TLS");
    }

    assert_eq!(
        authority.invoke("mobileBridge.disable", &Value::Null),
        json!({ "ok": true, "accessEnabled": false })
    );
    assert!(log.killed.load(Ordering::SeqCst), "disable did not stop the in-process transport");
    assert!(log.shut_down.load(Ordering::SeqCst) >= 1);
    authority.shutdown();
}

#[test]
fn with_the_switch_on_registry_work_runs_in_process_while_access_is_off() {
    let profile = tempfile::tempdir().expect("profile");
    let log = Arc::new(FakeLog::default());
    let authority = authority_for_test(rust_hosted_config(profile.path(), &log), free_port());
    *authority.core.slot.lock().expect("slot") = Slot::Disabled;
    authority.core.access_enabled.store(false, Ordering::SeqCst);

    let revoked = authority.invoke(
        "mobileBridge.revokeDevice",
        &json!({ "deviceId": "dev_0123456789abcdef" }),
    );
    assert_eq!(revoked["ok"], json!(true), "{revoked}");
    let methods: Vec<String> = log.calls.lock().unwrap().iter().map(|(method, _)| method.clone()).collect();
    assert_eq!(methods, vec!["openRegistry", "revokeDevice"]);
    assert!(log.shut_down.load(Ordering::SeqCst) >= 1, "the registry-only host outlived its answer");
    authority.shutdown();
}

#[test]
fn without_a_rust_host_factory_the_bridge_refuses_and_starts_nothing() {
    // The Node host is gone: a configuration without the Rust factory has no
    // bridge host at all, and says so instead of looking for node.exe.
    let profile = tempfile::tempdir().expect("profile");
    let config = MobileBridgeConfig {
        in_process_host: None,
        ..profile_config(profile.path())
    };
    assert_eq!(
        bridge_host_factory_for_test(&config).err(),
        Some(("bridge_module_missing", Some("bridge_host_absent".to_owned())))
    );
}

// The shutdown races of `shutdown_races.rs`, on the host the shell actually
// runs since 17 Dec 2026 (the Rust bridge in process). The certificate is
// still minted by the TLS satellite first, so every gap between that mint and
// publication must stay closed: after shutdown no in-process host is built,
// started or published, and the bridge port stays unbound.

/// A Rust-hosted config with the real TLS satellite and counted host builds.
fn rust_hosted_tls_config(profile: &Path, log: &Arc<FakeLog>, builds: &Arc<AtomicU64>) -> MobileBridgeConfig {
    let (log, builds) = (Arc::clone(log), Arc::clone(builds));
    MobileBridgeConfig {
        tls_host: Some(test_tls_host(&test_app_root())),
        in_process_host: Some(Arc::new(move || {
            builds.fetch_add(1, Ordering::SeqCst);
            Ok(Box::new(FakeRustHost { log: Arc::clone(&log), ready: false }) as Box<dyn InProcessBridgeHost>)
        })),
        ..profile_config(profile)
    }
}

fn assert_no_late_in_process_host(authority: &MobileBridgeAuthorityImpl, port: u16, log: &FakeLog, builds: &AtomicU64) {
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(builds.load(Ordering::SeqCst), 0, "an in-process host was built after shutdown");
    assert!(log.calls.lock().unwrap().iter().all(|(method, _)| method != "start"), "a late in-process host was started");
    assert_eq!(authority.host_lease(), None);
    assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err(), "the bridge port was bound after shutdown");
    let state = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_eq!(state["errorDetail"], json!("shell_stopping"));
}

#[test]
fn in_process_shutdown_during_tls_mint_prevents_a_late_host_or_port_bind() {
    let profile = tempfile::tempdir().expect("profile");
    let (log, builds) = (Arc::new(FakeLog::default()), Arc::new(AtomicU64::new(0)));
    let (reached, release) = (Arc::new(TestGate::new()), Arc::new(TestGate::new()));
    let (hook_reached, hook_release) = (Arc::clone(&reached), Arc::clone(&release));
    let (authority, port) = started_authority_for_test(MobileBridgeConfig {
        tls_spawn_hook: Some(Arc::new(move || {
            hook_reached.wait();
            hook_release.wait();
        })),
        ..rust_hosted_tls_config(profile.path(), &log, &builds)
    });
    reached.wait();
    let tls_pid = authority.host_pid().expect("TLS satellite PID");
    authority.shutdown();
    authority.shutdown();
    release.wait();
    let deadline = Instant::now() + Duration::from_secs(2);
    while process_exists_for_test(tls_pid) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(!process_exists_for_test(tls_pid), "TLS satellite survived shutdown");
    assert_no_late_in_process_host(&authority, port, &log, &builds);
}

#[test]
fn in_process_a_late_successful_tls_mint_cannot_start_the_host_after_shutdown() {
    let profile = tempfile::tempdir().expect("profile");
    let (log, builds) = (Arc::new(FakeLog::default()), Arc::new(AtomicU64::new(0)));
    let (reached, release) = (Arc::new(TestGate::new()), Arc::new(TestGate::new()));
    let (hook_reached, hook_release) = (Arc::clone(&reached), Arc::clone(&release));
    let (authority, port) = started_authority_for_test(MobileBridgeConfig {
        tls_result_hook: Some(Arc::new(move || {
            hook_reached.wait();
            hook_release.wait();
        })),
        ..rust_hosted_tls_config(profile.path(), &log, &builds)
    });
    reached.wait();
    assert_eq!(authority.host_pid(), None, "the one-shot satellite did not exit");
    authority.shutdown();
    release.wait();
    assert_no_late_in_process_host(&authority, port, &log, &builds);
}

#[test]
fn in_process_shutdown_linearizes_the_tls_check_to_spawn_gap() {
    let profile = tempfile::tempdir().expect("profile");
    let (log, builds) = (Arc::new(FakeLog::default()), Arc::new(AtomicU64::new(0)));
    let (reached, release) = (Arc::new(TestGate::new()), Arc::new(TestGate::new()));
    let (hook_reached, hook_release) = (Arc::clone(&reached), Arc::clone(&release));
    let (authority, port) = started_authority_for_test(MobileBridgeConfig {
        tls_before_spawn_hook: Some(Arc::new(move || {
            hook_reached.wait();
            hook_release.wait();
        })),
        ..rust_hosted_tls_config(profile.path(), &log, &builds)
    });
    let authority = Arc::new(authority);
    shutdown_during_spawn_hook(&authority, &reached, &release);
    assert_no_late_in_process_host(&authority, port, &log, &builds);
}

#[test]
fn in_process_shutdown_linearizes_the_tls_spawn_to_publication_gap() {
    let profile = tempfile::tempdir().expect("profile");
    let (log, builds) = (Arc::new(FakeLog::default()), Arc::new(AtomicU64::new(0)));
    let (reached, release) = (Arc::new(TestGate::new()), Arc::new(TestGate::new()));
    let captured_pid = Arc::new(std::sync::atomic::AtomicU32::new(0));
    let (hook_reached, hook_release, hook_pid) = (Arc::clone(&reached), Arc::clone(&release), Arc::clone(&captured_pid));
    let (authority, port) = started_authority_for_test(MobileBridgeConfig {
        tls_after_spawn_hook: Some(Arc::new(move |pid| {
            hook_pid.store(pid, Ordering::SeqCst);
            hook_reached.wait();
            hook_release.wait();
        })),
        ..rust_hosted_tls_config(profile.path(), &log, &builds)
    });
    let authority = Arc::new(authority);
    shutdown_during_spawn_hook(&authority, &reached, &release);
    let pid = captured_pid.load(Ordering::SeqCst);
    assert!(pid > 0);
    assert!(!process_exists_for_test(pid), "unpublished TLS child survived shutdown");
    assert_no_late_in_process_host(&authority, port, &log, &builds);
}

/// Another program holds the TLS key while the bridge starts. The attempt fails
/// with a code the supervisor retries, instead of leaving a bridge that has no
/// TLS until the next launch, and the retry serves the identity phones pinned.
#[cfg(windows)]
#[test]
fn in_process_a_tls_key_that_cannot_be_read_is_retried_and_keeps_its_identity() {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_SHARE_DELETE: u32 = 4;
    let profile = tempfile::tempdir().expect("profile");
    let (log, builds) = (Arc::new(FakeLog::default()), Arc::new(AtomicU64::new(0)));
    let authority = authority_for_test(rust_hosted_tls_config(profile.path(), &log, &builds), free_port());
    let attempt = || {
        let lease = authority.core.open_attempt();
        bring_up(&authority.core, &lease).map(|mut published| {
            published.host.shutdown();
            if let Ok(mut active) = authority.core.active_host.lock() {
                active.clear_owned(published.lease);
            }
        })
    };
    let pin = || {
        let calls = log.calls.lock().unwrap();
        let (_, params) = calls.iter().rev().find(|(method, _)| method == "start").expect("a start");
        params["tls"]["spkiSha256"].clone()
    };
    attempt().expect("first start");
    let paired_pin = pin();
    assert!(paired_pin.is_string(), "the first start had no TLS");

    let key = std::fs::read_dir(profile.path().join("bridge-tls"))
        .expect("tls folder")
        .map(|entry| entry.expect("entry").path())
        .find(|path| path.to_string_lossy().ends_with("key.pem"))
        .expect("key");
    let held = std::fs::OpenOptions::new().read(true).share_mode(FILE_SHARE_DELETE).open(&key).expect("hold the key");
    let refused = attempt();
    drop(held);
    let (error, detail) = refused.expect_err("the held key must not be replaced");
    assert_eq!(detail.as_deref(), Some("bridge_tls_material_unreadable"));
    assert!(may_retry(&authority.core, error), "the supervisor would never try again");

    attempt().expect("the key is readable again");
    assert_eq!(pin(), paired_pin, "every paired phone lost its pinned identity");
    authority.shutdown();
}
