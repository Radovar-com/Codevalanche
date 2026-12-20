//! Mobile bridge tests: shutdown against in-flight calls, TLS mints, spawns and publication.

use super::*;

#[test]
fn shutdown_interrupts_an_in_flight_host_call_without_waiting_for_its_deadline() {
    let directory = tempfile::tempdir().expect("tempdir");
    let marker = directory.path().join("request-entered");
    #[cfg(windows)]
    let (command, args) = {
        let command = PathBuf::from(std::env::var_os("ComSpec").expect("ComSpec"));
        let args = vec![
            "/D".to_owned(),
            "/Q".to_owned(),
            "/C".to_owned(),
            format!(
                "set /p first= & >{} echo entered & set /p second=",
                marker.display()
            ),
        ];
        (command, args)
    };
    #[cfg(unix)]
    let (command, args) = {
        let command = PathBuf::from("/bin/sh");
        let args = vec![
            "-c".to_owned(),
            format!(
                "IFS= read -r first; printf entered > '{}'; IFS= read -r second",
                marker.display()
            ),
        ];
        (command, args)
    };
    let host = HostProcess::spawn(&command, &args).expect("blocking host");
    let authority = Arc::new(headless_authority());
    *authority.core.bound_host.lock().expect("bound host") = "0.0.0.0";
    let lease = authority
        .core
        .active_host
        .lock()
        .expect("active host")
        .publish(HostKillHandle::Process(host.kill_handle()))
        .expect("publish blocking host");
    *authority.core.slot.lock().expect("slot") = Slot::Ready(PublishedHost {
        host: BridgeHost::Process(host),
        lease,
    });

    let caller = Arc::clone(&authority);
    let (answer_sender, answer_receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = answer_sender.send(caller.invoke("mobileBridge.getState", &Value::Null));
    });
    let marker_deadline = Instant::now() + Duration::from_secs(2);
    while !marker.is_file() && Instant::now() < marker_deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        marker.is_file(),
        "the host never entered the in-flight call"
    );

    let started = Instant::now();
    authority.shutdown();
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "shutdown waited for the 15-second host deadline"
    );
    let answer = answer_receiver
        .recv_timeout(Duration::from_secs(2))
        .expect("in-flight caller did not settle after shutdown");
    assert_eq!(answer["status"], json!("error"));
    assert_eq!(answer["errorDetail"], json!("shell_stopping"));
    assert_eq!(answer["boundHost"], json!("127.0.0.1"));
}

#[test]
fn shutdown_between_call_result_and_slot_publication_wins_permanently() {
    let directory = tempfile::tempdir().expect("tempdir");
    let host = ready_bridge_host(directory.path());
    let authority = Arc::new(headless_authority());
    let lease = authority
        .core
        .active_host
        .lock()
        .expect("active host")
        .publish(HostKillHandle::InProcess(host.kill_switch()))
        .expect("publish ready host");
    *authority.core.slot.lock().expect("slot") = Slot::Ready(PublishedHost {
        host: BridgeHost::InProcess(host),
        lease,
    });

    let reached = Arc::new(TestGate::new());
    let release = Arc::new(TestGate::new());
    let hook_reached = Arc::clone(&reached);
    let hook_release = Arc::clone(&release);
    authority.set_after_call_hook(Arc::new(move || {
        hook_reached.wait();
        hook_release.wait();
    }));

    let caller = Arc::clone(&authority);
    let (answer_sender, answer_receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = answer_sender.send(caller.invoke("mobileBridge.getState", &Value::Null));
    });
    reached.wait();
    authority.shutdown();
    release.wait();

    let answer = answer_receiver
        .recv_timeout(Duration::from_secs(2))
        .expect("caller settles");
    assert_eq!(answer["status"], json!("error"));
    assert_eq!(answer["errorDetail"], json!("shell_stopping"));
    authority.shutdown();
    let terminal = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_eq!(terminal["errorDetail"], json!("shell_stopping"));
}

#[test]
fn a_call_cancelled_by_disable_cannot_stop_the_next_enable() {
    let profile = tempfile::tempdir().expect("profile");
    // A host whose getState never answers until it is killed. Once the old
    // getState entered, disable must kill it; its failed caller then races
    // to return custody after disable has already published Disabled.
    let fakes = BlockingFakeHosts::blocking_on("getState");
    let entered = Arc::clone(&fakes.entered);
    let mut config = profile_config(profile.path());
    config.in_process_host = Some(fakes.factory());
    let authority = Arc::new(authority_for_test(config, free_port()));
    *authority.core.slot.lock().expect("slot") = Slot::Disabled;
    authority.core.access_enabled.store(false, Ordering::SeqCst);
    assert_eq!(authority.enable()["ok"], json!(true));
    let ready_by = Instant::now() + Duration::from_secs(5);
    loop {
        if authority.invoke("mobileBridge.openPairing", &Value::Null)["ok"] == json!(true) {
            break;
        }
        assert!(Instant::now() < ready_by, "initial host did not become ready");
        std::thread::sleep(Duration::from_millis(5));
    }
    let caller = Arc::clone(&authority);
    let call = std::thread::spawn(move || caller.invoke("mobileBridge.getState", &Value::Null));
    let entered_by = Instant::now() + Duration::from_secs(5);
    while !entered.load(Ordering::SeqCst) {
        assert!(Instant::now() < entered_by, "host call did not enter");
        std::thread::sleep(Duration::from_millis(5));
    }
    let disabled = authority.disable();
    let old_answer = call.join().expect("cancelled caller settles");
    assert_eq!(disabled["ok"], json!(true), "{disabled}");
    let remained_disabled = matches!(&*authority.core.slot.lock().expect("slot"), Slot::Disabled);
    let enabled = authority.enable();
    let restarted_by = Instant::now() + Duration::from_secs(2);
    let recovered = loop {
        if authority.invoke("mobileBridge.openPairing", &Value::Null)["ok"] == json!(true) {
            break true;
        }
        if Instant::now() >= restarted_by {
            break false;
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    authority.shutdown();
    assert!(remained_disabled, "stale caller overwrote Disabled: {old_answer}");
    assert_eq!(enabled["ok"], json!(true), "{enabled}");
    assert!(recovered, "a successful enable did not restart the cancelled host");
}

#[test]
fn an_old_failed_caller_cannot_clear_a_retry_host_before_shutdown_reaps_it() {
    let directory = tempfile::tempdir().expect("tempdir");
    // The retry host blocks in its start protocol wait until it is killed.
    let fakes = BlockingFakeHosts::blocking_on("start");

    let port = free_port();
    let authority = Arc::new(authority_for_test(
        MobileBridgeConfig {
            in_process_host: Some(fakes.factory()),
            ..profile_config(&directory.path().join("profile"))
        },
        port,
    ));

    // The old host exits on the first request line, so its call fails.
    let (command, args) = line_reading_process();
    let old_host = HostProcess::spawn(&command, &args).expect("old failing host");
    let old_pid = old_host.pid().expect("old host PID");
    let old_lease = authority
        .core
        .active_host
        .lock()
        .expect("active host")
        .publish(HostKillHandle::Process(old_host.kill_handle()))
        .expect("publish old host");
    *authority.core.slot.lock().expect("slot") = Slot::Ready(PublishedHost {
        host: BridgeHost::Process(old_host),
        lease: old_lease,
    });

    let stopped_reached = Arc::new(TestGate::new());
    let cleanup_release = Arc::new(TestGate::new());
    let hook_reached = Arc::clone(&stopped_reached);
    let hook_release = Arc::clone(&cleanup_release);
    authority.set_after_stop_publication_hook(Arc::new(move || {
        hook_reached.wait();
        hook_release.wait();
    }));

    let caller = Arc::clone(&authority);
    let (answer_sender, answer_receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = answer_sender.send(caller.invoke("mobileBridge.getState", &Value::Null));
    });
    stopped_reached.wait();

    // THE RETRY COMES FROM THE SUPERVISOR, NOT FROM BEING ASKED. The
    // failed call published a `blocked` transport under a decision that
    // still stands, and the consent-gated supervisor is what brings it
    // back — a `getState` here would only report it.
    let blocked = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_eq!(blocked["status"], json!("blocked"), "{blocked}");
    spawn_supervisor(&authority.core);
    let entered_deadline = Instant::now() + Duration::from_secs(10);
    while !fakes.entered.load(Ordering::SeqCst) && Instant::now() < entered_deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        fakes.entered.load(Ordering::SeqCst),
        "retry host never entered its start protocol wait"
    );
    assert_eq!(fakes.builds.load(Ordering::SeqCst), 1);

    cleanup_release.wait();
    let old_answer = answer_receiver
        .recv_timeout(Duration::from_secs(2))
        .expect("old caller cleanup");
    assert_eq!(old_answer["status"], json!("error"));
    assert!(
        !fakes.killed.load(Ordering::SeqCst),
        "the stale caller tore down the retry host's custody"
    );

    authority.shutdown();
    let exit_deadline = Instant::now() + Duration::from_secs(2);
    while process_exists_for_test(old_pid) && Instant::now() < exit_deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        !process_exists_for_test(old_pid),
        "old failed host survived"
    );
    assert!(
        fakes.killed.load(Ordering::SeqCst),
        "retry host survived shutdown"
    );
    assert_eq!(authority.host_lease(), None);
    assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
    assert_eq!(
        authority.invoke("mobileBridge.getState", &Value::Null)["errorDetail"],
        json!("shell_stopping")
    );
}

#[test]
fn stale_tls_lease_cannot_clear_the_next_host_and_replacement_publication_is_rejected() {
    let active_host = Mutex::new(ActiveHostRegistry::default());
    let spawn_gate = Mutex::new(());
    let cancel = StartLease {
        stopping: Arc::new(AtomicBool::new(false)),
        generation: Arc::new(AtomicU64::new(1)),
        mine: 1,
    };
    let custody = SpawnCustody {
        gate: &spawn_gate,
        active_host: &active_host,
        cancel: &cancel,
    };
    let (executable, args) = line_reading_process();
    let environment = child_environment();

    let mut tls = spawn_and_publish(
        &executable,
        &args,
        &environment,
        &custody,
        SpawnHooks {
            before: None,
            after: None,
        },
    )
    .expect("TLS spawn")
    .expect("TLS publication");
    let stale_tls_lease = tls.lease;
    tls.host.shutdown();
    assert!(custody.clear_owned(stale_tls_lease));

    let mut next = spawn_and_publish(
        &executable,
        &args,
        &environment,
        &custody,
        SpawnHooks {
            before: None,
            after: None,
        },
    )
    .expect("next host spawn")
    .expect("next host publication");
    let next_pid = next.host.pid().expect("next host PID");
    assert_ne!(next.lease, stale_tls_lease);
    assert!(!custody.clear_owned(stale_tls_lease));
    assert_eq!(
        active_host.lock().expect("active host").current_pid(),
        Some(next_pid)
    );

    let replacement_spawned = Arc::new(AtomicBool::new(false));
    let hook_spawned = Arc::clone(&replacement_spawned);
    let replacement_hook: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        hook_spawned.store(true, Ordering::SeqCst);
    });
    let replacement = spawn_and_publish(
        &executable,
        &args,
        &environment,
        &custody,
        SpawnHooks {
            before: Some(&replacement_hook),
            after: None,
        },
    );
    assert!(matches!(replacement, Err(HostProcessError::SpawnFailed)));
    assert!(
        !replacement_spawned.load(Ordering::SeqCst),
        "replacement reached the spawn boundary"
    );
    assert_eq!(
        active_host.lock().expect("active host").current_pid(),
        Some(next_pid)
    );

    next.host.shutdown();
    assert!(custody.clear_owned(next.lease));
    assert_eq!(active_host.lock().expect("active host").current_pid(), None);
}

#[test]
fn a_shell_that_is_going_down_never_brings_the_bridge_back() {
    let authority = headless_authority();
    authority.shutdown();
    assert!(
        !may_retry(&authority.core, "unknown"),
        "a restart was allowed while the shell was stopping"
    );
    // And the slot says so rather than continuing to report a live bridge.
    let state = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_eq!(state["status"], json!("error"));
    assert_eq!(state["errorDetail"], json!("shell_stopping"));
}

#[test]
fn the_certificate_minter_is_looked_for_where_the_payload_stages_it() {
    let directory = tempfile::tempdir().expect("tempdir");
    let runtime = directory.path().join("resources").join("runtime");
    let staged = runtime.join("bridge-tls");
    std::fs::create_dir_all(&staged).expect("staged dir");
    assert_eq!(resolve_tls_host(Some(&runtime), None), None);
    let executable = staged.join(tls_host_executable_name());
    std::fs::write(&executable, b"host").expect("host");
    assert_eq!(resolve_tls_host(Some(&runtime), None), Some(executable));
}

#[test]
fn satellite_pem_paths_must_be_regular_files_contained_below_the_requested_root() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path().join("bridge-tls");
    std::fs::create_dir_all(&root).expect("root");
    let cert = root.join("certificate.pem");
    let key = root.join("private-key.pem");
    std::fs::write(&cert, b"certificate").expect("cert");
    std::fs::write(&key, b"key").expect("key");
    assert!(validate_tls_material_paths(&root, &cert, &key).is_some());

    let outside = directory.path().join("outside-private-key.pem");
    std::fs::write(&outside, b"outside").expect("outside");
    assert!(validate_tls_material_paths(&root, &cert, &outside).is_none());

    let escaped = root
        .join("nested")
        .join("..")
        .join("..")
        .join("outside-private-key.pem");
    assert!(validate_tls_material_paths(&root, &cert, &escaped).is_none());

    #[cfg(windows)]
    {
        use std::os::windows::fs::symlink_file;
        let link = root.join("linked-private-key.pem");
        symlink_file(&outside, &link).expect("symlink");
        assert!(validate_tls_material_paths(&root, &cert, &link).is_none());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let link = root.join("linked-private-key.pem");
        symlink(&outside, &link).expect("symlink");
        assert!(validate_tls_material_paths(&root, &cert, &link).is_none());
    }
}
