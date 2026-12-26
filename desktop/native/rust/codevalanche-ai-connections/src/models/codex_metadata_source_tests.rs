use super::{native, ModelsService};
use crate::{
    accounts::{
        metadata_home::PreparedMetadataHome,
        profiles::{self, Provider},
    },
    feed::revision::observation_revision,
    usage::{self, probe::CodexProbe, UsageService},
    Context, HttpRequest, HttpResponse, HttpTransport, Request, SecretCustody, TransportError,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
};

struct Offline;
impl HttpTransport for Offline {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("synthetic metadata requires no HTTP")
    }
}
impl SecretCustody for Offline {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unused".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("unused".into())
    }
}

const ROUTE: &str = "/api/codevalanche-desktop/usage/reset-credits/consume";
const KEY: &str = "0f8e2a4c-6b1d-4c3e-9a7f-2d5b8c1e4f60";

struct World {
    _root: tempfile::TempDir,
    ctx: Context,
    terminal: PathBuf,
    app: PathBuf,
    trace: PathBuf,
}
impl World {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let terminal = root.path().join("os-user/.codex");
        let data = root.path().join("app-data");
        let app = data.join("providers/codex-subscription");
        fs::create_dir_all(&data).unwrap();
        write_auth(&terminal, "terminal-fixture", "first");
        let cli = root.path().join(if cfg!(windows) {
            "codex-fixture.exe"
        } else {
            "codex-fixture"
        });
        let trace = root.path().join("requests");
        let source = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../../tests/limits/sol38-codex-metadata-cli.rs");
        assert!(Command::new("rustup")
            .args(["run", "1.100.1", "rustc", "--edition=2021"])
            .arg(source)
            .arg("-o")
            .arg(&cli)
            .status()
            .unwrap()
            .success());
        let env = BTreeMap::from([
            (
                "HOME".into(),
                terminal.parent().unwrap().display().to_string(),
            ),
            (
                "USERPROFILE".into(),
                terminal.parent().unwrap().display().to_string(),
            ),
            ("CODEX_HOME".into(), terminal.display().to_string()),
            (
                "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
                data.display().to_string(),
            ),
            ("FN2_CODEX_EXECUTABLE".into(), cli.display().to_string()),
            (
                "FN2_PROGRAMDATA".into(),
                root.path().join("program-data").display().to_string(),
            ),
            ("FN2_SOL38_TRACE".into(), trace.display().to_string()),
        ]);
        let ctx = Context::new(
            data,
            env,
            1_800_000_000_000,
            Arc::new(Offline),
            Arc::new(Offline),
        )
        .unwrap();
        Self {
            _root: root,
            ctx,
            terminal,
            app,
            trace,
        }
    }

    fn reset(&self) -> (u16, Value) {
        let request = Request::new(
            "POST",
            ROUTE,
            json!({"creditId":"fixture-credit","idempotencyKey":KEY}),
        );
        let result = UsageService::new().handle(&self.ctx, &request).unwrap();
        (result.status, serde_json::from_slice(&result.body).unwrap())
    }

    fn requests(&self) -> String {
        fs::read_to_string(&self.trace).unwrap_or_default()
    }

    fn inventory(&self) -> Value {
        let request = Request::new(
            "GET",
            "/api/codevalanche-desktop/providers/inventory",
            Value::Null,
        );
        let response = ModelsService::new().handle(&self.ctx, &request).unwrap();
        assert_eq!(response.status, 200);
        let result: Value = serde_json::from_slice(&response.body).unwrap();
        result["inventory"]["providers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["providerId"] == "codex")
            .unwrap()
            .clone()
    }
}

fn write_auth(home: &Path, account: &str, generation: &str) {
    fs::create_dir_all(home).unwrap();
    let claims = json!({"sub":"fixture-user","exp":3_000_000_000i64,
        "email":format!("{account}@example.invalid"),
        "https://api.openai.com/auth":{"chatgpt_account_id":account,"chatgpt_user_id":"fixture-user"}});
    let token = format!(
        "{}.{}.{}",
        URL_SAFE_NO_PAD.encode(b"{\"alg\":\"RS256\"}"),
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap()),
        URL_SAFE_NO_PAD.encode(generation)
    );
    let file = home.join("auth.json");
    fs::write(
        &file,
        json!({"auth_mode":"chatgpt","tokens":{"id_token":token,"access_token":token,
        "account_id":account,"refresh_token":format!("synthetic-{generation}")}})
        .to_string(),
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
    }
}

fn fingerprint(home: &Path) -> String {
    usage::credential_fingerprint(&usage::codex_credential_fingerprint(home).unwrap()).unwrap()
}

fn observed_codex_catalog(ctx: &Context, force: bool) -> Value {
    let service = ModelsService::new();
    let declared = service.shipped().unwrap();
    let definition = declared["providers"].as_array().unwrap().iter().find(|row| row["id"] == "codex").unwrap();
    let settings = super::evidence::Settings::load(ctx);
    let item = super::evidence::observe(ctx, &settings, definition, declared, true, true, None, force, None);
    super::projection::models(ctx, &settings, &[item], declared, false, None, Some(BTreeMap::new()))
}

#[test]
fn codex_catalog_survives_a_failed_read_only_for_the_same_sign_in() {
    let world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    let first = observed_codex_catalog(&world.ctx, true);
    assert_eq!(first["models"][0]["id"], "codex:app-fixture");
    fs::write(world.trace.with_file_name("catalog-scenario"), "offline").unwrap();
    let failed = observed_codex_catalog(&world.ctx, true);
    assert_eq!(failed["models"][0]["id"], "codex:app-fixture");
    assert_eq!(failed["models"][0]["source"], "static-snapshot");
    assert_eq!(failed["models"][0]["connections"][0]["catalogState"], "stale");
    assert_eq!(failed["degraded"], true);
    assert_eq!(failed["codexModelDiscovery"]["liveModelCount"], 0);
    write_auth(&world.app, "extra-fixture", "different");
    let rotated = observed_codex_catalog(&world.ctx, true);
    assert!(rotated["models"].as_array().unwrap().iter().all(|row| row["id"] != "codex:app-fixture"));
    assert_eq!(rotated["degraded"], true);
}

#[test]
fn unconfirmed_catalog_does_not_replace_confirmed_rows() {
    let world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    let first = observed_codex_catalog(&world.ctx, true);
    assert_eq!(first["source"], "live");
    fs::write(world.trace.with_file_name("catalog-scenario"), "local").unwrap();
    let stale = observed_codex_catalog(&world.ctx, true);
    assert_eq!(stale["models"][0]["id"], "codex:app-fixture");
    assert_eq!(stale["degraded"], true);
    assert_ne!(stale["codexModelDiscovery"]["state"], "live");
    fs::write(world.trace.with_file_name("catalog-scenario"), "remote").unwrap();
    let next = observed_codex_catalog(&world.ctx, false);
    assert_eq!(next["models"][0]["source"], "live-discovery");
    assert_eq!(world.requests().matches("models app-fixture").count(), 2);
    fs::write(world.trace.with_file_name("catalog-scenario"), "replacement").unwrap();
    let replaced = observed_codex_catalog(&world.ctx, true);
    assert_eq!(replaced["models"].as_array().unwrap().len(), 1);
    assert_eq!(replaced["models"][0]["id"], "codex:replacement");
    write_auth(&world.app, "extra-fixture", "second");
    fs::write(world.trace.with_file_name("catalog-scenario"), "local").unwrap();
    let cold = observed_codex_catalog(&world.ctx, true);
    assert_eq!(cold["degraded"], true);
    assert_ne!(cold["source"], "live");
}

#[test]
fn unobserved_connection_does_not_inherit_primary_rows() {
    let world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    let extra = Provider::Codex.root(&world.ctx).join("acct_00000004");
    write_auth(&extra, "extra-fixture", "second");
    fs::write(world.trace.with_file_name("catalog-scenario"), "offline-extra").unwrap();
    let answer = observed_codex_catalog(&world.ctx, true);
    let extra_id = profiles::connection_id("codex", "extra-fixture");
    assert_eq!(answer["models"][0]["connections"].as_array().unwrap().len(), 1);
    assert_ne!(answer["models"][0]["connections"][0]["connectionId"], extra_id);
    assert!(answer["connections"].as_array().unwrap().iter().any(|row| row["connectionId"] == extra_id));
    assert_eq!(answer["degraded"], true);
}

#[test]
fn renewable_catalog_uses_only_the_owned_home_before_metadata() {
    let world = World::new();
    let terminal = fs::read(world.terminal.join("auth.json")).unwrap();
    let path = world.app.join("auth.json");
    write_auth(&world.app, "app-fixture", "renewed");
    fs::write(world.trace.with_file_name("renewed-fixture.json"), fs::read(&path).unwrap()).unwrap();
    write_auth(&world.app, "app-fixture", "expired");
    let claims = json!({"sub":"fixture-user","exp":1_600_000_000i64,
        "email":"app-fixture@example.invalid",
        "https://api.openai.com/auth":{"chatgpt_account_id":"app-fixture","chatgpt_user_id":"fixture-user"}});
    let token = format!("e30.{}.c2ln", URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap()));
    let mut expired: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    expired["tokens"]["access_token"] = json!(token);
    expired["tokens"]["id_token"] = json!(token);
    fs::write(&path, serde_json::to_vec(&expired).unwrap()).unwrap();
    fs::write(world.trace.with_file_name("catalog-scenario"), "renew-app").unwrap();
    let before = profiles::inspect_codex_identity(&world.app, world.ctx.now_ms).unwrap();
    assert_eq!(before["renewable"], true);
    assert_ne!(before["ready"], true);
    let _ = observed_codex_catalog(&world.ctx, true);
    let answer = observed_codex_catalog(&world.ctx, true);
    let calls = world.requests();
    assert_eq!(calls.matches("renew app-fixture").count(), 1);
    assert!(calls.find("renew app-fixture").unwrap() < calls.find("models app-fixture").unwrap());
    assert_eq!(answer["models"][0]["id"], "codex:app-fixture");
    assert_eq!(answer["models"][0]["source"], "live-discovery");
    assert_eq!(terminal, fs::read(world.terminal.join("auth.json")).unwrap());
    assert!(!calls.contains("terminal-fixture"));
}

#[test]
fn nonempty_cache_without_catalog_evidence_is_not_live() {
    let world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    let first = observed_codex_catalog(&world.ctx, true);
    assert_eq!(first["models"][0]["id"], "codex:app-fixture");
    assert_eq!(first["source"], "live");
    for scenario in ["malformed", "unrelated"] {
        fs::write(world.trace.with_file_name("catalog-scenario"), scenario).unwrap();
        let answer = observed_codex_catalog(&world.ctx, true);
        assert!(world.requests().contains("unconfirmed app-fixture"));
        assert_eq!(answer["degraded"], true, "{scenario}");
        assert_eq!(answer["models"][0]["id"], "codex:app-fixture", "{scenario}");
        assert_eq!(answer["models"][0]["connections"][0]["catalogState"], "stale");
        assert_ne!(answer["codexModelDiscovery"]["state"], "live");
    }
    assert_eq!(world.requests().matches("unconfirmed app-fixture").count(), 2);
}

#[test]
fn offline_secondary_never_inherits_primary_models() {
    let world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    write_auth(&Provider::Codex.root(&world.ctx).join("acct_00000004"), "extra-fixture", "second");
    fs::write(world.trace.with_file_name("catalog-scenario"), "peer-down").unwrap();
    let answer = observed_codex_catalog(&world.ctx, true);
    assert!(world.requests().contains("offline extra-fixture"));
    assert_eq!(answer["degraded"], true);
    let first = profiles::connection_id("codex", "app-fixture");
    let other = profiles::connection_id("codex", "extra-fixture");
    assert!(answer["connections"].as_array().unwrap().iter().any(|c| c["connectionId"] == other));
    for field in ["models", "catalogModels"] {
        let row = answer[field].as_array().unwrap().iter().find(|r| r["id"] == "codex:app-fixture").unwrap();
        assert_eq!(row["connections"].as_array().unwrap().len(), 1);
        assert_eq!(row["connections"][0]["connectionId"], first);
    }
    assert!(!world.requests().contains("terminal-fixture"));
}

#[test]
fn codex_models_are_scoped_to_the_reporting_connection() {
    let world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    let extra = Provider::Codex.root(&world.ctx).join("acct_00000004");
    write_auth(&extra, "extra-fixture", "second");
    let answer = observed_codex_catalog(&world.ctx, true);
    for field in ["models", "catalogModels"] {
        let rows = answer[field].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        for account in ["app-fixture", "extra-fixture"] {
            let model = rows.iter().find(|row| row["id"] == format!("codex:{account}")).unwrap();
            let id = profiles::connection_id("codex", account);
            assert_eq!(model["modelChoice"]["connectionId"], id);
            assert_eq!(model["connections"].as_array().unwrap().len(), 1);
            assert_eq!(model["connections"][0]["connectionId"], id);
            assert_eq!(model["connections"][0]["catalogState"], "fresh");
        }
    }
    assert!(!world.requests().contains("terminal-fixture"));
}

#[test]
fn sol38_terminal_only_starts_no_metadata_or_quota_process() {
    let world = World::new();
    let terminal = fs::read(world.terminal.join("auth.json")).unwrap();
    let models = native::codex_models(&world.ctx);
    let quota = CodexProbe::new().refresh(&world.ctx, true);
    let calls = world.requests();
    assert!(models.is_err() && !quota && calls.is_empty(),
        "terminal-only account must not start metadata: models={models:?}, quota={quota}, calls={calls:?}");
    assert!(!world.ctx.user_data.join(".native-codex-metadata").exists());
    assert!(usage::read_bound_snapshot(&world.ctx)["codex"].is_null());
    assert_eq!(
        fs::read(world.terminal.join("auth.json")).unwrap(),
        terminal
    );
}

#[test]
fn sol38_terminal_only_inventory_and_saved_credit_require_app_sign_in() {
    let world = World::new();
    fs::write(world.ctx.user_data.join("codex-reset-credits.json"), json!({
        "version":1,"codex":{"credentialFingerprint":fingerprint(&world.terminal),
        "observedAt":world.ctx.now_ms,"availableCount":1,"expiresAt":[1_900_000_000i64],
        "credits":[{"id":"fixture-credit","resetType":"codexRateLimits","status":"available","expiresAt":1_900_000_000i64}]}
    }).to_string()).unwrap();
    let inventory = world.inventory();
    let (status, _) = world.reset();
    assert_eq!(
        (inventory["effectiveReadiness"]["status"].as_str(), status),
        (Some("not_signed_in"), 409),
        "the terminal row and its saved credit must be unavailable"
    );
    assert!(world.requests().is_empty());
}

#[test]
fn sol38_app_identity_drives_models_quota_credits_and_revision() {
    let world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    let history = world.app.join("session_index.jsonl");
    fs::write(&history, b"existing synthetic history\n").unwrap();
    let extra = Provider::Codex.root(&world.ctx).join("acct_00000004");
    write_auth(&extra, "extra-fixture", "first");
    let models = native::codex_models(&world.ctx).unwrap();
    assert_eq!(models[0]["id"], "codex:app-fixture");
    assert!(CodexProbe::new().refresh(&world.ctx, true));
    let snapshot = usage::read_bound_snapshot(&world.ctx);
    let extra_id = profiles::connection_id("codex", "extra-fixture");
    assert_eq!(snapshot["codex"]["rateLimitWindows"][0]["usedPercent"], 17);
    assert_eq!(
        snapshot[format!("codex@{extra_id}")]["rateLimitWindows"][0]["usedPercent"],
        29
    );
    assert_eq!(world.reset(), (200, json!({"ok":true,"outcome":"reset"})));
    let calls = world.requests();
    assert!(
        calls.contains("consume app-fixture") && calls.matches("quota app-fixture").count() >= 2
    );
    assert!(!calls.contains("terminal-fixture"));
    let inventory = world.inventory();
    assert_eq!(inventory["effectiveReadiness"]["status"], "ready");
    assert!(inventory["effectiveReadiness"]["message"]
        .as_str()
        .unwrap()
        .contains("app-fixture@"));
    let revision = observation_revision(&world.ctx, "unchanged-model-generation");
    let model_generation = ModelsService::new().provider_catalog_generation(&world.ctx);
    let calls_before_rotation = world.requests();
    write_auth(
        &world.terminal,
        "another-terminal-fixture",
        "second-generation",
    );
    assert_eq!(
        observation_revision(&world.ctx, "unchanged-model-generation"),
        revision
    );
    assert_eq!(
        ModelsService::new().provider_catalog_generation(&world.ctx),
        model_generation
    );
    assert_eq!(native::codex_models(&world.ctx).unwrap(), models);
    assert_eq!(world.requests(), calls_before_rotation);
    assert!(usage::read_bound_snapshot(&world.ctx)["codex"].is_object());
    write_auth(&world.app, "app-fixture", "second-generation");
    assert_ne!(
        observation_revision(&world.ctx, "unchanged-model-generation"),
        revision
    );
    assert_ne!(
        ModelsService::new().provider_catalog_generation(&world.ctx),
        model_generation
    );
    assert!(usage::read_bound_snapshot(&world.ctx)["codex"].is_null());
    assert_eq!(native::codex_models(&world.ctx).unwrap(), models);
    assert!(world.requests().len() > calls_before_rotation.len());
    assert_eq!(fs::read(history).unwrap(), b"existing synthetic history\n");
}

#[test]
fn sol38_explicit_app_session_takes_precedence_over_inherited_terminal() {
    let mut world = World::new();
    let selected = Provider::Codex.root(&world.ctx).join("acct_00000008");
    write_auth(&world.app, "app-fixture", "first");
    write_auth(&selected, "extra-fixture", "first");
    world.ctx.env.insert(
        "CODEVALANCHE_DESKTOP_CODEX_HOME".into(),
        selected.display().to_string(),
    );
    assert_eq!(
        native::codex_models(&world.ctx).unwrap()[0]["id"],
        "codex:extra-fixture"
    );
    assert!(CodexProbe::new().refresh(&world.ctx, true));
    assert_eq!(
        usage::read_bound_snapshot(&world.ctx)["codex"]["credentialFingerprint"],
        fingerprint(&selected)
    );
    assert_eq!(world.reset().0, 200);
    assert!(world.requests().contains("consume extra-fixture"));
}

#[test]
fn sol38_metadata_rejects_an_old_copied_home() {
    let mut world = World::new();
    let copied = world.ctx.user_data.join("codex-run-homes/old-home");
    write_auth(&copied, "terminal-fixture", "first");
    world
        .ctx
        .env
        .insert("CODEX_HOME".into(), copied.display().to_string());
    assert!(PreparedMetadataHome::prepare(&world.ctx).is_err());
    assert!(PreparedMetadataHome::prepare_from_home(&world.ctx, &copied).is_err());
    assert!(PreparedMetadataHome::prepare_from_home(&world.ctx, &world.terminal).is_err());
    assert!(native::codex_models(&world.ctx).is_err());
    assert!(!world.ctx.user_data.join(".native-codex-metadata").exists());
    assert!(world.requests().is_empty());
}

#[test]
fn sol38_automatic_uses_the_app_session_without_a_terminal_home_hint() {
    use crate::{
        configured::identity::{ensure_slot, Env},
        feed::default_run::{Input, NativeDefaultRun},
    };
    let mut world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    let env = Env::new(world.ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    let connection = ensure_slot(&env, "codex-primary").unwrap();
    let input = Input {
        choice: json!({"kind":"agent_default","connectionId":connection,"driverId":"codex","harnessId":"codex"}),
        driver_id: "codex".into(),
        harness_id: "codex".into(),
        workspace_root: None,
        command: world.ctx.env("FN2_CODEX_EXECUTABLE").map(str::to_owned),
    };
    let named = NativeDefaultRun::capture(&world.ctx, &input).unwrap();
    assert_eq!(Path::new(&named.env()["CODEX_HOME"]), world.app);
    world.ctx.env.remove("CODEX_HOME");
    let unnamed = NativeDefaultRun::capture(&world.ctx, &input).unwrap();
    assert_eq!(Path::new(&unnamed.env()["CODEX_HOME"]), world.app);
    assert_eq!(unnamed.source_reference(), named.source_reference());
    assert!(world.requests().is_empty());
}

fn account_status(world: &World) -> Value {
    let response = crate::accounts::AccountService::new()
        .handle(
            &world.ctx,
            &Request::new("GET", "/api/codevalanche-desktop/codex/auth", Value::Null),
        )
        .unwrap();
    serde_json::from_slice::<Value>(&response.body).unwrap()["auth"].clone()
}

fn terminal_auth(world: &World) -> (Vec<u8>, std::time::SystemTime, usize) {
    let auth = world.terminal.join("auth.json");
    (
        fs::read(&auth).unwrap(),
        fs::metadata(auth).unwrap().modified().unwrap(),
        fs::read_dir(&world.terminal).unwrap().count(),
    )
}

#[test]
fn sol38_m10_account_settings_refuse_a_redirected_log() {
    refuse_redirected_home("log");
}

#[test]
fn sol38_m10_account_settings_refuse_redirects_below_other_subfolders() {
    refuse_redirected_home("plugins/cache/old-entry");
}

fn refuse_redirected_home(relative: &str) {
    let world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    let terminal_before = terminal_auth(&world);
    let link = world.app.join(relative);
    fs::create_dir_all(link.parent().unwrap()).unwrap();
    link_directory(&link, &world.terminal);
    let status = account_status(&world);
    let calls = world.requests();
    unlink_directory(&link);
    assert_eq!(terminal_auth(&world), terminal_before);
    assert!(status["authenticated"] == false && calls.is_empty(),
            "home with {relative} must refuse the account probe: status={status:?}, calls={calls:?}");
}

#[test]
fn sol38_m10_account_settings_reuse_the_app_session_after_upgrade() {
    let mut world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    let selected = Provider::Codex.root(&world.ctx).join("acct_00000017");
    write_auth(&selected, "extra-fixture", "first");
    let history = selected.join("session_index.jsonl");
    fs::write(&history, b"fixture history from the previous version\n").unwrap();
    fs::write(
        world.ctx.user_data.join("codex-history-separation.json"),
        r#"{"format":"codevalanche.desktop.codex_history_separation.v1","separated":false}"#,
    )
    .unwrap();
    world.ctx.env.insert(
        "CODEVALANCHE_DESKTOP_CODEX_HOME".into(),
        selected.display().to_string(),
    );
    world.ctx = Context::new(
        world.ctx.user_data.clone(),
        world.ctx.env.clone(),
        world.ctx.now_ms,
        world.ctx.transport.clone(),
        world.ctx.custody.clone(),
    )
    .unwrap();
    let terminal_before = terminal_auth(&world);
    let saved_files = [selected.join("auth.json"), history];
    let file_state = |path: &PathBuf| {
        (
            fs::read(path).unwrap(),
            fs::metadata(path).unwrap().modified().unwrap(),
        )
    };
    let app_before = saved_files.each_ref().map(file_state);
    assert_eq!(account_status(&world)["authenticated"], true);
    let refresh = crate::accounts::AccountService::new()
        .handle(
            &world.ctx,
            &Request::new(
                "POST",
                "/api/codevalanche-desktop/codex/auth",
                json!({"action":"refresh"}),
            ),
        )
        .unwrap();
    assert_eq!(refresh.status, 200);
    let refreshed: Value = serde_json::from_slice(&refresh.body).unwrap();
    assert_eq!(refreshed["auth"]["authenticated"], true);
    assert_eq!(refreshed["auth"]["authMode"], "chatgpt");
    let requests = world.requests();
    let lines: Vec<_> = requests.lines().collect();
    assert_eq!(lines, ["login status extra-fixture"; 2]);
    assert_eq!(saved_files.each_ref().map(file_state), app_before);
    assert_eq!(terminal_auth(&world), terminal_before);
    println!("Synthetic child trace after reloading retained app data:\n{requests}");
}

#[test]
fn sol38_m10_plugin_settings_install_and_adopt_from_the_same_app_home() {
    let world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    let terminal_before = terminal_auth(&world);
    let response = install_catalog_plugin(&world);
    let calls = world.requests();
    assert_eq!(terminal_auth(&world), terminal_before);
    assert_eq!(
        response.status, 200,
        "Settings should adopt the app installation: {calls}"
    );
    let body: Value = serde_json::from_slice(&response.body).unwrap();
    assert!(body
        .to_string()
        .contains("skill:codex:template-creator@openai-primary-runtime"));
    assert!(world.app.join("config.toml").is_file());
    assert_eq!(
        calls,
        "plugin list --available --json app-fixture\nplugin add template-creator@openai-primary-runtime app-fixture\n"
    );
}

fn install_catalog_plugin(world: &World) -> crate::Response {
    crate::services::Services::new()
        .handle(
            &world.ctx,
            &Request::new(
                "POST",
                "/api/codevalanche-desktop/plugins",
                json!({"action":"install_catalog","catalogId":"template-creator"}),
            ),
        )
        .unwrap()
}

#[test]
fn sol38_m12_cache_rotation_keeps_the_selected_account() {
    use crate::accounts::process::auxiliary_probe::measure;

    let world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    let cache = world.app.join("plugins/cache");
    fs::create_dir_all(&cache).unwrap();
    let old = cache.join("index.tmp");
    let new = cache.join("index-rotated");
    fs::write(&old, b"ordinary synthetic cache entry").unwrap();

    let (status, timing) = measure(Some((old, new.clone())), || account_status(&world));
    assert_eq!(fs::read(new).unwrap(), b"ordinary synthetic cache entry");
    println!(
        "cache_rotation status={} scans={} child_started={}",
        status["status"],
        timing.scans,
        timing.child_exchange.is_some(),
    );
    assert_eq!(
        status["status"], "connected",
        "cache rotation before stat must preserve account status",
    );
    assert_eq!(world.requests(), "login status app-fixture\n");
}

#[test]
fn sol38_m12_existing_home_refuses_a_hard_link_before_launch() {
    let world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    let cache = world.app.join("plugins/cache");
    fs::create_dir_all(&cache).unwrap();
    let target = world.terminal.join("cache-fixture");
    fs::write(&target, b"outside the app home").unwrap();
    fs::hard_link(&target, cache.join("linked-cache")).unwrap();

    assert_eq!(account_status(&world)["authenticated"], false);
    assert!(world.requests().is_empty());
    assert_eq!(fs::read(target).unwrap(), b"outside the app home");
}

/// A Codex plan names the run's home by its path; only what starts in it reads
/// every file. The same paths are refused either way.
#[test]
fn a_codex_home_is_named_without_reading_its_files() {
    use crate::accounts::process::{auxiliary_probe::measure, codex_auxiliary_home_path, prepare_codex_auxiliary_home, validate_codex_auxiliary_home};
    let world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    let root = &world.ctx.user_data;
    let (named, timing) = measure(None, || codex_auxiliary_home_path(root, &world.app));
    assert_eq!((named.unwrap(), timing.scans), (world.app.clone(), 0));
    let (ready, timing) = measure(None, || prepare_codex_auxiliary_home(root, &world.app));
    assert_eq!((ready.unwrap(), timing.scans), (world.app.clone(), 1), "the status CLI starts in a home read file by file");
    let outside = root.parent().unwrap().join("elsewhere");
    for home in [outside, root.join("codex-run-homes").join("copied"), root.clone()] {
        assert_eq!(codex_auxiliary_home_path(root, &home).is_ok(), validate_codex_auxiliary_home(root, &home).is_ok(), "{}", home.display());
    }
    assert!(codex_auxiliary_home_path(root, &root.join("codex-run-homes").join("copied")).is_err());
}

#[test]
fn sol38_m12_auxiliary_latency_and_readiness_cost() {
    use crate::accounts::process::{auxiliary_probe::measure, validate_codex_auxiliary_home};

    for (layout, groups) in [("minimal", 0), ("representative", 12)] {
        let world = World::new();
        write_auth(&world.app, "app-fixture", "first");
        let mut files = 1;
        for branch in [world.app.join("sessions"), world.app.join("plugins/cache")] {
            for group in 0..groups {
                let dir = branch.join(format!("group-{group}"));
                fs::create_dir_all(&dir).unwrap();
                for index in 0..200 {
                    fs::write(dir.join(format!("item-{index}.jsonl")), b"{\"fixture\":true}\n")
                        .unwrap();
                    files += 1;
                }
            }
        }
        let directories = if groups == 0 { 0 } else { 2 * groups + 3 };
        println!("layout={layout} files={files} descendant_dirs={directories}");
        for iteration in 1..=3 {
            let (status, timing) = measure(None, || account_status(&world));
            assert_eq!(status["authenticated"], true);
            print_timing(layout, "account_status", iteration, timing);

            let (ready_home, timing) = measure(None, || {
                validate_codex_auxiliary_home(&world.ctx.user_data, &world.app)
            });
            assert_eq!(ready_home.unwrap(), world.app);
            print_timing(layout, "readiness_pre_cache_validation", iteration, timing);
        }
        let before = world.requests();
        let (installed, timing) = measure(None, || install_catalog_plugin(&world));
        assert_eq!(installed.status, 200);
        // Discovery and installation are distinct child launches. A listing
        // can change the home, so the writing child needs its own validation.
        let requests = world.requests();
        let calls = requests.strip_prefix(&before).unwrap();
        assert_eq!(calls, "plugin list --available --json app-fixture\nplugin add template-creator@openai-primary-runtime app-fixture\n");
        assert_eq!(timing.scans, calls.lines().count(), "one home validation per Codex process");
        println!("layout={layout} route=plugin_install scans={} scan_us={}", timing.scans, timing.scan_time.as_micros());
    }
}

fn print_timing(
    layout: &str,
    route: &str,
    iteration: usize,
    timing: crate::accounts::process::auxiliary_probe::Timing,
) {
    let prepare_us = timing.before_child.map_or(0, |elapsed| elapsed.as_micros());
    let child_us = timing.child_exchange.map_or(0, |elapsed| elapsed.as_micros());
    println!(
        "layout={layout} route={route} iteration={iteration} scans={} scan_us={} before_child_us={prepare_us} child_exchange_us={child_us}",
        timing.scans,
        timing.scan_time.as_micros()
    );
    assert_eq!(timing.scans, 1, "{route} should scan the existing home once");
}

fn link_directory(link: &Path, target: &Path) {
    #[cfg(windows)]
    {
        let result = Command::new("cmd.exe")
            .args(["/D", "/C", "mklink", "/J"])
            .arg(link.components().collect::<PathBuf>())
            .arg(target.components().collect::<PathBuf>())
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
}

fn unlink_directory(link: &Path) {
    #[cfg(windows)]
    fs::remove_dir(link).unwrap();
    #[cfg(unix)]
    fs::remove_file(link).unwrap();
}

#[test]
fn connections_no_blind_add_on_a_profile_with_no_marketplaces() {
    let world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    std::fs::write(world.app.join("empty-market"),"").unwrap();
    let response=install_catalog_plugin(&world);
    assert_eq!(response.status,409);
    assert_eq!(world.requests(),"plugin list --available --json app-fixture\n");
    assert!(String::from_utf8_lossy(&response.body).contains("plugin_marketplace_unavailable"));
}

#[test]
fn connections_codex_discovery_only_offers_exact_marketplace_matches() {
    let world=World::new();
    write_auth(&world.app,"app-fixture","first");
    let response=crate::services::Services::new().handle(&world.ctx, &Request::new("POST","/api/codevalanche-desktop/plugins",json!({"action":"check_codex_plugins"}))).unwrap();
    let data:Value=serde_json::from_slice(&response.body).unwrap();
    assert_eq!(response.status,200,"{data}");
    assert_eq!(data["codexAvailable"],json!(["data-analytics","template-creator"]));
    assert_eq!(world.requests(),"plugin list --available --json app-fixture\n");
    assert!(!data.to_string().contains("third-party"));
}

#[test]
fn sol38_batched_checks_keep_nested_links_out_of_both_homes() {
    use crate::accounts::{codex_home::validate_run_home, process::validate_codex_auxiliary_home};
    let world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    let cache = world.app.join("cache");
    fs::create_dir_all(&cache).unwrap();
    for index in 0..320 {
        fs::write(cache.join(format!("{index:04}")), b"fixture").unwrap();
    }
    let nested = cache.join("zz-nested");
    fs::create_dir(&nested).unwrap();
    let root = &world.ctx.user_data;
    let check = |ok| {
        assert_eq!(validate_run_home(root, &world.app).is_ok(), ok);
        assert_eq!(validate_codex_auxiliary_home(root, &world.app).is_ok(), ok);
    };
    check(true);
    let target = world.terminal.join("outside");
    fs::write(&target, b"outside").unwrap();
    fs::hard_link(&target, nested.join("link")).unwrap();
    check(false);
    assert_eq!(fs::read(&target).unwrap(), b"outside");
}

#[test]
fn sol38_check_large_batch_refuses_junction() {
    use crate::accounts::{codex_home::validate_run_home, process::validate_codex_auxiliary_home};
    let world = World::new();
    write_auth(&world.app, "app-fixture", "first");
    for index in 0..80 {
        fs::write(world.app.join(format!("file-{index}")), b"fixture").unwrap();
    }
    link_directory(&world.app.join("other"), &world.terminal);
    assert!(validate_codex_auxiliary_home(&world.ctx.user_data, &world.app).is_err());
    assert!(validate_run_home(&world.ctx.user_data, &world.app).is_err());
}
