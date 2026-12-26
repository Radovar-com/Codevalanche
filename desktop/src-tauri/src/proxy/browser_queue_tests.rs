//! A public browser mutation queued behind the proxy permit, through the
//! real private handler (moved from tests/adapters/fn5-browser-ingress).
use super::super::*;
use crate::sidecar_supervisor::{
    demand::{DemandConfig, DemandPhase},
    SidecarSupervisor, SupervisorPolicy,
};
use std::{future::Future, path::Path, task::Poll};
use tokio::{io::AsyncWriteExt, sync::oneshot};

fn assert_queued_browser_mutation(root: &Path, with_demand: bool, logout: bool) {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let environment = HashMap::from([
            ("CODEVALANCHE_IDENTITY_ADAPTER".into(), "desktop-cookie".into()),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), root.display().to_string()),
            ("CODEVALANCHE_WORKSPACE_ROOT".into(), root.join("workspaces").display().to_string()),
        ]);
        let history_path = root.join("browser-history.json");
        let original_history = b"[]\n";
        std::fs::write(&history_path, original_history).unwrap();
        // Every access renews the credential, but a live same-principal renewal
        // retains mutation identity. The positive case exercises that boundary.
        let secret = "synthetic-browser-queue-session-secret";
        let jar = Arc::new(
            SessionCookieJar::new(cookies::SessionAuthority::LocalOwner {
                secret: secret.into(),
                ttl_ms: 120_000,
                refresh_before_ms: 120_000,
            })
            .with_verified_mutation_renewals(secret.into()),
        );
        let admitted = jar.current_bound(cookies::now_ms()).unwrap().1.mutation_id();
        let starts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed_starts = starts.clone();
        let supervisor = SidecarSupervisor::dormant(
            Arc::new(move |_| {
                observed_starts.fetch_add(1, Ordering::SeqCst);
                Err("unexpected Node wake".into())
            }),
            SupervisorPolicy::default(),
            DemandConfig {
                enabled: true,
                idle_timeout: Duration::from_secs(60),
                wait_timeout: Duration::from_secs(1),
            },
        );
        let demand = supervisor.node_demand().unwrap();
        let upstream = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        upstream.set_nonblocking(true).unwrap();
        let sidecar_addr = upstream.local_addr().unwrap();
        let origin = "http://127.0.0.1:34567";
        let capability = "b".repeat(64);
        let context = Arc::new(ProxyContext {
            sidecar_addr,
            sidecar_authority: sidecar_addr.to_string(),
            sidecar_origin: format!("http://{sidecar_addr}"),
            proxy_origin: origin.into(),
            launch_token: "synthetic-queue-launch-token".into(),
            host_capability: capability.clone(),
            client_capability: ClientCapability::new("c".repeat(64), "d".repeat(64)),
            jar: jar.clone(),
            max_request_bytes: 262_144,
            concurrency: Arc::new(Semaphore::new(1)),
            lifecycle_concurrency: Arc::new(Semaphore::new(LIFECYCLE_CONCURRENCY)),
            browser_handoff_concurrency: Arc::new(Semaphore::new(BROWSER_HANDOFF_CONCURRENCY)),
            browser_handoff_control_concurrency: Arc::new(Semaphore::new(BROWSER_HANDOFF_CONTROL_CONCURRENCY)),
            connections: Arc::new(Semaphore::new(4)),
            client_header_read_timeout: DEFAULT_CLIENT_HEADER_READ_TIMEOUT,
            sidecar_status: None,
            restart_grace: SIDECAR_RESTART_GRACE,
            node_demand: with_demand.then(|| demand.clone()),
            static_studio: None,
            http_ingress: None,
            browser: Some(browser::BrowserIngress::new(
                codevalanche_browser_runtime::BrowserAuthority::from_values(&environment).unwrap(),
                &environment,
            )),
            state_notifications: None,
        });
        let occupied = context.concurrency.clone().acquire_owned().await.unwrap();
        let (queued_tx, queued_rx) = oneshot::channel();
        let (resume_tx, resume_rx) = oneshot::channel();
        let synchronization = Arc::new(Mutex::new(Some((queued_tx, resume_rx))));
        let (mut client, server) = tokio::io::duplex(4096);
        let service_context = context.clone();
        let service = service_fn(move |request| {
            let context = service_context.clone();
            let (queued_tx, resume_rx) = synchronization.lock().unwrap().take().unwrap();
            async move {
                let mut request = Box::pin(handle(request, context));
                // This is the actual handler future and actual one-permit
                // semaphore. Pending is observed before the jar can change;
                // no scheduler sleep or guessed network timing establishes it.
                std::future::poll_fn(|cx| match request.as_mut().poll(cx) {
                    Poll::Pending => Poll::Ready(()),
                    Poll::Ready(_) => panic!("request bypassed the occupied proxy permit"),
                })
                .await;
                queued_tx.send(()).unwrap();
                resume_rx.await.unwrap();
                request.await
            }
        });
        let server = tokio::spawn(async move {
            hyper::server::conn::http1::Builder::new()
                .serve_connection(TokioIo::new(server), service)
                .await
                .unwrap();
        });
        let body = r#"{"workspaceId":"queued-A","url":"https://queued-a.example/","title":"body admitted before logout"}"#;
        let request = format!("POST /api/codevalanche-desktop/browser/history HTTP/1.1\r\nHost: 127.0.0.1:34567\r\nConnection: close\r\nContent-Length: {}\r\nx-codevalanche-proxy-host-capability: {capability}\r\n\r\n{body}", body.len());
        client.write_all(request.as_bytes()).await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), queued_rx).await.unwrap().unwrap();
        assert_eq!(jar.current_bound(cookies::now_ms()).unwrap().1.mutation_id(), admitted);
        if logout {
            jar.clear();
            assert_ne!(jar.current_bound(cookies::now_ms()).unwrap().1.mutation_id(), admitted);
        }
        resume_tx.send(()).unwrap();
        drop(occupied);
        let mut response = String::new();
        tokio::time::timeout(
            Duration::from_secs(3),
            tokio::io::AsyncReadExt::read_to_string(&mut client, &mut response),
        ).await.unwrap().unwrap();
        tokio::time::timeout(Duration::from_secs(3), server).await.unwrap().unwrap();
        if logout {
            assert!(response.starts_with("HTTP/1.1 401"), "{response}");
            assert!(response.contains("browser_session_changed"), "{response}");
            assert_eq!(std::fs::read(&history_path).unwrap(), original_history.to_vec());
        } else {
            assert!(response.starts_with("HTTP/1.1 200"), "{response}");
            assert!(response.contains("\"persisted\":true"), "{response}");
            assert!(std::fs::read_to_string(&history_path).unwrap().contains("queued-A"));
        }
        assert_eq!(starts.load(Ordering::SeqCst), 0);
        assert_eq!(demand.phase(), DemandPhase::Dormant);
        assert_eq!(demand.active_count(), 0);
        assert!(matches!(upstream.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock));
    });
}

#[test]
fn public_browser_mutation_keeps_its_epoch_while_waiting_for_the_proxy_permit() {
    for with_demand in [false, true] {
        for logout in [true, false] {
            let directory = tempfile::tempdir().unwrap();
            assert_queued_browser_mutation(directory.path(), with_demand, logout);
        }
    }
}
