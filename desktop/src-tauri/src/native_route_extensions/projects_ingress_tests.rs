//! The Projects native route behind the proxy (FN-1), moved here from the
//! standalone `tests/rust/fn1-ingress` harness once the proxy it compiled
//! needed the whole shell.
use crate::{
    native_route_extensions::{artifact_versions, projects::{self, ProjectsIngress}},
    proxy::http_ingress::{
        extensions::{ExtensionHandler, ExtensionRequest, ExtensionTable},
        session::{AdmittedSession, SessionSource},
    },
};
use codevalanche_projects::ProjectsContext;
use http::{HeaderMap, Method, Uri};
use serde_json::Value;
use std::{collections::HashMap, path::PathBuf};

// Reuse the domain's host fixture, including its authority and failure
// checks. Only the fixture is included: the domain's own route tests run in
// codevalanche-projects. Fixture runtime owners are never installed in the
// production build.
mod domain {
    use codevalanche_projects::{
        http::*, recovery::RecoveryHost, ProjectsContext, ProjectsError, ProjectsResult,
    };
    use serde_json::{json, Value};
    use std::path::{Path, PathBuf};
    include!("../../../native/rust/codevalanche-projects/tests/support/projects_host.rs");
    pub fn host() -> std::sync::Arc<dyn NativeProjectsHost + Send + Sync> {
        std::sync::Arc::new(Host { deny: false })
    }
    pub fn denied_host() -> std::sync::Arc<dyn NativeProjectsHost + Send + Sync> {
        std::sync::Arc::new(Host { deny: true })
    }
    pub fn admissions() -> Vec<ProjectsRequest> {
        INGRESS_ADMISSIONS.with(|v| v.borrow().clone())
    }
}

fn session() -> AdmittedSession {
    AdmittedSession {
        tenant_id: "local-dev".into(),
        user_id: "local-user".into(),
        provider: "codevalanche-desktop".into(),
        source: SessionSource::LocalDev,
        jti: "test-only".into(),
        issued_at_ms: 1,
        expires_at_ms: i64::MAX,
        source_version: None,
        account_subject: None,
    }
}
fn setup() -> (tempfile::TempDir, ProjectsIngress) {
    let parent =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .ancestors()
            .nth(2)
            .unwrap()
            .join(".fn1-tools/test-profiles");
    std::fs::create_dir_all(&parent).unwrap();
    let tmp = tempfile::tempdir_in(parent).unwrap();
    let ctx = ProjectsContext {
        storage_root: tmp.path().join("Projects"),
        profile_dir: tmp.path().join("profile"),
        home_dir: tmp.path().join("home"),
        tenant_id: "never-from-environment".into(),
        owner_id: "never-from-environment".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
        authorization: None,
    };
    std::fs::create_dir_all(&ctx.home_dir).unwrap();
    (tmp, ProjectsIngress::new(ctx, domain::host()))
}
fn call(
    adapter: &ProjectsIngress,
    method: Method,
    uri: &str,
    body: &[u8],
) -> (u16, Vec<(String, String)>, Vec<u8>) {
    call_with_id(adapter, method, uri, body, "ingress-test")
}
fn call_with_id(
    adapter: &ProjectsIngress,
    method: Method,
    uri: &str,
    body: &[u8],
    id: &str,
) -> (u16, Vec<(String, String)>, Vec<u8>) {
    let uri: Uri = uri.parse().unwrap();
    let mut headers = HeaderMap::new();
    headers.insert("x-request-id", id.parse().unwrap());
    headers.insert("content-type", "application/json".parse().unwrap());
    let session = session();
    let result = adapter
        .serve(&ExtensionRequest {
            method: &method,
            uri: &uri,
            headers: &headers,
            action: "",
            session: &session,
            body,
        })
        .unwrap();
    (result.status, result.headers, result.body)
}

#[test]
fn mutation_request_ids_follow_the_existing_normalization_contract() {
    for (header, expected) in [
        (" invalid id ", "trusted-request"),
        ("\t req_valid:123 \t", "req_valid:123"),
    ] {
        let (tmp, adapter) = setup();
        let result = call_with_id(
            &adapter,
            Method::POST,
            "/api/codevalanche/workspaces",
            br#"{"name":"Request metadata"}"#,
            header,
        );
        assert_eq!(result.0, 201, "{}", String::from_utf8_lossy(&result.2));
        let workspace: Value = serde_json::from_slice(&result.2).unwrap();
        let id = workspace["workspace"]["id"].as_str().unwrap();
        let activity = codevalanche_projects::fs::read_json(
            &tmp.path()
                .join("Projects/local-dev")
                .join(id)
                .join(".creator/activity.json"),
        )
        .unwrap();
        let entries = activity["entries"].as_array().unwrap();
        assert!(!entries.is_empty());
        assert!(
            entries.iter().all(|entry| entry["requestId"] == expected),
            "{activity}"
        );
    }
}

#[test]
fn one_registration_is_default_off_and_requires_real_native_services() {
    let rows = crate::native_route_extensions::REGISTERED;
    assert_eq!(rows.iter().filter(|r| r.name == "projects").count(), 1);
    assert!(ExtensionTable::from_values(rows, &HashMap::new())
        .routes
        .is_empty());
    assert!(projects::build(&HashMap::new()).is_none());
}
#[test]
fn every_domain_path_has_a_direct_owner_and_body_limits_are_explicit() {
    let (_tmp, adapter) = setup();
    for route in codevalanche_projects::http::ROUTES {
        let path = route
            .path
            .replace("[workspaceId]", "cws_fixture")
            .replace("[snapshotId]", "cwsnap_fixture");
        assert!(adapter.matches(&path), "{}", route.path);
        for method in route.allowed_methods() {
            assert!(adapter.methods().iter().any(|(m, _)| *m == method));
        }
    }
    assert!(!adapter.matches("/api/codevalanche/workspaces/cws_fixture/runs"));
    assert_eq!(adapter.max_body(&Method::POST, ""), 14 * 1024 * 1024);
    assert_eq!(adapter.max_body(&Method::PUT, ""), 1024 * 1024);
    assert_eq!(adapter.max_body(&Method::PATCH, ""), 1024 * 1024);
    assert_eq!(adapter.max_body(&Method::GET, ""), 0);
}
#[test]
fn readiness_creates_projects_natively_and_head_options_preserve_empty_bodies() {
    let (tmp, adapter) = setup();
    let result = call(&adapter, Method::GET, "/api/readiness", b"");
    assert_eq!(result.0, 200);
    let body: Value = serde_json::from_slice(&result.2).unwrap();
    assert_eq!(body["checks"][0]["status"], "pass");
    assert!(tmp.path().join("Projects").is_dir());
    assert!(call(&adapter, Method::HEAD, "/api/readiness", b"")
        .2
        .is_empty());
    let options = call(
        &adapter,
        Method::OPTIONS,
        "/api/codevalanche/workspaces",
        b"",
    );
    assert_eq!(options.0, 204);
    assert!(options.2.is_empty());
    assert!(options
        .1
        .iter()
        .any(|(k, v)| k == "allow" && v.contains("POST")));
}
#[test]
fn malformed_json_does_not_create_a_workspace_or_relay_after_dispatch() {
    let (tmp, adapter) = setup();
    let result = call(&adapter, Method::POST, "/api/codevalanche/workspaces", b"{");
    assert_eq!(result.0, 400);
    let body: Value = serde_json::from_slice(&result.2).unwrap();
    assert_eq!(body["error"], "Invalid workspace request");
    assert_eq!(body["issues"][0]["code"], "invalid_json");
    assert!(!tmp.path().join("Projects").exists());
}
#[test]
fn query_decoding_retains_the_first_value_like_url_search_params_get() {
    let (tmp, adapter) = setup();
    let home = tmp.path().join("home");
    let valid = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("path", home.to_str().unwrap())
        .finish();
    let invalid = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("path", tmp.path().join("absent").to_str().unwrap())
        .finish();
    let first = call(
        &adapter,
        Method::GET,
        &format!("/api/codevalanche-desktop/folders?{valid}&{invalid}"),
        b"",
    );
    let second = call(
        &adapter,
        Method::GET,
        &format!("/api/codevalanche-desktop/folders?{invalid}&{valid}"),
        b"",
    );
    assert_eq!(first.0, 200);
    assert_eq!(second.0, 400);
}

#[test]
fn native_admission_sees_the_actual_body_once_before_dispatch() {
    let (_tmp, adapter) = setup();
    let before = domain::admissions().len();
    let payload = br#"{"conversationId":"conversation-deleted","composerDraft":"kept"}"#;
    call(
        &adapter,
        Method::PATCH,
        "/api/codevalanche/workspaces/cws_fixture/studio-ui-state",
        payload,
    );
    let requests = domain::admissions();
    assert_eq!(
        requests.len(),
        before + 1,
        "rate-limit admission must not run twice"
    );
    assert_eq!(
        requests.last().unwrap().body["conversationId"],
        "conversation-deleted"
    );
    assert_eq!(
        requests
            .last()
            .unwrap()
            .headers
            .get("content-type")
            .map(String::as_str),
        Some("application/json")
    );
}

#[test]
fn non_object_recovery_bodies_keep_the_public_object_error() {
    let (_tmp, adapter) = setup();
    for bytes in [b"null".as_slice(), b"[]", b"\"x\"", b"1"] {
        let result = call(
            &adapter,
            Method::POST,
            "/api/codevalanche-desktop/session-recovery/continue",
            bytes,
        );
        assert_eq!(result.0, 400);
        let response: Value = serde_json::from_slice(&result.2).unwrap();
        assert_eq!(
            response,
            serde_json::json!({"ok":false,"error":"Invalid request body"})
        );
    }
}

#[test]
fn unicode_whitespace_recovery_body_uses_the_allow_empty_contract() {
    let (_tmp, adapter) = setup();
    let empty = call(
        &adapter,
        Method::POST,
        "/api/codevalanche-desktop/session-recovery/continue",
        b"",
    );
    for bytes in ["\u{a0}".as_bytes(), "\u{feff}".as_bytes()] {
        assert_eq!(
            call(
                &adapter,
                Method::POST,
                "/api/codevalanche-desktop/session-recovery/continue",
                bytes
            ),
            empty
        );
    }
}

#[test]
fn known_endpoint_limit_precedes_parsing_an_oversized_malformed_post() {
    let (_tmp, adapter) = setup();
    let bytes = vec![b'{'; 1024 * 1024 + 1];
    let result = call(
        &adapter,
        Method::POST,
        "/api/codevalanche/workspaces/cws_fixture/files/operation",
        &bytes,
    );
    assert_eq!(result.0, 413);
}
#[test]
fn admitted_identity_replaces_environment_identity_on_real_creation() {
    let (tmp, adapter) = setup();
    let result = call(
        &adapter,
        Method::POST,
        "/api/codevalanche/workspaces",
        br#"{"name":"Transport fixture","templateId":"general_code_project"}"#,
    );
    assert_eq!(result.0, 201, "{}", String::from_utf8_lossy(&result.2));
    let response: Value = serde_json::from_slice(&result.2).unwrap();
    assert_eq!(response["workspace"]["tenantId"], "local-dev");
    let id = response["workspace"]["id"].as_str().unwrap();
    let manifest = codevalanche_projects::fs::read_json(
        &tmp.path()
            .join("Projects/local-dev")
            .join(id)
            .join(".creator/workspace.json"),
    )
    .unwrap();
    assert_eq!(manifest["ownerId"], "local-user");
    assert_eq!(manifest["tenantId"], "local-dev");
    assert!(!tmp.path().join("Projects/never-from-environment").exists());
}

#[test]
fn live_authorization_refusal_precedes_malformed_json() {
    let (tmp, _) = setup();
    let ctx = ProjectsContext {
        storage_root: tmp.path().join("Projects"),
        profile_dir: tmp.path().join("profile"),
        home_dir: tmp.path().join("home"),
        tenant_id: String::new(),
        owner_id: String::new(),
        now: String::new(),
        authorization: None,
    };
    let adapter = ProjectsIngress::new(ctx, domain::denied_host());
    let result = call(&adapter, Method::POST, "/api/codevalanche/workspaces", b"{");
    assert_eq!(result.0, 403);
    assert!(!tmp.path().join("Projects").exists());
}

#[test]
fn request_json_uses_fetch_utf8_replacement_and_ignores_the_initial_bom() {
    let (_tmp, adapter) = setup();
    let mut body = b"\xef\xbb\xbf{\"name\":\"Bad ".to_vec();
    body.push(0xff);
    body.extend_from_slice(b" byte\",\"templateId\":\"general_code_project\"}");
    let result = call(
        &adapter,
        Method::POST,
        "/api/codevalanche/workspaces",
        &body,
    );
    assert_eq!(result.0, 201, "{}", String::from_utf8_lossy(&result.2));
    let response: Value = serde_json::from_slice(&result.2).unwrap();
    assert_eq!(response["workspace"]["name"], "Bad \u{fffd} byte");
}

#[test]
fn studio_malformed_json_preserves_its_public_error_and_cache_policy() {
    let (_tmp, adapter) = setup();
    let result = call(
        &adapter,
        Method::PATCH,
        "/api/codevalanche/workspaces/cws_fixture/studio-ui-state",
        b"{",
    );
    assert_eq!(result.0, 400);
    let response: Value = serde_json::from_slice(&result.2).unwrap();
    assert_eq!(response["error"], "Invalid Studio UI state update.");
    assert!(!result.1.iter().any(|(k, _)| k == "cache-control"));
}

mod proxy_contract {
    use crate::{
        proxy::host_capability_for_origin as host_capability,
        proxy::{
            cookies::{SessionAuthority, SessionCookieJar},
            http_ingress::{extensions::ExtensionRoute, HttpIngress, NativeRoutesConfig},
            AuthenticatedProxy, ProxyConfig,
        },
    };
    use std::{
        collections::BTreeMap,
        fs,
        io::{BufRead, BufReader, Read, Write},
        net::TcpStream,
        path::PathBuf,
        process::{Child, Command, Stdio},
        sync::Arc,
        time::Duration,
    };
    const SECRET: &str = "fn1-http-only-temporary-profile-secret";
    struct Node(Child);
    impl Drop for Node {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    struct Rig {
        proxy: AuthenticatedProxy,
        ingress: Arc<HttpIngress>,
        receipts: PathBuf,
        _node: Node,
        _profile: tempfile::TempDir,
    }
    impl Rig {
        fn start(adapter: Option<super::ProjectsIngress>) -> Self {
            let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../..")
                .canonicalize()
                .unwrap();
            let profile = tempfile::tempdir_in(repo.join(".fn1-tools/test-profiles")).unwrap();
            fs::create_dir_all(profile.path().join("profile")).unwrap();
            let receipts = profile.path().join("node-http.jsonl");
            fs::write(&receipts, b"").unwrap();
            let script = "import http from 'node:http';import fs from 'node:fs';const log=process.argv[1];http.createServer((req,res)=>{req.resume();req.on('end',()=>{fs.appendFileSync(log,JSON.stringify({method:req.method,path:req.url})+'\\n');res.end('node')})}).listen(0,'127.0.0.1',function(){console.log(this.address().port)})";
            // The worktree launcher (audit/FN-1.md) wins when present; a Linux or
            // CI checkout without it uses the pinned CODEVALANCHE_TEST_NODE.
            let launcher = repo.join(".fn1-tools/node.exe");
            let node = if launcher.is_file() {
                launcher
            } else {
                std::env::var_os("CODEVALANCHE_TEST_NODE")
                    .map(PathBuf::from)
                    .filter(|node| node.is_file())
                    .unwrap_or(launcher)
            };
            let mut command = Command::new(node);
            command
                .args(["--input-type=module", "-e", script])
                .arg(&receipts)
                .env_clear()
                .env("TEMP", profile.path())
                .env("TMP", profile.path())
                .env("TMPDIR", profile.path())
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            // OpenSSL needs the Windows system directory to initialize CSPRNG;
            // no user profile, credentials or provider variables are inherited.
            if let Some(root) = std::env::var_os("SystemRoot") {
                command.env("SystemRoot", root);
            }
            let child = command.spawn().unwrap();
            let mut node = Node(child);
            let mut port = String::new();
            BufReader::new(node.0.stdout.take().unwrap())
                .read_line(&mut port)
                .unwrap();
            if port.trim().parse::<u16>().is_err() {
                let mut error = String::new();
                node.0
                    .stderr
                    .take()
                    .unwrap()
                    .read_to_string(&mut error)
                    .unwrap();
                panic!("Node observer failed before listen: {error}");
            }
            let upstream = format!("http://127.0.0.1:{}", port.trim());
            let kernel = profile.path().join("kernel-host");
            fs::write(&kernel, b"").unwrap();
            let standalone = profile.path().join("app");
            fs::create_dir_all(&standalone).unwrap();
            let environment = BTreeMap::from([
                ("NODE_ENV".into(), "production".into()),
                (
                    "CODEVALANCHE_IDENTITY_ADAPTER".into(),
                    "desktop-cookie".into(),
                ),
                ("CODEVALANCHE_SESSION_SECRET".into(), SECRET.into()),
                (
                    "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".into(),
                    kernel.to_str().unwrap().into(),
                ),
                (
                    "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
                    profile.path().join("profile").to_str().unwrap().into(),
                ),
                (
                    "CODEVALANCHE_WORKSPACE_ROOT".into(),
                    profile.path().join("Projects").to_str().unwrap().into(),
                ),
                ("CODEVALANCHE_DESKTOP_RUST_PROJECTS".into(), "1".into()),
                (
                    if cfg!(windows) { "USERPROFILE" } else { "HOME" }.into(),
                    profile.path().to_str().unwrap().into(),
                ),
            ]);
            let mut native =
                NativeRoutesConfig::from_values(Some("1"), &environment, Some(&standalone))
                    .unwrap();
            if let Some(adapter) = adapter {
                native.extensions.routes.push(ExtensionRoute {
                    name: "projects",
                    handler: Arc::new(adapter),
                });
            }
            let ingress = HttpIngress::from_values(Some("1"), &environment)
                .unwrap()
                .with_native_routes(Some(native));
            let config =
                ProxyConfig::new(upstream, "a".repeat(64)).with_http_ingress(Some(ingress.clone()));
            let proxy = AuthenticatedProxy::start(
                config,
                Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(SECRET))),
            )
            .unwrap();
            Self {
                proxy,
                ingress,
                receipts,
                _node: node,
                _profile: profile,
            }
        }
        fn call(&self, method: &str, path: &str, body: &[u8]) -> (u16, Vec<u8>) {
            let mut stream =
                TcpStream::connect(self.proxy.origin().trim_start_matches("http://")).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(20)))
                .unwrap();
            write!(stream, "{method} {path} HTTP/1.1\r\nHost: {}\r\nx-codevalanche-proxy-host-capability: {}\r\nSec-Fetch-Site: same-origin\r\nx-request-id: fn1-http\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", self.proxy.origin().trim_start_matches("http://"), host_capability(self.proxy.origin()).unwrap(), body.len()).unwrap();
            stream.write_all(body).unwrap();
            let mut answer = Vec::new();
            stream.read_to_end(&mut answer).unwrap();
            let split = answer.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
            (
                std::str::from_utf8(&answer[9..12])
                    .unwrap()
                    .parse()
                    .unwrap(),
                answer[split + 4..].to_vec(),
            )
        }
        fn node_count(&self) -> usize {
            fs::read_to_string(&self.receipts).unwrap().lines().count()
        }
    }

    #[test]
    fn projects_requests_cross_the_production_proxy_without_upstream_replay() {
        let (_temporary, adapter) = super::setup();
        let fixture = Rig::start(Some(adapter));
        // Since 4573255777 the proxy forwards nothing to Node: an unknown path
        // is refused natively. The Node observer stays the upstream, so any
        // request that reached it would be counted.
        assert_eq!(
            fixture
                .call("GET", "/api/codevalanche/ownership-control", b"")
                .1,
            b"native_route_not_found"
        );
        let list = fixture.call("GET", "/api/codevalanche/workspaces", b"");
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&list.1).unwrap()["ok"],
            true
        );
        let body = br#"{"name":"HTTP fixture","templateId":"general_code_project"}"#;
        let answer = fixture.call("POST", "/api/codevalanche/workspaces", body);
        assert_eq!(answer.0, 201, "{}", String::from_utf8_lossy(&answer.1));
        let id = serde_json::from_slice::<serde_json::Value>(&answer.1).unwrap()["workspace"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let status = fixture.call(
            "GET",
            &format!("/api/codevalanche/workspaces/{id}/files/status?path=README.md"),
            b"",
        );
        assert_eq!(status.0, 200, "{}", String::from_utf8_lossy(&status.1));
        assert_eq!(fixture.node_count(), 0, "a Projects request reached Node");
        assert_eq!(
            fixture
                .ingress
                .native_routes()
                .unwrap()
                .answers
                .snapshot()
                .get("projects"),
            Some(&3)
        );
    }

    #[test]
    fn without_the_projects_owner_projects_routes_are_refused_and_never_reach_node() {
        let fixture = Rig::start(None);
        for route in codevalanche_projects::http::ROUTES {
            let path = route
                .path
                .replace("[workspaceId]", "cws_preflight")
                .replace("[snapshotId]", "cwsnap_preflight");
            let answer = fixture.call("GET", &path, b"");
            assert_eq!(answer.0, 404, "{}", route.path);
            assert_eq!(answer.1, b"native_route_not_found", "{}", route.path);
        }
        assert_eq!(fixture.node_count(), 0);
        assert_eq!(
            fixture
                .ingress
                .native_routes()
                .unwrap()
                .answers
                .snapshot()
                .get("projects"),
            None
        );
    }

    const MEBIBYTE: usize = 1024 * 1024;

    impl Rig {
        /// One request whose body waits until the route asks for it, so a body
        /// refused by its declared length is a clean answer and never a reset
        /// connection. Without `body`, the answer 100 says that it was asked for.
        fn exchange(&self, method: &str, path: &str, length: usize, body: Option<&[u8]>) -> (u16, Vec<u8>) {
            let expect = if length > 0 { "\r\nExpect: 100-continue" } else { "" };
            self.framed(method, path, &format!("Content-Length: {length}{expect}"), body)
        }
        /// The same body in one chunk, without a declared length.
        fn exchange_chunked(&self, method: &str, path: &str, body: &[u8]) -> (u16, Vec<u8>) {
            let mut chunk = format!("{:x}\r\n", body.len()).into_bytes();
            chunk.extend_from_slice(body);
            chunk.extend_from_slice(b"\r\n0\r\n\r\n");
            self.framed(method, path, "Transfer-Encoding: chunked\r\nExpect: 100-continue", Some(&chunk))
        }
        fn framed(&self, method: &str, path: &str, framing: &str, body: Option<&[u8]>) -> (u16, Vec<u8>) {
            let host = self.proxy.origin().trim_start_matches("http://");
            let mut stream = TcpStream::connect(host).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(180))).unwrap();
            write!(stream, "{method} {path} HTTP/1.1\r\nHost: {host}\r\nx-codevalanche-proxy-host-capability: {}\r\nSec-Fetch-Site: same-origin\r\nContent-Type: application/json\r\n{framing}\r\nConnection: close\r\n\r\n", host_capability(self.proxy.origin()).unwrap()).unwrap();
            let mut answer = Vec::new();
            let mut byte = [0u8; 1];
            while !answer.ends_with(b"\r\n\r\n") {
                stream.read_exact(&mut byte).unwrap();
                answer.push(byte[0]);
            }
            if answer.starts_with(b"HTTP/1.1 100") {
                let Some(body) = body else {
                    return (100, Vec::new());
                };
                stream.write_all(body).unwrap();
                answer.clear();
            }
            stream.read_to_end(&mut answer).unwrap();
            let split = answer.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
            (
                std::str::from_utf8(&answer[9..12]).unwrap().parse().unwrap(),
                answer[split + 4..].to_vec(),
            )
        }
    }

    /// Opens a text file as the editor does, saves it with one letter changed,
    /// and requires exactly those bytes on disk and when it is opened again.
    /// Returns the size of the save request.
    fn open_change_and_save(original: &[u8], at: usize, letter: u8) -> usize {
        let (temporary, adapter) = super::setup();
        let fixture = Rig::start(Some(adapter));
        let created = fixture.call(
            "POST",
            "/api/codevalanche/workspaces",
            br#"{"name":"Large file","templateId":"general_code_project"}"#,
        );
        assert_eq!(created.0, 201, "{}", String::from_utf8_lossy(&created.1));
        let created: serde_json::Value = serde_json::from_slice(&created.1).unwrap();
        let id = created["workspace"]["id"].as_str().unwrap();
        let file = temporary.path().join("Projects/local-dev").join(id).join("large.txt");
        fs::write(&file, original).unwrap();

        let files = format!("/api/codevalanche/workspaces/{id}/files");
        let open = || {
            let answer = fixture.exchange("GET", &format!("{files}?path=large.txt"), 0, None);
            assert_eq!(answer.0, 200, "the file did not open as text");
            let answer: serde_json::Value = serde_json::from_slice(&answer.1).unwrap();
            answer["content"].as_str().unwrap().to_owned()
        };
        let opened = open();
        assert!(opened.as_bytes() == original, "the opened text differs from the file");

        let mut changed = opened.into_bytes();
        assert_ne!(changed[at], letter);
        changed[at] = letter;
        let changed = String::from_utf8(changed).unwrap();
        let body = serde_json::to_vec(&serde_json::json!({
            "path": "large.txt",
            "content": changed,
            "expectedPreviousContentSha256": codevalanche_projects::files::tree::hash(original),
        }))
        .unwrap();
        let saved = fixture.exchange("PUT", &files, body.len(), Some(&body));
        assert_eq!(saved.0, 200, "{}", String::from_utf8_lossy(&saved.1));
        assert!(fs::read(&file).unwrap() == changed.as_bytes(), "the saved bytes differ");
        assert!(open() == changed, "the reopened text differs");
        body.len()
    }

    #[test]
    fn a_two_mebibyte_text_file_opens_and_saves() {
        let mut text = "one line of a long text file\n".repeat(2 * MEBIBYTE / 29 + 1).into_bytes();
        text.truncate(2 * MEBIBYTE);
        // The first letter of a line in the middle.
        open_change_and_save(&text, 29 * 36_000, b'O');
    }

    #[test]
    fn the_largest_text_file_that_opens_also_saves_when_json_escapes_every_byte() {
        // 64-byte lines of quotes and backslashes: two bytes each once escaped.
        let line = format!("{}\"\n", "\"\\".repeat(31));
        assert_eq!(line.len(), 64);
        let text = line.repeat(5 * MEBIBYTE / 64).into_bytes();
        assert_eq!(text.len() as u64, codevalanche_projects::files::tree::MAX_BYTES);
        let request = open_change_and_save(&text, 64 * 40_000, b'\\');
        assert!(request > 10 * MEBIBYTE, "{request}");
    }

    #[test]
    fn a_multi_byte_text_file_near_the_size_that_opens_saves() {
        let line = "\u{219}ir \u{6f22}\u{5b57} \u{1f642} x\n";
        let text = line.repeat(5 * MEBIBYTE / line.len()).into_bytes();
        open_change_and_save(&text, line.len() * 100_000 + line.len() - 2, b'y');
    }

    #[test]
    fn a_large_file_save_without_a_declared_length_keeps_the_same_bounds() {
        let (temporary, adapter) = super::setup();
        let fixture = Rig::start(Some(adapter));
        let created = fixture.call("POST", "/api/codevalanche/workspaces", br#"{"name":"Chunked","templateId":"general_code_project"}"#);
        assert_eq!(created.0, 201, "{}", String::from_utf8_lossy(&created.1));
        let created: serde_json::Value = serde_json::from_slice(&created.1).unwrap();
        let id = created["workspace"]["id"].as_str().unwrap();
        let path = format!("/api/codevalanche/workspaces/{id}/files");
        let content = "a long line\n".repeat(2 * MEBIBYTE / 12);
        let save = |fields: serde_json::Value| fixture.exchange_chunked("PUT", &path, &serde_json::to_vec(&fields).unwrap());
        let refused = save(serde_json::json!({"path":"chunked.txt","content":"a","expectedPreviousContentSha256":"absent","extra":"a".repeat(MEBIBYTE)}));
        assert_eq!(refused.0, 413, "{}", String::from_utf8_lossy(&refused.1));
        let file = temporary.path().join("Projects/local-dev").join(id).join("chunked.txt");
        assert!(!file.exists());
        let saved = save(serde_json::json!({"path":"chunked.txt","content":content,"expectedPreviousContentSha256":"absent"}));
        assert_eq!(saved.0, 200, "{}", String::from_utf8_lossy(&saved.1));
        assert!(fs::read(&file).unwrap() == content.as_bytes(), "the saved bytes differ");
    }

    #[test]
    fn a_file_save_over_the_size_that_opens_is_still_refused() {
        let (_temporary, adapter) = super::setup();
        let path = "/api/codevalanche/workspaces/cws_fixture/files";
        let save = |fields: serde_json::Value| {
            super::call(&adapter, super::Method::PUT, path, &serde_json::to_vec(&fields).unwrap()).0
        };
        assert_eq!(save(serde_json::json!({"path":"large.txt","content":"a".repeat(5 * MEBIBYTE + 1),"expectedPreviousContentSha256":"absent"})), 413);
        // Only the text of the file may pass the ordinary bound.
        assert_eq!(save(serde_json::json!({"path":"small.txt","content":"a","expectedPreviousContentSha256":"absent","extra":"a".repeat(MEBIBYTE)})), 413);
        assert_eq!(save(serde_json::json!({"path":"large.txt","content":"a".repeat(2 * MEBIBYTE),"expectedPreviousContentSha256":"absent","extra":"a".repeat(MEBIBYTE)})), 413);
        assert_eq!(save(serde_json::json!({"path":"none.txt","expectedPreviousContentSha256":"absent","extra":"a".repeat(MEBIBYTE)})), 413);
        assert_eq!(save(serde_json::json!({"path":"list.txt","content":["a".repeat(MEBIBYTE)],"expectedPreviousContentSha256":"absent"})), 413);
        assert_eq!(super::call(&adapter, super::Method::PUT, path, &vec![b'{'; MEBIBYTE + 1]).0, 413);
        // At the door, refused by the declared length, before a byte is read.
        let (_temporary, adapter) = super::setup();
        let fixture = Rig::start(Some(adapter));
        let ceiling = crate::proxy::http_ingress::extensions::BODY_CEILING;
        assert_eq!(fixture.exchange("PUT", path, ceiling + 1, None).0, 413);
        // A project or a snapshot whose id is "files" is not the files route.
        for other in [
            "/api/codevalanche/workspaces/files",
            "/api/codevalanche/workspaces/cws_fixture/snapshots/files",
        ] {
            assert_eq!(fixture.exchange("PUT", other, MEBIBYTE + 1, None).0, 413, "{other}");
        }
    }

    #[test]
    fn every_other_projects_change_keeps_its_one_mebibyte_bound() {
        let (_temporary, adapter) = super::setup();
        let (_other, served) = super::setup();
        let fixture = Rig::start(Some(served));
        let oversized = vec![b' '; MEBIBYTE + 1];
        let mut checked = 0;
        for route in codevalanche_projects::http::ROUTES {
            let path = route
                .path
                .replace("[workspaceId]", "cws_fixture")
                .replace("[snapshotId]", "cwsnap_fixture");
            for method in route.allowed_methods() {
                if !["POST", "PUT", "PATCH", "DELETE"].contains(&method)
                    || (method == "PUT" && path.ends_with("/cws_fixture/files"))
                {
                    continue;
                }
                let verb: super::Method = method.parse().unwrap();
                assert_eq!(super::call(&adapter, verb, &path, &oversized).0, 413, "{method} {path}");
                if method != "POST" {
                    assert_eq!(fixture.exchange(method, &path, MEBIBYTE, None).0, 100, "{method} {path}");
                    assert_eq!(fixture.exchange(method, &path, MEBIBYTE + 1, None).0, 413, "{method} {path}");
                }
                checked += 1;
            }
        }
        assert!(checked > 10, "{checked}");
    }
}

/// F07: the versions of one result come in at the projects' door, with a bound of their own.
#[test]
fn the_versions_of_a_result_are_answered_at_the_projects_door() {
    let (_tmp, adapter) = setup();
    let path = "/api/codevalanche/workspaces/ws_1/artifact-versions";
    assert!(adapter.matches(path) && !adapter.matches(&format!("{path}/more")));
    assert_eq!(adapter.max_body_at(path, &Method::POST, ""), artifact_versions::BODY_LIMIT);
    assert_eq!(adapter.max_body_at(path, &Method::GET, ""), 0);
    assert_eq!(adapter.max_body_at("/api/codevalanche/workspaces", &Method::POST, ""), projects::ATTACHMENT_LIMIT);
    assert_eq!(call(&adapter, Method::PUT, path, b"{}").0, 405);
}
