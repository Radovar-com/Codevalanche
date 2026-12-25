//! FN-7 account auth through the production proxy and ingress 131: the rows
//! the FN-7 registration mounts answer without Node, the session they issue is
//! the one the jar adopts and 131's verifier admits, and sign-out leaves the
//! revocation record 131 reads. Synthetic profile, no real account or IdP.
use super::host_capability;
use crate::{
    fn7_auth,
    proxy::{
        cookies::{now_ms, SessionAuthority, SessionCookieJar},
        http_ingress::{HttpIngress, NativeRoutesConfig},
        AuthenticatedProxy, ProxyConfig,
    },
    sidecar_supervisor::{
        demand::{DemandConfig, DemandPhase, NodeDemand},
        demand_registry,
    },
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::PathBuf,
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};

const SECRET: &str = "fn7-auth-ingress-isolated-secret-0123456789";
const PORT: &str = "39871";
const FLAG: &str = "CODEVALANCHE_DESKTOP_FN7_NATIVE";

struct Profile {
    _root: tempfile::TempDir,
    kernel_host: PathBuf,
    standalone: PathBuf,
    user_data: PathBuf,
}
impl Profile {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let standalone = root.path().join("app/.next/standalone");
        let user_data = root.path().join("user-data");
        fs::create_dir_all(&standalone).unwrap();
        fs::create_dir_all(user_data.join("auth")).unwrap();
        fs::write(
            user_data.join("auth/codevalanche-session-revocations.json"),
            "{\"version\":2,\"revocations\":{}}",
        )
        .unwrap();
        let kernel_host = root.path().join("kernel-host");
        fs::write(&kernel_host, b"").unwrap();
        Self { _root: root, kernel_host, standalone, user_data }
    }

    /// A packaged desktop launch with accounts in OIDC mode and FN-7 on.
    fn environment(&self) -> BTreeMap<String, String> {
        BTreeMap::from([
            ("CODEVALANCHE_IDENTITY_ADAPTER".into(), "desktop-cookie".into()),
            ("NODE_ENV".into(), "production".into()),
            ("CODEVALANCHE_SESSION_SECRET".into(), SECRET.into()),
            ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".into(), self.kernel_host.to_str().unwrap().into()),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), self.user_data.to_str().unwrap().into()),
            ("CODEVALANCHE_ACCOUNTS_MODE".into(), "oidc".into()),
            ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN".into(), "l".repeat(48)),
            ("CODEVALANCHE_DESKTOP_ADMISSION_SECRET".into(), "s".repeat(48)),
            ("PORT".into(), PORT.into()),
            (FLAG.into(), "1".into()),
        ])
    }
}

/// A Node stand-in that counts what reaches it.
struct Upstream {
    origin: String,
    seen: Arc<Mutex<Vec<String>>>,
}
impl Upstream {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let records = seen.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut head = Vec::new();
                let mut byte = [0; 1];
                while !head.ends_with(b"\r\n\r\n") && stream.read_exact(&mut byte).is_ok() {
                    head.push(byte[0]);
                }
                let head = String::from_utf8_lossy(&head).to_string();
                let length = head
                    .lines()
                    .find_map(|line| {
                        let (key, value) = line.split_once(':')?;
                        key.eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().ok())?
                    })
                    .unwrap_or(0);
                let mut body = vec![0; length];
                let _ = stream.read_exact(&mut body);
                records.lock().unwrap().push(head.lines().next().unwrap_or("").to_owned());
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nnode");
            }
        });
        Self { origin, seen }
    }
}

struct Answer {
    status: u16,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}
impl Answer {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }
    /// Where a request was once relayed to Node it is now refused natively
    /// (877124f7fe, 4573255777): the ingress answers the refusal its reason
    /// names (`native::refusal`), or the proxy answers 404
    /// `native_route_not_found`. Nothing is forwarded.
    fn refused_natively(&self) -> bool {
        let body = String::from_utf8_lossy(&self.body);
        match self.status {
            404 => body == "native_route_not_found",
            405 => self.body.is_empty(),
            503 => body.contains("\"native_route_unavailable\""),
            400 => body.contains("\"request_body_refused\""),
            409 => body.contains("\"session_changed\""),
            413 => body.contains("\"request_body_too_large\""),
            504 => body.contains("\"native_request_timeout\""),
            401 => ["session_", "revocation_", "online_session_"]
                .iter()
                .any(|reason| body.contains(&format!("\"error\":\"{reason}"))),
            _ => false,
        }
    }
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }
}

struct Fixture {
    proxy: AuthenticatedProxy,
    ingress: Arc<HttpIngress>,
    upstream: Upstream,
    jar: Arc<SessionCookieJar>,
}
impl Fixture {
    /// Composes FN-7 auth exactly as `native_composition` does at boot, then
    /// the ingress from the production registrations.
    fn start(profile: &Profile) -> Self {
        let mut environment = profile.environment();
        let jar = Arc::new(SessionCookieJar::new(SessionAuthority::Accounts));
        assert_eq!(fn7_auth::compose_at_boot(&mut environment, &jar), Ok(true));
        let upstream = Upstream::start();
        let ingress = HttpIngress::from_values(Some("1"), &environment)
            .unwrap()
            .with_native_routes(NativeRoutesConfig::from_values(Some("1"), &environment, Some(&profile.standalone)));
        let config = ProxyConfig::new(&upstream.origin, "a".repeat(64)).with_http_ingress(Some(ingress.clone()));
        let proxy = AuthenticatedProxy::start(config, jar.clone()).unwrap();
        Self { proxy, ingress, upstream, jar }
    }

    fn authority(&self) -> &str {
        self.proxy.origin().trim_start_matches("http://")
    }

    fn call(&self, method: &str, path: &str, headers: &str, body: &[u8]) -> Answer {
        let authority = self.authority();
        let mut stream = TcpStream::connect(authority).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        write!(
            stream,
            "{method} {path} HTTP/1.1\r\nHost: {authority}\r\nx-codevalanche-proxy-host-capability: {}\r\nContent-Length: {}\r\n{headers}Connection: close\r\n\r\n",
            host_capability(self.proxy.origin()).unwrap(),
            body.len(),
        )
        .unwrap();
        stream.write_all(body).unwrap();
        let mut bytes = Vec::new();
        stream.read_to_end(&mut bytes).unwrap();
        let split = bytes.windows(4).position(|w| w == b"\r\n\r\n").expect("response head");
        let head = String::from_utf8(bytes[..split].to_vec()).unwrap();
        let mut lines = head.split("\r\n");
        let status = lines.next().unwrap()[9..12].parse().unwrap();
        let headers = lines
            .filter_map(|line| line.split_once(':'))
            .map(|(name, value)| (name.to_lowercase(), value.trim().to_owned()))
            .collect();
        Answer { status, headers, body: bytes[split + 4..].to_vec() }
    }

    fn page(&self) -> String {
        format!("Sec-Fetch-Site: same-origin\r\nOrigin: http://{}\r\n", self.authority())
    }

    fn reached_node(&self) -> usize {
        self.upstream.seen.lock().unwrap().len()
    }

    fn relays(&self) -> BTreeMap<&'static str, u64> {
        self.ingress.native_routes().unwrap().relays.snapshot()
    }
}

/// Node is on demand and asleep: no agent run of it can outlive an identity change.
fn node_asleep() -> Arc<NodeDemand> {
    let demand = NodeDemand::new(
        DemandConfig { enabled: true, idle_timeout: Duration::from_secs(600), wait_timeout: Duration::from_secs(1) },
        false,
        Arc::new(|| Err("asleep in this test".into())),
        Arc::new(|| Ok(())),
    );
    demand_registry::register(&format!("http://127.0.0.1:{PORT}"), &demand);
    assert_eq!(demand.phase(), DemandPhase::Dormant);
    demand
}

/// One process holds one composed authority, as one launch does: the whole
/// route family is exercised in order against it.
#[test]
fn fn7_auth_routes_answer_through_the_production_proxy_without_node() {
    let profile = Profile::new();
    let _demand = node_asleep();
    let fixture = Fixture::start(&profile);
    let authority = fn7_auth::installed().expect("composed at boot");

    // The pre-session sign-in steps, from the proxy page.
    let page = fixture.page();
    let dev = fixture.call("GET", "/api/codevalanche/auth/dev-signin", &page, b"");
    assert_eq!((dev.status, dev.body.len()), (404, 0), "packaged: the development sign-in does not exist");
    let capabilities = fixture.call("GET", "/api/codevalanche/auth/web/capabilities", &page, b"");
    assert_eq!(capabilities.status, 503);
    assert_eq!(capabilities.json(), json!({"enabledBrokers": [], "signup": false, "localFallback": false}));
    // The proxy's own policy for auth paths, as on every Node answer.
    assert_eq!(capabilities.header("cache-control"), Some("no-store"));
    for private in ["/api/codevalanche/auth/oidc/admit", "/api/codevalanche/auth/oidc/session", "/api/codevalanche/auth/desktop/oidc"] {
        // The page never holds the per-launch admission secret; Node refuses it the same.
        let refused = fixture.call("POST", private, &format!("{page}Content-Type: application/json\r\n"), b"{\"mode\":\"offline\"}");
        assert_eq!((refused.status, refused.json()["reason"].as_str()), (403, Some("admission_rejected")), "{private}");
    }
    assert_eq!(fixture.reached_node(), 0);
    // A write from anywhere but the proxy page is refused by the request gate
    // before any route runs, and nothing reaches Node (it once relayed there).
    let foreign = fixture.call("POST", "/api/codevalanche/auth/oidc/admit", "Sec-Fetch-Site: cross-site\r\n", b"{}");
    assert_eq!(foreign.status, 403, "{}", String::from_utf8_lossy(&foreign.body));
    assert!(String::from_utf8_lossy(&foreign.body).contains("sec-fetch-site rejected by desktop request gate"));
    assert_eq!(fixture.reached_node(), 0);

    // Boot restore: the offline admission and its grant, in process; the
    // cookie the proxy adopts is the one 131 then admits.
    let sealed_at = fn7_auth::store::iso_ms(now_ms() as i64 - 60_000).unwrap();
    // The account tenant derived from the subject (`deriveCodevalancheAccountTenantId`).
    let digest = <sha2::Sha256 as sha2::Digest>::digest(b"user-1");
    let tenant = format!("acct-{}", digest[..8].iter().map(|b| format!("{b:02x}")).collect::<String>());
    let tenant = tenant.as_str();
    let roles = vec!["owner".to_owned()];
    let seal = authority.store.offline_seal("user-1", "user-1", tenant, "https://accounts.example.test", &roles, Some("Ada"), None, None, &sealed_at);
    let snapshot = json!({"sub": "user-1", "userId": "user-1", "tenantId": tenant, "issuer": "https://accounts.example.test", "roles": roles, "displayName": "Ada", "email": null, "avatarUrl": null, "offlineSeal": seal, "offlineSealedAt": sealed_at, "lastOnlineAuthAt": sealed_at});
    let (status, admitted) = fn7_auth::admission::admit_offline(&authority, &json!({"mode": "offline", "snapshot": snapshot.clone()}), now_ms() as i64);
    assert_eq!(status, 200, "{admitted}");
    let issued = fn7_auth::admission::redeem_grant(&authority, admitted["grantCode"].as_str().unwrap(), now_ms() as i64).ok().unwrap();
    assert!(fixture.jar.adopt_set_cookie(&issued.set_cookie, now_ms()));

    // The session projection, answered from the very cookie 131 admitted.
    let session = fixture.call("GET", "/api/codevalanche/auth/session", "x-request-id: fn7-auth-1\r\n", b"");
    assert!(!session.refused_natively(), "relayed: {:?}", fixture.relays());
    assert_eq!(session.status, 200, "{:?}", String::from_utf8_lossy(&session.body));
    assert_eq!(session.json()["session"]["userId"], "user-1");
    assert_eq!(session.json()["session"]["identitySource"], "codevalanche-account-offline");
    assert_eq!(session.json()["session"]["requestId"], "fn7-auth-1");
    assert_eq!(session.header("x-request-id"), Some("fn7-auth-1"));
    assert_eq!(fixture.reached_node(), 0);

    // Sign-out from another site is refused before any effect, as Node's
    // guard does. Behind the proxy both see Host and Origin rewritten to the
    // sidecar's (the proxy's capability header is the cross-origin fence), so
    // only Sec-Fetch-Site reaches the guard from the page.
    let cross = fixture.call("POST", "/api/codevalanche/auth/logout", "Sec-Fetch-Site: cross-site\r\n", b"");
    assert_eq!(cross.status, 403, "{:?}", String::from_utf8_lossy(&cross.body));
    // The request gate refuses it first now; the route's own CSRF guard is
    // the second fence (it answered here when the gate relayed to Node).
    assert_eq!(cross.json()["reasons"], json!(["sec-fetch-site rejected by desktop request gate"]));
    // Refused at the gate, before any fence: the value is still admitted
    // (behind Node's guard it once stayed fenced). A fresh session follows.
    let kept = fixture.call("GET", "/api/codevalanche/auth/session", "", b"");
    assert_eq!(kept.status, 200, "{:?}", String::from_utf8_lossy(&kept.body));
    assert_eq!(kept.json()["session"]["userId"], "user-1");
    let (_, again) = fn7_auth::admission::admit_offline(&authority, &json!({"mode": "offline", "snapshot": snapshot}), now_ms() as i64);
    let issued = fn7_auth::admission::redeem_grant(&authority, again["grantCode"].as_str().unwrap(), now_ms() as i64).ok().unwrap();
    assert!(fixture.jar.adopt_set_cookie(&issued.set_cookie, now_ms()));
    let token = fixture.jar.current(now_ms()).unwrap();

    // Sign-out: answered here, the jar emptied by the deletion the proxy
    // adopts (and never forwards), the record written where 131 reads it.
    let out = fixture.call("POST", "/api/codevalanche/auth/logout", &page, b"");
    assert_eq!((out.status, out.json()), (200, json!({"ok": true, "revoked": true})));
    assert!(out.header("set-cookie").is_none(), "the session cookie never reaches the page");
    assert_eq!(fixture.jar.current(now_ms()), None);
    let mirror: Value = serde_json::from_slice(&fs::read(profile.user_data.join("auth/codevalanche-session-revocations.json")).unwrap()).unwrap();
    assert_eq!(mirror["revocations"].as_object().unwrap().len(), 1);
    assert_eq!(fixture.reached_node(), 0);

    // The revoked value, put back, is not admitted again: the read is refused.
    fixture.jar.adopt(token, None);
    let replay = fixture.call("GET", "/api/codevalanche/auth/session", "", b"");
    assert!(replay.refused_natively());
    assert_eq!(fixture.reached_node(), 0);
}
