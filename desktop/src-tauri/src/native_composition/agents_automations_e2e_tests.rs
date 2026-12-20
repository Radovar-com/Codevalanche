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
