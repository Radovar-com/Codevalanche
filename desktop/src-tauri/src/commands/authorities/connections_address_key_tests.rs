//! A saved key belongs to the address it was given for. Two local servers stand
//! for the old and the new service; everything between the page's command and the
//! request on the wire is the product's own: the shell's authority, the encrypted
//! store, the native lease and the two callers that send a compatible-cloud key
//! (the check in "Your AIs" and a text call). Only the transport is the test's:
//! it takes each service's public name to its local server. Keys are invented.
use super::*;
use codevalanche_ai_connections::{
    cancellation::Cancellation,
    compatible_cloud::Provider,
    configured::{authentication::Observer, observation::Catalog, verification::Verifier},
    connections_runtime::RuntimeAuthority,
    Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody as RuntimeCustody, TransportError,
};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};

const OLD: &str = "https://old-service.example/v1";
const NEW: &str = "https://new-service.example/v1";
const OLD_KEY: &str = "synthetic-key-of-the-old-service";
const NEW_KEY: &str = "synthetic-key-of-the-new-service";

/// One service: every request it was sent, as `(request line, authorization)`.
struct Server { address: SocketAddr, seen: Arc<Mutex<Vec<(String, String)>>> }
impl Server {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let seen: Arc<Mutex<Vec<(String, String)>>> = Arc::default();
        let log = seen.clone();
        std::thread::spawn(move || for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let (mut first, mut key, mut length) = (String::new(), String::new(), 0usize);
            reader.read_line(&mut first).unwrap();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let Some((name, value)) = line.trim_end().split_once(": ") else { break };
                if name.eq_ignore_ascii_case("authorization") { key = value.to_owned(); }
                if name.eq_ignore_ascii_case("content-length") { length = value.parse().unwrap(); }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            log.lock().unwrap().push((first.trim_end().to_owned(), key));
            let answer = if first.starts_with("GET") { json!({"data":[{"id":"probe-model"}]}) } else {
                json!({"id":"answer","model":"probe-model","choices":[{"index":0,"message":{"content":"ready"},"finish_reason":"stop"}]})
            }.to_string();
            write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}", answer.len()).unwrap();
        });
        Self { address, seen }
    }
    fn keys(&self) -> Vec<String> {
        self.seen.lock().unwrap().iter().map(|(_, key)| key.clone()).collect()
    }
}

/// The name lookup of this test: each service's public name is its local server.
struct Names { old: SocketAddr, new: SocketAddr }
impl HttpTransport for Names {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let (address, path) = if let Some(path) = request.url.strip_prefix("https://old-service.example") { (self.old, path) }
            else if let Some(path) = request.url.strip_prefix("https://new-service.example") { (self.new, path) }
            else { panic!("no such service: {}", request.url) };
        let mut stream = TcpStream::connect(address).unwrap();
        write!(stream, "{} {path} HTTP/1.1\r\nhost: service\r\ncontent-length: {}\r\n", request.method, request.body.len()).unwrap();
        for (name, value) in &request.headers { write!(stream, "{name}: {value}\r\n").unwrap(); }
        stream.write_all(b"\r\n").unwrap();
        stream.write_all(&request.body).unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        let (_, body) = answer.split_once("\r\n\r\n").unwrap();
        Ok(HttpResponse { status: 200, headers: [("content-type".to_owned(), "application/json".to_owned())].into(), body: body.as_bytes().to_vec() })
    }
}
struct NoCustody;
impl RuntimeCustody for NoCustody {
    fn available(&self) -> bool { false }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("unused".into()) }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("unused".into()) }
}

/// The app once started over a profile: its shell authority and its native runtime.
struct App { shell: SecurityStateAuthorityImpl, runtime: Arc<RuntimeAuthority>, context: Context, delivering: Arc<AtomicBool> }
impl App {
    fn start(profile: &std::path::Path, old: &Server, new: &Server) -> Self {
        let runtime = Arc::new(RuntimeAuthority::new());
        let delivering = Arc::new(AtomicBool::new(true));
        let (native, open) = (crate::commands::authorities::connections_publication::native(runtime.clone()), delivering.clone());
        let shell = authority(profile, Arc::new(move |frame| if open.load(Ordering::SeqCst) { native(frame) } else { None }));
        assert!(shell.republish_connections());
        let context = Context::new(profile.to_owned(), Default::default(), 1_800_000_000_000, Arc::new(Names { old: old.address, new: new.address }), Arc::new(NoCustody)).unwrap();
        Self { shell, runtime, context, delivering }
    }
    fn row(&self) -> Value {
        let answer = self.shell.invoke("secrets.connectionsList", &Value::Null);
        assert_eq!(answer["ok"], true, "{answer}");
        answer["connections"][0].clone()
    }
    fn base(row: &Value) -> Value {
        json!({"connectionId":row["connectionId"],"expectedRevision":row["configRevision"],
            "expectedActivationId":row["activation"].get("activationId").cloned().unwrap_or(Value::Null)})
    }
    fn prepare(&self, address: Option<&str>, secret: Value) -> Value {
        let mut request = Self::base(&self.row());
        request["patch"] = address.map_or(json!({}), |url| json!({"runConfig":{"baseUrl":url,"protocol":"chat_completions"}}));
        request["secret"] = secret;
        self.shell.invoke("secrets.connectionPrepare", &request)
    }
    fn activate(&self, prepared: &Value) -> Value {
        let mut request = Self::base(&self.row());
        request["mutationId"] = prepared["mutationId"].clone();
        self.shell.invoke("secrets.connectionActivate", &request)
    }
    fn discard(&self, mutation: &Value) {
        let answer = self.shell.invoke("secrets.connectionDiscard", &json!({"connectionId":self.row()["connectionId"],"mutationId":mutation}));
        assert_eq!(answer["ok"], true, "{answer}");
    }
    /// What the person's use of the connection sends: the check, then a text call.
    fn use_it(&self) {
        let row = self.row();
        let catalog = Catalog::new(60_000, 3_000, Arc::new(|| 1_800_000_000_000));
        let request = json!({"connectionId":row["connectionId"],"expectedRevision":row["configRevision"],"expectedActivationId":row["activation"]["activationId"],"intent":"verify"});
        let checked = Verifier::new(Observer::new(catalog), self.runtime.clone()).serve(&self.context, request.to_string().as_bytes());
        assert_eq!(checked.status, 200, "{}", checked.body);
        assert!(checked.body.contains("\"verified\""), "{}", checked.body);
        let call = codevalanche_ai_connections::json::json!({"modelId":"openai-compatible-cloud:probe-model","connectionId":row["connectionId"].as_str(),"prompt":"hello"});
        let answer = Provider::new(self.context.clone(), self.runtime.clone()).invoke_text(&call, None, &Cancellation::default()).unwrap();
        assert_eq!(answer.text, "ready");
    }
}

/// Windows keeps the key with the account (DPAPI). Linux keeps it in the desktop
/// keyring, which a test machine may not have: there it is run by name, with
/// `dbus-run-session` and an unlocked `gnome-keyring-daemon`.
#[test]
#[cfg_attr(not(windows), ignore = "needs the desktop's keyring")]
fn the_new_address_never_gets_the_old_addresss_key() {
    let profile = tempdir().unwrap();
    let (old, new) = (Server::start(), Server::start());
    let keep = json!({"operation":"preserve"});
    let own = |key: &str| json!({"operation":"set","value":key});
    let bearer = |key: &str| format!("Bearer {key}");

    let app = App::start(profile.path(), &old, &new);
    let created = app.shell.invoke("secrets.connectionCreate", &json!({"requestId":uuid::Uuid::new_v4().to_string(),"providerId":"openai-compatible-cloud","label":"Service"}));
    assert_eq!(created["ok"], true, "{created}");
    let first = app.prepare(Some(OLD), own(OLD_KEY));
    assert_eq!(first["ok"], true, "{first}");
    assert_eq!(app.activate(&first)["runtimeState"], "ready");
    assert!(old.keys().is_empty() && new.keys().is_empty(), "saving sent something");
    app.use_it();
    assert_eq!(old.keys(), vec![bearer(OLD_KEY); 2]);
    let kept = app.row();
    let stays = |app: &App, when: &str| {
        let row = app.row();
        for field in ["activation", "configRevision", "credentialRef", "runConfig", "label"] { assert_eq!(row[field], kept[field], "{when}: {field}"); }
        let before = old.keys().len();
        app.use_it();
        assert_eq!(old.keys()[before..], vec![bearer(OLD_KEY); 2], "{when}");
        assert!(new.keys().is_empty(), "{when}: the new address was sent something");
    };

    // The address alone: refused, nothing changes, also after a restart.
    let refused = app.prepare(Some(NEW), keep.clone());
    assert_eq!(refused, json!({"ok":false,"error":"connection_request_invalid"}));
    stays(&app, "refused");
    drop(app);
    let app = App::start(profile.path(), &old, &new);
    stays(&app, "refused, restarted");

    // The new address with its key, then Cancel: also after a restart in between.
    let changed = app.prepare(Some(NEW), own(NEW_KEY));
    assert_eq!(changed["ok"], true, "{changed}");
    assert!(new.keys().is_empty(), "editing sent something");
    drop(app);
    let app = App::start(profile.path(), &old, &new);
    let left = app.row()["pendingMutationId"].clone();
    assert_eq!(left, changed["mutationId"]);
    app.discard(&left);
    stays(&app, "cancelled");
    drop(app);
    let app = App::start(profile.path(), &old, &new);
    stays(&app, "cancelled, restarted");

    // Saving fails half way: the old pair stays, and Cancel still works.
    let changed = app.prepare(Some(NEW), own(NEW_KEY));
    app.delivering.store(false, Ordering::SeqCst);
    assert_eq!(app.activate(&changed)["error"], "connection_publication_failed");
    app.delivering.store(true, Ordering::SeqCst);
    app.discard(&changed["mutationId"]);
    stays(&app, "failed and cancelled");

    // What an earlier version left prepared: the old key, on its way to the new address.
    let old_version = app.prepare(Some(OLD), keep.clone());
    drop(app);
    let mut store = crate::commands::authorities::connections_store::ConnectionStore::load(profile.path()).unwrap();
    let id = kept["connectionId"].as_str().unwrap();
    store.document["connections"][id]["pending"]["config"]["runConfig"]["baseUrl"] = json!(NEW);
    store.document["connections"][id]["pending"]["mutationEffect"] = json!("revoke_active");
    store.save(profile.path()).unwrap();
    let app = App::start(profile.path(), &old, &new);
    assert_eq!(app.activate(&old_version), json!({"ok":false,"error":"connection_request_invalid"}));
    assert!(new.keys().is_empty());
    app.discard(&old_version["mutationId"]);
    stays(&app, "left by an earlier version");

    // The new address with its own key: only that key goes there, and none to the old one.
    let moved = app.prepare(Some(NEW), own(NEW_KEY));
    assert_eq!(app.activate(&moved)["runtimeState"], "ready");
    let before = old.keys().len();
    app.use_it();
    drop(app);
    App::start(profile.path(), &old, &new).use_it();
    assert_eq!(new.keys(), vec![bearer(NEW_KEY); 4]);
    assert_eq!(old.keys().len(), before);
}
