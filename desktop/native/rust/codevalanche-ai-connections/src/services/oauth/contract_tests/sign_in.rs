//! A whole sign-in against a scripted service: discovery, registration, the
//! page the browser opens, the answer it brings back, the exchange, the store.
use super::*;
use std::sync::mpsc::{channel, Receiver, Sender};

const RESOURCE: &str = "https://mcp.fixture.invalid/mcp";
const ISSUER: &str = "https://auth.fixture.invalid";

/// Answers by address and keeps every request it was sent.
struct Service {
    changed: Value,
    sent: Mutex<Vec<(String, String)>>,
    exchanges: Mutex<u32>,
    credential: Mutex<Option<String>>,
    /// Tells when a revocation arrives, then holds it until it is let go.
    held_revoke: Mutex<Option<(Sender<()>, Receiver<()>)>>,
}

impl HttpTransport for Service {
    fn execute(&self, req: HttpRequest) -> Result<HttpResponse, TransportError> {
        self.sent.lock().unwrap().push((req.url.clone(), String::from_utf8(req.body).unwrap()));
        let (status, mut body) = match req.url.as_str() {
            "https://mcp.fixture.invalid/.well-known/oauth-protected-resource/mcp" =>
                (200, json!({"resource":RESOURCE,"authorization_servers":[ISSUER]})),
            "https://auth.fixture.invalid/.well-known/oauth-authorization-server" => (200, json!({
                "issuer":ISSUER, "authorization_endpoint":format!("{ISSUER}/authorize"),
                "token_endpoint":format!("{ISSUER}/token"), "registration_endpoint":format!("{ISSUER}/register"),
                "revocation_endpoint":format!("{ISSUER}/revoke"), "code_challenge_methods_supported":["S256"],
                "token_endpoint_auth_methods_supported":["none"],
            })),
            "https://auth.fixture.invalid/register" => (201, json!({
                "client_id":"fixture-client", "client_secret":null, "token_endpoint_auth_method":null,
            })),
            "https://auth.fixture.invalid/token" => {
                *self.credential.lock().unwrap() = req.headers.get("authorization").cloned();
                let mut n = self.exchanges.lock().unwrap();
                *n += 1;
                (200, json!({"access_token":format!("access-{n}"),"refresh_token":format!("refresh-{n}"),"token_type":"Bearer"}))
            }
            "https://auth.fixture.invalid/revoke" => {
                if let Some((arrived, let_go)) = self.held_revoke.lock().unwrap().take() {
                    arrived.send(()).unwrap();
                    let_go.recv_timeout(Duration::from_secs(20)).unwrap();
                }
                (200, Value::Null)
            }
            _ => (404, Value::Null),
        };
        for (key, value) in self.changed.as_object().unwrap() {
            if body.get(key).is_some() {
                body[key] = value.clone();
            }
        }
        Ok(HttpResponse { status, headers: BTreeMap::new(), body: serde_json::to_vec(&body).unwrap() })
    }
}

struct Bench {
    _root: tempfile::TempDir,
    c: Context,
    service: Arc<Service>,
    services: Services,
}

fn bench(changed: Value) -> Bench {
    let root = tempfile::tempdir().unwrap();
    let service = Arc::new(Service { changed, sent: Mutex::default(), exchanges: Mutex::default(), credential: Mutex::default(), held_revoke: Mutex::default() });
    let c = Context::new(root.path().into(), BTreeMap::new(), 1_700_000_000_000,
        service.clone(), Arc::new(Script(Mutex::default()))).unwrap();
    let services = Services::new().with_definitions(vec![ConnectorDefinition {
        id: "demo".into(), name: "Demo".into(), resource_url: RESOURCE.into(),
        icon_id: "demo".into(), source_label: "fixture".into(),
    }]);
    Bench { _root: root, c, service, services }
}

impl Bench {
    fn begin(&self) -> Result<(String, BTreeMap<String, String>), String> {
        let started = self.services.begin(&self.c, "demo", &Cancellation::new(), &json!({}))?;
        let page = url::Url::parse(text(&started["authorizationUrl"])).unwrap();
        assert_eq!(page.origin().ascii_serialization(), ISSUER);
        Ok((text(&started["pendingId"]).into(), page.query_pairs().into_owned().collect()))
    }
    fn call(&self, action: &str, pending: &str) -> Value {
        let request = crate::Request {
            method: "POST".into(), path: String::new(), query: BTreeMap::new(), headers: BTreeMap::new(),
            body: json!({"action":action,"pendingId":pending}),
        };
        serde_json::from_slice(&self.services.connectors(&self.c, &request, None).body).unwrap()
    }
    fn listed(&self) -> bool {
        let entry = entry_id(&self.services.definitions(&self.c)[0]);
        registry::read(&self.c).unwrap()["entries"].as_array().unwrap().iter().any(|e| e["id"] == entry.as_str())
    }
    fn sent_to(&self, path: &str) -> Vec<BTreeMap<String, String>> {
        self.service.sent.lock().unwrap().iter()
            .filter(|(url, _)| *url == format!("{ISSUER}{path}"))
            .map(|(_, body)| url::form_urlencoded::parse(body.as_bytes()).into_owned().collect())
            .collect()
    }
}

/// What the browser does with the address the service sends it to.
fn browser(page: &BTreeMap<String, String>, query: &str) -> std::io::Result<String> {
    let address = page["redirect_uri"].strip_prefix("http://").unwrap().strip_suffix("/callback").unwrap();
    let mut stream = TcpStream::connect(address)?;
    write!(stream, "GET /callback?{query} HTTP/1.1\r\nHost: {address}\r\n\r\n")?;
    let mut answer = String::new();
    stream.read_to_string(&mut answer)?;
    Ok(answer)
}

/// Whether the listener stops answering, however busy the machine is.
fn closes(page: &BTreeMap<String, String>, query: &str) -> bool {
    let limit = Instant::now() + Duration::from_secs(10);
    while Instant::now() < limit {
        if browser(page, query).is_err() {
            return true;
        }
        std::thread::yield_now();
    }
    false
}

#[test]
fn a_sign_in_registers_proves_its_key_stores_the_tokens_and_ends_its_listener() {
    let b = bench(json!({}));
    let (pending, page) = b.begin().unwrap();
    assert!(page["redirect_uri"].starts_with("http://127.0.0.1:"));
    assert_eq!((page["client_id"].as_str(), page["resource"].as_str()), ("fixture-client", RESOURCE));
    assert_eq!(page["code_challenge_method"], "S256");

    let refused = browser(&page, "code=stolen&state=another").unwrap();
    assert!(refused.starts_with("HTTP/1.1 400"), "{refused}");
    assert!(b.sent_to("/token").is_empty(), "a foreign state never reaches the service");
    assert_eq!(b.services.statuses(&b.c)["pendingConnectorIds"], json!(["demo"]), "and does not end the wait");

    let done = browser(&page, &format!("code=good&state={}", page["state"])).unwrap();
    assert!(done.starts_with("HTTP/1.1 200"), "{done}");
    assert_eq!(b.call("wait", &pending)["state"], "connected");
    let exchange = &b.sent_to("/token")[0];
    assert_eq!(exchange["code"], "good");
    assert_eq!(URL_SAFE_NO_PAD.encode(Sha256::digest(exchange["code_verifier"].as_bytes())), page["code_challenge"]);
    assert_eq!(b.services.access_token(&b.c, "demo").unwrap(), "access-1");
    assert!(b.listed());
    let stored = std::fs::read_to_string(store_path(&b.c)).unwrap();
    assert!(!stored.contains("access-1") && !stored.contains("refresh-1"));
    let log = std::fs::read_to_string(b.c.user_data.join("logs/connectors.log")).unwrap();
    for private in ["access-1", "refresh-1", "good", page["state"].as_str(), "fixture-client", "https://"] {
        assert!(!log.contains(private), "{private}");
    }
    assert!(closes(&page, "code=again"), "the listener outlived its one answer");
}

#[test]
fn a_service_that_issues_a_secret_gets_it_only_in_the_exchange_header() {
    let b = bench(json!({
        "token_endpoint_auth_methods_supported":["client_secret_basic"],
        "client_secret":"s/e cret", "token_endpoint_auth_method":"client_secret_basic",
    }));
    let (pending, page) = b.begin().unwrap();
    browser(&page, &format!("code=good&state={}", page["state"])).unwrap();
    assert_eq!(b.call("wait", &pending)["state"], "connected");
    let expected = format!("Basic {}", STANDARD.encode("fixture-client:s%2Fe+cret"));
    assert_eq!(b.service.credential.lock().unwrap().as_deref(), Some(expected.as_str()));
    let exchange = &b.sent_to("/token")[0];
    assert!(!exchange.contains_key("client_secret") && !exchange.contains_key("client_id"));
    let stored = std::fs::read_to_string(store_path(&b.c)).unwrap();
    assert!(!stored.contains("s/e cret"), "the secret is kept encrypted");
}

#[test]
fn a_refusal_or_an_answer_from_another_service_stores_nothing() {
    for (answer, error) in [
        ("error=access_denied", "denied"),
        ("error=server_error", "provider_error"),
        ("code=good&iss=https%3A%2F%2Felsewhere.invalid", "issuer_mismatch"),
    ] {
        let b = bench(json!({}));
        let (pending, page) = b.begin().unwrap();
        let shown = browser(&page, &format!("{answer}&state={}", page["state"])).unwrap();
        assert!(shown.starts_with("HTTP/1.1 400"), "{shown}");
        let state = b.call("wait", &pending);
        assert_eq!((text(&state["state"]), text(&state["error"])), ("failed", error));
        assert!(b.sent_to("/token").is_empty());
        assert!(read_store(&b.c).unwrap().is_empty());
        assert!(!b.listed());
    }
}

#[test]
fn a_service_that_cannot_keep_the_contract_is_refused_before_registration() {
    for (changed, error) in [
        (json!({"registration_endpoint":null}), "not_supported"),
        (json!({"code_challenge_methods_supported":["plain"]}), "not_supported"),
        (json!({"resource":"https://another.invalid/mcp"}), "discovery_failed"),
        (json!({"token_endpoint":"http://auth.fixture.invalid/token"}), "insecure_endpoint"),
    ] {
        let b = bench(changed);
        assert_eq!(b.begin().unwrap_err(), error);
        assert!(b.sent_to("/register").is_empty());
    }
}

#[test]
fn cancel_and_a_second_connect_both_end_the_first_wait() {
    let b = bench(json!({}));
    let (first, page) = b.begin().unwrap();
    let (second, _) = b.begin().unwrap();
    assert_eq!(text(&b.call("wait", &first)["error"]), "cancelled");
    assert_eq!(b.call("cancel", &second)["cancelled"], true);
    assert_eq!(b.call("cancel", &second)["cancelled"], false);
    assert_eq!(text(&b.call("wait", &second)["error"]), "cancelled");
    assert!(closes(&page, &format!("code=late&state={}", page["state"])), "a cancelled sign-in still listens");
    assert!(b.sent_to("/token").is_empty());
}

#[test]
fn changing_the_account_revokes_the_old_one_and_a_refusal_keeps_it() {
    let b = bench(json!({}));
    let (_, page) = b.begin().unwrap();
    browser(&page, &format!("code=one&state={}", page["state"])).unwrap();
    let (_, page) = b.begin().unwrap();
    browser(&page, &format!("error=access_denied&state={}", page["state"])).unwrap();
    assert_eq!(b.services.access_token(&b.c, "demo").unwrap(), "access-1");
    assert!(b.sent_to("/revoke").is_empty());

    let (_, page) = b.begin().unwrap();
    browser(&page, &format!("code=two&state={}", page["state"])).unwrap();
    assert_eq!(b.services.access_token(&b.c, "demo").unwrap(), "access-2");
    let revoked: Vec<_> = b.sent_to("/revoke").into_iter().map(|f| f["token"].clone()).collect();
    assert_eq!(revoked, ["refresh-1", "access-1"]);

    assert_eq!(b.services.disconnect(&b.c, "demo").unwrap(), "yes");
    assert!(read_store(&b.c).unwrap().is_empty());
    assert!(!b.listed());
}

#[test]
fn an_idle_sign_in_ends_and_a_late_browser_finds_nobody() {
    let mut b = bench(json!({}));
    b.services.sign_in_ms = 80;
    let (pending, page) = b.begin().unwrap();
    assert!(closes(&page, "code=late&state=another"), "the listener outlived its time");
    let state = b.call("wait", &pending);
    assert_eq!((text(&state["state"]), text(&state["error"])), ("failed", "timeout"));
    assert!(b.sent_to("/token").is_empty());
    assert!(read_store(&b.c).unwrap().is_empty());
    assert!(!b.listed());
}

#[test]
fn an_account_already_changed_cannot_be_called_cancelled_while_the_old_one_is_revoked() {
    let b = bench(json!({}));
    let (_, page) = b.begin().unwrap();
    browser(&page, &format!("code=one&state={}", page["state"])).unwrap();

    let ((arrived, revoking), (let_go, held)) = (channel(), channel());
    *b.service.held_revoke.lock().unwrap() = Some((arrived, held));
    let (pending, page) = b.begin().unwrap();
    let query = format!("code=two&state={}", page["state"]);
    let tab = std::thread::spawn(move || browser(&page, &query));
    revoking.recv_timeout(Duration::from_secs(20)).expect("the old account is revoked");
    assert_eq!(b.call("cancel", &pending)["cancelled"], false);
    assert_eq!(b.call("wait", &pending)["state"], "connected");
    let_go.send(()).unwrap();
    assert!(tab.join().unwrap().unwrap().starts_with("HTTP/1.1 200"));
    assert_eq!(b.services.access_token(&b.c, "demo").unwrap(), "access-2");
}

/// Services whose sign-in is not proven stay hidden, and asking for one by name reaches nobody.
#[test]
fn a_service_with_an_unproven_sign_in_is_hidden_and_never_asked() {
    let mut b = bench(json!({}));
    b.services = Services::new();
    for id in ["notion", "cloudflare"] {
        assert!(catalog::find(id).is_none(), "{id} is not in the list either");
        assert!(b.services.definitions(&b.c).iter().all(|d| d.id != id));
        assert_eq!(b.services.begin(&b.c, id, &Cancellation::new(), &json!({})).unwrap_err(), "unknown_connector");
    }
    assert!(b.service.sent.lock().unwrap().is_empty());
}

#[test]
fn the_tokens_live_only_in_a_folder_the_app_keeps_for_its_owner() {
    // The list is compiled only on Windows; its source is read here on every system.
    let source = include_str!("../../../../../codevalanche-account-credential-authority/src/profile_acl.rs");
    let (_, list) = source.split_once("PRIVATE_PROFILE_DIRECTORIES: &[&str] = &[").unwrap();
    let list = list.split_once("];").unwrap().0;
    let b = bench(json!({}));
    let store = store_path(&b.c);
    let folder = store.parent().unwrap();
    assert_eq!(folder.parent().unwrap(), b.c.user_data);
    assert!(list.contains(&format!("\"{}\"", folder.file_name().unwrap().to_str().unwrap())));
}

/// Without a profile folder there is no sign-in at all: nothing falls back to another folder.
#[test]
fn without_a_full_profile_path_no_sign_in_can_begin() {
    let http = Arc::new(Script(Mutex::default()));
    for profile in ["", "relative/folder"] {
        let refused = Context::new(profile.into(), BTreeMap::new(), 0, http.clone(), http.clone());
        assert_eq!(refused.err().as_deref(), Some("profile_path_invalid"));
    }
}
