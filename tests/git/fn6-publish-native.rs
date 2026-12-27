use codevalanche_workspace_publishing::static_site::{detect, scan, select_assets};
use serde_json::{json, Value};
#[path = "l8-fake-http.rs"]
mod fake_http;
#[path = "l8-vercel-fake.rs"]
mod vercel_fake;
#[test]
fn html_scan_freezes_bytes_and_never_exposes_secret_values() {
    assert!(
        std::env::var_os("CARGO_TARGET_DIR").is_some(),
        "Set CARGO_TARGET_DIR to the approved external target before running native tests"
    );
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("index.html"), "<h1>Hello</h1>").unwrap();
    assert_eq!(
        serde_json::to_value(detect(dir.path()).unwrap().unwrap()).unwrap(),
        json!({"kind":"html","output":".","command":null})
    );
    let scanned = scan(dir.path(), true).unwrap();
    std::fs::write(dir.path().join("index.html"), "changed").unwrap();
    assert_eq!(scanned.files[0].content, b"<h1>Hello</h1>");
    std::fs::write(dir.path().join(".env.production"), "PASSWORD=veryprivate").unwrap();
    let scanned = scan(dir.path(), true).unwrap();
    assert_eq!(
        serde_json::to_value(&scanned.findings).unwrap(),
        json!([{"file":".env.production","line":1}])
    );
    assert!(!serde_json::to_string(&scanned.findings)
        .unwrap()
        .contains("veryprivate"));
    assert_eq!(select_assets(scanned.files).len(), 1);
}
#[test]
fn literal_next_and_exact_vite_detection_match_incumbent_contract() {
    assert!(
        std::env::var_os("CARGO_TARGET_DIR").is_some(),
        "Set CARGO_TARGET_DIR to the approved external target before running native tests"
    );
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("package.json"),
        json!({"scripts":{"build":"next build"},"dependencies":{"next":"16"}}).to_string(),
    )
    .unwrap();
    std::fs::write(
        dir.path().join("next.config.mjs"),
        "export default { output: 'export', basePath: '/garden' }",
    )
    .unwrap();
    assert_eq!(
        detect(dir.path()).unwrap().unwrap().base_path.as_deref(),
        Some("/garden")
    );
    std::fs::write(dir.path().join("next.config.ts"), "export default {}").unwrap();
    assert!(detect(dir.path()).unwrap().is_none());
}

#[test]
fn vercel_digest_and_snapshot_ignore_only_internal_sources_and_freeze_modes() {
    assert!(
        std::env::var_os("CARGO_TARGET_DIR").is_some(),
        "Set CARGO_TARGET_DIR to the approved external target before running native tests"
    );
    let source = tempfile::tempdir().unwrap();
    let private = tempfile::tempdir().unwrap();
    std::fs::write(source.path().join("index.html"), "hello").unwrap();
    let snapshot =
        codevalanche_workspace_publishing::vercel::Snapshot::prepare(source.path(), private.path())
            .unwrap();
    assert_eq!(snapshot.files, vec!["index.html"]);
    std::fs::write(source.path().join("index.html"), "changed").unwrap();
    assert_ne!(
        codevalanche_workspace_publishing::vercel::source_digest(source.path()).unwrap(),
        snapshot.digest
    );
    assert_eq!(
        std::fs::read(snapshot.folder().join("index.html")).unwrap(),
        b"hello"
    );
    std::fs::write(source.path().join("vercel.mjs"), "export default {}").unwrap();
    assert_eq!(
        codevalanche_workspace_publishing::vercel::source_digest(source.path())
            .unwrap_err()
            .code,
        "vercel_executable_config_unsupported"
    );
}
#[test]
fn vercel_machine_output_and_redaction_preserve_refusals() {
    assert!(
        std::env::var_os("CARGO_TARGET_DIR").is_some(),
        "Set CARGO_TARGET_DIR to the approved external target before running native tests"
    );
    use codevalanche_workspace_publishing::vercel::{deployment_url, safe_log};
    assert_eq!(
        deployment_url("https://site-test.vercel.app\n", "preview"),
        Some("https://site-test.vercel.app".into())
    );
    assert_eq!(
        deployment_url("Upload failed\nhttps://site-test.vercel.app", "preview"),
        None
    );
    assert_eq!(
        deployment_url("https://site-test.vercel.app/?token=bad", "preview"),
        None
    );
    let log=safe_log("vcp_\u{1b}[31mprivate_test_value password=hidden-key {\"api_key\":\"also-private\"} /workspace/src",Some("vcp_private_test_value"),"/workspace");
    assert!(!log.contains("private_test_value"));
    assert!(!log.contains("hidden-key"));
    assert!(!log.contains("also-private"));
    assert!(!log.contains("/workspace"));
}

/// n10 W76 (Windows, fn6 v17): the publish uses the canonical folder, which on
/// Windows is `\\?\C:\...`, while the build log names it as `C:\...`, with
/// `/`, in another letter case, or JSON-escaped. Every form is hidden.
#[test]
fn n10_fn6_every_windows_form_of_the_folder_is_hidden_in_the_log() {
    use codevalanche_workspace_publishing::vercel::safe_log;
    let canonical = r"\\?\C:\Users\Owner\Sites\shop";
    for shown in [
        r"C:\Users\Owner\Sites\shop\index.js",
        r"c:\users\owner\sites\SHOP\index.js",
        r"C:/Users/Owner/Sites/shop/index.js",
        r"\\?\C:\Users\Owner\Sites\shop\index.js",
        r"C:\\Users\\Owner\\Sites\\shop\\index.js",
    ] {
        let log = safe_log(&format!("Error: missing entrypoint in {shown}"), None, canonical);
        assert!(!log.to_lowercase().contains(r"users"), "{shown} -> {log}");
        assert!(log.contains("[folder]") && log.contains("index.js"), "{shown} -> {log}");
    }
    let unc = r"\\?\UNC\server\share\shop";
    let log = safe_log(r"failed in \\server\share\shop\a.js", None, unc);
    assert!(!log.contains("server"), "{log}");
    // A plain POSIX folder keeps its exact, case-sensitive match.
    assert_eq!(safe_log("/workspace/src and /Workspace/src", None, "/workspace"), "[folder]/src and /Workspace/src");
}

/// n10 W76 round 2 (Sol0 review): the folder hider itself, before the generic
/// rules, so a pass is not owed to them.
#[test]
fn n10_fn6_the_folder_hider_decodes_urls_stops_at_the_name_and_reads_unc() {
    use codevalanche_workspace_publishing::vercel::hide_folder;
    // (1) A file URL with percent-encoded characters is the same folder.
    let spaced = r"\\?\C:\work\a b";
    assert_eq!(hide_folder("at file:///C:/work/a%20b/x.js", spaced), "at file:///[folder]/x.js");
    assert_eq!(hide_folder("at file:///c%3A/work/a%20b/x.js", spaced), "at file:///[folder]/x.js");
    assert_eq!(hide_folder(r"at C:\work\a b\x.js", spaced), r"at [folder]\x.js");
    // (2) A sibling whose name starts the same is another folder.
    let app = r"\\?\C:\work\app";
    assert_eq!(
        hide_folder(r"C:/work/application/x.js, C:\work\app\y.js, C:\work\app-2\z, C:\work\APP", app),
        r"C:/work/application/x.js, [folder]\y.js, C:\work\app-2\z, [folder]"
    );
    assert_eq!(hide_folder("/workspace2/x /workspace/y in /workspace", "/workspace"), "/workspace2/x [folder]/y in [folder]");
    // (3) The UNC branch itself: the folder becomes [folder], the file stays.
    let unc = r"\\?\UNC\server\share\shop";
    assert_eq!(hide_folder(r"failed in \\server\share\shop\a.js", unc), r"failed in [folder]\a.js");
    assert_eq!(hide_folder(r"failed in \\?\UNC\server\share\shop\b.js", unc), r"failed in [folder]\b.js");
    assert_eq!(hide_folder("failed in //server/share/shop/c.js", unc), "failed in [folder]/c.js");
    assert_eq!(hide_folder(r"\\server\share\shopping\d.js", unc), r"\\server\share\shopping\d.js");
}

mod flows {
    mod reconnect {
        include!("vercel-reconnect.rs");
    }
    use super::*;
    use codevalanche_workspace_publishing::{
        vercel::{Confirmation, DeployInput, VercelPublisher},
        PublishingService, Verification,
    };
    use codevalanche_workspace_web_core::{
        Clock, CommandOutput, CommandSpec, Context, GithubAccess, NodePurpose, NodeRuntime,
        NodeRuntimeProvider, Params, ProcessService, ProjectsContext, ProjectsError, Request,
        RootGuard, RunningProcess, SecretProtector, WebResult,
    };
    use std::{
        collections::BTreeMap,
        path::{Path, PathBuf},
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        },
    };
    use crate::vercel_fake::{VercelFake, TOKEN};
    use codevalanche_workspace_publishing::vercel::Timing;
    use std::time::Duration;
    #[derive(Default)]
    struct Script {
        calls: Mutex<Vec<CommandSpec>>,
        repo: AtomicBool,
        knobs: Mutex<BTreeMap<String, Value>>,
    }
    impl Script {
        fn set(&self, key: &str, value: Value) {
            self.knobs.lock().unwrap().insert(key.into(), value);
        }
        fn value(&self, key: &str) -> Value {
            self.knobs
                .lock()
                .unwrap()
                .get(key)
                .cloned()
                .unwrap_or(Value::Null)
        }
        fn mutations(&self) -> usize {
            self.calls
                .lock()
                .unwrap()
                .iter()
                .filter(|c| {
                    c.args
                        .iter()
                        .any(|a| a == "POST" || a == "PATCH" || a == "PUT")
                        || c.args.first().is_some_and(|a| a == "deploy")
                })
                .count()
        }
    }
    impl ProcessService for Script {
        fn run(&self, spec: &CommandSpec, cancelled: &AtomicBool) -> WebResult<CommandOutput> {
            self.calls.lock().unwrap().push(spec.clone());
            if cancelled.load(Ordering::Acquire) {
                return Err(ProjectsError::new(409, "process_cancelled", "stopped"));
            }
            let a = &spec.args;
            let first = a.first().map(String::as_str).unwrap_or("");
            let endpoint = a.get(1).map(String::as_str).unwrap_or("");
            let mut status = 0;
            let mut data = json!({});
            let mut text = None;
            let mut stderr = String::new();
            if first == "auth" {
                if self.value("login") == false {
                    status = 1
                }
            } else if first == "api" && endpoint == "user" {
                data = json!({"login":self.value("account").as_str().unwrap_or("alice"),"plan":{"name":self.value("plan").as_str().unwrap_or("pro")}})
            } else if first == "api" && endpoint == "repos/alice/garden" {
                if self.value("occupied") == true || self.repo.load(Ordering::Acquire) {
                    data = json!({"id":if self.value("replaced")==true{124}else{123},"full_name":"alice/garden","private":self.value("private")==true})
                } else {
                    status = 404
                }
            } else if first == "api" && endpoint == "user/repos" {
                if self.value("createDenied") == true {
                    status = 403
                } else {
                    let body: Value = serde_json::from_slice(&spec.input).unwrap();
                    self.set("private", body["private"].clone());
                    self.repo.store(true, Ordering::Release);
                    data = json!({"id":123,"full_name":"alice/garden","private":body["private"]})
                }
            } else if endpoint.ends_with("/git/ref/heads/gh-pages") {
                data = json!({"object":{"sha":"previous"}})
            } else if endpoint.ends_with("/pages/builds/latest") {
                data = json!({"status":if self.value("online")==false{"building"}else{"built"},"commit":"commit1"})
            } else if endpoint.ends_with("/pages") && a.iter().any(|a| a == "GET") {
                data = json!({"html_url":"https://alice.github.io/garden/","source":{"branch":"gh-pages","path":"/"}});
                status = self.value("pagesStatus").as_i64().unwrap_or(0)
            } else if first == "api" && endpoint.starts_with("repos/") {
                data = json!({"sha":if endpoint.ends_with("/commits"){"commit1"}else{"blob1"}})
            } else if a.iter().any(|a| a == "build") {
                if self.value("buildFailed") == true {
                    status = 1
                } else {
                    std::fs::create_dir_all(spec.cwd.join("dist")).unwrap();
                    std::fs::write(
                        spec.cwd.join("dist/index.html"),
                        self.value("buildOutput")
                            .as_str()
                            .unwrap_or("<h1>Built</h1>"),
                    )
                    .unwrap();
                }
            } else {
                panic!("unexpected command {:?}", a)
            }
            if status != 0 && first == "api" && endpoint.starts_with("repos/") || status == 403 {
                stderr = format!("HTTP {status}")
            };
            Ok(CommandOutput {
                exit_code: Some(if status == 0 { 0 } else { 1 }),
                stdout: text.unwrap_or_else(|| data.to_string()),
                stderr,
            })
        }
        fn spawn(&self, _: &CommandSpec, _: &Path) -> WebResult<Box<dyn RunningProcess>> {
            panic!("publishing never needs a persistent Node backend")
        }
    }
    struct Generation;
    impl codevalanche_workspace_web_core::TextGeneration for Generation {
        fn generate(
            &self,
            _: &ProjectsContext,
            _: codevalanche_workspace_web_core::GenerationKind,
            _: &str,
            _: &str,
            _: &str,
            _: &AtomicBool,
        ) -> WebResult<codevalanche_workspace_web_core::GeneratedText> {
            panic!("publishing does not invoke AI")
        }
    }
    struct Guard;
    impl RootGuard for Guard {
        fn check(&self, _: &ProjectsContext, root: &Path, _: Option<&str>) -> WebResult<()> {
            codevalanche_projects::fs::assert_physical_directory(root)
        }
    }
    struct TestClock(Mutex<String>);
    impl Clock for TestClock {
        fn now(&self) -> String {
            self.0.lock().unwrap().clone()
        }
    }
    struct Nodes(PathBuf);
    impl NodeRuntimeProvider for Nodes {
        fn resolve(&self, _: NodePurpose, _: &AtomicBool) -> WebResult<NodeRuntime> {
            Ok(NodeRuntime {
                executable: self.0.clone(),
                version: "24.24.0".into(),
                managed: false,
                env: ["SystemRoot", "WINDIR"]
                    .into_iter()
                    .filter_map(|key| std::env::var(key).ok().map(|value| (key.into(), value)))
                    .collect(),
            })
        }
    }
    struct Protector;
    impl SecretProtector for Protector {
        fn seal(&self, v: &[u8]) -> WebResult<Vec<u8>> {
            Ok(v.iter().map(|b| b ^ 0xa7).collect())
        }
        fn open(&self, v: &[u8]) -> WebResult<Vec<u8>> {
            self.seal(v)
        }
    }
    struct Verify(AtomicBool);
    impl Verification for Verify {
        fn proof(&self, url: &str, proof: &str, _: &AtomicBool) -> bool {
            assert!(url.starts_with("https://alice.github.io/garden/.publish-proof.txt?v="));
            assert_eq!(proof.len(), 64);
            self.0.load(Ordering::Acquire)
        }
        fn deployment(&self, url: &str, _: &AtomicBool) -> bool {
            assert_eq!(url, "https://site-test.vercel.app");
            self.0.load(Ordering::Acquire)
        }
    }
    struct F {
        _temp: tempfile::TempDir,
        root: PathBuf,
        ctx: Context,
        script: Arc<Script>,
        service: PublishingService,
        vercel: VercelPublisher,
        api: VercelFake,
        clock: Arc<TestClock>,
    }
    fn timing() -> Timing {
        Timing {
            request: Duration::from_secs(5),
            upload: Duration::from_secs(5),
            poll: Duration::from_millis(10),
            deploy: Duration::from_secs(30),
        }
    }
    fn fixture() -> F {
        assert!(
            std::env::var_os("CARGO_TARGET_DIR").is_some(),
            "Set CARGO_TARGET_DIR to the approved external target before running native tests"
        );
        let temp = tempfile::Builder::new()
            .prefix("fn6-publish-")
            .tempdir()
            .unwrap();
        let storage = temp.path().join("projects");
        let profile = temp.path().join("profile");
        let root = storage.join("local-dev/cws_manifest_fixture");
        std::fs::create_dir_all(root.join(".creator")).unwrap();
        std::fs::create_dir(&profile).unwrap();
        std::fs::write(root.join("index.html"), "<h1>Hello</h1>").unwrap();
        let corpus: Value = serde_json::from_str(include_str!("fn1-manifest-oracle.json")).unwrap();
        let mut manifest = corpus[0]["raw"].clone();
        manifest["rootDir"] = json!(root);
        std::fs::write(root.join(".creator/workspace.json"), manifest.to_string()).unwrap();
        let node = temp.path().join("node.exe");
        std::fs::write(&node, b"synthetic node executable for command recordings").unwrap();
        let node = node.canonicalize().unwrap();
        let npm = temp.path().join("node_modules/npm/bin");
        std::fs::create_dir_all(&npm).unwrap();
        std::fs::write(npm.join("npm-cli.js"), "// synthetic npm entrypoint").unwrap();
        let script = Arc::new(Script::default());
        let verify = Arc::new(Verify(AtomicBool::new(true)));
        let clock = Arc::new(TestClock(Mutex::new("2026-10-28T00:00:00.000Z".into())));
        let ctx = Context {
            projects: ProjectsContext {
                storage_root: storage,
                profile_dir: profile,
                home_dir: temp.path().to_owned(),
                tenant_id: "local-dev".into(),
                owner_id: "local-user".into(),
                now: "2026-10-28T00:00:00.000Z".into(),
                authorization: None,
            },
            processes: script.clone(),
            nodes: Arc::new(Nodes(node)),
            github: Some(GithubAccess {
                executable: temp.path().join("synthetic-gh.exe"),
                token: "isolated-test-gh-token".into(),
            }),
            git_executable: PathBuf::from("git"),
            secrets: Some(Arc::new(Protector)),
            environment: BTreeMap::from([
                ("ANTHROPIC_API_KEY".into(), "must-not-leak".into()),
                ("NODE_OPTIONS".into(), "--require evil".into()),
            ]),
            locale: "en".into(),
            desktop_launch_token: "test-launch".into(),
            github_import_root: None,
            root_guard: Arc::new(Guard),
            clock: clock.clone(),
            generation: Arc::new(Generation),
            default_model_id: None,
        };
        let api = VercelFake::start();
        F {
            _temp: temp,
            root,
            ctx,
            script,
            service: PublishingService::with_vercel(
                verify.clone(),
                VercelPublisher::with_api(verify.clone(), &api.base(), timing()),
            ),
            vercel: VercelPublisher::with_api(verify, &api.base(), timing()),
            api,
            clock,
        }
    }
    fn route(f: &F, body: Value) -> codevalanche_workspace_web_core::Response {
        let mut req=Request::json_request("POST","http://localhost/api/codevalanche/workspaces/cws_manifest_fixture/publish?expectedWorkspaceId=cws_manifest_fixture",&body).unwrap();
        req.headers
            .insert("origin".into(), "http://localhost".into());
        f.service.handle(
            &f.ctx,
            &req,
            &Params {
                workspace_id: Some("cws_manifest_fixture".into()),
                number: None,
            },
        )
    }
    fn prepare(f: &F) -> Value {
        let response = route(
            f,
            json!({"action":"prepare","name":"garden","visibility":"public"}),
        );
        assert_eq!(response.status, 200, "{}", response.body);
        response.body
    }
    fn publish(f: &F, p: &Value) -> codevalanche_workspace_web_core::Response {
        route(
            f,
            json!({"action":"publish","token":p["token"],"repo":p["repo"],"visibility":p["visibility"],"confirmed":true}),
        )
    }
    fn connected(f: &F) {
        f.vercel
            .connect(&f.ctx, TOKEN, &AtomicBool::new(false))
            .unwrap();
        f.vercel
            .link(
                &f.ctx,
                &f.root,
                "site",
                "owner",
                false,
                &AtomicBool::new(false),
            )
            .unwrap()
    }
    struct Approve;
    impl Confirmation for Approve {
        fn confirm(
            &self,
            _: &Value,
            _: &AtomicBool,
        ) -> codevalanche_workspace_publishing::Result<bool> {
            Ok(true)
        }
    }
    fn deploy(
        f: &F,
        confirm: &dyn Confirmation,
        environment: &str,
    ) -> codevalanche_workspace_publishing::Result<Value> {
        f.vercel.deploy(
            &f.ctx,
            DeployInput {
                folder: &f.root,
                project: None,
                scope: "owner",
                environment,
            },
            confirm,
            &AtomicBool::new(false),
        )
    }
    fn normalized(value: &Value) -> Value {
        match value {
            Value::String(s)
                if s.len() == 64
                    && s.bytes()
                        .all(|b| b.is_ascii_hexdigit() && (!b.is_ascii_uppercase())) =>
            {
                json!("<nonce>")
            }
            Value::Array(a) => Value::Array(a.iter().map(normalized).collect()),
            Value::Object(o) => {
                let mut out = serde_json::Map::new();
                for (k, v) in o {
                    let value = if k == "expires" {
                        json!(0)
                    } else if k == "content"
                        && v.as_str().is_some_and(|s| {
                            use base64::Engine;
                            base64::engine::general_purpose::STANDARD
                                .decode(s)
                                .ok()
                                .and_then(|b| String::from_utf8(b).ok())
                                .is_some_and(|s| {
                                    s.len() == 64
                                        && s.bytes().all(|b| {
                                            b.is_ascii_hexdigit() && !b.is_ascii_uppercase()
                                        })
                                })
                        })
                    {
                        json!("<proof-base64>")
                    } else {
                        normalized(v)
                    };
                    out.insert(k.clone(), value);
                }
                Value::Object(out)
            }
            v => v.clone(),
        }
    }

    #[test]
    fn pages_prepare_publish_proof_and_state_are_native() {
        let f = fixture();
        let p = prepare(&f);
        assert_eq!(f.script.mutations(), 0);
        assert_eq!(p["build"], Value::Null);
        let result = publish(&f, &p);
        assert_eq!(result.status, 200, "{}", result.body);
        assert_eq!(result.body["url"], "https://alice.github.io/garden/");
        let calls = f.script.calls.lock().unwrap();
        let tree = calls
            .iter()
            .find(|c| c.args[1].ends_with("/git/trees"))
            .unwrap();
        let tree: Value = serde_json::from_slice(&tree.input).unwrap();
        assert_eq!(
            tree["tree"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v["path"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["index.html", ".nojekyll", ".publish-proof.txt"]
        );
        let state: Value =
            serde_json::from_slice(&std::fs::read(f.root.join(".creator/pages.json")).unwrap())
                .unwrap();
        assert_eq!(state["repoId"], 123);
        assert_eq!(state["commit"], "commit1");
        assert!(calls
            .iter()
            .all(|c| c.timeout_ms == 60_000 && c.max_output == 8 * 1024 * 1024));
        assert!(calls
            .iter()
            .all(|c| c.env.get("GH_TOKEN").map(String::as_str) == Some("isolated-test-gh-token")));
    }
    #[test]
    fn pages_token_length_counts_code_points_like_the_incumbent_zod_schema() {
        // zod 4 measures `.length(64)` in code points
        // (scripts/fn3/zod-length-oracle.mts): 32 emoji are 64 UTF-16 units
        // but fail the schema, so the prepared token is never read and stays
        // usable.
        let f = fixture();
        let p = prepare(&f);
        let mut short = p.clone();
        short["token"] = json!("😀".repeat(32));
        assert_eq!(publish(&f, &short).body["code"], "confirmation");
        assert_eq!(f.script.mutations(), 0);
        assert_eq!(publish(&f, &p).status, 200);
        // 64 emoji pass the schema, mismatch the token and consume it.
        let f = fixture();
        let p = prepare(&f);
        let mut wrong = p.clone();
        wrong["token"] = json!("😀".repeat(64));
        assert_eq!(publish(&f, &wrong).body["code"], "confirmation");
        assert_eq!(publish(&f, &p).body["code"], "confirmation");
        assert_eq!(f.script.mutations(), 0);
    }
    #[test]
    fn pages_token_is_bound_and_consumed_even_on_failure() {
        let f = fixture();
        let mut p = prepare(&f);
        p["repo"] = json!("alice/other");
        assert_eq!(publish(&f, &p).body["code"], "confirmation");
        p["repo"] = json!("alice/garden");
        assert_eq!(publish(&f, &p).body["code"], "confirmation");
        assert_eq!(f.script.mutations(), 0)
    }
    #[test]
    fn pages_expiry_and_changed_account_refuse_before_remote_write() {
        for mode in ["expiry", "account"] {
            let f = fixture();
            let p = prepare(&f);
            if mode == "expiry" {
                *f.clock.0.lock().unwrap() = "2026-10-28T00:10:00.001Z".into()
            } else {
                f.script.set("account", json!("bob"))
            }
            assert_eq!(
                publish(&f, &p).body["code"],
                if mode == "expiry" {
                    "confirmation"
                } else {
                    "accountChanged"
                }
            );
            assert_eq!(f.script.mutations(), 0)
        }
    }
    #[test]
    fn pages_secrets_added_after_confirmation_are_location_only() {
        let f = fixture();
        let p = prepare(&f);
        std::fs::write(f.root.join(".env.production"), "PASSWORD=veryprivate").unwrap();
        let r = publish(&f, &p);
        assert_eq!(r.body["code"], "secrets");
        assert_eq!(
            r.body["findings"],
            json!([{"file":".env.production","line":1}])
        );
        assert!(!r.body.to_string().contains("veryprivate"));
        assert_eq!(f.script.mutations(), 0)
    }
    #[test]
    fn pages_replacement_destination_is_refused() {
        let f = fixture();
        let p = prepare(&f);
        assert_eq!(publish(&f, &p).status, 200);
        f.script.set("replaced", json!(true));
        assert_eq!(
            route(
                &f,
                json!({"action":"prepare","name":"garden","visibility":"public"})
            )
            .body["code"],
            "destinationChanged"
        )
    }
    fn pages_status(f: &F) -> Value {
        let req = Request::new("GET", "http://localhost/api/codevalanche/workspaces/cws_manifest_fixture/publish?expectedWorkspaceId=cws_manifest_fixture", BTreeMap::new(), vec![]).unwrap();
        let params = Params { workspace_id: Some("cws_manifest_fixture".into()), number: None };
        let response = f.service.handle(&f.ctx, &req, &params);
        assert_eq!(response.status, 200, "{}", response.body);
        response.body
    }
    /// The panel shows Publish only from "available"; an undeclared key passes the writer
    /// unchanged, so the real document must hold every name the panel reads, and no other.
    #[test]
    fn pages_status_uses_only_the_names_the_panel_reads() {
        let f = fixture();
        let names = |value: Value| value.as_object().unwrap().keys().cloned().collect::<std::collections::BTreeSet<_>>();
        let expected = |list: &[&str]| list.iter().map(|s| s.to_string()).collect();
        assert_eq!(names(pages_status(&f)), expected(&["available", "kind", "ok", "published", "workspaceId"]));
        let p = prepare(&f);
        assert_eq!(publish(&f, &p).status, 200);
        assert_eq!(
            names(pages_status(&f)),
            expected(&["available", "kind", "ok", "pending", "published", "repo", "url", "visibility", "workspaceId"])
        );
        std::fs::remove_file(f.root.join("index.html")).unwrap();
        assert_eq!(names(pages_status(&f)), expected(&["available", "ok", "workspaceId"]));
    }
    /// The same for the two answers behind Publish: the plan shown before it, and the result.
    #[test]
    fn pages_plan_and_result_hold_only_declared_names() {
        let f = fixture();
        let sorted = |value: &Value| {
            let mut list: Vec<_> = value.as_object().unwrap().keys().cloned().collect();
            list.sort();
            list.join(" ")
        };
        let p = prepare(&f);
        assert_eq!(sorted(&p), "build expires ok repo site token update visibility workspaceId");
        assert_eq!(sorted(&p["site"]), "command kind output");
        assert_eq!((&p["update"], p["expires"].is_u64()), (&json!(false), true));
        let done = publish(&f, &p);
        assert_eq!(done.status, 200);
        assert_eq!(sorted(&done.body), "ok pending published repo url visibility workspaceId");
        assert_eq!(prepare(&f)["update"], json!(true));
    }
    #[test]
    fn pages_status_says_why_the_published_site_could_not_be_checked() {
        let f = fixture();
        let p = prepare(&f);
        assert_eq!(publish(&f, &p).status, 200);
        let status = || pages_status(&f);
        assert_eq!(status()["code"], Value::Null);
        // Refused, unreachable, and a site GitHub no longer has.
        for (http, code) in [(403, "rights"), (502, "githubFailed"), (404, "deployFailed")] {
            f.script.set("pagesStatus", json!(http));
            let body = status();
            assert_eq!((&body["published"], &body["code"]), (&json!(true), &json!(code)), "HTTP {http}");
        }
    }
    #[test]
    fn pages_private_free_plan_and_root_asset_paths_do_not_create_a_repo() {
        let f = fixture();
        f.script.set("plan", json!("free"));
        assert_eq!(
            route(
                &f,
                json!({"action":"prepare","name":"garden","visibility":"private"})
            )
            .body["code"],
            "privatePlan"
        );
        std::fs::write(f.root.join("index.html"), "<link href=\"/style.css\">").unwrap();
        let p = prepare(&f);
        assert_eq!(publish(&f, &p).body["code"], "assetPaths");
        assert_eq!(f.script.mutations(), 0)
    }
    #[test]
    fn pages_vite_build_only_uploads_fresh_output_and_refuses_generated_secrets() {
        for secret in [false, true] {
            let f = fixture();
            std::fs::write(
                f.root.join("package.json"),
                json!({"scripts":{"build":"vite build"},"dependencies":{"vite":"8"}}).to_string(),
            )
            .unwrap();
            if secret {
                f.script
                    .set("buildOutput", json!("const password=\"p455\""))
            }
            let p = prepare(&f);
            let r = publish(&f, &p);
            assert_eq!(
                r.body["code"],
                if secret {
                    json!("secrets")
                } else {
                    Value::Null
                }
            );
            if secret {
                assert_eq!(f.script.mutations(), 0)
            }
            let calls = f.script.calls.lock().unwrap();
            let build = calls
                .iter()
                .find(|c| c.args.iter().any(|a| a == "build"))
                .unwrap();
            assert_eq!(
                &build.args[1..],
                &[
                    "run",
                    "build",
                    "--",
                    "--base",
                    "/garden/",
                    "--outDir",
                    "dist",
                    "--emptyOutDir"
                ]
            );
            assert_eq!(build.timeout_ms, 600_000);
            assert!(
                !build.args[0].starts_with(r"\\?\"),
                "JavaScript entrypoint arguments must use a Node-compatible Windows path"
            );
            assert!(!build.env.contains_key("ANTHROPIC_API_KEY"));
            assert!(!build.env.contains_key("NODE_OPTIONS"));
            assert_eq!(
                build.env.get("NEXT_TELEMETRY_DISABLED").map(String::as_str),
                Some("1")
            )
        }
    }
    #[test]
    fn pages_route_malformed_json_and_schema_refusals_preserve_body_and_headers() {
        let f = fixture();
        let invalid = route(
            &f,
            json!({"action":"publish","token":"a".repeat(64),"repo":"alice/garden","visibility":"public"}),
        );
        assert_eq!(invalid.body, json!({"ok":false,"code":"confirmation"}));
        assert!(!invalid.headers.contains_key("cache-control"));
        let request = Request::new(
            "POST",
            "http://localhost/api/codevalanche/workspaces/cws_manifest_fixture/publish",
            BTreeMap::from([("origin".into(), "http://localhost".into())]),
            b"{".to_vec(),
        )
        .unwrap();
        let response = f.service.handle(
            &f.ctx,
            &request,
            &Params {
                workspace_id: Some("cws_manifest_fixture".into()),
                number: None,
            },
        );
        assert_eq!(response.status, 400);
        assert_eq!(
            response.body,
            json!({"ok":false,"error":"Invalid publish request","issues":[{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}]})
        );
        assert!(!response.headers.contains_key("cache-control"));
        assert!(f.script.calls.lock().unwrap().is_empty());
    }
    #[test]
    fn route_stale_and_origin_refusals_happen_before_commands() {
        let f = fixture();
        for(target,origin,status)in[("http://localhost/api/codevalanche/workspaces/cws_manifest_fixture/publish?expectedWorkspaceId=other","http://localhost",409),("http://localhost/api/codevalanche/workspaces/cws_manifest_fixture/publish","https://localhost",403)]{let mut r=Request::json_request("POST",target,&json!({"action":"prepare","name":"garden","visibility":"public"})).unwrap();r.headers.insert("origin".into(),origin.into());assert_eq!(f.service.handle(&f.ctx,&r,&Params{workspace_id:Some("cws_manifest_fixture".into()),number:None}).status,status)}
        assert!(f.script.calls.lock().unwrap().is_empty());
    }
    #[test]
    fn vercel_connection_is_encrypted_and_disconnect_never_uses_global_auth() {
        let f = fixture();
        f.vercel
            .connect(&f.ctx, TOKEN, &AtomicBool::new(false))
            .unwrap();
        let private = f.ctx.private_dir("vercel-users").unwrap();
        let raw =
            std::fs::read_to_string(private.join("harness-private/vercel-token.json")).unwrap();
        assert!(!raw.contains(TOKEN));
        assert!(raw.contains("encryptedBase64"));
        assert_eq!(
            f.vercel.status(&f.ctx, &AtomicBool::new(false)).unwrap(),
            json!({"installed":true,"authenticated":true})
        );
        f.vercel.disconnect(&f.ctx).unwrap();
        assert_eq!(
            f.vercel.status(&f.ctx, &AtomicBool::new(false)).unwrap(),
            json!({"installed":true,"authenticated":false})
        );
    }
    fn requests_of(f: &F, method: &str, path: &str) -> Vec<fake_http::Req> {
        f.api.requests_to(method, path)
    }
    #[test]
    fn vercel_link_writes_the_ids_the_api_reports_and_creates_only_on_request() {
        let f = fixture();
        f.vercel
            .connect(&f.ctx, TOKEN, &AtomicBool::new(false))
            .unwrap();
        f.vercel
            .link(&f.ctx, &f.root, "site", "owner", true, &AtomicBool::new(false))
            .unwrap();
        assert_eq!(
            f.api.trace(),
            vec![
                "GET /v2/user",
                "GET /v2/user",
                "POST /v11/projects",
                "GET /v9/projects/site"
            ]
        );
        assert_eq!(requests_of(&f, "POST", "/v11/projects")[0].json(), json!({"name":"site"}));
        let link: Value =
            serde_json::from_slice(&std::fs::read(f.root.join(".vercel/project.json")).unwrap())
                .unwrap();
        assert_eq!(
            link,
            json!({"projectId":"prj_site","orgId":"team_owner","projectName":"site","codevalancheScope":"owner"})
        );
        assert!(std::fs::read_to_string(f.root.join(".gitignore"))
            .unwrap()
            .contains(".vercel/"));
        // A refused creation never links.
        let f = fixture();
        f.vercel.connect(&f.ctx, TOKEN, &AtomicBool::new(false)).unwrap();
        f.api.set("createDenied", json!(true));
        assert_eq!(
            f.vercel
                .link(&f.ctx, &f.root, "site", "owner", true, &AtomicBool::new(false))
                .unwrap_err()
                .code,
            "vercel_project_create_failed"
        );
        assert!(!f.root.join(".vercel").exists());
        // A missing project is its own refusal.
        f.api.set("missingProject", json!(true));
        assert_eq!(
            f.vercel
                .link(&f.ctx, &f.root, "site", "owner", false, &AtomicBool::new(false))
                .unwrap_err()
                .code,
            "vercel_project_missing"
        );
    }
    #[test]
    fn vercel_team_scope_resolves_its_id_and_every_call_carries_it() {
        let f = fixture();
        f.vercel
            .connect(&f.ctx, TOKEN, &AtomicBool::new(false))
            .unwrap();
        f.vercel
            .link(&f.ctx, &f.root, "site", "later-team", false, &AtomicBool::new(false))
            .unwrap();
        let project = requests_of(&f, "GET", "/v9/projects/site");
        assert_eq!(project[0].query(), "teamId=team_later");
        // A scope the account does not have is refused before any project call.
        let f = fixture();
        f.vercel.connect(&f.ctx, TOKEN, &AtomicBool::new(false)).unwrap();
        assert_eq!(
            f.vercel
                .link(&f.ctx, &f.root, "site", "stranger", false, &AtomicBool::new(false))
                .unwrap_err()
                .code,
            "vercel_scope_unavailable"
        );
        assert!(requests_of(&f, "GET", "/v9/projects/site").is_empty());
    }
    #[test]
    fn vercel_deploy_uploads_then_creates_then_waits_and_never_leaks_the_token() {
        let f = fixture();
        std::fs::create_dir(f.root.join("assets")).unwrap();
        std::fs::write(f.root.join("assets/a.txt"), "same").unwrap();
        std::fs::write(f.root.join("assets/b.txt"), "same").unwrap();
        std::fs::create_dir(f.root.join("node_modules")).unwrap();
        std::fs::write(f.root.join("node_modules/skip.js"), "ignored").unwrap();
        connected(&f);
        let r = deploy(&f, &Approve, "preview").unwrap();
        assert_eq!(
            r,
            json!({"status":"ready","url":"https://site-test.vercel.app","verified":true})
        );
        let trace = f.api.trace();
        // connect (1 call), link (2 calls), then the deployment.
        assert_eq!(&trace[..3], ["GET /v2/user", "GET /v2/user", "GET /v9/projects/site"]);
        let after_link = trace.iter().skip(3).cloned().collect::<Vec<_>>();
        assert_eq!(
            after_link,
            [
                "GET /v2/user",
                "GET /v9/projects/site",
                "POST /v2/files",
                "POST /v2/files",
                "POST /v2/files",
                "POST /v2/files",
                "POST /v13/deployments",
                "GET /v13/deployments/dpl_site",
                "GET /v13/deployments/dpl_site",
                "GET /v13/deployments/dpl_site"
            ]
        );
        // Equal contents are sent once; ignored folders never leave the machine.
        let uploads = requests_of(&f, "POST", "/v2/files");
        // index.html, the one shared body, the workspace manifest and the .gitignore the link wrote.
        assert_eq!(uploads.len(), 4);
        assert!(uploads.iter().all(|u| u.query().is_empty()));
        let bodies = uploads.iter().map(|u| u.body.clone()).collect::<Vec<_>>();
        assert!(bodies.contains(&b"same".to_vec()) && bodies.contains(&b"<h1>Hello</h1>".to_vec()));
        assert!(!bodies.contains(&b"ignored".to_vec()));
        assert_eq!(uploads[0].headers["content-type"], "application/octet-stream");
        let create = &requests_of(&f, "POST", "/v13/deployments")[0];
        assert_eq!(create.query(), "skipAutoDetectionConfirmation=1");
        assert_eq!(create.headers["authorization"], format!("Bearer {TOKEN}"));
        let body = create.json();
        assert_eq!(body["name"], "site");
        assert_eq!(body["project"], "prj_site");
        assert!(body.get("target").is_none(), "{body}");
        let listed = body["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["file"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        assert_eq!(
            listed,
            [".creator/workspace.json", ".gitignore", "assets/a.txt", "assets/b.txt", "index.html"]
        );
        assert_eq!(body["files"][4]["size"], 14);
        assert!(!listed.iter().any(|f| f.contains("node_modules") || f.contains(".vercel")));
        assert_eq!(body["files"][4]["sha"], {
            use sha1::Digest;
            format!("{:x}", sha1::Sha1::digest(b"<h1>Hello</h1>"))
        });
        // The bearer is a header only: no request carries it in a URL or body.
        for request in f.api.server.requests() {
            assert!(!request.target.contains(TOKEN));
            assert!(!String::from_utf8_lossy(&request.body).contains(TOKEN));
        }
        assert!(f.api.polls() >= 3);
    }
    #[test]
    fn vercel_production_deploy_sets_the_production_target() {
        let f = fixture();
        connected(&f);
        f.api.set("states", json!(["READY"]));
        let r = deploy(&f, &Approve, "production").unwrap();
        assert_eq!(r["status"], "ready");
        assert_eq!(requests_of(&f, "POST", "/v13/deployments")[0].json()["target"], "production");
    }
    /// n10 native audit V6: a production publish is one action, as
    /// `vercel --prod` is in the CLI: one card that names production, then
    /// upload and deploy. Two cards for one action was an app-added step.
    #[test]
    fn n10_v6_a_production_publish_asks_one_card() {
        struct Owner(Mutex<Vec<Value>>);
        impl Confirmation for Owner {
            fn confirm(&self, card: &Value, _: &AtomicBool) -> codevalanche_workspace_publishing::Result<bool> {
                self.0.lock().unwrap().push(card.clone());
                Ok(true)
            }
        }
        let f = fixture();
        connected(&f);
        f.api.set("states", json!(["READY"]));
        let owner = Owner(Mutex::new(vec![]));
        let r = deploy(&f, &owner, "production").unwrap();
        let cards = owner.0.lock().unwrap();
        assert_eq!(cards.len(), 1, "one action, one card: {cards:?}");
        assert_eq!(cards[0]["environment"], "production", "the card names production");
        assert_eq!(r["status"], "ready");
        assert_eq!(requests_of(&f, "POST", "/v13/deployments")[0].json()["target"], "production");
        assert!(!requests_of(&f, "POST", "/v2/files").is_empty());
    }
    #[test]
    fn vercel_missing_files_are_sent_then_the_deployment_is_asked_again() {
        let f = fixture();
        connected(&f);
        f.api.set("forgetFiles", json!(true));
        let r = deploy(&f, &Approve, "preview").unwrap();
        assert_eq!(r["status"], "ready");
        assert_eq!(requests_of(&f, "POST", "/v13/deployments").len(), 2);
        // Three distinct bodies, then the one the API reported missing.
        assert_eq!(requests_of(&f, "POST", "/v2/files").len(), 4);
    }
    #[test]
    fn vercel_resource_pagination_and_cursor_cycle_have_exact_errors() {
        let f = fixture();
        f.vercel
            .connect(&f.ctx, TOKEN, &AtomicBool::new(false))
            .unwrap();
        assert_eq!(
            json!(f.vercel
                .resources(&f.ctx, Some("owner"), &AtomicBool::new(false))
                .unwrap()),
            json!({"scopes":["owner","first-team","later-team"],"projects":["site"]})
        );
        let teams = requests_of(&f, "GET", "/v2/teams");
        assert_eq!(teams[0].query(), "limit=100");
        assert_eq!(teams[1].query(), "limit=100&until=100");
        assert_eq!(requests_of(&f, "GET", "/v9/projects")[0].query(), "limit=100");
        assert_eq!(
            f.vercel
                .resources(&f.ctx, Some("first-team"), &AtomicBool::new(false))
                .unwrap()
                .projects,
            ["site"]
        );
        assert_eq!(
            requests_of(&f, "GET", "/v9/projects").last().unwrap().query(),
            "limit=100&teamId=team_first"
        );
        assert_eq!(
            f.vercel
                .resources(&f.ctx, Some("stranger"), &AtomicBool::new(false))
                .unwrap_err()
                .code,
            "vercel_scope_unavailable"
        );
        f.api.set("cycle", json!(true));
        assert_eq!(
            f.vercel
                .resources(&f.ctx, Some("owner"), &AtomicBool::new(false))
                .unwrap_err()
                .code,
            "vercel_resources_unavailable"
        )
    }
    #[test]
    fn vercel_denied_production_or_source_edit_never_uploads() {
        struct Card<'a> {
            root: &'a Path,
            steps: Mutex<Vec<String>>,
            edit: bool,
        }
        impl Confirmation for Card<'_> {
            fn confirm(
                &self,
                v: &Value,
                _: &AtomicBool,
            ) -> codevalanche_workspace_publishing::Result<bool> {
                self.steps
                    .lock()
                    .unwrap()
                    .push(v["step"].as_str().unwrap().into());
                if self.edit {
                    std::fs::write(self.root.join("index.html"), "edited").unwrap();
                    Ok(true)
                } else {
                    Ok(false)
                }
            }
        }
        for edit in [false, true] {
            let f = fixture();
            connected(&f);
            let c = Card {
                root: &f.root,
                steps: Mutex::new(vec![]),
                edit,
            };
            let r = deploy(&f, &c, "production");
            if edit {
                assert_eq!(r.unwrap_err().code, "vercel_source_changed")
            } else {
                assert_eq!(r.unwrap()["status"], "cancelled");
                // n10 V6: the one card, refused.
                assert_eq!(*c.steps.lock().unwrap(), vec!["publish"])
            }
            let trace = f.api.trace();
            assert!(!trace.iter().any(|t| t == "POST /v2/files" || t == "POST /v13/deployments"));
        }
    }
    #[test]
    fn vercel_a_signed_out_token_never_reaches_the_upload() {
        let f = fixture();
        connected(&f);
        f.api.set("signedOut", json!(true));
        assert_eq!(deploy(&f, &Approve, "preview").unwrap_err().code, "vercel_not_authenticated");
        assert!(!f.api.trace().iter().any(|t| t.starts_with("POST /v2/files")));
        assert_eq!(
            f.vercel.status(&f.ctx, &AtomicBool::new(false)).unwrap(),
            json!({"installed":true,"authenticated":false})
        );
    }
    #[test]
    fn vercel_refused_upload_or_creation_is_a_failed_build_with_a_clean_log() {
        // The API refuses a file: nothing was created, so nothing may have published.
        let f = fixture();
        connected(&f);
        f.api.set("uploadStatus", json!(402));
        let r = deploy(&f, &Approve, "preview").unwrap();
        assert_eq!(r["status"], "build_failed");
        assert!(r["log"].as_str().unwrap().contains("402"));
        assert!(r.get("mayHavePublished").is_none());
        assert!(requests_of(&f, "POST", "/v13/deployments").is_empty());
        // The API refuses the deployment and echoes the token and the folder.
        let f = fixture();
        connected(&f);
        f.api.set("createStatus", json!(400));
        let r = deploy(&f, &Approve, "preview").unwrap();
        assert_eq!(r["status"], "build_failed");
        assert!(!r.to_string().contains(TOKEN));
        assert!(r["log"].as_str().unwrap().contains("Vercel refused the request (400)"));
        // A server fault while creating leaves the outcome unknown.
        let f = fixture();
        connected(&f);
        f.api.set("createStatus", json!(503));
        let r = deploy(&f, &Approve, "preview").unwrap();
        assert_eq!(r["status"], "unverified");
        assert_eq!(r["mayHavePublished"], true);
    }
    #[test]
    fn vercel_timeout_cancel_and_unreadable_status_after_creation_preserve_unknown_outcome() {
        // The deployment never leaves the building state before the ceiling.
        let mut f = fixture();
        connected(&f);
        f.vercel = VercelPublisher::with_api(
            Arc::new(Verify(AtomicBool::new(true))),
            &f.api.base(),
            Timing {
                deploy: Duration::from_millis(300),
                ..timing()
            },
        );
        f.api.set("states", json!(["BUILDING"]));
        let r = deploy(&f, &Approve, "preview").unwrap();
        assert_eq!(r["status"], "unverified");
        assert_eq!(r["mayHavePublished"], true);
        assert!(f.api.polls() >= 2);
        // One request outlives its own ceiling (the creation call).
        let mut f = fixture();
        connected(&f);
        f.vercel = VercelPublisher::with_api(
            Arc::new(Verify(AtomicBool::new(true))),
            &f.api.base(),
            Timing {
                request: Duration::from_millis(200),
                ..timing()
            },
        );
        f.api.set("createDelayMs", json!(2500));
        let r = deploy(&f, &Approve, "preview").unwrap();
        assert_eq!(r["status"], "unverified");
        assert_eq!(r["mayHavePublished"], true);
        // The status cannot be read five times in a row.
        let f = fixture();
        connected(&f);
        f.api.set("pollStatus", json!(500));
        let r = deploy(&f, &Approve, "preview").unwrap();
        assert_eq!(r["status"], "unverified");
        assert_eq!(r["mayHavePublished"], true);
        assert_eq!(f.api.polls(), 5);
        // The person stops the run while the deployment builds.
        let f = fixture();
        connected(&f);
        f.api.set("states", json!(["BUILDING"]));
        let cancelled = AtomicBool::new(false);
        let r = std::thread::scope(|scope| {
            let handle = scope.spawn(|| {
                f.vercel.deploy(
                    &f.ctx,
                    DeployInput {
                        folder: &f.root,
                        project: None,
                        scope: "owner",
                        environment: "preview",
                    },
                    &Approve,
                    &cancelled,
                )
            });
            while f.api.polls() < 2 {
                std::thread::sleep(Duration::from_millis(5));
            }
            cancelled.store(true, Ordering::Release);
            handle.join().unwrap().unwrap()
        });
        assert_eq!(r, json!({"status":"cancelled","mayHavePublished":true}));
    }
    #[test]
    fn vercel_stopping_before_the_creation_call_publishes_nothing() {
        let f = fixture();
        connected(&f);
        struct StopAtCard<'a>(&'a AtomicBool);
        impl Confirmation for StopAtCard<'_> {
            fn confirm(&self, _: &Value, _: &AtomicBool) -> codevalanche_workspace_publishing::Result<bool> {
                self.0.store(true, Ordering::Release);
                Ok(true)
            }
        }
        let cancelled = AtomicBool::new(false);
        let r = f
            .vercel
            .deploy(
                &f.ctx,
                DeployInput { folder: &f.root, project: None, scope: "owner", environment: "preview" },
                &StopAtCard(&cancelled),
                &cancelled,
            )
            .unwrap();
        assert_eq!(r, json!({"status":"cancelled"}));
        assert!(!f.api.trace().iter().any(|t| t.starts_with("POST")));
    }
    #[test]
    fn vercel_failed_build_redacts_token_and_local_folders() {
        let f = fixture();
        connected(&f);
        f.api.set("states", json!(["BUILDING", "ERROR"]));
        f.api.set("eventPath", json!(f.root.to_string_lossy()));
        let r = deploy(&f, &Approve, "preview").unwrap();
        assert_eq!(r["status"], "build_failed");
        assert!(!r.to_string().contains(TOKEN));
        assert!(!r.to_string().contains(f.root.to_string_lossy().as_ref()));
        assert!(r["log"].as_str().unwrap().contains("missing entrypoint"));
        assert!(r["log"].as_str().unwrap().contains("Build failed"));
        assert!(r.get("url").is_none());
    }
    struct RunSide {
        stopped: AtomicBool,
        answer: bool,
        cards: Mutex<Vec<Value>>,
        records: Mutex<Vec<Value>>,
    }
    impl RunSide {
        fn new(answer: bool) -> Self {
            Self {
                stopped: AtomicBool::new(false),
                answer,
                cards: Mutex::new(vec![]),
                records: Mutex::new(vec![]),
            }
        }
    }
    impl codevalanche_workspace_publishing::vercel_tool::RunHost for RunSide {
        fn stopped(&self) -> bool {
            self.stopped.load(Ordering::Acquire)
        }
        fn confirm(&self, card: &Value) -> bool {
            self.cards.lock().unwrap().push(card.clone());
            self.answer
        }
        fn record(&self, result: &Value) {
            self.records.lock().unwrap().push(result.clone());
        }
    }
    fn tool(f: &F, side: &RunSide, environment: &'static str) -> Value {
        codevalanche_workspace_publishing::vercel_tool::publish(
            &codevalanche_workspace_publishing::vercel_tool::ToolInput {
                publisher: &f.vercel,
                ctx: &f.ctx,
                folder: &f.root,
                link: ("site", "owner"),
            },
            side,
            environment,
        )
    }
    #[test]
    fn publish_tool_asks_inside_the_run_and_keeps_the_log_off_the_model_answer() {
        let f = fixture();
        connected(&f);
        f.api.set("states", json!(["BUILDING", "ERROR"]));
        f.api.set("eventPath", json!(f.root.to_string_lossy()));
        let side = RunSide::new(true);
        let answer = tool(&f, &side, "production");
        assert_eq!(answer["ok"], true);
        assert_eq!(answer["result"]["status"], "build_failed");
        assert!(answer["result"].get("log").is_none());
        assert!(!answer.to_string().contains(TOKEN));
        // n10 V6: one question for production, naming it.
        let cards = side.cards.lock().unwrap();
        assert_eq!(cards.iter().map(|c| c["step"].as_str().unwrap()).collect::<Vec<_>>(), ["publish"]);
        assert_eq!(cards[0]["project"], "site");
        assert_eq!(cards[0]["environment"], "production");
        // The conversation keeps the full record, log included, and the log is clean.
        let records = side.records.lock().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0]["project"], "site");
        assert_eq!(records[0]["environment"], "production");
        let log = records[0]["log"].as_str().unwrap();
        assert!(log.contains("missing entrypoint") && !log.contains(TOKEN));
        assert!(!log.contains(f.root.to_string_lossy().as_ref()));
    }
    #[test]
    fn publish_tool_success_answers_with_the_verified_url() {
        let f = fixture();
        connected(&f);
        let side = RunSide::new(true);
        assert_eq!(
            tool(&f, &side, "preview"),
            json!({"ok":true,"result":{"status":"ready","url":"https://site-test.vercel.app","verified":true}})
        );
        assert_eq!(side.cards.lock().unwrap().len(), 1);
    }
    #[test]
    fn publish_tool_denial_and_a_stopped_run_never_reach_the_upload() {
        let f = fixture();
        connected(&f);
        let denied = RunSide::new(false);
        assert_eq!(tool(&f, &denied, "preview"), json!({"ok":true,"result":{"status":"cancelled"}}));
        let stopped = RunSide::new(true);
        stopped.stopped.store(true, Ordering::Release);
        assert_eq!(tool(&f, &stopped, "preview"), json!({"ok":false,"error":"vercel_run_inactive"}));
        assert!(stopped.cards.lock().unwrap().is_empty());
        assert!(!f.api.trace().iter().any(|t| t.starts_with("POST /v2/files") || t.starts_with("POST /v13")));
    }
    #[test]
    fn publish_tool_errors_are_only_vercel_codes_and_a_stop_while_building_may_have_published() {
        let f = fixture();
        let side = RunSide::new(true);
        // Not connected: the stored token is missing.
        assert_eq!(tool(&f, &side, "preview"), json!({"ok":false,"error":"vercel_not_authenticated"}));
        connected(&f);
        f.api.set("states", json!(["BUILDING"]));
        let side = RunSide::new(true);
        let answer = std::thread::scope(|scope| {
            let handle = scope.spawn(|| tool(&f, &side, "preview"));
            while f.api.polls() < 2 {
                std::thread::sleep(Duration::from_millis(5));
            }
            side.stopped.store(true, Ordering::Release);
            handle.join().unwrap()
        });
        assert_eq!(answer, json!({"ok":true,"result":{"status":"cancelled","mayHavePublished":true}}));
        assert_eq!(side.records.lock().unwrap()[0]["mayHavePublished"], true);
    }
    #[test]
    fn publish_tool_argument_schema_matches_the_incumbent() {
        use codevalanche_workspace_publishing::vercel_tool::check_arguments;
        let ok = |v: Value| check_arguments(v.as_object().unwrap());
        assert_eq!(ok(json!({"environment":"preview"})), Ok("preview"));
        assert_eq!(ok(json!({"environment":"production"})), Ok("production"));
        for bad in [json!({}), json!({"environment":1}), json!({"environment":"preview","token":"x"})] {
            assert_eq!(ok(bad), Err("preview_tool_arguments_invalid"));
        }
    }
    #[test]
    fn vercel_a_deployment_that_is_not_the_requested_environment_is_unverified() {
        let f = fixture();
        connected(&f);
        f.api.set("readyUrl", json!("evil.example.com"));
        f.api.set("states", json!(["READY"]));
        let r = deploy(&f, &Approve, "preview").unwrap();
        assert_eq!(r, json!({"status":"unverified","verified":false}));
    }
    #[test]
    fn conservation_vercel_link_preserves_recorded_desktop_write_and_inner_read() {
        struct ReadOnly {
            actions: Mutex<Vec<String>>,
        }
        impl codevalanche_projects::WorkspaceAuthorization for ReadOnly {
            fn authorize(&self, _: &ProjectsContext, _: &Value, action: &str) -> WebResult<()> {
                self.actions.lock().unwrap().push(action.into());
                if action == "workspace.read" {
                    Ok(())
                } else {
                    Err(ProjectsError::new(
                        403,
                        "test_edit_denied",
                        "Synthetic read-only project grant.",
                    ))
                }
            }
        }
        let corpus: Value =
            serde_json::from_str(include_str!("fn6-publish-recordings.json")).unwrap();
        let expected = &corpus["vercelAuthorization"];
        let route = codevalanche_workspace_publishing::ROUTES
            .iter()
            .find(|r| r.path == "/api/codevalanche-desktop/vercel")
            .unwrap();
        assert_eq!(route.action("POST"), expected["routeActions"][1].as_str());
        assert_eq!(
            expected["workspaceLookupArguments"],
            json!([["cws_manifest_fixture"]])
        );
        let mut f = fixture();
        let authority = Arc::new(ReadOnly {
            actions: Mutex::new(vec![]),
        });
        f.ctx.projects.authorization = Some(authority.clone());
        f.vercel
            .connect(&f.ctx, TOKEN, &AtomicBool::new(false))
            .unwrap();
        let request=Request::json_request("POST","http://localhost/api/codevalanche-desktop/vercel",&json!({"action":"link","workspaceId":"cws_manifest_fixture","scope":"owner","project":"site","create":false})).unwrap();
        let result = f.service.handle(&f.ctx, &request, &Params::default());
        assert_eq!(
            result.status,
            expected["status"].as_u64().unwrap() as u16,
            "{}",
            result.body
        );
        assert_eq!(result.body, expected["body"]);
        let actions = authority.actions.lock().unwrap();
        assert!(!actions.is_empty());
        assert!(actions.iter().all(|a| a == "workspace.read"), "{actions:?}");
        assert!(f.root.join(".vercel/project.json").is_file());
    }
    #[test]
    fn conservation_opaque_legacy_shaped_envelope_matches_incumbent_without_crypto_fallback() {
        use base64::Engine;
        struct Opaque {
            blob: Vec<u8>,
            opened: Mutex<Vec<Vec<u8>>>,
        }
        impl SecretProtector for Opaque {
            fn seal(&self, plain: &[u8]) -> WebResult<Vec<u8>> {
                assert_eq!(plain, TOKEN.as_bytes());
                Ok(self.blob.clone())
            }
            fn open(&self, sealed: &[u8]) -> WebResult<Vec<u8>> {
                assert_eq!(sealed, self.blob);
                self.opened.lock().unwrap().push(sealed.to_vec());
                Ok(TOKEN.as_bytes().to_vec())
            }
        }
        let corpus: Value =
            serde_json::from_str(include_str!("fn6-publish-recordings.json")).unwrap();
        let expected = &corpus["vercelCredentialEnvelope"];
        assert_eq!(expected["actualLegacyCryptographyVerified"], false);
        let blob = base64::engine::general_purpose::STANDARD
            .decode(expected["sealedBase64"].as_str().unwrap())
            .unwrap();
        assert!(blob.starts_with(b"v10"));
        let protector = Arc::new(Opaque {
            blob,
            opened: Mutex::new(vec![]),
        });
        let mut f = fixture();
        f.ctx.secrets = Some(protector.clone());
        let dir = f
            .ctx
            .private_dir("vercel-users")
            .unwrap()
            .join("harness-private");
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("vercel-token.json");
        let raw = expected["raw"].as_str().unwrap();
        std::fs::write(&file, raw).unwrap();
        assert_eq!(
            f.vercel.status(&f.ctx, &AtomicBool::new(false)).unwrap()["authenticated"],
            true
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), raw);
        f.vercel
            .connect(&f.ctx, TOKEN, &AtomicBool::new(false))
            .unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), raw);
        assert_eq!(protector.opened.lock().unwrap().len(), 2);
        f.ctx.secrets = None;
        let before = f.api.server.requests().len();
        let request = Request::json_request(
            "GET",
            "http://localhost/api/codevalanche-desktop/vercel",
            &json!({}),
        )
        .unwrap();
        let result = f.service.handle(&f.ctx, &request, &Params::default());
        assert_eq!(result.body["encryptionAvailable"], false);
        assert_eq!(result.body["authenticated"], false);
        assert_eq!(f.api.server.requests().len(), before);
        assert_eq!(std::fs::read_to_string(file).unwrap(), raw);
    }
    #[test]
    fn vercel_route_size_schema_and_missing_capabilities_are_real_contracts() {
        let f = fixture();
        let mut req = Request::json_request(
            "POST",
            "http://localhost/api/codevalanche-desktop/vercel",
            &json!({"action":"connect","token":TOKEN}),
        )
        .unwrap();
        req.headers.insert("content-length".into(), "8193".into());
        let response = f.service.handle(&f.ctx, &req, &Params::default());
        assert_eq!(response.status, 413);
        assert!(f.script.calls.lock().unwrap().is_empty());
        let req = Request::json_request(
            "POST",
            "http://localhost/api/codevalanche-desktop/vercel",
            &json!({"action":"disconnect","extra":true}),
        )
        .unwrap();
        assert_eq!(
            f.service.handle(&f.ctx, &req, &Params::default()).status,
            400
        );
        let mut ctx = f.ctx.clone();
        ctx.secrets = None;
        let req = Request::json_request(
            "GET",
            "http://localhost/api/codevalanche-desktop/vercel",
            &json!({}),
        )
        .unwrap();
        assert_eq!(
            f.service.handle(&ctx, &req, &Params::default()).body,
            json!({"ok":true,"installed":true,"encryptionAvailable":false,"authenticated":false,"scopes":[],"projects":[],"link":null})
        );
    }
    #[test]
    fn pages_malformed_safe_integer_state_is_a_refusal_instead_of_a_panic() {
        let f = fixture();
        std::fs::write(
            f.root.join(".creator/pages.json"),
            json!({"repo":"alice/garden","visibility":"public","repoId":i64::MIN}).to_string(),
        )
        .unwrap();
        assert_eq!(
            route(
                &f,
                json!({"action":"prepare","name":"garden","visibility":"public"})
            )
            .body["code"],
            "stateInvalid"
        );
    }
    #[cfg(windows)]
    #[test]
    fn windows_junction_source_and_hardlink_link_metadata_cannot_escape_own_tree() {
        struct Junction(PathBuf);
        impl Drop for Junction {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir(&self.0);
            }
        }
        let f = fixture();
        let outside = f._temp.path().join("synthetic-outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("keep.txt"), "keep-private").unwrap();
        let junction = f.root.join("linked-source");
        let output=std::process::Command::new("powershell.exe").args(["-NoProfile","-NonInteractive","-Command","New-Item -ItemType Junction -Path $env:FN6_TEST_JUNCTION -Value $env:FN6_TEST_JUNCTION_TARGET | Out-Null"]).env("FN6_TEST_JUNCTION",&junction).env("FN6_TEST_JUNCTION_TARGET",&outside).output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let _junction = Junction(junction);
        assert_eq!(
            codevalanche_workspace_publishing::static_site::scan(&f.root, true)
                .err()
                .unwrap()
                .code,
            "scanBlocked"
        );
        assert_eq!(
            codevalanche_workspace_publishing::vercel::source_digest(&f.root)
                .unwrap_err()
                .code,
            "vercel_source_symlink"
        );
        assert_eq!(
            std::fs::read_to_string(outside.join("keep.txt")).unwrap(),
            "keep-private"
        );
        drop(_junction);
        f.vercel
            .connect(&f.ctx, TOKEN, &AtomicBool::new(false))
            .unwrap();
        std::fs::create_dir(f.root.join(".vercel")).unwrap();
        let external = outside.join("link.json");
        std::fs::write(&external, "keep-public-link").unwrap();
        std::fs::hard_link(&external, f.root.join(".vercel/project.json")).unwrap();
        assert_eq!(
            f.vercel
                .link(
                    &f.ctx,
                    &f.root,
                    "site",
                    "owner",
                    false,
                    &AtomicBool::new(false)
                )
                .unwrap_err()
                .code,
            "vercel_link_invalid"
        );
        assert_eq!(
            std::fs::read_to_string(external).unwrap(),
            "keep-public-link"
        );
    }
    #[test]
    fn service_vercel_reuses_busy_state_across_host_calls() {
        struct Wait {
            reached: std::sync::mpsc::SyncSender<()>,
            release: Mutex<std::sync::mpsc::Receiver<()>>,
        }
        impl Confirmation for Wait {
            fn confirm(
                &self,
                _: &Value,
                _: &AtomicBool,
            ) -> codevalanche_workspace_publishing::Result<bool> {
                self.reached.send(()).unwrap();
                self.release.lock().unwrap().recv().unwrap();
                Ok(false)
            }
        }
        struct Deny;
        impl Confirmation for Deny {
            fn confirm(
                &self,
                _: &Value,
                _: &AtomicBool,
            ) -> codevalanche_workspace_publishing::Result<bool> {
                Ok(false)
            }
        }
        let f = fixture();
        connected(&f);
        let (reached_tx, reached_rx) = std::sync::mpsc::sync_channel(1);
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let wait = Wait {
            reached: reached_tx,
            release: Mutex::new(release_rx),
        };
        std::thread::scope(|scope| {
            let first = f.service.vercel();
            let second = f.service.vercel();
            let f_ref = &f;
            let handle = scope.spawn(move || {
                first.deploy(
                    &f_ref.ctx,
                    DeployInput {
                        folder: &f_ref.root,
                        project: None,
                        scope: "owner",
                        environment: "preview",
                    },
                    &wait,
                    &AtomicBool::new(false),
                )
            });
            reached_rx
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap();
            let result = second.deploy(
                &f.ctx,
                DeployInput {
                    folder: &f.root,
                    project: None,
                    scope: "owner",
                    environment: "preview",
                },
                &Deny,
                &AtomicBool::new(false),
            );
            release_tx.send(()).unwrap();
            handle.join().unwrap().unwrap();
            assert_eq!(
                result.err().map(|e| e.code),
                Some("vercel_deploy_busy".into())
            );
        });
    }
    #[test]
    fn review_safe_integer_state_accepts_javascript_equivalent_decimal_spelling() {
        let f = fixture();
        f.script.repo.store(true, Ordering::Release);
        std::fs::write(
            f.root.join(".creator/pages.json"),
            "{\"repo\":\"alice/garden\",\"visibility\":\"public\",\"repoId\":123.0}",
        )
        .unwrap();
        assert_eq!(
            route(
                &f,
                json!({"action":"prepare","name":"garden","visibility":"public"})
            )
            .status,
            200
        );
    }
    #[cfg(windows)]
    #[test]
    fn review_broken_vercel_junction_is_refused_before_remote_project_creation() {
        struct Junction(PathBuf);
        impl Drop for Junction {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir(&self.0);
            }
        }
        let f = fixture();
        f.vercel
            .connect(&f.ctx, TOKEN, &AtomicBool::new(false))
            .unwrap();
        let empty = f._temp.path().join("synthetic-empty-junction-target");
        std::fs::create_dir(&empty).unwrap();
        let junction = f.root.join(".vercel");
        let output=std::process::Command::new("powershell.exe").args(["-NoProfile","-NonInteractive","-Command","New-Item -ItemType Junction -Path $env:FN6_TEST_JUNCTION -Value $env:FN6_TEST_JUNCTION_TARGET | Out-Null"]).env("FN6_TEST_JUNCTION",&junction).env("FN6_TEST_JUNCTION_TARGET",&empty).output().unwrap();
        assert!(output.status.success());
        let _junction = Junction(junction);
        std::fs::remove_dir(&empty).unwrap();
        assert_eq!(
            f.vercel
                .link(
                    &f.ctx,
                    &f.root,
                    "site",
                    "owner",
                    true,
                    &AtomicBool::new(false)
                )
                .unwrap_err()
                .code,
            "vercel_link_invalid"
        );
        assert!(!f.api.trace().iter().any(|t| t == "POST /v11/projects"));
    }
    #[test]
    fn vercel_extra_credential_fields_are_refused_as_corrupt() {
        let f = fixture();
        f.vercel
            .connect(&f.ctx, TOKEN, &AtomicBool::new(false))
            .unwrap();
        let file = f
            .ctx
            .private_dir("vercel-users")
            .unwrap()
            .join("harness-private/vercel-token.json");
        let mut value: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        value["token"] = json!("plaintext-must-not-be-accepted");
        std::fs::write(&file, value.to_string()).unwrap();
        assert_eq!(
            f.vercel
                .status(&f.ctx, &AtomicBool::new(false))
                .err()
                .map(|e| e.code),
            Some("vercel_credential_unreadable".into())
        );
        assert!(std::fs::read_to_string(file)
            .unwrap()
            .contains("plaintext-must-not-be-accepted"));
    }
    #[test]
    fn vercel_corrupt_credential_is_refused_without_overwrite() {
        let f = fixture();
        f.vercel
            .connect(&f.ctx, TOKEN, &AtomicBool::new(false))
            .unwrap();
        let path = f
            .ctx
            .private_dir("vercel-users")
            .unwrap()
            .join("harness-private/vercel-token.json");
        std::fs::write(&path, "{\"token\":\"old-plaintext\"}").unwrap();
        assert_eq!(
            f.vercel
                .status(&f.ctx, &AtomicBool::new(false))
                .unwrap_err()
                .code,
            "vercel_credential_unreadable"
        );
        assert_eq!(
            std::fs::read_to_string(path).unwrap(),
            "{\"token\":\"old-plaintext\"}"
        );
    }
}

#[test]
fn incumbent_static_log_url_and_digest_recordings_are_preserved() {
    assert!(
        std::env::var_os("CARGO_TARGET_DIR").is_some(),
        "Set CARGO_TARGET_DIR to the approved external target before running native tests"
    );
    let corpus: Value = serde_json::from_str(include_str!("fn6-publish-recordings.json")).unwrap();
    for c in corpus["static"].as_array().unwrap() {
        let dir = tempfile::tempdir().unwrap();
        for (name, text) in c["files"].as_object().unwrap() {
            std::fs::write(dir.path().join(name), text.as_str().unwrap()).unwrap()
        }
        assert_eq!(
            serde_json::to_value(detect(dir.path()).unwrap()).unwrap(),
            c["site"],
            "{}",
            c["name"]
        );
        let s = scan(dir.path(), true).unwrap();
        assert_eq!(serde_json::to_value(&s.findings).unwrap(), c["findings"]);
        assert_eq!(
            serde_json::to_value(
                select_assets(s.files)
                    .iter()
                    .map(|f| &f.name)
                    .collect::<Vec<_>>()
            )
            .unwrap(),
            c["assets"]
        );
    }
    for c in corpus["logs"].as_array().unwrap() {
        assert_eq!(
            codevalanche_workspace_publishing::vercel::safe_log(
                c["input"].as_str().unwrap(),
                Some("vcp_private_test_value"),
                "/workspace"
            ),
            c["result"].as_str().unwrap(),
            "{}",
            c["input"]
        )
    }
    for c in corpus["urls"].as_array().unwrap() {
        assert_eq!(
            serde_json::to_value(codevalanche_workspace_publishing::vercel::deployment_url(
                c["input"].as_str().unwrap(),
                c["environment"].as_str().unwrap()
            ))
            .unwrap(),
            c["result"]
        )
    }
    if cfg!(windows) {
        for c in corpus["digests"].as_array().unwrap() {
            let dir = tempfile::tempdir().unwrap();
            for (name, text) in c["files"].as_object().unwrap() {
                let file = dir.path().join(name);
                std::fs::create_dir_all(file.parent().unwrap()).unwrap();
                std::fs::write(file, text.as_str().unwrap()).unwrap()
            }
            assert_eq!(
                codevalanche_workspace_publishing::vercel::source_digest(dir.path()).unwrap(),
                c["digest"]
            );
        }
    }
}

#[cfg(windows)]
#[test]
fn windows_vercel_dpapi_uses_only_own_synthetic_scope() {
    use codevalanche_workspace_publishing::vercel::WindowsVercelProtector;
    use codevalanche_workspace_web_core::SecretProtector;
    assert!(
        std::env::var_os("CARGO_TARGET_DIR").is_some(),
        "Set CARGO_TARGET_DIR to the approved external target before running native tests"
    );
    let own = tempfile::Builder::new()
        .prefix("fn6-vercel-dpapi-")
        .tempdir()
        .unwrap();
    let scope = own.path().file_name().unwrap().to_string_lossy();
    let p = WindowsVercelProtector::for_scope("synthetic-tenant", &scope);
    let bytes = p.seal(b"synthetic-vercel-private-test-token").unwrap();
    assert!(!bytes.windows(9).any(|w| w == b"synthetic"));
    assert_eq!(
        p.open(&bytes).unwrap(),
        b"synthetic-vercel-private-test-token"
    );
    let other = WindowsVercelProtector::for_scope("synthetic-other-tenant", &scope);
    assert!(other.open(&bytes).is_err());
    std::fs::write(own.path().join("synthetic-sealed-token.bin"), bytes).unwrap();
}
