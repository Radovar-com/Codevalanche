//! FN-7 L7a end to end: a scheduled automation fires on the shell's beat and
//! runs as a native FN-3 run through the production owners and a fake Claude
//! Code CLI (`super`'s world), then settles its row and its thread.
//!
//! The automation owner is the one `agents_automations::compose` builds (the
//! real `NativeExecution`, `NativeProjects`, `NativeBeat` and FN-7's domain
//! over the person's profile), driven the way the shell drives it: `beat` on
//! the upkeep cadence, `poll` for the lease heartbeat and settlement. Like
//! the FN-3 scenarios it runs in a child test process (the run host binds
//! once) and needs `FN3_AGENT_HELPER`.
use super::*;
use crate::native_composition::agents_automations::{self as automations, Owner};
use codevalanche_desktop_domain_api::automations::{AdmittedContext, RouteRequest};

fn user() -> AdmittedContext {
    AdmittedContext { tenant_id: TENANT.into(), session_id: "fn7-e2e-session".into(), user_id: USER.into() }
}

fn route(owner: &Owner, method: &str, path: &str, query: &[(&str, &str)], body: Value, now_ms: i64) -> Value {
    let reply = owner.domain.handle(RouteRequest {
        context: user(),
        method: method.into(),
        path: path.into(),
        query: query.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
        body,
        now_ms,
    });
    assert_eq!(reply.status, 200, "{method} {path}: {}", reply.body);
    reply.body
}

/// The automation's run rows, as the Automations page lists them.
fn runs_of(owner: &Owner, world: &World, automation: &str) -> Vec<Value> {
    let root = world.root.to_string_lossy().into_owned();
    let listed = route(
        owner,
        "GET",
        "/api/codevalanche-desktop/automations/runs",
        &[("workspaceRoot", &root), ("automationId", automation)],
        Value::Null,
        automations_now(),
    );
    listed["runs"].as_array().unwrap().clone()
}

fn automations_now() -> i64 {
    codevalanche_desktop_domain_api::automations::millis(&automations::now_iso()).unwrap()
}

#[cfg(unix)]
#[test]
fn a_scheduled_automation_runs_end_to_end_through_a_fake_claude() {
    if install_helper().is_none() {
        eprintln!("FN3_AGENT_HELPER is not set: build codevalanche-agent-process-host and set it to run the FN-7 automation end-to-end test");
        return;
    }
    if std::env::var_os(CHILD).is_none() {
        let name = "native_composition::agents::e2e_tests::automations::a_scheduled_automation_runs_end_to_end_through_a_fake_claude";
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture", "--test-threads=1"])
            .env(CHILD, "1")
            .status()
            .expect("child test process");
        assert!(status.success(), "the automation end-to-end run failed in its child process");
        return;
    }
    let mut world = world();
    set_mode(&world, "answer");
    world.values.insert("CODEVALANCHE_DESKTOP_SCHEDULER_IDENTITY".into(), "local-owner".into());
    let profile = PathBuf::from(&world.values["CODEVALANCHE_DESKTOP_USER_DATA_DIR"]);
    // `compose`'s owner, with its base context and FN-3's authorization.
    let env: std::collections::HashMap<&str, &str> = world.values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let mut base = crate::native_route_extensions::agents::base_context(&env).expect("the agents base context");
    base.authorization = Some(runtime_tier(world.composed.as_ref().unwrap()).authorization);
    let archive = crate::native_composition::agents_automations_archive::reconciler(&world.values, base.clone());
    let owner = Owner::open(profile.clone(), world.runtime(), base, &world.values, archive).expect("the automation owner opens");

    // An hourly automation at minute 1, created on the hour (the next one,
    // so the schedule is laid from a time no beat has passed yet).
    let hour = 3_600_000;
    let on_the_hour = (automations_now() / hour + 1) * hour;
    let model_id = format!("anthropic:{}", world.choice["modelId"].as_str().unwrap());
    let created = route(
        &owner,
        "POST",
        "/api/codevalanche-desktop/automations",
        &[],
        json!({
            "workspaceRoot": world.root.to_str().unwrap(),
            "name": "Nightly check",
            "instructions": "Check the build.",
            "modelId": model_id,
            "connectionId": world.choice["connectionId"],
            "harnessId": "claude-code",
            "nativePermission": {"contractId": "claude-code", "value": "default", "native": {"permissionMode": "default"}},
            "trigger": {"type": "schedule", "preset": "hourly", "time": "0:01"},
            "enabled": true,
        }),
        on_the_hour,
    );
    let automation = created["automation"]["id"].as_str().unwrap().to_owned();

    // Node's boot window: the first beats leave automations alone.
    assert!(owner.beat(on_the_hour).is_empty(), "a beat inside the boot window ticks nothing");
    let deadline = Instant::now() + Duration::from_secs(40);
    loop {
        if owner.beat(on_the_hour) == vec![TENANT.to_owned()] {
            break;
        }
        assert!(Instant::now() < deadline, "the beat never ticked the tenant");
        std::thread::sleep(Duration::from_millis(500));
    }
    // Under 45 s later the beat coalesces; at minute 1 the schedule fires.
    assert!(owner.beat(on_the_hour + 30_000).is_empty());
    assert!(runs_of(&owner, &world, &automation).is_empty(), "nothing fired before minute 1");
    assert_eq!(owner.beat(on_the_hour + 60_000), vec![TENANT.to_owned()]);

    // The lease heartbeat and settlement, as the poll thread drives them.
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut now = on_the_hour + 60_000;
    let row = loop {
        now += 1_000;
        owner.poll(now);
        let runs = runs_of(&owner, &world, &automation);
        assert_eq!(runs.len(), 1, "one scheduled run: {runs:?}");
        if runs[0]["outcome"] != "running" {
            break runs[0].clone();
        }
        assert!(Instant::now() < deadline, "the automation run did not settle: {}", runs[0]);
        std::thread::sleep(Duration::from_millis(200));
    };
    assert_eq!(row["outcome"], "success", "{row}");
    assert_eq!(row["triggerFired"], "schedule", "{row}");
    assert_eq!(row["summary"], "Fixture answer 1", "{row}");
    let run = row["agentRunId"].as_str().unwrap();
    assert!(run.starts_with("run_automation_"), "{row}");
    assert_eq!(run, automations::delivery_run_id(row["nativeDelivery"]["deliveryId"].as_str().unwrap()), "{row}");

    // The native run: finished, over the automation's exact binding.
    let state = state(&world, run);
    assert_eq!(state["status"], "finished", "{state}");
    assert_eq!(state["engine"]["selectedModelId"], model_id, "{state}");
    assert_eq!(state["engine"]["modelChoice"]["connectionId"], world.choice["connectionId"], "{state}");
    // The CLI got the instructions and the scheduled wake trailer.
    let inputs = cli_inputs(&world);
    let words = inputs.last().unwrap().to_string();
    assert!(words.contains("Check the build.") && words.contains("schedule"), "{words}");

    // Its thread: `Automation: <name>`, owned by the automation, holding the
    // prompt and the answer once each.
    let conversation = row["conversationId"].as_str().expect("the run's conversation");
    assert_eq!(state["workspace"]["conversationId"], conversation, "{state}");
    let listed = codevalanche_conversations::conversations::list(&fn4(&world), &world.workspace, "include").unwrap();
    let thread = listed.iter().find(|c| c["id"] == conversation).unwrap();
    assert_eq!(thread["title"], "Automation: Nightly check", "{thread}");
    assert_eq!(thread["modelId"], model_id.as_str(), "the conversation goes on with the automation's model: {thread}");
    assert_eq!(thread["automationProvenance"]["automationId"], automation.as_str(), "{thread}");
    let transcript = messages(&world, conversation);
    let answers: Vec<&Value> = transcript.iter().filter(|m| m["role"] == "assistant").collect();
    assert_eq!(answers.len(), 1, "{transcript:?}");
    assert!(answers[0]["body"].as_str().unwrap().contains("Fixture answer 1"), "{transcript:?}");
    assert_eq!(transcript.iter().filter(|m| m["role"] == "user").count(), 1, "{transcript:?}");

    // Settled once: more polls and the next beat leave the row as it is.
    owner.poll(now + 30_000);
    assert_eq!(runs_of(&owner, &world, &automation), vec![row.clone()]);
    let health = route(&owner, "GET", "/api/codevalanche-desktop/automations/tick", &[], Value::Null, now + 31_000);
    assert_eq!(health["backgroundScheduler"]["owner"], "rust", "{health}");
}

/// `automations.json` of the project the world registered.
fn definitions_file(world: &World) -> PathBuf {
    fn find(dir: &Path) -> Option<PathBuf> {
        for entry in std::fs::read_dir(dir).ok()?.flatten() {
            let path = entry.path();
            if path.ends_with(".creator/automations/automations.json") {
                return Some(path);
            }
            if entry.file_type().ok()?.is_dir() {
                if let Some(found) = find(&path) {
                    return Some(found);
                }
            }
        }
        None
    }
    find(Path::new(&world.values["CODEVALANCHE_WORKSPACE_ROOT"])).expect("the project's automation definitions")
}

#[cfg(unix)]
#[test]
fn a_retention_automation_archives_idle_threads_end_to_end() {
    if install_helper().is_none() {
        eprintln!("FN3_AGENT_HELPER is not set: build codevalanche-agent-process-host and set it to run the FN-7 retention end-to-end test");
        return;
    }
    if std::env::var_os(CHILD).is_none() {
        let name = "native_composition::agents::e2e_tests::automations::a_retention_automation_archives_idle_threads_end_to_end";
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture", "--test-threads=1"])
            .env(CHILD, "1")
            .status()
            .expect("child test process");
        assert!(status.success(), "the retention end-to-end run failed in its child process");
        return;
    }
    let mut world = world();
    set_mode(&world, "answer");
    world.values.insert("CODEVALANCHE_DESKTOP_SCHEDULER_IDENTITY".into(), "local-owner".into());
    let profile = PathBuf::from(&world.values["CODEVALANCHE_DESKTOP_USER_DATA_DIR"]);
    let env: std::collections::HashMap<&str, &str> = world.values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let mut base = crate::native_route_extensions::agents::base_context(&env).expect("the agents base context");
    base.authorization = Some(runtime_tier(world.composed.as_ref().unwrap()).authorization);
    let archive = crate::native_composition::agents_automations_archive::reconciler(&world.values, base.clone());
    let owner = Owner::open(profile.clone(), world.runtime(), base, &world.values, archive).expect("the automation owner opens");

    // Two threads: one idle for a month, one touched just now.
    let aged = |days: i64| {
        let mut projects = fn4(&world).projects.clone();
        projects.now = codevalanche_desktop_domain_api::automations::iso(automations_now() - days * 86_400_000).unwrap();
        codevalanche_conversations::Context::new(projects)
    };
    let old = codevalanche_conversations::conversations::create(&aged(30), &world.workspace, &json!({"title": "Idle for a month"})).unwrap();
    let fresh = codevalanche_conversations::conversations::create(&aged(0), &world.workspace, &json!({"title": "Touched today"})).unwrap();

    // The retention automation: an hourly one at minute 1 whose kind the
    // person's ledger says is `thread_retention` (the routes never create one).
    let hour = 3_600_000;
    let on_the_hour = (automations_now() / hour + 1) * hour;
    let model_id = format!("anthropic:{}", world.choice["modelId"].as_str().unwrap());
    let created = route(
        &owner,
        "POST",
        "/api/codevalanche-desktop/automations",
        &[],
        json!({
            "workspaceRoot": world.root.to_str().unwrap(),
            "name": "Tidy threads",
            "instructions": "Archive what has gone quiet.",
            "modelId": model_id,
            "connectionId": world.choice["connectionId"],
            "harnessId": "claude-code",
            "nativePermission": {"contractId": "claude-code", "value": "default", "native": {"permissionMode": "default"}},
            "trigger": {"type": "schedule", "preset": "hourly", "time": "0:01"},
            "enabled": true,
        }),
        on_the_hour,
    );
    let automation = created["automation"]["id"].as_str().unwrap().to_owned();
    let file = definitions_file(&world);
    let mut rows: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    rows[0]["kind"] = json!("thread_retention");
    // Every edit raises the revision: a definition that changed under the
    // revision the scheduler already knows is refused.
    rows[0]["revision"] = json!(rows[0]["revision"].as_u64().unwrap() + 1);
    std::fs::write(&file, rows.to_string()).unwrap();

    let deadline = Instant::now() + Duration::from_secs(40);
    loop {
        if owner.beat(on_the_hour) == vec![TENANT.to_owned()] {
            break;
        }
        assert!(Instant::now() < deadline, "the beat never ticked the tenant");
        std::thread::sleep(Duration::from_millis(500));
    }
    assert_eq!(owner.beat(on_the_hour + 60_000), vec![TENANT.to_owned()]);
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut now = on_the_hour + 60_000;
    let row = loop {
        now += 1_000;
        owner.poll(now);
        let runs = runs_of(&owner, &world, &automation);
        assert_eq!(runs.len(), 1, "one scheduled run: {runs:?}");
        if runs[0]["outcome"] != "running" {
            break runs[0].clone();
        }
        assert!(Instant::now() < deadline, "the retention run did not settle: {}", runs[0]);
        std::thread::sleep(Duration::from_millis(200));
    };
    assert_eq!(row["outcome"], "success", "{row}");
    assert_eq!(row["summary"], "Retention archived 1 inactive conversation.", "{row}");
    let receipt = &row["retentionUndoReceipt"];
    assert_eq!(receipt["archived"].as_array().unwrap().len(), 1, "{row}");
    assert_eq!(receipt["archived"][0]["threadId"], old["id"], "{row}");
    assert!(receipt["expiresAt"].is_string(), "{row}");
    assert!(row.get("error").is_none_or(Value::is_null), "{row}");

    // The idle thread is archived, the fresh one and the run's own are not.
    let listed = codevalanche_conversations::conversations::list(&fn4(&world), &world.workspace, "include").unwrap();
    let find = |id: &Value| listed.iter().find(|c| c["id"] == *id).unwrap();
    assert_eq!(find(&old["id"])["archived"], true);
    assert_eq!(find(&fresh["id"])["archived"], false);
    let own = row["conversationId"].as_str().expect("the run's conversation");
    let thread = listed.iter().find(|c| c["id"] == own).unwrap();
    assert_eq!(thread["title"], "Automation: Tidy threads", "{thread}");
    assert_eq!(thread["automationProvenance"]["kind"], "heartbeat", "{thread}");
    assert_ne!(thread["archived"], true);
    // The run's thread says what it did, once.
    let transcript = messages(&world, own);
    let answers: Vec<&Value> = transcript.iter().filter(|m| m["role"] == "assistant").collect();
    assert_eq!(answers.len(), 1, "{transcript:?}");
    assert!(answers[0]["body"].as_str().unwrap().contains("Retention archived 1 inactive conversation."), "{transcript:?}");

    // Settled once: more polls leave the row as it is, and nothing runs twice.
    owner.poll(now + 30_000);
    assert_eq!(runs_of(&owner, &world, &automation), vec![row.clone()]);
}

#[cfg(unix)]
fn eventually<T>(what: &str, mut ask: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        if let Some(value) = ask() {
            return value;
        }
        assert!(Instant::now() < deadline, "not in time: {what}");
        std::thread::park_timeout(Duration::from_millis(100));
    }
}

/// The owner over a fresh world, with the first beat already past its boot window.
#[cfg(unix)]
fn ticking_owner(world: &mut World, on_the_hour: i64, automations: impl FnOnce(&Owner, &World)) -> Owner {
    world.values.insert("CODEVALANCHE_DESKTOP_SCHEDULER_IDENTITY".into(), "local-owner".into());
    let profile = PathBuf::from(&world.values["CODEVALANCHE_DESKTOP_USER_DATA_DIR"]);
    let env: std::collections::HashMap<&str, &str> = world.values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let mut base = crate::native_route_extensions::agents::base_context(&env).expect("the agents base context");
    base.authorization = Some(runtime_tier(world.composed.as_ref().unwrap()).authorization);
    let archive = crate::native_composition::agents_automations_archive::reconciler(&world.values, base.clone());
    let owner = Owner::open(profile, world.runtime(), base, &world.values, archive).expect("the automation owner opens");
    owner.bind_runs(&world.composed.as_ref().unwrap().runs);
    automations(&owner, world);
    eventually("the beat ticks the tenant", || (owner.beat(on_the_hour) == vec![TENANT.to_owned()]).then_some(()));
    owner
}

/// An hourly automation at minute 1 on `connection`.
#[cfg(unix)]
fn hourly(owner: &Owner, world: &World, name: &str, connection: &Value, now_ms: i64) -> String {
    let created = route(
        owner,
        "POST",
        "/api/codevalanche-desktop/automations",
        &[],
        json!({
            "workspaceRoot": world.root.to_str().unwrap(),
            "name": name,
            "instructions": "Check the build.",
            "modelId": format!("anthropic:{}", world.choice["modelId"].as_str().unwrap()),
            "connectionId": connection,
            "harnessId": "claude-code",
            "nativePermission": {"contractId": "claude-code", "value": "default", "native": {"permissionMode": "default"}},
            "trigger": {"type": "schedule", "preset": "hourly", "time": "0:01"},
            "enabled": true,
        }),
        now_ms,
    );
    created["automation"]["id"].as_str().unwrap().to_owned()
}

/// The connection an automation was saved with is gone and one other account of
/// the same provider is left: the run ends with that reason. It never works on
/// the account that is left, which nobody chose for it.
#[cfg(unix)]
#[test]
fn an_automation_whose_connection_was_deleted_stops_and_says_so() {
    if install_helper().is_none() {
        eprintln!("FN3_AGENT_HELPER is not set: build codevalanche-agent-process-host and set it to run the deleted-connection test");
        return;
    }
    if std::env::var_os(CHILD).is_none() {
        let name = "native_composition::agents::e2e_tests::automations::an_automation_whose_connection_was_deleted_stops_and_says_so";
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture", "--test-threads=1"])
            .env(CHILD, "1")
            .status()
            .expect("child test process");
        assert!(status.success(), "the deleted-connection run failed in its child process");
        return;
    }
    let mut world = world();
    set_mode(&world, "answer");
    let hour = 3_600_000;
    let on_the_hour = (automations_now() / hour + 1) * hour;
    let (mut gone, mut unnamed) = (String::new(), String::new());
    let owner = ticking_owner(&mut world, on_the_hour, |owner, world| {
        gone = hourly(owner, world, "Deleted account", &json!("f".repeat(32)), on_the_hour);
        // Saved before automations kept a connection: it still runs on the provider's one account.
        unnamed = hourly(owner, world, "No account saved", &world.choice["connectionId"], on_the_hour);
        let file = definitions_file(world);
        let mut saved: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        let old = saved.as_array_mut().unwrap().iter_mut().find(|row| row["id"] == unnamed.as_str()).unwrap();
        old.as_object_mut().unwrap().remove("connectionId");
        old["revision"] = json!(old["revision"].as_u64().unwrap() + 1);
        std::fs::write(&file, saved.to_string()).unwrap();
    });
    let mut now = on_the_hour;
    let rows = eventually("both automations settle", || {
        now += 5_000;
        owner.poll(now);
        owner.beat(now);
        let rows = [&gone, &unnamed].map(|id| runs_of(&owner, &world, id).first().cloned().unwrap_or(Value::Null));
        rows.iter().all(|row| row["outcome"].is_string() && row["outcome"] != "running").then_some(rows)
    });
    assert_eq!(rows[0]["outcome"], "failed", "{}", rows[0]);
    assert!(rows[0]["error"].as_str().unwrap().contains("automation_connection_binding_unavailable"), "{}", rows[0]);
    assert_eq!(rows[1]["outcome"], "success", "{}", rows[1]);
    let asked = cli_inputs(&world);
    assert_eq!(asked.len(), 1, "only the automation without a saved account reached a CLI: {asked:?}");
}

/// The first automation's Claude asks for a permission and gets no answer yet: the
/// second one runs to its end meanwhile, and the first goes on once it is allowed.
#[cfg(unix)]
#[test]
fn an_automation_waiting_for_an_approval_lets_the_next_one_run() {
    if install_helper().is_none() {
        eprintln!("FN3_AGENT_HELPER is not set: build codevalanche-agent-process-host and set it to run the waiting-approval test");
        return;
    }
    if std::env::var_os(CHILD).is_none() {
        let name = "native_composition::agents::e2e_tests::automations::an_automation_waiting_for_an_approval_lets_the_next_one_run";
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture", "--test-threads=1"])
            .env(CHILD, "1")
            .status()
            .expect("child test process");
        assert!(status.success(), "the waiting-approval run failed in its child process");
        return;
    }
    let mut world = world();
    set_mode(&world, "asks");
    // In `asks` mode the fake CLI sends Claude's own permission request and stops until it is answered.
    let at = r#"      [ "$mode" = hang ] && continue"#;
    let asking = r#"
      if [ "$mode" = asks ]; then
        printf '{"type":"control_request","request_id":"ask-1","request":{"subtype":"can_use_tool","tool_name":"Bash","tool_use_id":"toolu_ask","input":{"command":"make release"},"permission_suggestions":[]}}\n'
        while IFS= read -r line; do case "$line" in *control_response*ask-1*) printf '%s\n' "$line" >> "$dir/answers"; break ;; esac; done
      fi"#;
    assert!(FAKE_CLAUDE.contains(at));
    std::fs::write(world.fake_dir.join("claude"), FAKE_CLAUDE.replace(at, &format!("{at}{asking}"))).unwrap();
    let hour = 3_600_000;
    let on_the_hour = (automations_now() / hour + 1) * hour;
    let (mut asks, mut next) = (String::new(), String::new());
    let owner = ticking_owner(&mut world, on_the_hour, |owner, world| {
        asks = hourly(owner, world, "Asks first", &world.choice["connectionId"], on_the_hour);
        next = hourly(owner, world, "Needs nothing", &world.choice["connectionId"], on_the_hour);
    });
    let mut now = on_the_hour;
    let mut beat = || {
        now += 5_000;
        owner.poll(now);
        owner.beat(now);
    };
    let row = |id: &String| runs_of(&owner, &world, id).first().cloned().unwrap_or(Value::Null);
    let first = eventually("the first automation asks", || {
        beat();
        let run = row(&asks)["agentRunId"].as_str().map(str::to_owned)?;
        (!state(&world, &run)["pendingApprovalIds"].as_array()?.is_empty()).then_some(run)
    });
    set_mode(&world, "answer");
    let ended = eventually("the second automation ends while the first still waits", || {
        beat();
        Some(row(&next)).filter(|row| row["outcome"].is_string() && row["outcome"] != "running")
    });
    assert_eq!(ended["outcome"], "success", "{ended}");
    assert_eq!(row(&asks)["outcome"], "running", "it still waits for its answer");
    assert!(!world.fake_dir.join("answers").exists(), "nobody allowed anything for it");

    let approval = state(&world, &first)["pendingApprovalIds"][0].clone();
    let env: std::collections::HashMap<&str, &str> = world.values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let mut base = crate::native_route_extensions::agents::base_context(&env).unwrap();
    base.authorization = Some(runtime_tier(world.composed.as_ref().unwrap()).authorization);
    let ctx = automations::agent_context(&base, &user(), "req_test_approve");
    world.runtime().approve(&ctx, &first, &json!({"approvalId": approval, "scope": "terminal.exec", "grant": "auto"})).unwrap();
    let ended = eventually("the first automation goes on and ends", || {
        beat();
        Some(row(&asks)).filter(|row| row["outcome"] != "running")
    });
    assert_eq!(ended["outcome"], "success", "{ended}");
    assert_eq!(cli_inputs(&world).len(), 2, "each ran once");
}

/// Two automations of one project: the first one's Claude waits for the owner's Allow, and
/// the second one works until the file `finish` appears.
#[cfg(unix)]
struct AskedAndWorking {
    world: World,
    owner: Owner,
    now: std::cell::Cell<i64>,
    asks: String,
    works: String,
    /// The run of the first one, how the owner allows it, and as whom.
    first: String,
    allow: Value,
    ctx: codevalanche_agent_runtime::AgentContext,
}
#[cfg(unix)]
impl AskedAndWorking {
    fn new() -> Self {
        let mut world = world();
        set_mode(&world, "asks");
        let at = r#"      [ "$mode" = hang ] && continue"#;
        let turns = r#"
      if [ "$mode" = asks ]; then
        printf '{"type":"control_request","request_id":"ask-1","request":{"subtype":"can_use_tool","tool_name":"Bash","tool_use_id":"toolu_ask","input":{"command":"make release"},"permission_suggestions":[]}}\n'
        while IFS= read -r line; do case "$line" in *control_response*ask-1*) printf '%s\n' "$line" >> "$dir/answers"; break ;; esac; done
      fi
      if [ "$mode" = works ]; then while [ ! -e "$dir/finish" ]; do sleep 0.1; done; fi"#;
        assert!(FAKE_CLAUDE.contains(at));
        std::fs::write(world.fake_dir.join("claude"), FAKE_CLAUDE.replace(at, &format!("{at}{turns}"))).unwrap();
        let hour = 3_600_000;
        let on_the_hour = (automations_now() / hour + 1) * hour;
        let (mut asks, mut works) = (String::new(), String::new());
        let owner = ticking_owner(&mut world, on_the_hour, |owner, world| {
            asks = hourly(owner, world, "Asks first", &world.choice["connectionId"], on_the_hour);
            works = hourly(owner, world, "Works meanwhile", &world.choice["connectionId"], on_the_hour);
        });
        let env: std::collections::HashMap<&str, &str> = world.values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        let mut base = crate::native_route_extensions::agents::base_context(&env).unwrap();
        base.authorization = Some(runtime_tier(world.composed.as_ref().unwrap()).authorization);
        let ctx = automations::agent_context(&base, &user(), "req_test_answer");
        let mut s = Self { world, owner, now: std::cell::Cell::new(on_the_hour), asks, works, first: String::new(), allow: Value::Null, ctx };
        s.first = eventually("the first automation asks", || {
            s.beat();
            let run = s.row(&s.asks)["agentRunId"].as_str().map(str::to_owned)?;
            (!state(&s.world, &run)["pendingApprovalIds"].as_array()?.is_empty()).then_some(run)
        });
        set_mode(&s.world, "works");
        eventually("the second automation works", || {
            s.beat();
            (cli_inputs(&s.world).len() == 2).then_some(())
        });
        s.allow = json!({"approvalId": state(&s.world, &s.first)["pendingApprovalIds"][0], "scope": "terminal.exec", "grant": "auto"});
        s
    }
    fn beat(&self) {
        self.now.set(self.now.get() + 5_000);
        self.owner.poll(self.now.get());
        self.owner.beat(self.now.get());
    }
    fn row(&self, id: &str) -> Value {
        runs_of(&self.owner, &self.world, id).first().cloned().unwrap_or(Value::Null)
    }
    fn outcomes(&self) -> [Value; 2] {
        [self.row(&self.asks)["outcome"].clone(), self.row(&self.works)["outcome"].clone()]
    }
    /// How often the first one's Claude got the owner's Allow (a Stop answers it too, with its own refusal).
    fn answers(&self) -> usize {
        std::fs::read_to_string(self.world.fake_dir.join("answers")).map_or(0, |answers| answers.lines().filter(|line| line.contains(r#""behavior":"allow""#)).count())
    }
    fn finish(&self) {
        std::fs::write(self.world.fake_dir.join("finish"), "").unwrap();
    }
}

/// The owner allows the first automation while the second one works in the same project:
/// the answer is written at once, its Claude gets it only when the second one has ended,
/// and the run says why it does not go on yet.
#[cfg(unix)]
#[test]
fn an_answer_waits_until_the_other_automation_of_the_project_ends() {
    if install_helper().is_none() {
        eprintln!("FN3_AGENT_HELPER is not set: build codevalanche-agent-process-host and set it to run the answer-waits test");
        return;
    }
    if std::env::var_os(CHILD).is_none() {
        let name = "native_composition::agents::e2e_tests::automations::an_answer_waits_until_the_other_automation_of_the_project_ends";
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture", "--test-threads=1"])
            .env(CHILD, "1")
            .status()
            .expect("child test process");
        assert!(status.success(), "the answer-waits run failed in its child process");
        return;
    }
    let s = AskedAndWorking::new();
    s.world.runtime().approve(&s.ctx, &s.first, &s.allow).unwrap();
    assert_eq!(state(&s.world, &s.first)["pendingApprovalIds"], json!([]), "the owner's answer is taken at once");
    let refused = s.world.runtime().approve(&s.ctx, &s.first, &s.allow).unwrap_err();
    assert_eq!(refused.code, "codevalanche_agent_approval_not_pending", "a second click changes nothing");
    let said = s.world.runtime().store.read_run(&s.first).unwrap().into_iter()
        .filter(|e| e["kind"] == "tool.stdout" && e["payload"]["chunk"].as_str().is_some_and(|chunk| chunk.contains("harness_waiting"))).count();
    assert_eq!(said, 1, "the run says once why it waits");
    for _ in 0..8 {
        s.beat();
        std::thread::park_timeout(Duration::from_millis(250));
    }
    assert_eq!(s.answers(), 0, "both would write in the same folder");
    assert_eq!(s.outcomes(), [json!("running"), json!("running")]);

    s.finish();
    eventually("both automations end", || {
        s.beat();
        s.outcomes().iter().all(|outcome| outcome != "running").then_some(())
    });
    let ended = [s.row(&s.asks), s.row(&s.works)];
    assert_eq!(s.outcomes(), [json!("success"), json!("success")], "{ended:?}");
    assert!(ended[0]["finishedAt"].as_str() > ended[1]["finishedAt"].as_str(), "the answered one ends after the one it waited for");
    assert_eq!(s.answers(), 1, "the answer arrived once");
    assert_eq!(cli_inputs(&s.world).len(), 2, "each ran once");
}

/// An answer is kept a moment before it is written on the run. When the other automation
/// ends in that moment, the answer is not taken as given: it stays until it is written.
#[cfg(unix)]
#[test]
fn an_answer_that_is_not_written_yet_is_not_taken_as_given() {
    if install_helper().is_none() {
        eprintln!("FN3_AGENT_HELPER is not set: build codevalanche-agent-process-host and set it to run the answer-waits test");
        return;
    }
    if std::env::var_os(CHILD).is_none() {
        let name = "native_composition::agents::e2e_tests::automations::an_answer_that_is_not_written_yet_is_not_taken_as_given";
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture", "--test-threads=1"])
            .env(CHILD, "1")
            .status()
            .expect("child test process");
        assert!(status.success(), "the answer-waits run failed in its child process");
        return;
    }
    let s = AskedAndWorking::new();
    let asked = |lease: &codevalanche_desktop_domain_api::automations::delivery::DeliveryLeaseV1| automations::delivery_run_id(&lease.delivery_id) == s.first;
    let key = format!("approval:{}", s.allow["approvalId"].as_str().unwrap());
    s.owner.domain.answer_arrives(asked, &key, &json!({"kind": "approval", "body": s.allow}).to_string()).unwrap();
    s.finish();
    eventually("the second automation ends", || {
        s.beat();
        (s.row(&s.works)["outcome"] == "success").then_some(())
    });
    for _ in 0..4 {
        s.beat();
        std::thread::park_timeout(Duration::from_millis(250));
    }
    assert!(s.owner.domain.answer_kept(asked).unwrap(), "dropped before it was written, its agent would wait for ever");
    s.owner.domain.answer_done(asked, &key, false).unwrap();
    s.world.runtime().cancel(&s.ctx, &s.first, "owner_stop").unwrap();
}

/// Stopped while its answer waited: its Claude never gets the answer, and the scheduler
/// is free for the next one.
#[cfg(unix)]
#[test]
fn an_automation_stopped_while_its_answer_waits_never_gets_it() {
    if install_helper().is_none() {
        eprintln!("FN3_AGENT_HELPER is not set: build codevalanche-agent-process-host and set it to run the answer-waits test");
        return;
    }
    if std::env::var_os(CHILD).is_none() {
        let name = "native_composition::agents::e2e_tests::automations::an_automation_stopped_while_its_answer_waits_never_gets_it";
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture", "--test-threads=1"])
            .env(CHILD, "1")
            .status()
            .expect("child test process");
        assert!(status.success(), "the answer-waits run failed in its child process");
        return;
    }
    let s = AskedAndWorking::new();
    s.world.runtime().approve(&s.ctx, &s.first, &s.allow).unwrap();
    s.beat();
    // Stop from the conversation: the automations learn of it from the run.
    s.world.runtime().cancel(&s.ctx, &s.first, "owner_stop").unwrap();
    eventually("the first automation is stopped", || {
        s.beat();
        (s.outcomes()[0] == "canceled").then_some(())
    });
    assert_eq!(s.outcomes()[1], "running", "the other one goes on");
    s.finish();
    eventually("the second automation ends", || {
        s.beat();
        (s.outcomes()[1] == "success").then_some(())
    });
    s.beat();
    assert_eq!(s.answers(), 0);
    let custody = s.owner.domain.custody_snapshot().unwrap();
    assert!(custody.answers.is_empty() && custody.leases().next().is_none(), "{custody:?}");
}

/// The app closed under an automation's run and nobody has opened its
/// conversation since: the first look at the delivery wrote "failed" with the
/// status code for an error, in the history and as an answer of the agent.
#[cfg(unix)]
#[test]
fn a_run_the_restart_cut_settles_as_interrupted_and_writes_no_answer() {
    use codevalanche_agent_runtime::{runtime::operations, AgentContext};
    use codevalanche_desktop_domain_api::automations::{delivery::{CompletionOutcomeV1, DeliveryLeaseV1}, AgentExecution, ExecutionObservation};
    if std::env::var_os(CHILD).is_none() {
        let name = "native_composition::agents::e2e_tests::automations::a_run_the_restart_cut_settles_as_interrupted_and_writes_no_answer";
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture", "--test-threads=1"])
            .env(CHILD, "1")
            .status()
            .expect("child test process");
        assert!(status.success(), "the interrupted automation run failed in its child process");
        return;
    }
    let world = world();
    let env: std::collections::HashMap<&str, &str> = world.values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let mut base = crate::native_route_extensions::agents::base_context(&env).expect("the agents base context");
    base.authorization = Some(runtime_tier(world.composed.as_ref().unwrap()).authorization);
    let runtime = world.runtime();
    let conversation = codevalanche_conversations::conversations::create(&fn4(&world), &world.workspace, &json!({"title": "Automation: Nightly"})).unwrap();
    let delivery = "delivery_cut";
    let run = automations::delivery_run_id(delivery);
    let mut projects = base.clone();
    (projects.tenant_id, projects.owner_id, projects.now) = (TENANT.into(), USER.into(), automations::now_iso());
    let ctx = AgentContext { now: projects.now.clone(), projects, request_id: "req_cut".into() };
    let engine = json!({"selectedModelId": format!("anthropic:{}", world.choice["modelId"].as_str().unwrap()), "source": "manual", "modelChoice": world.choice});
    runtime.admit(&ctx, &json!({"action": "start_run", "serverRunId": run, "admissionKey": "automation:cut", "acceptedPrompt": "Check the build.", "engine": engine,
        "workspace": {"id": world.workspace, "rootRef": format!("local:{}", world.root.display()), "conversationId": conversation["id"]}})).unwrap();
    // The process that started the agent is gone.
    let tool = json!({"toolCallId": format!("automation_external_{run}"), "capabilityId": "external_agent.run", "providerId": "external-agent"});
    let mut request = tool.clone();
    request["toolInput"] = json!({"prompt": "Check the build.", "workspaceRoot": world.root, "selectedModelId": engine["selectedModelId"], "modelChoice": world.choice,
        "nativePermission": {"contractId": "claude-code", "value": "default", "native": {"permissionMode": "default"}}});
    runtime.request_tool(&ctx, &run, &request).unwrap();
    let requested = runtime.store.read_run(&run).unwrap().into_iter().find(|e| e["kind"] == "tool.requested").unwrap();
    let owner = requested["payload"]["operation"]["ownerId"].as_str().unwrap();
    operations::append_tool(&runtime.store, &run, "tool.started", &tool, &ctx.now, owner, &uuid::Uuid::new_v4().to_string()).unwrap();

    let authority = format!("adv1:{}:automation", "0".repeat(64));
    let lease: DeliveryLeaseV1 = serde_json::from_value(json!({
        "authorityId": authority, "claimId": "c", "leaseOwnerId": "o", "deliveryId": delivery, "runId": "row", "deliveryKind": "manual",
        "identity": {"type": "manual", "authorityId": authority, "invocationSequence": 1, "manualOfRunId": null}, "rootOccurrenceId": "r", "definitionFingerprint": "f",
        "retryPolicy": {"strategy": "none", "maxAttempts": 1, "baseDelayMs": 1000, "maxDelayMs": 1000, "retryCanceled": false},
        "claimedAtMs": 0, "heartbeatAtMs": 0, "leaseExpiresAtMs": 60_000,
    })).unwrap();
    let workspace = automations::tool_workspace(&ctx.projects, &world.workspace).unwrap();
    let execution = automations::NativeExecution::new(runtime, base, None);
    assert_eq!(execution.answer_fate(&user(), &workspace, &lease).unwrap(), codevalanche_desktop_domain_api::automations::AnswerFate::Cut, "an answer that waited is carried");
    let ExecutionObservation::Terminal(ended) = execution.observe(&user(), &workspace, &lease).unwrap() else { panic!("the run has ended") };
    assert_eq!(ended.outcome, CompletionOutcomeV1::Failed);
    assert_eq!(ended.run_metadata.get("interruptedByRestart"), Some(&json!(true)), "{:?}", ended.run_metadata);
    assert_eq!(ended.run_metadata.get("error"), None);
    assert_eq!(state(&world, &run)["status"], "interrupted");
    let said = messages(&world, conversation["id"].as_str().unwrap());
    assert!(said.iter().all(|m| !m["body"].as_str().unwrap_or("").contains("automation_hosted_run_unsettled")), "{said:?}");
}
