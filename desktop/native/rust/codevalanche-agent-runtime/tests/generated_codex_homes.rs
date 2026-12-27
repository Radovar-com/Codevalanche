//! Windows process proof for the two generated Codex write homes.
use codevalanche_agent_runtime::{
    ports::ModelChoice,
    provider_routes::{
        codex_home,
        codex_managed::CacheAuthority,
        engine::{self, EngineHold},
        launch::{engine_environment_with, LaunchInput},
        managed::{self, ConnectionRun},
    },
    AgentResult,
};
use codevalanche_ai_connections::{
    connections_runtime::RuntimeAuthority, Context, HttpRequest, HttpResponse, HttpTransport,
    SecretCustody, TransportError,
};
use codevalanche_loopback_http::proof;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
};
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));

type Env = BTreeMap<String, String>;
const PORT: u16 = 19_828;
const TOKEN: &str = "synthetic-engine-grant";
const PROOF: &str = "synthetic-engine-identity-for-sol28";
const TAG: &str = "deepseek-r1:14b";
const CONNECTION: &str = "cvconn_00000001-0000-4000-8000-000000000001";
const KEY: &str = "synthetic-openai-key";

struct NoCustody;
impl SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unavailable".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("unavailable".into())
    }
}

// In-process responses. No listener and no real engine.
struct Engine;
impl HttpTransport for Engine {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let base = format!("http://127.0.0.1:{PORT}");
        let path = request.url.strip_prefix(&base).expect("fixture endpoint");
        let mut headers = BTreeMap::new();
        let instance = json!({"engineGeneration": 3, "modelGeneration": 7,
            "planVersion": "a".repeat(64), "contextWindowTokens": 8192});
        let (status, body) = if let Some(challenge) = request.headers.get(proof::CHALLENGE_HEADER) {
            headers.insert(proof::PROOF_HEADER.into(), proof::proof(PROOF, challenge));
            (401, json!({"error":"engine_unauthorized"}))
        } else {
            assert_eq!(
                request
                    .headers
                    .get(engine::TOKEN_HEADER)
                    .map(String::as_str),
                Some(TOKEN)
            );
            match path {
                "/api/health" => (
                    200,
                    json!({"ok":true, "engineName":"node-llama-cpp", "pid":4242,
                    "generation":3, "processStartedAtMs":1_700_000_000_000u64,
                    "executable":"/synthetic/engine-control", "executableIdentity":"100:200"}),
                ),
                "/api/runtime/status" => (
                    200,
                    json!({"runtime":{"status":"ready", "tag":TAG,
                    "modelReady":true, "generation":3, "modelGeneration":7, "planVersion":"a".repeat(64),
                    "contextWindowTokens":8192, "planInputsCurrent":true}}),
                ),
                "/api/runtime/round/acquire" | "/api/runtime/round/release" => {
                    let input: Value = serde_json::from_slice(&request.body).unwrap();
                    (
                        200,
                        json!({"ok":true, "acquisitionId":input["acquisitionId"], "released":true,
                        "leaseToken":"synthetic-round-lease", "instanceBinding":instance,
                        "modelId":TAG, "artifactSha256":"c".repeat(64)}),
                    )
                }
                _ => panic!("unexpected fixture request {path}"),
            }
        };
        Ok(HttpResponse {
            status,
            headers,
            body: serde_json::to_vec(&body).unwrap(),
        })
    }
}

struct World {
    _temp: tempfile::TempDir,
    terminal: PathBuf,
    env_root: PathBuf,
    context: Context,
}
impl World {
    fn new(override_root: bool) -> Self {
        let temp =
            tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("synthetic test root"))
                .unwrap();
        let root = app_folder(temp.path());
        let app = root.join("app");
        let terminal = root.join("personal").join(".codex");
        let env_root = if override_root {
            root.join("other-profile")
        } else {
            app.clone()
        };
        let engine_root = env_root.join("codevalanche-engine");
        fs::create_dir_all(&app).unwrap();
        fs::create_dir_all(&terminal).unwrap();
        fs::create_dir_all(&engine_root).unwrap();
        fs::write(terminal.join("sentinel"), b"terminal thread").unwrap();
        fs::write(
            engine_root.join("engine.lock"),
            json!({"pid":4242, "port":PORT, "token":TOKEN,
            "startedAt":"2026-11-03T00:00:00.000Z", "engineName":"node-llama-cpp",
            "script":"engine-control", "generation":3, "processStartedAtMs":1_700_000_000_000u64,
            "executable":"/synthetic/engine-control", "executableIdentity":"100:200"})
            .to_string(),
        )
        .unwrap();
        let env = Env::from([
            (
                "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
                env_root.to_string_lossy().into_owned(),
            ),
            ("CODEVALANCHE_MANAGED_ENGINE_PORT".into(), PORT.to_string()),
            ("CODEX_HOME".into(), terminal.to_string_lossy().into_owned()),
            (
                "CODEVALANCHE_DESKTOP_CODEX_HOME".into(),
                terminal.to_string_lossy().into_owned(),
            ),
        ]);
        let context = Context::new(
            app,
            env,
            1_800_000_000_000,
            Arc::new(Engine),
            Arc::new(NoCustody),
        )
        .unwrap();
        Self {
            _temp: temp,
            terminal,
            env_root,
            context,
        }
    }

    fn input<'a>(
        &'a self,
        choice: &'a ModelChoice,
        connections: Arc<RuntimeAuthority>,
        affinity: Option<&'a CacheAuthority>,
    ) -> LaunchInput<'a> {
        LaunchInput {
            ctx: &self.context,
            raw_env: &self.context.env,
            choice,
            connections,
            cache_authority: affinity,
            workspace_id: "fixture-workspace",
            conversation_id: "fixture-conversation",
            run_id: "fixture-run",
            request: &Value::Null,
            projects: None,
            starter: Arc::new(engine::AdoptOnly),
            cancelled: &|| false,
            notice: None,
        }
    }

    fn api(&self) -> (Env, ConnectionRun) {
        self.try_api().unwrap()
    }

    fn try_api(&self) -> AgentResult<(Env, ConnectionRun)> {
        let authority = Arc::new(RuntimeAuthority::new());
        let challenge = authority.apply(&json!({"operation":"challenge"}));
        let reply = authority.apply(&json!({"operation":"snapshot", "incarnationId":challenge["incarnationId"],
            "storeEpoch":"fixture-epoch", "storeRevision":1, "legacyDefaults":{}, "connections":[{
                "connectionId":CONNECTION, "providerId":"openai", "credentialValue":KEY, "runConfig":{},
                "activation":{"activationId":"fixture-activation", "connectionId":CONNECTION,
                    "configRevision":1, "credentialRef":{"credentialId":"fixture-credential","version":"v1"},
                    "storeEpoch":"fixture-epoch", "policyId":"codevalanche-api-key", "policyRevision":1,
                    "enabledForNewRuns":true}
            }]}));
        assert_eq!(reply["ok"], true);
        let choice = ModelChoice {
            harness_id: "codex".into(),
            driver_id: "openai".into(),
            connection_id: CONNECTION.into(),
            model_id: "synthetic-model".into(),
        };
        let (env, run) = managed::api_key_launch(&self.input(&choice, authority, None))?;
        let run = run.unwrap();
        assert_eq!(run.lease().unwrap().connection_id(), CONNECTION);
        assert_eq!(env["OPENAI_API_KEY"], KEY);
        Ok((env, run))
    }

    fn local(&self) -> (Env, EngineHold) {
        proof::register_key(PORT, PROOF);
        let choice = ModelChoice {
            harness_id: "codex".into(),
            driver_id: engine::DRIVER_ID.into(),
            connection_id: "local".into(),
            model_id: TAG.into(),
        };
        let affinity = CacheAuthority {
            tenant_id: "tenant".into(),
            user_id: "user".into(),
            identity_source: "source".into(),
            identity_provider: "provider".into(),
            session_id: "session".into(),
            account_id: "account".into(),
            connection_id: "local".into(),
        };
        let input = self.input(&choice, Arc::new(RuntimeAuthority::new()), Some(&affinity));
        let (env, hold) = engine_environment_with(&input, None).unwrap();
        let generic = codex_home::home_binding(
            &format!("http://127.0.0.1:{PORT}"),
            &codex_home::Continuity {
                root_dir: &self.env_root,
                workspace_id: input.workspace_id,
                conversation_id: input.conversation_id,
                driver_id: None,
                connection_id: None,
                credential_scope: None,
            },
            false,
        )
        .unwrap()
        .0;
        assert_ne!(
            Path::new(&env["CODEX_HOME"]).file_name(),
            generic.file_name(),
            "expected the affinity route"
        );
        (env, hold)
    }

    fn assert_prepared(&self, env: &Env, parent: &str) {
        let home = Path::new(&env["CODEX_HOME"]);
        assert!(
            self.context.user_data.join(parent).is_dir(),
            "generated configuration belongs to the app profile"
        );
        assert_eq!(
            app_folder(home.parent().unwrap()),
            self.context.user_data.join(parent)
        );
        assert!(home.join("config.toml").is_file());
        assert_eq!(Path::new(&env["CODEVALANCHE_DESKTOP_CODEX_HOME"]), home);
        assert!(!self.env_root.join(parent).exists() || self.env_root == self.context.user_data);
    }

    fn verify_child_and_replacement(&self, env: &Env, check: impl Fn() -> AgentResult<()>) {
        let home = Path::new(&env["CODEX_HOME"]);
        let before = fs::metadata(self.terminal.join("sentinel"))
            .unwrap()
            .modified()
            .unwrap();
        check().unwrap();
        let output = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "generated_home_child", "--nocapture"])
            .current_dir(&self.context.user_data)
            .env_clear()
            .env("CODEX_HOME", home)
            .env("SOL28_CHILD", "1")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
        let actual = fs::read_to_string(home.join("child-observed-home")).unwrap();
        assert_eq!(Path::new(&actual), fs::canonicalize(home).unwrap());
        println!("child wrote marker at {actual}");
        let previous = home.with_extension("previous");
        fs::rename(home, &previous).unwrap();
        fs::create_dir(home).unwrap();
        assert!(
            check().is_err(),
            "the reservation accepted a different directory at the same path"
        );
        assert_eq!(fs::read_dir(home).unwrap().count(), 0);
        assert!(previous.join("child-observed-home").is_file());
        assert_eq!(
            fs::read(self.terminal.join("sentinel")).unwrap(),
            b"terminal thread"
        );
        assert_eq!(
            fs::metadata(self.terminal.join("sentinel"))
                .unwrap()
                .modified()
                .unwrap(),
            before
        );
        assert_eq!(fs::read_dir(&self.terminal).unwrap().count(), 1);
        println!("replacement refused and terminal fixture preserved");
    }
}

#[test]
fn generated_home_child() {
    if std::env::var_os("SOL28_CHILD").is_none() {
        return;
    }
    let home = fs::canonicalize(std::env::var_os("CODEX_HOME").unwrap()).unwrap();

    assert!(home.join("config.toml").is_file());
    fs::write(home.join("child-observed-home"), home.to_str().unwrap()).unwrap();
}

#[test]
fn key_configuration_uses_the_apps_root() {
    let world = World::new(true);
    let (env, _) = world.api();
    world.assert_prepared(&env, "codex-api-key-homes");
}

#[test]
fn affinity_configuration_uses_the_apps_root() {
    let world = World::new(true);
    let (env, _) = world.local();
    world.assert_prepared(&env, "codex-local-homes");
}

#[test]
fn api_key_reservation_checks_directory_identity() {
    let world = World::new(false);
    let (env, run) = world.api();
    world.verify_child_and_replacement(&env, || run.assert_current());
    assert!(run.admit_turn().is_err());
}

#[test]
fn affinity_reservation_checks_directory_identity() {
    let world = World::new(false);
    let (env, hold) = world.local();
    world.verify_child_and_replacement(&env, || hold.assert_alive());
}

fn m10_fixture_link(root: &Path, link: &Path, target: &Path) {
    assert!(link.starts_with(root) && target.starts_with(root));
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    #[cfg(windows)]
    {
        let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap());
        let status = Command::new(system.join("System32/WindowsPowerShell/v1.0/powershell.exe"))
            .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
                "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:M10_LINK -Target $env:M10_TARGET | Out-Null"])
            .env_clear()
            .env("SystemRoot", &system)
            .env("USERPROFILE", root)
            .env("HOME", root)
            .env("TEMP", root)
            .env("TMP", root)
            .env("M10_LINK", link)
            .env("M10_TARGET", target)
            .current_dir(root)
            .status().unwrap();
        assert!(status.success());
    }
}

fn m10_snapshot(root: &Path) -> Vec<(PathBuf, std::time::SystemTime, Option<Vec<u8>>)> {
    let mut result = Vec::new();
    let mut directories = vec![root.to_path_buf()];
    while let Some(directory) = directories.pop() {
        for entry in fs::read_dir(directory).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            // Asked of the entry itself: the list of its folder can still show an older time on Windows.
            let stat = fs::symlink_metadata(&path).unwrap();
            let bytes = if stat.is_dir() {
                directories.push(path.clone());
                None
            } else {
                Some(fs::read(&path).unwrap())
            };
            result.push((path, stat.modified().unwrap(), bytes));
        }
    }
    result.sort();
    result
}

#[test]
fn m10_api_key_upgrade_checks_before_rewriting_config() {
    let world = World::new(false);
    let (env, _) = world.api();
    let home = Path::new(&env["CODEX_HOME"]);
    let target = world.terminal.join(".sandbox");
    fs::create_dir(&target).unwrap();
    fs::write(target.join("sentinel"), b"prior terminal state").unwrap();
    let root = app_folder(world._temp.path());
    m10_fixture_link(&root, &home.join(".sandbox"), &target);
    let before = m10_snapshot(&world.terminal);
    let config = home.join("config.toml");
    fs::write(&config, b"previous version config").unwrap();

    // 21 Nov 2026: the Node app's shared sandbox junction is retired, not
    // refused, so a home from an earlier version keeps working. The link goes,
    // the person's own folder behind it is never written.
    let refused = world.try_api().err();
    assert_eq!(m10_snapshot(&world.terminal), before);
    assert_eq!(refused.map(|error| error.code), None);
    assert!(fs::symlink_metadata(home.join(".sandbox")).is_err(), "the legacy link is retired");
    assert_eq!(fs::read(world.terminal.join(".sandbox").join("sentinel")).unwrap(), b"prior terminal state");
    println!("legacy junction retired; the person's sandbox state untouched");
}

#[test]
fn m10_api_key_reservation_rechecks_inside_the_same_directory() {
    let world = World::new(false);
    let (env, run) = world.api();
    run.assert_current().unwrap();
    let home = Path::new(&env["CODEX_HOME"]);
    let nested = home.join("sessions").join("old");
    fs::create_dir_all(&nested).unwrap();
    let root = app_folder(world._temp.path());
    m10_fixture_link(&root, &nested.join("legacy-link"), &world.terminal);
    let before = m10_snapshot(&world.terminal);

    let mut launches = 0;
    let result = run.assert_current().map(|()| {
        launches += 1;
        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "generated_home_child"])
            .current_dir(&root)
            .env_clear()
            .env("HOME", &root)
            .env("USERPROFILE", &root)
            .env("TEMP", &root)
            .env("TMP", &root)
            .env("CODEX_HOME", home)
            .env("SOL28_CHILD", "1")
            .status()
            .unwrap();
        assert!(status.success());
    });
    assert_eq!(m10_snapshot(&world.terminal), before);
    assert_eq!(launches, 0, "launch would reach the process boundary");
    assert!(result.is_err());
    assert!(run.admit_turn().is_err());
    println!("existing reservation refused the nested link before spawn or reuse");
}
