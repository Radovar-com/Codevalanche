//! The registry gives the frozen answers of the incumbent, step by step (the
//! `registry` part of the fixture); the host authority resolves as
//! Node's config; the route answers Node's refusals.
use super::*;
use codevalanche_agent_runtime::workspace::{
    http::{BodyState, WorkspaceRequest, WorkspaceRuntime},
    ports::WorkspaceServices,
};
use codevalanche_projects::registry as projects;
use std::sync::atomic::AtomicBool;

const T0: i64 = 1_793_268_000_000; // 2026-10-29T10:00:00.000Z

fn fixture() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/fn3-agent-runtime/workspace_owners/node.json");
    serde_json::from_slice(&std::fs::read(path).expect("oracle fixture")).unwrap()
}
fn shown(result: Result<Value, &'static str>) -> Value {
    result.unwrap_or_else(|error| json!({ "error": error }))
}
fn settled(result: Result<Value, &'static str>) -> Value {
    match result {
        Ok(session) => json!({ "ok": true, "session": session }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}
fn native<'a>(workspace: &'a str, session: &'a str, status: &'a str, app: &'a str, display: &'a str, tier: &'a str) -> NativeSessionInput<'a> {
    NativeSessionInput {
        workspace_id: workspace,
        session_id: session,
        status,
        app_id: app,
        app_display_name: display,
        control_tier: tier,
        target_id: None,
        target_title: None,
        action: None,
        pending_decision: None,
        failure: None,
        now_ms: T0,
    }
}

#[test]
fn iso_matches_to_iso_string() {
    assert_eq!(iso(T0), "2026-10-29T10:00:00.000Z");
    assert_eq!(parse_ms("2026-10-29T10:00:00.010Z"), Some(T0 + 10));
}

/// The card's rows, step by step: a question waits as long as the person
/// takes, an answer counts once and only for its own question, and after it
/// the row ages out.
#[test]
fn the_registry_gives_every_frozen_answer() {
    let recorded = fixture();
    let mut steps = recorded["registry"].as_array().unwrap().iter();
    let mut check = |step: &str, answer: Value| {
        let row = steps.next().unwrap();
        assert_eq!(row["step"], step);
        assert_eq!(answer, row["answer"], "{step}");
    };
    let registry = SessionRegistry::default();
    let read = |workspace: &str, at: i64| registry.read(workspace, at).unwrap_or(Value::Null);
    let settle = |workspace: &str, nonce: &str, decision, at: i64| settled(registry.settle(workspace, nonce, decision, at));
    check("read none", read("ws_a", T0));
    let click = json!({"key":"studio.core.computerUseActionClick","params":{
        "x":"1024","y":7,"label":"x".repeat(400),"a":1,"b":2,"c":3,"d":4,"e":5,"f":6}});
    let mut asked = native("ws_a", "pending-run-1", "waiting_app_approval", "app.notepad", " Notepad ", "full");
    asked.action = Some(&click);
    asked.pending_decision = Some(("app_access", "nonce-1", true));
    check("native with question", shown(registry.record_native(asked)));
    check("waiting row never ages", read("ws_a", T0 + 11 * 60_000));
    check("settle wrong nonce", settle("ws_a", "nonce-2", ComputerDecision::AllowOnce, T0));
    check("settle allow once", settle("ws_a", "nonce-1", ComputerDecision::AllowOnce, T0 + 1_000));
    check("settle twice", settle("ws_a", "nonce-1", ComputerDecision::AllowOnce, T0 + 2_000));
    check("read within ttl", read("ws_a", T0 + 1_000 + SESSION_TTL_MS));
    check("read after ttl", read("ws_a", T0 + 1_001 + SESSION_TTL_MS));
    registry.record_native(native("ws_b", "s-1", "observing", "app.x", "X", "view_only")).unwrap();
    let typing = json!({"key":"studio.core.computerUseActionType"});
    let mut again = native("ws_b", "s-1", "acting", "app.x", "X", "view_only");
    (again.target_id, again.action, again.now_ms) = (Some("win:1"), Some(&typing), T0 + 5_000);
    check("native same session keeps start", shown(registry.record_native(again)));
    check("settle no question", settle("ws_b", "nonce-1", ComputerDecision::Deny, T0));
    let undeclared = json!({"key":"studio.core.somethingNobodyDeclared"});
    let mut risky = native("ws_c", "s-2", "waiting_app_approval", "app.y", "Y", "click_only");
    (risky.action, risky.pending_decision) = (Some(&undeclared), Some(("action_confirmation", "n3", false)));
    registry.record_native(risky).unwrap();
    check("native deny", settle("ws_c", "n3", ComputerDecision::AllowAlways, T0 + 10));
    check("native bad session id", shown(registry.record_native(native("ws_d", "bad id!", "observing", "app.x", "X", "full"))));
    let page = |workspace: &str, tool: &str, url: &str, title, shot, at| shown(registry.record_browser(workspace, tool, url, title, shot, at));
    check("browser first", page("ws_e", "browser_click", "http://localhost:3000/a?b=1", Some("Page"), Some("shots/1.png"), T0));
    check("browser again", page("ws_e", "browser_type", "http://127.0.0.1:3000", None, None, T0 + 10));
    check("browser over native", page("ws_b", "browser_observe", "http://127.0.0.1/", None, None, T0 + 20));
    check("browser remote url", page("ws_e", "browser_click", "http://example.com/", None, None, T0));
    assert!(steps.next().is_none());
}

/// A refused question ends its row, and the row then ages out like any other.
#[test]
fn a_refused_question_reads_as_stopped_and_ages_out() {
    let registry = SessionRegistry::default();
    let mut asked = native("ws", "pending-run", "waiting_app_approval", "app", "App", "full");
    asked.pending_decision = Some(("app_access", "nonce", true));
    registry.record_native(asked).unwrap();
    assert_eq!(registry.settle("ws", "nonce", ComputerDecision::Deny, T0).unwrap()["status"], "stopped");
    assert!(registry.read("ws", T0 + SESSION_TTL_MS).is_some());
    assert!(registry.read("ws", T0 + SESSION_TTL_MS + 1).is_none());
    assert!(registry.read("ws", T0).is_none());
}

#[test]
fn the_host_authority_resolves_as_node_does() {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let profile = base.join("profile");
    let exe = base.join("resources").join("runtime").join("codevalanche-computer-use-host");
    std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
    std::fs::write(&exe, b"host-bytes").unwrap();
    let values = |pairs: &[(&str, &Path)]| -> BTreeMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string_lossy().into_owned())).collect()
    };
    let p = profile.as_path();
    // Declared and present, with an absolute profile.
    let declared = values(&[(HOST_ENV, &exe), ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", p)]);
    assert_eq!(
        resolve_host(&declared, &base, false),
        Some(HostConfig { executable_path: exe.clone(), state_dir: profile.join("computer-use") })
    );
    // No profile, a relative declaration, or a missing file: no authority.
    assert_eq!(resolve_host(&values(&[(HOST_ENV, &exe)]), &base, false), None);
    let mut relative = declared.clone();
    relative.insert(HOST_ENV.into(), "runtime/host".into());
    assert_eq!(resolve_host(&relative, &base, false), None);
    let missing = values(&[(HOST_ENV, &base.join("absent")), ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", p)]);
    assert_eq!(resolve_host(&missing, &base, false), None);
    // The checkout's build only under the dev switch.
    let built = base.join("desktop/native/rust/computer-use/target/debug/codevalanche-computer-use-host.exe");
    std::fs::create_dir_all(built.parent().unwrap()).unwrap();
    std::fs::write(&built, b"dev").unwrap();
    let mut dev = values(&[("CODEVALANCHE_DESKTOP_USER_DATA_DIR", p)]);
    assert_eq!(resolve_host(&dev, &base, true), None);
    dev.insert("CODEVALANCHE_DESKTOP_COMPUTER_USE_DEV".into(), "1".into());
    assert_eq!(resolve_host(&dev, &base, true).map(|c| c.executable_path), Some(built));
    // Packaged: the manifest beside the binary must name it and its digest.
    let mut packaged = declared.clone();
    packaged.insert("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH".into(), base.join("resources").to_string_lossy().into_owned());
    assert_eq!(resolve_host(&packaged, &base, false), None);
    let manifest = exe.with_file_name("computer-use-manifest.json");
    let digest = format!("{:x}", Sha256::digest(b"host-bytes"));
    let write = |binary: &str, sha: &str| {
        std::fs::write(&manifest, json!({"format":"codevalanche-computer-use-package/v1","binary":binary,"sha256":sha}).to_string()).unwrap()
    };
    write("codevalanche-computer-use-host", &"0".repeat(64));
    assert_eq!(resolve_host(&packaged, &base, false), None);
    write("other", &digest);
    assert_eq!(resolve_host(&packaged, &base, false), None);
    write("codevalanche-computer-use-host", &digest);
    assert!(resolve_host(&packaged, &base, false).is_some());
    // A link is refused, even to the very file the manifest vouches for.
    #[cfg(unix)]
    {
        let real = exe.with_file_name("real-host");
        std::fs::rename(&exe, &real).unwrap();
        std::os::unix::fs::symlink(&real, &exe).unwrap();
        write("real-host", &digest);
        assert_eq!(resolve_host(&packaged, &base, false), None);
        std::fs::remove_file(&exe).unwrap();
        std::fs::rename(&real, &exe).unwrap();
        write("codevalanche-computer-use-host", &digest);
        assert!(resolve_host(&packaged, &base, false).is_some());
    }
    // A binary outside the resources is never the packaged one.
    let mut outside = packaged.clone();
    outside.insert("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH".into(), profile.to_string_lossy().into_owned());
    std::fs::create_dir_all(&profile).unwrap();
    assert_eq!(resolve_host(&outside, &base, false), None);
}

struct Unbound;
impl codevalanche_agent_runtime::workspace::ports::ConversationOwner for Unbound {
    fn canonical_id(&self, _: &ProjectsContext, _: &Value, id: &str, _: bool) -> ProjectsResult<String> {
        Ok(id.into())
    }
    fn assert_not_purged(&self, _: &ProjectsContext, _: &Value, _: &str) -> ProjectsResult<()> {
        Ok(())
    }
}

/// The route through the crate's real adapter: GET reads the registry; a
/// decision or a Stop answers Node's refusals.
#[test]
fn the_route_answers_as_node_without_a_native_question() {
    let temp = tempfile::tempdir().unwrap();
    let ctx = ProjectsContext {
        storage_root: temp.path().join("workspaces"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T10:00:00.000Z".into(),
        authorization: None,
    };
    for dir in [&ctx.storage_root, &ctx.profile_dir, &ctx.home_dir] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let made = projects::handle(&ctx, "POST", None, &BTreeMap::new(), &json!({"name":"Computer fixture"})).unwrap();
    let workspace = made["workspace"]["id"].as_str().unwrap().to_owned();
    let registry = Arc::new(SessionRegistry::default());
    let route = |host: Option<HostConfig>| {
        let browser = super::super::agents_owners_browser::browser_owner();
        let turns = super::super::agents_owners_turns::turns_owner();
        let queue: Arc<dyn codevalanche_agent_runtime::workspace::ports::QueueRunOwner> = Arc::new(super::super::agents::Unbound);
        let harness: Arc<dyn codevalanche_agent_runtime::workspace::ports::HarnessTurnOwner> = Arc::new(super::super::agents::Unbound);
        WorkspaceRuntime::new(WorkspaceServices {
            conversations: Arc::new(Unbound),
            browser,
            computer: Arc::new(NativeComputerUseOwner { host, registry: registry.clone() }),
            harness,
            turns,
            queue,
        })
    };
    let send = |runtime: &WorkspaceRuntime, method: &str, body: Value| {
        let response = runtime.dispatch(
            &ctx,
            WorkspaceRequest {
                method: method.into(),
                workspace_id: workspace.clone(),
                conversation_id: None,
                tail: "activity/computer-use".into(),
                query: BTreeMap::new(),
                body: if method == "GET" { BodyState::Absent } else { BodyState::Json(body) },
                cancelled: Arc::new(AtomicBool::new(false)),
            },
        );
        (response.status, response.body)
    };
    let none = route(None);
    assert_eq!(send(&none, "GET", Value::Null), (200, json!({"ok":true,"session":null})));
    assert_eq!(
        send(&none, "POST", json!({"action":"stop","sessionId":"s"})),
        (503, json!({"ok":false,"error":"computer_use_authority_unavailable"}))
    );
    assert_eq!(
        send(&none, "POST", json!({"action":"confirm_action","nonce":"n"})),
        (400, json!({"ok":false,"error":"computer_use_decision_invalid"}))
    );
    let live = route(Some(HostConfig { executable_path: "/host".into(), state_dir: "/state".into() }));
    assert_eq!(
        send(&live, "POST", json!({"action":"allow_once","nonce":"n"})),
        (409, json!({"ok":false,"error":"computer_use_decision_stale"}))
    );
    assert_eq!(
        send(&live, "POST", json!({"action":"stop","sessionId":"pending-run"})),
        (409, json!({"ok":false,"error":"computer_use_session_stale"}))
    );
    // A row recorded for the workspace is what GET shows.
    let mut row = native(&workspace, "s-9", "observing", "app.z", "Z", "full");
    row.now_ms = now_ms();
    let recorded = registry.record_native(row).unwrap();
    assert_eq!(send(&live, "GET", Value::Null), (200, json!({"ok":true,"session":recorded})));
}
