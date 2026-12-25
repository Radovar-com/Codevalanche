//! Planning a turn never asks for what a process starts with.
use super::*;

/// A reservation that refuses start material: only a process that starts may
/// ask for it (it checks a Codex home file by file).
struct PlannedOnly(Reservation);
impl ModelReservation for PlannedOnly {
    fn facts(&self) -> &ModelFacts { self.0.facts() }
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> { Err(refuse("start_material_asked_while_planning")) }
    fn planned_launch(&self, args: &[String]) -> AgentResult<LaunchMaterial> { self.0.launch_material(args) }
}

#[test]
fn a_turn_is_planned_without_asking_for_start_material() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().canonicalize().unwrap();
    let profile = temp.path().join("profile");
    let (ctx, scope) = (ctx(&workspace), scope(&workspace));
    let run = request("external_agent.run", json!({"prompt":"Hello"}));
    let threads = Arc::new(CodexThreads {
        env: plan_stores::codex_threads::StoreEnv::native(BTreeMap::from([("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile.to_string_lossy().into_owned())])),
    });
    let (owner, context) = super::super::super::agents_owners_ai::tests::synthetic(temp.path(), BTreeMap::new());
    let mut sources = sources(Arc::default(), Arc::default());
    sources.codex = Some(threads);
    sources.claude = Some(Arc::new(ClaudeSessions::new(profile.join("claude-threads.json"), Default::default())));
    sources.plugins = Some(super::super::super::agents_owners_plugins::PluginSources {
        registry: Arc::new(PluginRegistryOwner(owner, context)),
        user_data: Some(temp.path().into()),
        broker: None,
    });
    let helper = workspace.join("codevalanche-agent-process-host");
    std::fs::write(&helper, b"fixture helper").unwrap();
    let plans = NativePlans::new(helper, client_version(), Arc::new(sources));
    let codex = PlannedOnly(api_reservation("codex", "openai", "gpt-5.5", &profile.join("codex-home")));
    let planned = plans.prepare(&ctx, &scope, &codex, &run);
    assert!(matches!(planned, Ok(NativeActorPlan::Codex(_))), "{:?}", planned.err().map(|e| e.code));
    for (driver, model) in [("deepseek", "deepseek-chat"), ("zai", "glm-4.6")] {
        let claude = PlannedOnly(gateway_reservation("claude-code", driver, model, &profile));
        let planned = plans.prepare(&ctx, &scope, &claude, &run);
        assert_ne!(planned.err().map(|e| e.code).as_deref(), Some("start_material_asked_while_planning"), "{driver}");
    }
}
