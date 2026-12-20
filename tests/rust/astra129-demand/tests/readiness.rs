use astra129_demand::sidecar_supervisor::demand::{DemandConfig, NodeDemand};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};
fn controller() -> Arc<NodeDemand> {
    NodeDemand::new(
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::ZERO,
            wait_timeout: Duration::from_millis(300),
        },
        true,
        Arc::new(|| Ok(())),
        Arc::new(|| Ok(())),
    )
}
#[test]
fn requests_wait_for_generation_and_session_proof_before_returning_ready() {
    let d = controller();
    d.require_readiness();
    let ready = Arc::new(AtomicBool::new(false));
    let rc = ready.clone();
    d.set_readiness_probe(Arc::new(move || Ok(rc.load(Ordering::SeqCst))));
    let dc = d.clone();
    let finished = Arc::new(AtomicBool::new(false));
    let fc = finished.clone();
    let waiter = thread::spawn(move || {
        dc.wait_ready().unwrap();
        fc.store(true, Ordering::SeqCst);
    });
    thread::sleep(Duration::from_millis(30));
    assert!(!finished.load(Ordering::SeqCst));
    ready.store(true, Ordering::SeqCst);
    waiter.join().unwrap();
}
#[test]
fn each_request_rechecks_the_current_process_generation() {
    let d = controller();
    d.require_readiness();
    let calls = Arc::new(AtomicUsize::new(0));
    let cc = calls.clone();
    d.set_readiness_probe(Arc::new(move || {
        cc.fetch_add(1, Ordering::SeqCst);
        Ok(true)
    }));
    d.wait_ready().unwrap();
    d.wait_ready().unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    d.readiness_epoch().fetch_add(1, Ordering::SeqCst);
    d.wait_ready().unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 3);
}
#[test]
fn unconfigured_or_unproven_generation_never_releases_the_barrier() {
    let d = controller();
    d.require_readiness();
    assert!(d.wait_ready().is_err());
}

#[test]
fn a_ready_process_never_caches_an_account_that_became_unready() {
    let d = controller();
    d.require_readiness();
    let account = Arc::new(AtomicBool::new(true));
    let ac = account.clone();
    d.set_readiness_probe(Arc::new(move || Ok(ac.load(Ordering::SeqCst))));
    d.wait_ready().unwrap();
    account.store(false, Ordering::SeqCst);
    assert!(
        d.wait_ready().is_err(),
        "stale account readiness escaped the queue"
    );
}

#[test]
fn an_old_native_cookie_cannot_cross_a_preparation_wait() {
    let d = controller();
    let origin = "http://127.0.0.1:41291";
    astra129_demand::sidecar_supervisor::demand_registry::register_session(
        origin,
        &d,
        Arc::new(|| Some("new-cookie".into())),
    );
    assert!(
        !astra129_demand::sidecar_supervisor::demand_registry::session_matches(
            origin,
            "old-cookie"
        )
    );
    assert!(
        astra129_demand::sidecar_supervisor::demand_registry::session_matches(origin, "new-cookie")
    );
}

#[test]
fn only_trusted_private_preparation_paths_bypass_the_readiness_wait() {
    let d = controller();
    d.require_readiness();
    d.set_readiness_probe(Arc::new(|| Ok(false)));
    let origin = "http://127.0.0.1:41292";
    astra129_demand::sidecar_supervisor::demand_registry::register(origin, &d);
    assert!(
        astra129_demand::sidecar_supervisor::demand_registry::acquire_for_request(
            origin,
            "/api/codevalanche-desktop/backend-lifecycle/bootstrap",
            true
        )
        .is_ok()
    );
    assert!(
        astra129_demand::sidecar_supervisor::demand_registry::acquire_for_request(
            origin,
            "/api/codevalanche-desktop/backend-lifecycle/bootstrap",
            false
        )
        .is_err()
    );
    assert!(
        astra129_demand::sidecar_supervisor::demand_registry::acquire_for_request(
            origin,
            "/api/mutation",
            true
        )
        .is_err()
    );
}

#[test]
fn native_ready_proof_cannot_outlive_its_account_or_cookie_context() {
    use astra129_demand::{
        proxy::cookies::{SessionAuthority, SessionCookieJar},
        BackendBootstrapConfig, NativeAccountObservation, NativeMobileObservation,
        NativeUpdateObservation, RegisteredAuthorities,
    };
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::Mutex,
    };
    for change_account in [true, false] {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", server.local_addr().unwrap());
        let jar = Arc::new(SessionCookieJar::new(SessionAuthority::Accounts));
        jar.adopt_set_cookie(
            "codevalanche_session=same-cookie; Path=/; HttpOnly",
            astra129_demand::proxy::cookies::now_ms(),
        );
        let account = Arc::new(NativeAccountObservation(Mutex::new(serde_json::json!({
            "ok":true,"state":{"phase":"success","user":{"id":"account-a"}}
        }))));
        let account_server = account.clone();
        let jar_server = jar.clone();
        let response = thread::spawn(move || {
            let (mut socket, _) = server.accept().unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                socket.read_exact(&mut byte).unwrap();
                request.push(byte[0]);
            }
            if change_account {
                account_server.0.lock().unwrap()["state"]["phase"] = serde_json::json!("restoring");
            } else {
                jar_server.clear();
                jar_server.adopt_set_cookie(
                    "codevalanche_session=same-cookie; Path=/; HttpOnly",
                    astra129_demand::proxy::cookies::now_ms(),
                );
            }
            let body = r#"{"schema":"codevalanche.node-lifecycle-ready@1","backendReady":true,"sessionReady":true}"#;
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        });
        let d = controller();
        d.require_readiness();
        let native = RegisteredAuthorities {
            pty: Arc::new(astra129_demand::pty::PtyAuthorityImpl::new(astra129_demand::pty::PtyConfig {
                transcript_root:None, packaged_native_dir:None, frame_sink:Arc::new(|_| {}),
                redactor_factory:astra121_pty_tests::pty_redaction::production_redactor_factory(),
                workspace_roots:Arc::new(astra121_pty_tests::workspace_roots::WorkspaceRootRegistry::for_storage_root(std::env::temp_dir())),
            })),
            account_auth:account, mobile_bridge:Arc::new(NativeMobileObservation),
            update:Arc::new(NativeUpdateObservation(serde_json::Value::Null)),
            backend_bootstrap:Some(Arc::new(BackendBootstrapConfig {
                proxy_origin:origin.clone(), sidecar_origin:origin,
                launch_token:"a".repeat(64), admission_secret:"b".repeat(64),
            })),
        };
        native.configure_node_demand(Some(d.clone()), jar);
        assert!(
            d.wait_ready().is_err(),
            "old proof escaped after account_changed={change_account}"
        );
        response.join().unwrap();
    }
}

#[test]
fn the_beats_own_prompt_queue_wake_never_wakes_node_or_extends_its_idle_window() {
    use astra129_demand::sidecar_supervisor::{
        demand::{DemandPhase, IdleObservation},
        demand_registry::{acquire_for_request, register},
    };
    const TICK: &str = "/api/codevalanche-desktop/prompt-queue/tick";
    let wakes = Arc::new(AtomicUsize::new(0));
    let d = NodeDemand::new(
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::from_millis(200),
            wait_timeout: Duration::from_millis(300),
        },
        true,
        {
            let wakes = wakes.clone();
            Arc::new(move || {
                wakes.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
        },
        Arc::new(|| Ok(())),
    );
    d.set_observer(Arc::new(|| IdleObservation::Idle));
    let origin = "http://127.0.0.1:41293";
    register(origin, &d);
    thread::sleep(Duration::from_millis(250));
    drop(acquire_for_request(origin, TICK, true).unwrap());
    assert_eq!(d.try_sleep(std::time::Instant::now()), Ok(true), "the beat's wake kept Node awake");
    assert!(acquire_for_request(origin, TICK, true).is_err());
    assert_eq!((d.phase(), wakes.load(Ordering::SeqCst)), (DemandPhase::Dormant, 0));
    // The same path without the private factors is ordinary demand.
    drop(acquire_for_request(origin, TICK, false).unwrap());
    assert_eq!(wakes.load(Ordering::SeqCst), 1);
    assert_eq!(d.try_sleep(std::time::Instant::now()), Ok(false));
    d.stop();
}

#[test]
fn the_shells_readiness_probe_never_extends_the_idle_window_of_a_running_node() {
    use astra129_demand::sidecar_supervisor::{
        demand::{DemandPhase, IdleObservation},
        demand_registry::{acquire_for_request, register},
    };
    const READY: &str = "/api/codevalanche-desktop/node-lifecycle/ready";
    let wakes = Arc::new(AtomicUsize::new(0));
    let d = NodeDemand::new(
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::from_millis(200),
            wait_timeout: Duration::from_millis(300),
        },
        true,
        {
            let wakes = wakes.clone();
            Arc::new(move || {
                wakes.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
        },
        Arc::new(|| Ok(())),
    );
    d.set_observer(Arc::new(|| IdleObservation::Idle));
    let origin = "http://127.0.0.1:41294";
    register(origin, &d);
    thread::sleep(Duration::from_millis(250));
    drop(acquire_for_request(origin, READY, true).unwrap());
    assert_eq!(d.try_sleep(std::time::Instant::now()), Ok(true), "the probe kept Node awake");
    // On a dormant Node the probe is ordinary admission and still wakes it.
    drop(acquire_for_request(origin, READY, true).unwrap());
    assert_eq!((d.phase(), wakes.load(Ordering::SeqCst)), (DemandPhase::Running, 1));
    d.stop();
}
