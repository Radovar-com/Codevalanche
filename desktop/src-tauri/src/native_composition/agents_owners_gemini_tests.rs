//! FN-3 Gemini route: the credential scope and the session record match the
//! incumbent's own functions (the retired gemini-sessions oracle), and a
//! Gemini CLI turn is planned, resumed and refused through `NativePlans`.
//! Synthetic homes and a fixture executable only; no CLI or account is touched.
use super::*;
use crate::native_composition::agents_owners_plans::{client_version, ReplaySupport, ShellPlanSources};
use codevalanche_agent_runtime::{
    ports::{BoundUsage, LaunchMaterial, ModelChoice, ModelFacts},
    runtime::{
        native_plans::{NativePlanSources, NativePlans},
        ActorPlanOwner, NativeActorPlan, NativeToolRequest,
    },
};
use std::sync::Arc;

const FIXTURE: &str = include_str!("../../../../tests/fixtures/fn3-agent-runtime/gemini-sessions.json");
const SESSION: &str = "0b7e3c1a-2f4d-4a6b-9c8d-1e2f3a4b5c6d";

struct Reservation {
    facts: ModelFacts,
    executable: PathBuf,
    environment: BTreeMap<String, String>,
}
impl Reservation {
    fn new(executable: &Path, environment: &[(&str, &str)]) -> Self {
        Self {
            facts: ModelFacts {
                choice: ModelChoice {
                    connection_id: "gemini-connection".into(),
                    driver_id: DRIVER_ID.into(),
                    model_id: "gemini-2.5-pro".into(),
                    harness_id: HARNESS_ID.into(),
                },
                account: Value::Null,
                bound_usage: BoundUsage::Unknown,
                model: json!({}),
                connection: json!({}),
                credential_generation: "3".into(),
            },
            executable: executable.into(),
            environment: environment.iter().map(|(k, v)| ((*k).into(), (*v).into())).collect(),
        }
    }
}
impl ModelReservation for Reservation {
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        Ok(LaunchMaterial {
            executable: self.executable.clone(),
            args: args.to_vec(),
            cwd: std::env::temp_dir(),
            environment: self.environment.clone(),
        })
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
fn ctx(root: &Path) -> AgentContext {
    AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: root.into(),
            profile_dir: root.into(),
            home_dir: root.into(),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-10-29T13:00:00.000Z".into(),
            authorization: None,
        },
        request_id: "request-1".into(),
        now: "2026-10-29T13:00:00.000Z".into(),
    }
}
fn scope(root: &Path) -> RunScope {
    RunScope {
        tenant_id: "local-dev".into(),
        actor_id: "local-user".into(),
        workspace_id: "ws".into(),
        workspace_root: root.into(),
        conversation_id: "conversation".into(),
    }
}
fn request(input: Value) -> NativeToolRequest {
    NativeToolRequest {
        run_id: "run-1".into(),
        tool_call_id: "tool-1".into(),
        capability_id: "external_agent.run".into(),
        provider_id: "external-agent".into(),
        input,
        operation: Value::Null,
        policy_context: json!({}),
        user_question_resume: None,
        effective_effort: None,
        quota_replay: None,
        accepted_material: None,
    }
}

#[cfg(unix)]
#[test]
fn the_credential_scope_matches_the_incumbent() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let base = Path::new(fixture["base"].as_str().unwrap());
    let _ = std::fs::remove_dir_all(base);
    for (rel, text) in fixture["files"].as_object().unwrap() {
        let path = base.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text.as_str().unwrap()).unwrap();
    }
    let now = 1_798_000_000_000.0;
    for case in fixture["scopeCases"].as_array().unwrap() {
        let env = case["env"].as_object().unwrap().iter().map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned())).collect();
        let workspace = case["workspace"].as_str().map(|w| base.join(w));
        let scope = credential_scope(&env, &base.join(case["home"].as_str().unwrap()), workspace.as_deref(), now).unwrap();
        assert_eq!(scope.as_deref(), case["credentialScope"].as_str(), "{}", case["name"]);
    }
    let _ = std::fs::remove_dir_all(base);
}

#[test]
fn session_ids_and_models_follow_the_incumbent_rules() {
    assert!(is_session_id(SESSION));
    assert!(!is_session_id("0B7E3C1A-2F4D-4A6B-9C8D-1E2F3A4B5C6D"));
    assert!(!is_session_id("0b7e3c1a-2f4d-9a6b-9c8d-1e2f3a4b5c6d"));
    assert!(!is_session_id("0b7e3c1a-2f4d-4a6b-7c8d-1e2f3a4b5c6d"));
    assert_eq!(wire_model(" gemini-2.5-pro ").unwrap(), "gemini-2.5-pro");
    assert_eq!(wire_model("--yolo").unwrap_err().code, "gemini_cli_model_unqualified");
    assert_eq!(wire_model("").unwrap_err().code, "gemini_cli_model_unqualified");
}

fn sources(profile: &Path, home: &Path) -> ShellPlanSources {
    ShellPlanSources {
        codex: None,
        claude: None,
        gemini: Some(Arc::new(GeminiSessions {
            root: Some(profile.join("gemini-sessions")),
            home: home.into(),
        })),
        codex_runtime_version: Arc::new(|| None),
        engine_window: Arc::new(|_| None),
        replay: ReplaySupport::default(),
        window: Default::default(),
        read_history: false,
        tools: Default::default(),
        threads_read: Default::default(),
        plugins: None,
    }
}

#[test]
fn a_gemini_turn_is_planned_and_resumed_from_these_sources() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().canonicalize().unwrap();
    let (profile, home) = (workspace.join("profile"), workspace.join("home"));
    std::fs::create_dir_all(&home).unwrap();
    let cli = workspace.join("gemini");
    std::fs::write(&cli, b"fixture cli").unwrap();
    let helper = workspace.join("codevalanche-agent-process-host");
    std::fs::write(&helper, b"fixture helper").unwrap();
    let plans = NativePlans::new(helper, client_version(), Arc::new(sources(&profile, &home)));
    let (ctx, scope) = (ctx(&workspace), scope(&workspace));
    let model = Reservation::new(&cli, &[("GEMINI_API_KEY", "AIza-fixture-key")]);

    let NativeActorPlan::Gemini(fresh) = plans.prepare(&ctx, &scope, &model, &request(json!({"prompt":"Hello"}))).unwrap() else {
        panic!("gemini plan")
    };
    assert_eq!(fresh.selected_model, "gemini-2.5-pro");
    assert_eq!(fresh.resume_session_id, None);
    assert!(fresh.args.windows(2).any(|w| w == ["--model", "gemini-2.5-pro"]), "{:?}", fresh.args);
    assert!(!fresh.args.iter().any(|a| a == "--resume"));
    assert_eq!(fresh.known_secrets, vec!["AIza-fixture-key"]);
    assert!(fresh.prompt.contains("Hello"));

    let store = GeminiSessions {
        root: Some(profile.join("gemini-sessions")),
        home: home.clone(),
    };
    store.record(&ctx, &scope, &model, &NativeIdentity::Gemini { session_id: SESSION.into() }).unwrap();
    let NativeActorPlan::Gemini(resumed) = plans.prepare(&ctx, &scope, &model, &request(json!({"prompt":"Again"}))).unwrap() else {
        panic!("gemini plan")
    };
    assert_eq!(resumed.resume_session_id.as_deref(), Some(SESSION));
    assert!(resumed.args.windows(2).any(|w| w == ["--resume", SESSION]), "{:?}", resumed.args);

    // Another key is another credential: its history is never resumed.
    let other = Reservation::new(&cli, &[("GEMINI_API_KEY", "AIza-other-key")]);
    let NativeActorPlan::Gemini(fresh_again) = plans.prepare(&ctx, &scope, &other, &request(json!({"prompt":"Hi"}))).unwrap() else {
        panic!("gemini plan")
    };
    assert_eq!(fresh_again.resume_session_id, None);
}

#[test]
fn a_gemini_turn_refuses_with_a_code_when_the_cli_or_sign_in_is_missing() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().canonicalize().unwrap();
    let (profile, home) = (workspace.join("profile"), workspace.join("home"));
    std::fs::create_dir_all(&home).unwrap();
    let sources = sources(&profile, &home);
    let (ctx, scope) = (ctx(&workspace), scope(&workspace));

    let missing = Reservation::new(&workspace.join("no-such-gemini"), &[("GEMINI_API_KEY", "AIza-fixture-key")]);
    assert_eq!(sources.transport(&ctx, &scope, &missing).err().unwrap().code, "gemini_cli_unavailable");

    let cli = workspace.join("gemini");
    std::fs::write(&cli, b"fixture cli").unwrap();
    let signed_out = Reservation::new(&cli, &[]);
    assert_eq!(sources.conversation(&ctx, &scope, &signed_out).err().unwrap().code, "gemini_cli_authentication_required");

    // A half-written sign-in file is "could not read just now", not "sign in".
    let gemini_home = home.join(".gemini");
    std::fs::create_dir_all(&gemini_home).unwrap();
    std::fs::write(gemini_home.join("settings.json"), r#"{"security":{"auth":{"selectedType":"oauth-personal"}}}"#).unwrap();
    std::fs::write(gemini_home.join("oauth_creds.json"), "{\"refresh").unwrap();
    assert_eq!(sources.conversation(&ctx, &scope, &signed_out).err().unwrap().code, "gemini_cli_auth_unreadable");
}

/// Gemini CLI 0.68 over ACP answers `session/load` with "Authentication required"
/// when only the environment holds the sign-in: such a turn stays headless.
#[test]
fn a_sign_in_only_in_the_environment_is_told_from_one_in_the_settings() {
    let home = tempfile::tempdir().unwrap();
    let mut env = BTreeMap::from([("GEMINI_API_KEY".to_owned(), "k".to_owned())]);
    assert!(!sign_in_is_in_settings(&env, home.path()));
    std::fs::create_dir_all(home.path().join(".gemini")).unwrap();
    let settings = home.path().join(".gemini/settings.json");
    std::fs::write(&settings, r#"{"ui":{"theme":"x"}}"#).unwrap();
    assert!(!sign_in_is_in_settings(&env, home.path()));
    std::fs::write(&settings, r#"{"security":{"auth":{"selectedType":"gemini-api-key"}}}"#).unwrap();
    assert!(sign_in_is_in_settings(&env, home.path()));
    env.insert("GEMINI_CLI_HOME".into(), home.path().join("other").to_string_lossy().into_owned());
    assert!(!sign_in_is_in_settings(&env, home.path()));
}
