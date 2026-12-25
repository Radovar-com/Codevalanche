//! Routes a later lot registers: order after the built-in table, bounded
//! bodies, pre-session sign-in and sign-out (split out of native_dispatch.rs by topic).
use super::*;

/// Calls of [`FnEcho::serve`], the stand-in for a later lot's handler.
static ECHO_CALLS: AtomicUsize = AtomicUsize::new(0);

struct FnEcho;
impl ExtensionHandler for FnEcho {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "workspace.read"), ("DELETE", "workspace.delete")]
    }
    fn matches(&self, path: &str) -> bool {
        // Also claims a built-in path, which the built-in table keeps.
        path == "/api/codevalanche/fn-echo" || path == "/api/codevalanche-desktop/visual-frame"
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        ECHO_CALLS.fetch_add(1, Ordering::SeqCst);
        let body = json!({
            "method": request.method.as_str(),
            "action": request.action,
            "tenant": request.session.tenant_id,
            "query": request.uri.query(),
        });
        Ok(ExtensionResponse {
            status: 200,
            headers: vec![("content-type".into(), "application/json".into())],
            body: body.to_string().into_bytes(),
        })
    }
}

/// The native ingress with [`FnEcho`] registered, over `jar`.
fn with_echo(profile: &Profile, jar: SessionCookieJar) -> Fixture {
    let environment = profile.environment();
    let upstream = Upstream::start();
    let mut native =
        NativeRoutesConfig::from_values(Some("1"), &environment, Some(&profile.standalone))
            .unwrap();
    native.extensions.routes.push(ExtensionRoute {
        name: "fn_echo",
        handler: Arc::new(FnEcho),
    });
    let ingress = HttpIngress::from_values(Some("1"), &environment)
        .unwrap()
        .with_native_routes(Some(native));
    let config = ProxyConfig::new(&upstream.origin, "a".repeat(64))
        .with_http_ingress(Some(ingress.clone()));
    let jar = Arc::new(jar);
    let proxy = AuthenticatedProxy::start(config, jar.clone()).unwrap();
    Fixture {
        live: register_for(proxy.origin()),
        proxy,
        ingress,
        upstream,
        jar,
    }
}

#[test]
fn a_registered_route_is_answered_after_the_built_in_table_and_refused_otherwise() {
    let profile = Profile::new();
    let fixture = with_echo(&profile, local_owner());
    let echo = "/api/codevalanche/fn-echo";

    let answer = fixture.get(&format!("{echo}?q=1"));
    assert_eq!(answer.status, 200);
    assert!(!answer.refused_natively());
    assert_eq!(answer.json()["method"], "GET");
    assert_eq!(answer.json()["action"], "workspace.read");
    assert_eq!(answer.json()["query"], "q=1");
    assert!(answer.json()["tenant"].as_str().is_some_and(|tenant| !tenant.is_empty()));
    assert_eq!(answer.header("x-request-id"), Some("fixed-131"));
    assert_eq!(answer.header("vary"), Some(VARY));
    assert_eq!(answer.header("content-security-policy"), Some(api_policy().as_str()));
    let answer = fixture.call("DELETE", echo, "");
    assert!(!answer.refused_natively());
    assert_eq!(answer.json()["action"], "workspace.delete");
    assert_eq!(fixture.answers(), BTreeMap::from([("fn_echo", 2)]));
    assert!(fixture.upstream.requests().is_empty());

    // An undeclared method, a body, a varying header: refused before the handler.
    assert!(fixture.call("POST", echo, "").refused_natively());
    let mut stream = fixture.connect("DELETE", echo, "Content-Length: 2\r\n");
    stream.write_all(b"{}").unwrap();
    assert!(Answer::read(stream).refused_natively());
    assert!(fixture.call("GET", echo, "rsc: 1\r\n").refused_natively());
    // Another path, and a built-in path the handler also claims, never reach it.
    assert!(fixture.get(&format!("{echo}/other")).refused_natively());
    assert!(fixture.call("POST", "/api/codevalanche-desktop/visual-frame", "").refused_natively());
    assert_eq!(ECHO_CALLS.load(Ordering::SeqCst), 2);
    assert_eq!(
        fixture.relays(),
        BTreeMap::from([("extension_body", 1), ("extension_method", 1), ("route_unknown", 2)])
    );
    assert!(fixture.upstream.requests().is_empty(), "a request reached Node");
    assert_eq!(fixture.answers(), BTreeMap::from([("fn_echo", 2)]));

    // Without a session in the jar, the request is refused and the handler never runs.
    let signed_out = with_echo(&profile, accounts_with(None));
    assert!(signed_out.get(echo).refused_natively());
    assert_eq!(signed_out.relays(), BTreeMap::from([("session_absent", 1)]));
    assert_eq!(ECHO_CALLS.load(Ordering::SeqCst), 2);
}

/// Calls of [`FnStore::serve`].
static STORE_CALLS: AtomicUsize = AtomicUsize::new(0);

/// A later lot's route that reads a body: at most 8 bytes. It declines the
/// body `decline` before acting, answers a header it cannot send for
/// `badhdr`, and panics for `panic`.
struct FnStore;
impl ExtensionHandler for FnStore {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "workspace.read"), ("POST", "workspace.write")]
    }
    fn matches(&self, path: &str) -> bool {
        path == "/api/codevalanche/fn-store"
    }
    fn max_body(&self, _: &http::Method, _: &'static str) -> usize {
        8
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        if request.body == b"decline" {
            return Err("store_declines");
        }
        STORE_CALLS.fetch_add(1, Ordering::SeqCst);
        assert!(request.body != b"panic", "the handler fails after acting");
        let header = match request.body {
            b"badhdr" => ("bad header".into(), "x".into()),
            _ => ("content-type".into(), "application/json".into()),
        };
        Ok(ExtensionResponse {
            status: 200,
            headers: vec![header],
            body: json!({ "stored": String::from_utf8_lossy(request.body) })
                .to_string()
                .into_bytes(),
        })
    }
}

fn with_store(profile: &Profile, jar: SessionCookieJar) -> Fixture {
    let fixture = with_echo(profile, jar);
    let mut native = NativeRoutesConfig::from_values(
        Some("1"),
        &profile.environment(),
        Some(&profile.standalone),
    )
    .unwrap();
    native.extensions.routes.push(ExtensionRoute {
        name: "fn_store",
        handler: Arc::new(FnStore),
    });
    let ingress = HttpIngress::from_values(Some("1"), &profile.environment())
        .unwrap()
        .with_native_routes(Some(native));
    let config = ProxyConfig::new(&fixture.upstream.origin, "a".repeat(64))
        .with_http_ingress(Some(ingress.clone()));
    let proxy = AuthenticatedProxy::start(config, fixture.jar.clone()).unwrap();
    Fixture {
        live: register_for(proxy.origin()),
        proxy,
        ingress,
        ..fixture
    }
}

/// Sends `chunks` as a chunked body, with `trailer` after the last chunk.
fn post_chunked(fixture: &Fixture, path: &str, chunks: &[&[u8]], trailer: Option<&str>) -> Answer {
    let mut stream = fixture.connect("POST", path, "Transfer-Encoding: chunked\r\n");
    for chunk in chunks {
        write!(stream, "{:x}\r\n", chunk.len()).unwrap();
        stream.write_all(chunk).unwrap();
        stream.write_all(b"\r\n").unwrap();
    }
    write!(
        stream,
        "0\r\n{}\r\n",
        trailer
            .map(|line| format!("{line}\r\n"))
            .unwrap_or_default()
    )
    .unwrap();
    Answer::read(stream)
}

fn post_sized(fixture: &Fixture, path: &str, body: &[u8]) -> Answer {
    send_sized(fixture, "POST", path, body)
}

fn send_sized(fixture: &Fixture, method: &str, path: &str, body: &[u8]) -> Answer {
    let length = format!("Content-Length: {}\r\n", body.len());
    let mut stream = fixture.connect(method, path, &length);
    stream.write_all(body).unwrap();
    Answer::read(stream)
}

#[test]
fn a_route_reads_a_bounded_body_and_no_refused_byte_reaches_node() {
    let profile = Profile::new();
    let fixture = with_store(&profile, local_owner());
    let store = "/api/codevalanche/fn-store";

    let answer = post_sized(&fixture, store, b"hello");
    assert!(!answer.refused_natively());
    assert_eq!(answer.json()["stored"], "hello");
    let answer = post_chunked(&fixture, store, &[b"ab", b"cd"], None);
    assert_eq!(answer.json()["stored"], "abcd");
    assert_eq!(STORE_CALLS.load(Ordering::SeqCst), 2);
    assert!(fixture.upstream.requests().is_empty());

    // Over the allowance as declared: refused unread. Over it while
    // chunked (the rest still unread), declined by the handler, ending in
    // trailers, or a safe method's answer that cannot be framed: refused
    // (these once relayed, with the bytes already read sent first).
    assert!(post_sized(&fixture, store, b"123456789").refused_natively());
    assert!(post_chunked(&fixture, store, &[b"abc", b"def", b"ghi", b"jkl"], None).refused_natively());
    assert!(post_sized(&fixture, store, b"decline").refused_natively());
    assert!(post_chunked(&fixture, store, &[b"xy"], Some("x-sum: 1")).refused_natively());
    assert!(send_sized(&fixture, "GET", store, b"badhdr").refused_natively());
    assert_eq!(STORE_CALLS.load(Ordering::SeqCst), 3);
    // None of those bytes reach Node: the refusal is answered here.
    assert!(fixture.upstream.bodies().is_empty(), "a body reached Node");
    assert_eq!(
        fixture.relays(),
        BTreeMap::from([
            ("extension_body_large", 2),
            ("extension_body_trailers", 1),
            ("extension_header", 1),
            ("store_declines", 1),
        ])
    );
    assert_eq!(fixture.answers(), BTreeMap::from([("fn_store", 2)]));

    // A method with effects that may have acted is answered by the shell,
    // never run again in Node.
    for body in [&b"badhdr"[..], b"panic"] {
        let answer = post_sized(&fixture, store, body);
        assert_eq!(answer.status, 500);
        assert_eq!(answer.json()["error"], "extension_answer_invalid");
    }
    assert_eq!(STORE_CALLS.load(Ordering::SeqCst), 5);
    assert!(fixture.upstream.bodies().is_empty(), "a body reached Node");
    assert_eq!(fixture.answers(), BTreeMap::from([("fn_store", 4)]));

    // A body is not read for a jar without a session: it is refused unread,
    // and nothing reaches Node.
    let signed_out = with_store(&profile, accounts_with(None));
    assert!(post_sized(&signed_out, store, b"hello").refused_natively());
    assert!(signed_out.upstream.bodies().is_empty(), "a body reached Node");
    assert_eq!(signed_out.relays(), BTreeMap::from([("session_absent", 1)]));
    assert_eq!(STORE_CALLS.load(Ordering::SeqCst), 5);
}

/// The native ingress with `routes` registered, over `jar`.
fn with_routes(profile: &Profile, jar: SessionCookieJar, routes: Vec<ExtensionRoute>) -> Fixture {
    let environment = profile.environment();
    let upstream = Upstream::start();
    let mut native =
        NativeRoutesConfig::from_values(Some("1"), &environment, Some(&profile.standalone))
            .unwrap();
    native.extensions.routes.extend(routes);
    let ingress = HttpIngress::from_values(Some("1"), &environment)
        .unwrap()
        .with_native_routes(Some(native));
    let config = ProxyConfig::new(&upstream.origin, "a".repeat(64))
        .with_http_ingress(Some(ingress.clone()));
    let jar = Arc::new(jar);
    let proxy = AuthenticatedProxy::start(config, jar.clone()).unwrap();
    Fixture {
        live: register_for(proxy.origin()),
        proxy,
        ingress,
        upstream,
        jar,
    }
}

fn json_answer(status: u16, body: Value, cookie: Option<String>) -> ExtensionResponse {
    let mut headers = vec![("content-type".into(), "application/json".into())];
    headers.extend(cookie.map(|cookie| ("set-cookie".to_owned(), cookie)));
    ExtensionResponse {
        status,
        headers,
        body: body.to_string().into_bytes(),
    }
}

/// Another method than the built-in GET on a migrated path.
struct FnFlags;
impl ExtensionHandler for FnFlags {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "settings.read"), ("PUT", "settings.write")]
    }
    fn matches(&self, path: &str) -> bool {
        path == "/api/codevalanche-desktop/feature-flags"
    }
    fn max_body(&self, _: &http::Method, _: &'static str) -> usize {
        64
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        Ok(json_answer(
            200,
            json!({ "lot": request.action, "body": String::from_utf8_lossy(request.body) }),
            None,
        ))
    }
}

#[test]
fn a_later_lot_answers_another_method_on_a_built_in_path_and_never_its_get() {
    let profile = Profile::new();
    let fixture = with_routes(
        &profile,
        local_owner(),
        vec![ExtensionRoute { name: "fn_flags", handler: Arc::new(FnFlags) }],
    );
    let flags = "/api/codevalanche-desktop/feature-flags";
    fixture.publish(&[]);
    remote_kill_switch(&fixture, 1, false);
    let answer = send_sized(&fixture, "PUT", flags, b"{\"a\":1}");
    assert!(!answer.refused_natively());
    assert_eq!(answer.json()["lot"], "settings.write");
    assert_eq!(answer.json()["body"], "{\"a\":1}");
    // The GET stays the built-in route's, declared or not.
    let answer = fixture.get(flags);
    assert_eq!(answer.status, 200);
    assert!(answer.json().get("lot").is_none());
    // An undeclared method, and a declared one with a varying header, are refused.
    assert!(fixture.call("POST", flags, "").refused_natively());
    assert!(fixture.call("PUT", flags, "rsc: 1\r\nContent-Length: 0\r\n").refused_natively());
    assert_eq!(
        fixture.answers(),
        BTreeMap::from([("feature_flags", 1), ("fn_flags", 1)])
    );
    assert_eq!(fixture.relays(), BTreeMap::from([("route_unknown", 2)]));
    assert!(fixture.upstream.requests().is_empty(), "a request reached Node");
}

static SIGN_IN_CALLS: AtomicUsize = AtomicUsize::new(0);

/// A sign-in route: no session needed, the new session handed to the jar.
struct FnSignIn(String);
impl ExtensionHandler for FnSignIn {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "auth.callback"), ("POST", "auth.login")]
    }
    fn matches(&self, path: &str) -> bool {
        path == "/api/codevalanche/auth/fn-login"
    }
    fn max_body(&self, _: &http::Method, _: &'static str) -> usize {
        64
    }
    fn admission(&self, _: &http::Method, _: &'static str) -> Admission {
        Admission::PreSession
    }
    fn serve(&self, _: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        panic!("a pre-session route is never served with a session")
    }
    fn serve_pre_session(
        &self,
        request: &PreSessionRequest<'_>,
    ) -> Result<ExtensionResponse, &'static str> {
        if request.body == b"bad-state" {
            return Err("sign_in_state");
        }
        SIGN_IN_CALLS.fetch_add(1, Ordering::SeqCst);
        Ok(json_answer(
            200,
            json!({ "action": request.action }),
            (*request.method == http::Method::POST).then(|| {
                format!("codevalanche_session={}; Path=/; Max-Age=600; HttpOnly", self.0)
            }),
        ))
    }
}

/// A route that declares pre-session admission and never answers it.
struct FnUnfinished;
impl ExtensionHandler for FnUnfinished {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("POST", "terminal.stop")]
    }
    fn matches(&self, path: &str) -> bool {
        path == "/api/codevalanche-desktop/fn-stop"
    }
    fn admission(&self, _: &http::Method, _: &'static str) -> Admission {
        Admission::PreSession
    }
    fn serve(&self, _: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        panic!("never served with a session")
    }
}

fn account_cookie(at: u64) -> String {
    mint_local_owner_cookie(SECRET, at, 3_600_000).unwrap().value
}

/// HMAC-SHA256, as Node's `createHmac("sha256", secret)` signs the cookie.
fn hmac_sha256(key: &[u8], message: &[u8]) -> Vec<u8> {
    use sha2::Digest;
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..32].copy_from_slice(&sha2::Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let inner: Vec<u8> = block.iter().map(|byte| byte ^ 0x36).chain(message.iter().copied()).collect();
    let inner = sha2::Sha256::digest(&inner);
    let outer: Vec<u8> = block.iter().map(|byte| byte ^ 0x5c).chain(inner.iter().copied()).collect();
    sha2::Sha256::digest(&outer).to_vec()
}

/// Unpadded base64url, the canonical spelling Node's `base64url` writes.
fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut text = String::new();
    for chunk in bytes.chunks(3) {
        let word = chunk.iter().enumerate().fold(0u32, |word, (index, byte)| word | u32::from(*byte) << (16 - 8 * index));
        for index in 0..=chunk.len() {
            text.push(ALPHABET[(word >> (18 - 6 * index) & 63) as usize] as char);
        }
    }
    text
}

/// The cookie Node's grant redemption signs for an online account.
fn online_cookie(reference: &str, subject: &str, now: u64) -> String {
    use sha2::Digest;
    let digest = sha2::Sha256::digest(subject.as_bytes());
    let tenant: String = digest[..8].iter().map(|byte| format!("{byte:02x}")).collect();
    let expires = time_iso(now + 3_600_000);
    let envelope = json!({
        "claims": {"tenantId": format!("acct-{tenant}"), "userId": subject, "email": "account@example.invalid", "displayName": null, "avatarUrl": null, "groups": [], "provider": "supabase", "expiresAt": expires, "source": "supabase-account", "sourceVersion": reference},
        "jti": "6f1c2a7e-0b5d-4c3e-9a8f-1d2e3f4a5b6c",
        "issuedAtMs": now - 1_000,
    });
    let payload = base64url(&serde_json::to_vec(&envelope).unwrap());
    format!("{payload}.{}", base64url(&hmac_sha256(SECRET.as_bytes(), payload.as_bytes())))
}

/// `new Date(ms).toISOString()` for an instant after 1970.
fn time_iso(epoch_ms: u64) -> String {
    let (days, rest) = ((epoch_ms / 86_400_000) as i64, epoch_ms % 86_400_000);
    // Civil date from days (proleptic Gregorian).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3_600_000,
        rest / 60_000 % 60,
        rest / 1_000 % 60,
        rest % 1_000
    )
}

#[test]
fn an_online_account_is_answered_natively_only_while_node_confirms_it() {
    let profile = Profile::new();
    with_account_mirror(&profile);
    let (reference, subject, now) = ("3f0c2b6e-8d1a-4e7b-9c5d-2a6f1e8b7c40", "account-subject-0001", now_ms());
    let fixture = Fixture::start(
        &profile.environment(),
        Some("1"),
        &profile.standalone,
        accounts_with(Some(online_cookie(reference, subject, now))),
        None,
    );
    let visual = "/api/codevalanche-desktop/visual-frame";
    let entry = |verified_until: u64| json!({ reference: {"subject": subject, "verifiedUntil": verified_until, "expires": now + 3_600_000} });
    // Nothing published yet: only Node knows whether it holds the credential.
    assert!(fixture.get(visual).refused_natively());
    assert_eq!(fixture.relays(), BTreeMap::from([("online_sessions_unpublished", 1)]));
    // Node confirmed it and published that: the shell answers.
    fixture.publish(&[("supabaseSessions", 1, entry(now + 60_000))]);
    let answer = fixture.get(visual);
    assert_eq!(answer.status, 200);
    assert!(!answer.refused_natively());
    assert_eq!(fixture.answers(), BTreeMap::from([("visual_frame", 1)]));
    // The confirmation ran out: refused until Node's confirmation is republished.
    fixture.settle("supabaseSessions", 2, entry(now - 1));
    assert!(fixture.get(visual).refused_natively());
    // Confirmed again, then fenced before Node removes the entry.
    fixture.settle("supabaseSessions", 3, entry(now + 60_000));
    assert!(!fixture.get(visual).refused_natively());
    let fence = json!({"kind":"liveStateFence","protocolVersion":1,"generation":GENERATION,"pid":PID,"key":"supabaseSessions","seq":4});
    assert_eq!(fixture.live.apply(&fence, Instant::now()).0, 200);
    assert!(fixture.get(visual).refused_natively());
    // Another account's entry under the same reference is not this cookie's.
    fixture.settle("supabaseSessions", 5, json!({ reference: {"subject": "account-subject-0002", "verifiedUntil": now + 60_000, "expires": now + 3_600_000} }));
    assert!(fixture.get(visual).refused_natively());
    assert_eq!(
        fixture.relays(),
        BTreeMap::from([
            ("online_session_recheck", 1),
            ("online_session_subject", 1),
            ("online_sessions_unpublished", 2),
        ])
    );
    assert_eq!(fixture.answers(), BTreeMap::from([("visual_frame", 2)]));
    assert!(fixture.upstream.requests().is_empty(), "a request reached Node");
}

#[test]
fn a_pre_session_write_is_answered_only_from_the_proxy_page() {
    use crate::proxy::http_ingress::extensions::same_page;
    use http::{HeaderMap, HeaderValue, Method};
    let origin = "http://127.0.0.1:4100";
    let page = |pairs: &[(&'static str, &'static str)]| {
        let mut headers = HeaderMap::new();
        for (name, value) in pairs {
            headers.append(*name, HeaderValue::from_static(value));
        }
        same_page(&Method::POST, &headers, origin)
    };
    assert!(same_page(&Method::GET, &HeaderMap::new(), origin));
    assert!(page(&[("origin", "http://127.0.0.1:4100")]));
    assert!(page(&[("sec-fetch-site", "same-origin")]));
    assert!(page(&[("origin", "http://127.0.0.1:4100"), ("sec-fetch-site", "same-origin")]));
    // Neither, another page, a cross-site fetch, or a header sent twice.
    assert!(!page(&[]));
    assert!(!page(&[("origin", "http://127.0.0.1:4101")]));
    assert!(!page(&[("origin", "null"), ("sec-fetch-site", "same-origin")]));
    assert!(!page(&[("origin", "http://127.0.0.1:4100"), ("sec-fetch-site", "cross-site")]));
    assert!(!page(&[("sec-fetch-site", "none")]));
    assert!(!page(&[("sec-fetch-site", "same-origin"), ("sec-fetch-site", "same-origin")]));
}

#[test]
fn a_pre_session_route_signs_in_without_a_session_only_from_the_proxy_page() {
    let profile = Profile::new();
    with_account_mirror(&profile);
    let minted = account_cookie(now_ms());
    let fixture = with_routes(
        &profile,
        accounts_with(None),
        vec![
            ExtensionRoute { name: "fn_sign_in", handler: Arc::new(FnSignIn(minted.clone())) },
            ExtensionRoute { name: "fn_unfinished", handler: Arc::new(FnUnfinished) },
        ],
    );
    let login = "/api/codevalanche/auth/fn-login";
    let visual = "/api/codevalanche-desktop/visual-frame";
    // Signed out: the built-in route is refused.
    assert!(fixture.get(visual).refused_natively());

    // Another page's origin, or a browser that marks the fetch cross-site, is
    // refused with the body unread.
    let mut stream = fixture.connect(
        "POST",
        login,
        "Origin: http://127.0.0.1:1\r\nContent-Length: 2\r\n",
    );
    stream.write_all(b"{}").unwrap();
    // The request gate refuses another page's origin before any route runs,
    // and nothing reaches Node (it once relayed there unread).
    let foreign = Answer::read(stream);
    assert_eq!(foreign.status, 403);
    assert!(String::from_utf8_lossy(&foreign.body).contains("origin rejected by desktop request gate"));
    // A GET needs neither, and runs without a session.
    let answer = fixture.get(login);
    assert!(!answer.refused_natively());
    assert_eq!(answer.json()["action"], "auth.callback");
    // The handler's own refusal before acting is answered here.
    let origin = format!("Origin: {}\r\n", fixture.proxy.origin());
    let mut stream = fixture.connect("POST", login, &format!("{origin}Content-Length: 9\r\n"));
    stream.write_all(b"bad-state").unwrap();
    assert!(Answer::read(stream).refused_natively());
    assert_eq!(SIGN_IN_CALLS.load(Ordering::SeqCst), 1);

    // From the proxy's page: answered here, and the new session goes into the
    // jar, never to the page.
    let mut stream = fixture.connect("POST", login, &format!("{origin}Content-Length: 2\r\n"));
    stream.write_all(b"{}").unwrap();
    let answer = Answer::read(stream);
    assert!(!answer.refused_natively());
    assert_eq!(answer.json()["action"], "auth.login");
    assert!(answer.header("set-cookie").is_none());
    assert_eq!(fixture.jar.current(now_ms()), Some(minted));
    assert_eq!(SIGN_IN_CALLS.load(Ordering::SeqCst), 2);
    // A value no sign-out carried: the built-in route admits it.
    let answer = fixture.get(visual);
    assert_eq!(answer.status, 200);
    assert!(!answer.refused_natively());

    // A route that declares the admission without its answer is refused.
    assert!(fixture
        .call("POST", "/api/codevalanche-desktop/fn-stop", &origin)
        .refused_natively());
    assert_eq!(
        fixture.relays(),
        BTreeMap::from([
            ("extension_pre_session", 1),
            ("session_absent", 1),
            ("sign_in_state", 1),
        ])
    );
    assert_eq!(
        fixture.answers(),
        BTreeMap::from([("fn_sign_in", 2), ("visual_frame", 1)])
    );
    let sent: Vec<_> = fixture.upstream.bodies().into_iter().filter(|body| !body.is_empty()).collect();
    // Nothing it read, nor the refused foreign body, reaches Node.
    assert!(sent.is_empty(), "a body reached Node");
}

static SIGN_OUT_CALLS: AtomicUsize = AtomicUsize::new(0);

/// A sign-out route: admitted with the value from before its own fence, it
/// answers the deletion unless asked to keep the value.
struct FnSignOut;
impl ExtensionHandler for FnSignOut {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("POST", "auth.logout")]
    }
    fn matches(&self, path: &str) -> bool {
        path == "/api/codevalanche/auth/fn-logout"
    }
    fn max_body(&self, _: &http::Method, _: &'static str) -> usize {
        16
    }
    fn revokes_session(&self, _: &http::Method, _: &'static str) -> bool {
        true
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        if request.body == b"decline" {
            return Err("sign_out_declines");
        }
        SIGN_OUT_CALLS.fetch_add(1, Ordering::SeqCst);
        let deletion = (request.body != b"keep")
            .then(|| "codevalanche_session=; Path=/; Max-Age=0; HttpOnly".to_owned());
        Ok(json_answer(
            200,
            json!({ "tenant": request.session.tenant_id }),
            deletion,
        ))
    }
}

#[test]
fn a_sign_out_route_is_admitted_with_the_value_its_own_fence_covers() {
    let profile = Profile::new();
    with_account_mirror(&profile);
    let logout = "/api/codevalanche/auth/fn-logout";
    let visual = "/api/codevalanche-desktop/visual-frame";
    let start = |cookie: Option<String>| {
        with_routes(
            &profile,
            accounts_with(cookie),
            vec![ExtensionRoute { name: "fn_sign_out", handler: Arc::new(FnSignOut) }],
        )
    };

    // Declining before acting is refused, the body stays here, and the fence stays.
    let fixture = start(Some(account_cookie(now_ms())));
    assert!(!fixture.get(visual).refused_natively());
    assert!(send_sized(&fixture, "POST", logout, b"decline").refused_natively());
    assert!(fixture.get(visual).refused_natively());
    assert_eq!(
        fixture.relays(),
        BTreeMap::from([("session_fenced", 1), ("sign_out_declines", 1)])
    );
    let sent = |fixture: &Fixture| {
        fixture.upstream.bodies().into_iter().filter(|body| !body.is_empty()).collect::<Vec<_>>()
    };
    assert!(sent(&fixture).is_empty(), "the declined body reached Node");

    // Answered with the deletion: the jar is empty, and the sign-out never
    // reached Node.
    let fixture = start(Some(account_cookie(now_ms())));
    assert!(!fixture.get(visual).refused_natively());
    let answer = send_sized(&fixture, "POST", logout, b"{}");
    assert!(!answer.refused_natively());
    assert!(answer.json()["tenant"].as_str().is_some_and(|tenant| !tenant.is_empty()));
    assert!(answer.header("set-cookie").is_none());
    assert_eq!(fixture.jar.current(now_ms()), None);
    assert!(fixture.get(visual).refused_natively());
    assert_eq!(fixture.relays(), BTreeMap::from([("session_absent", 1)]));
    assert!(fixture.upstream.requests().is_empty(), "a request reached Node");

    // Answered without the deletion: the value it carried stays fenced.
    let fixture = start(Some(account_cookie(now_ms())));
    assert!(!send_sized(&fixture, "POST", logout, b"keep").refused_natively());
    assert!(fixture.jar.current(now_ms()).is_some());
    assert!(fixture.get(visual).refused_natively());
    assert_eq!(fixture.relays(), BTreeMap::from([("session_fenced", 1)]));

    // A value an earlier sign-out already fenced is not admitted again.
    let fixture = start(Some(account_cookie(now_ms())));
    drop(fixture.jar.fence_revocation());
    assert!(send_sized(&fixture, "POST", logout, b"{}").refused_natively());
    // Signed out: refused.
    let signed_out = start(None);
    assert!(send_sized(&signed_out, "POST", logout, b"{}").refused_natively());
    assert_eq!(fixture.relays(), BTreeMap::from([("session_fenced", 1)]));
    assert_eq!(signed_out.relays(), BTreeMap::from([("session_absent", 1)]));
    assert_eq!(SIGN_OUT_CALLS.load(Ordering::SeqCst), 2);
}
