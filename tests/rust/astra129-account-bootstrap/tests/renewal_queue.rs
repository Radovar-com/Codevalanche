use astra129_account_bootstrap::{
    account_auth::{self, AccountAuthAuthorityImpl, AccountAuthConfig, AuthorityBinding},
    account_auth_backend::{
        CredentialVault, LoopbackCallbackFactory, OidcBrokerClient, PendingSignOut,
        ProductionAccountAuthBackend, SidecarOidcBrokerClient, StoredCredential,
    },
    proxy::{
        cookies::{self, SessionAuthority, SessionCookieJar},
        AuthenticatedProxy, ProxyConfig,
    },
    sidecar_supervisor::{
        demand::DemandConfig, SidecarSupervisor, SupervisedChild, SupervisorPolicy,
    },
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

const SECRET: &str = "account-renewal-test-session-secret-that-stays-native";

struct Vault;
impl CredentialVault for Vault {
    fn list(&self) -> Result<Value, String> {
        Ok(json!({"ok":true,"accounts":[]}))
    }
    fn save(&self, _: &Value) -> Result<(), String> {
        Ok(())
    }
    fn load(&self) -> Result<StoredCredential, String> {
        Ok(StoredCredential {
            account_ref: "stored-a".into(),
            refresh_token: "refresh-a".into(),
            id_token: Some("id-a".into()),
            identity_snapshot: json!({"sub":"account-a"}),
            last_online_auth_at: None,
        })
    }
    fn clear(&self) -> Result<(), String> {
        Ok(())
    }
    fn select(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn load_sign_out_pending(&self) -> Result<Option<PendingSignOut>, String> {
        Ok(None)
    }
    fn save_sign_out_pending(&self, _: &PendingSignOut) -> Result<(), String> {
        Ok(())
    }
    fn clear_sign_out_pending(&self) -> Result<(), String> {
        Ok(())
    }
}
struct Child;
impl SupervisedChild for Child {
    fn pid(&self) -> u32 {
        99
    }
    fn exit_code(&self) -> Option<u32> {
        None
    }
}

fn wait_until(mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while !ready() {
        assert!(Instant::now() < deadline, "condition timed out");
        thread::sleep(Duration::from_millis(2));
    }
}

fn read_request(stream: &mut TcpStream) -> (String, Value) {
    let mut head = Vec::new();
    let mut byte = [0; 1];
    while !head.ends_with(b"\r\n\r\n") {
        stream.read_exact(&mut byte).unwrap();
        head.push(byte[0]);
    }
    let head = String::from_utf8(head).unwrap();
    let size = head
        .lines()
        .find_map(|line| {
            line.split_once(':')
                .filter(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                .and_then(|(_, v)| v.trim().parse::<usize>().ok())
        })
        .unwrap_or(0);
    let mut body = vec![0; size];
    stream.read_exact(&mut body).unwrap();
    (head, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

fn signed_account_cookie() -> String {
    let expiry = time::OffsetDateTime::from_unix_timestamp_nanos(
        i128::from(cookies::now_ms() + 60_000) * 1_000_000,
    )
    .unwrap()
    .format(&time::format_description::well_known::Rfc3339)
    .unwrap();
    let payload=URL_SAFE_NO_PAD.encode(json!({"claims":{"tenantId":"tenant-a","userId":"account-a","provider":"https://issuer.test","source":"codevalanche-account","expiresAt":expiry,"groups":[]},"jti":uuid::Uuid::new_v4().to_string(),"issuedAtMs":cookies::now_ms()}).to_string());
    let mut mac = Hmac::<Sha256>::new_from_slice(SECRET.as_bytes()).unwrap();
    mac.update(payload.as_bytes());
    format!(
        "{payload}.{}",
        URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
    )
}

fn queued_post_after_broker_admission(interactive: bool) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let sidecar_origin = format!("http://{}", listener.local_addr().unwrap());
    let sessions = Arc::new(AtomicUsize::new(0));
    let mutations = Arc::new(AtomicUsize::new(0));
    let stop = Arc::new(AtomicBool::new(false));
    let (sc, mc, end) = (sessions.clone(), mutations.clone(), stop.clone());
    let server = thread::spawn(move || {
        while !end.load(Ordering::SeqCst) {
            let Ok((mut stream, _)) = listener.accept() else {
                thread::sleep(Duration::from_millis(2));
                continue;
            };
            // Windows hands an accepted socket the listener's non-blocking mode.
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let (head, request) = read_request(&mut stream);
            let path = head.split_whitespace().nth(1).unwrap();
            let mut extra = String::new();
            let body=match path{
            "/api/codevalanche/auth/desktop/oidc" if request["action"]=="config"=>json!({"ok":true,"status":"configured","issuerUrl":"https://issuer.test","clientId":"desktop","capabilities":{"signup":false,"enabledBrokers":[]}}),
            "/api/codevalanche/auth/desktop/oidc" if request["action"]=="refresh"=>json!({"ok":true,"idToken":"renewed-id-a","refreshToken":"renewed-refresh-a","expiresInSeconds":3600}),
            "/api/codevalanche/auth/oidc/admit"=>json!({"ok":true,"grantCode":"trusted-grant-a","user":{"userId":"account-a","tenantId":"tenant-a","displayName":"Stored A","roles":[],"issuer":"https://issuer.test"}}),
            "/api/codevalanche/auth/oidc/session"=>{sc.fetch_add(1,Ordering::SeqCst);let token=signed_account_cookie();extra=format!("Set-Cookie: codevalanche_session={token}; Max-Age=60; HttpOnly; Path=/\r\n");json!({"ok":true})},
            "/mutation"=>{assert_eq!(request,json!({}));mc.fetch_add(1,Ordering::SeqCst);json!({"ok":true})},
            _=>panic!("unexpected broker route {path}"),
        }.to_string();
            write!(stream,"HTTP/1.1 200 OK\r\n{extra}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
        }
    });
    let jar = Arc::new(
        SessionCookieJar::new(SessionAuthority::Accounts)
            .with_verified_mutation_renewals(SECRET.to_owned()),
    );
    let (configuration, broker) = SidecarOidcBrokerClient::connect(
        sidecar_origin.clone(),
        "a".repeat(64),
        "b".repeat(64),
        jar.clone(),
    )
    .unwrap();
    let backend = Arc::new(ProductionAccountAuthBackend::new(
        configuration,
        broker.clone(),
        Arc::new(Vault),
        Arc::new(LoopbackCallbackFactory),
        Arc::new(|_| Ok(())),
    ));
    let account = Arc::new(AccountAuthAuthorityImpl::new(AccountAuthConfig {
        executable_path: None,
        binding: AuthorityBinding::default(),
        backend: Some(backend),
        state_sink: account_auth::null_state_sink(),
    }));
    account.restore_at_boot();
    wait_until(|| {
        account.invoke("accountAuth.onState", &Value::Null)["state"]["phase"] == "success"
    });
    let original_cookie = jar.current(cookies::now_ms()).unwrap();
    let supervisor = SidecarSupervisor::dormant(
        Arc::new(|_| Ok(Box::new(Child))),
        SupervisorPolicy::default(),
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::ZERO,
            wait_timeout: Duration::from_secs(3),
        },
    );
    let demand = supervisor.node_demand().unwrap();
    demand.require_readiness();
    astra129_demand::sidecar_supervisor::demand_registry::register(&sidecar_origin, &demand);
    let restored = account.clone();
    astra129_demand::observe_lifecycle(
        &supervisor,
        Arc::new(move |healthy| {
            if healthy {
                if interactive {
                    let broker = broker.clone();
                    thread::spawn(move || {
                        let admitted = broker
                            .admit_interactive("interactive-id-a", "interactive-nonce")
                            .unwrap();
                        broker.establish_session(&admitted.grant_code).unwrap();
                    });
                } else {
                    restored.restore_after_backend_restart();
                }
            }
        }),
    );
    let (ready_account, ready_sessions) = (account.clone(), sessions.clone());
    demand.set_readiness_probe(Arc::new(move || {
        Ok(ready_sessions.load(Ordering::SeqCst) >= 2
            && ready_account.invoke("accountAuth.onState", &Value::Null)["state"]["phase"]
                == "success")
    }));
    let proxy = AuthenticatedProxy::start(
        ProxyConfig::new(sidecar_origin, "a".repeat(64)).with_node_demand(Some(demand)),
        jar.clone(),
    )
    .unwrap();
    let origin = proxy.origin();
    let host = astra129_demand::host_capability(origin).unwrap();
    let mut stream = TcpStream::connect(origin.trim_start_matches("http://")).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(4)))
        .unwrap();
    write!(stream,"POST /mutation HTTP/1.1\r\nHost: {}\r\nx-codevalanche-proxy-host-capability: {host}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}",origin.trim_start_matches("http://")).unwrap();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).unwrap();
    assert_ne!(
        original_cookie,
        jar.current(cookies::now_ms()).unwrap(),
        "restore did not actually adopt a new broker cookie"
    );
    if interactive {
        assert!(
            answer.contains("503 Service Unavailable")
                && answer.contains("node_demand_session_changed"),
            "interactive same-account rebind revived old intent: {answer}"
        );
        assert_eq!(mutations.load(Ordering::SeqCst), 0);
    } else {
        assert!(answer.contains("200 OK"),"same-account queued write was rejected after real refresh/admit/session restore: {answer}");
        assert_eq!(mutations.load(Ordering::SeqCst), 1);
    }
    stop.store(true, Ordering::SeqCst);
    server.join().unwrap();
}

#[test]
fn queued_post_survives_the_real_same_account_broker_restore_on_node_wake() {
    queued_post_after_broker_admission(false);
}

#[test]
fn interactive_same_account_broker_admission_cannot_rebind_a_queued_post() {
    queued_post_after_broker_admission(true);
}
