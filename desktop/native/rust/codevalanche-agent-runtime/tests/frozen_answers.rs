//! The answers of the removed TypeScript code, replayed one by one: which queues a wakeup looks at, how
//! follow-ups fold into one turn and are sent, what may run without asking, which
//! harness was chosen last, which pictures are kept, which parked runs go on, and whom a Codex cache belongs to.
use codevalanche_agent_runtime::{
    actors::{parked, subagent, ControlCommand},
    http::runs, kernel,
    provider_routes::cache_authority::{self, SessionClaims},
    runtime::{background_resume as resume, generated_images, harness_choice, native_plans::NativeAttachment, operations,
        plan_stores::{handoff_materials::MaterialIdentity, handoff_resolver as resolver}, policy, quota_cli},
    steps,
    workspace::{
        coordination,
        ports::{ClaimRecoveryEvidence, QueueRunStatus},
        queue, queue_coalesce as fold, queue_dispatch as dispatch, queue_tick, queue_transport as transport,
        queue_work_index::{Found, Outcome, Plan, WorkIndex},
    },
    AgentResult, RuntimeClock,
};
use codevalanche_projects::ProjectsContext;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

#[path = "../../../../../tests/support/frozen.rs"]
mod recordings;
use recordings::on_this_system;

macro_rules! frozen {
    ($name:literal) => {
        include_str!(concat!("../../../../../tests/fixtures/fn3-agent-runtime/", $name))
    };
}
fn parse(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}
fn list(value: &Value) -> &Vec<Value> {
    value.as_array().unwrap()
}
fn text(value: &Value) -> String {
    value.as_str().unwrap().to_owned()
}
fn maybe(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}
/// Every difference at once, so that a change of behaviour is read whole.
fn same(differences: Vec<String>) {
    assert!(differences.is_empty(), "{} differences\n{}", differences.len(), differences.join("\n"));
}
fn compare(out: &mut Vec<String>, name: &str, frozen: &Value, native: &Value) {
    if frozen != native {
        out.push(format!("{name}\n  frozen {frozen}\n  native {native}"));
    }
}

#[test]
fn every_frozen_wakeup_looks_at_the_same_queues() {
    let fixture = parse(frozen!("queue-work-index-node.json"));
    let (mut index, mut plans, mut out) = (WorkIndex::default(), Vec::<Plan>::new(), vec![]);
    for step in list(&fixture["steps"]) {
        let now = step["nowMs"].as_i64().unwrap_or_default();
        match step["op"].as_str().unwrap() {
            "record" => index.record_mutation(step["workspaceId"].as_str(), step["workspaceRoot"].as_str(), step["conversationId"].as_str().unwrap()),
            "plan" => {
                let plan = index.plan(step["principal"].as_str().unwrap(), now);
                let native = match &plan {
                    Plan::Full { principal, epoch } => json!({"kind": "full", "principal": principal, "epoch": epoch}),
                    Plan::Targeted { principal, epoch, targets } => {
                        json!({"kind": "targeted", "principal": principal, "epoch": epoch, "targets": targets.iter().map(|t| t.to_value()).collect::<Vec<_>>()})
                    }
                };
                compare(&mut out, &format!("plan {}", plans.len()), &fixture["plans"][plans.len()], &native);
                plans.push(plan);
            }
            "commit" => {
                let outcomes: Vec<Outcome> = list(&step["outcomes"])
                    .iter()
                    .map(|o| Outcome {
                        workspace_id: text(&o["workspaceId"]),
                        workspace_root: maybe(&o["workspaceRoot"]),
                        conversation_id: maybe(&o["conversationId"]),
                        outcome: match o["outcome"].as_str().unwrap() {
                            "work" => Found::Work,
                            "idle" => Found::Idle,
                            _ => Found::Unknown,
                        },
                    })
                    .collect();
                let plan = &plans[step["plan"].as_u64().unwrap() as usize];
                index.commit(step["principal"].as_str().unwrap(), plan, step["complete"] == true, &outcomes, now);
            }
            other => panic!("{other}"),
        }
    }
    assert_eq!(plans.len(), list(&fixture["plans"]).len());
    same(out);
}

#[test]
fn every_frozen_harness_choice_leaves_the_same_file() {
    let mut out = vec![];
    for case in list(&parse(frozen!("harness-choice-node.json"))["cases"]) {
        let home = tempfile::tempdir().unwrap();
        let file = home.path().join(harness_choice::FILE_NAME);
        if let Some(prior) = case["prior"].as_str() {
            std::fs::write(&file, prior).unwrap();
        }
        let choice = &case["choice"];
        let wrote = harness_choice::record(home.path(), choice["driverId"].as_str().unwrap(), choice["harnessId"].as_str().unwrap(), case["at"].as_str().unwrap());
        let aside: Vec<String> = std::fs::read_dir(home.path())
            .unwrap()
            .map(|entry| entry.unwrap())
            .filter(|entry| entry.file_name().to_string_lossy().contains(".corrupt-"))
            .map(|entry| std::fs::read_to_string(entry.path()).unwrap())
            .collect();
        let native = json!({"wrote": wrote, "after": std::fs::read_to_string(&file).ok(), "corrupt": aside});
        compare(&mut out, case["name"].as_str().unwrap(), &json!({"wrote": case["wrote"], "after": case["after"], "corrupt": case["corrupt"]}), &native);
    }
    same(out);
}

#[test]
fn every_frozen_session_owns_the_same_codex_cache() {
    let mut out = vec![];
    for case in list(&parse(frozen!("codex-cache-authority-node.json"))["cases"]) {
        let claim = |key: &str| case["claims"][key].as_str().unwrap_or_default().to_owned();
        let claims = case["claims"].is_object().then(|| SessionClaims {
            tenant_id: claim("tenantId"),
            user_id: claim("userId"),
            source: claim("source"),
            provider: claim("provider"),
            idp_session_id: maybe(&case["claims"]["idpSessionId"]),
        });
        let native = cache_authority::resolve(claims.as_ref(), case["session"].get("value"), case["connectionId"].as_str().unwrap());
        let native = native.map_or(Value::Null, |a| {
            json!({"tenantId": a.tenant_id, "userId": a.user_id, "identitySource": a.identity_source, "identityProvider": a.identity_provider,
                "sessionId": a.session_id, "accountId": a.account_id, "connectionId": a.connection_id})
        });
        compare(&mut out, &case.to_string(), &case["result"], &native);
    }
    same(out);
}

/// The words of the voice instruction are the product's and change; everything else about the fold is replayed
/// with today's words in their place.
#[test]
fn every_frozen_follow_up_folds_the_same() {
    let raw = frozen!("queue-coalesce-node.json");
    let quoted = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    let was = text(&parse(raw)["text"]["instruction"]);
    let fixture = parse(&raw.replace(&quoted(&was), &quoted(fold::VOICE_TURN_INSTRUCTION)));
    assert_eq!(fixture["text"]["instruction"], fold::VOICE_TURN_INSTRUCTION);
    let mut out = vec![];
    let ids = |rows: &[Value]| rows.iter().map(|row| row["rowId"].clone()).collect::<Vec<_>>();
    for case in list(&fixture["plans"]) {
        let (rows, head) = (list(&case["rows"]), case["head"].as_u64().unwrap() as usize);
        let native = fold::plan(rows, head, case["actor"].as_str().unwrap());
        let native = native.map_or(Value::Null, |p| json!({"head": rows[head]["rowId"], "absorbed": ids(&p.absorbed), "payload": p.payload}));
        compare(&mut out, case["name"].as_str().unwrap(), &case["result"], &native);
    }
    for case in list(&fixture["blocked"]) {
        compare(&mut out, case["name"].as_str().unwrap(), &case["blocked"], &json!(fold::payload_blocked(&case["payload"])));
    }
    for case in list(&fixture["text"]["split"]) {
        let words = case["text"].as_str().unwrap();
        let (message, context) = fold::split_figma(words);
        let context = context.map(|(url, name)| json!({"url": url, "fileName": name}));
        let native = json!({"text": words, "message": message, "context": context, "voice": fold::has_voice(words), "stripped": fold::strip_voice(words)});
        compare(&mut out, "split", case, &native);
    }
    for case in list(&fixture["text"]["urls"]) {
        compare(&mut out, &case["url"].to_string(), &case["canonical"], &json!(fold::figma_canonical_url(case["url"].as_str().unwrap())));
    }
    for case in list(&fixture["text"]["append"]) {
        let native = fold::append_figma(case["message"].as_str().unwrap(), &(text(&case["url"]), text(&case["fileName"])));
        compare(&mut out, "append", &case["result"], &json!(native));
    }
    for case in list(&fixture["keys"]) {
        compare(&mut out, "key", &case["key"], &json!(fold::idempotency_key(&case["head"], list(&case["absorbed"]))));
    }
    for case in list(&fixture["reductions"]) {
        let native = queue::reduce(
            &case["before"],
            &case["intent"],
            case["now"].as_str().unwrap(),
            QueueRunStatus::Unknown,
            ClaimRecoveryEvidence::Unknown,
            &mut |kind| panic!("no id is made here: {kind}"),
        );
        let native = native.unwrap_or_else(|error| json!(error.message));
        compare(&mut out, case["name"].as_str().unwrap(), case.get("result").unwrap_or(&case["refusal"]), &native);
    }
    same(out);
}

#[test]
fn every_frozen_queued_row_becomes_the_same_request() {
    let fixture = parse(frozen!("queue-dispatch-node.json"));
    assert_eq!(fixture["attachmentMax"], dispatch::ATTACHMENT_MAX);
    let mut out = vec![];
    let told = |answer: Result<Value, &str>| match answer {
        Ok(request) => json!({"ok": true, "request": request}),
        Err(reason) => json!({"ok": false, "reason": reason}),
    };
    for case in list(&fixture["prepared"]) {
        let (name, row) = (case["name"].as_str().unwrap(), &case["row"]);
        compare(&mut out, &format!("{name}: dispatch"), &case["dispatch"], &told(dispatch::prepare_dispatch(row)));
        let mut claimed = row.clone();
        claimed["delivery"] = json!({"state": "claimed", "claimId": "c", "claimantId": "k"});
        let mut binding = json!({"rowId": row["rowId"], "snapshotSha256": row["snapshotSha256"], "claimId": "c", "claimantId": "k"});
        compare(&mut out, &format!("{name}: recovery"), &case["recovery"], &told(dispatch::prepare_claim_recovery(&claimed, &binding)));
        binding["claimId"] = json!("another");
        compare(&mut out, &format!("{name}: another claim"), &case["recoveryWrongClaim"], &told(dispatch::prepare_claim_recovery(&claimed, &binding)));
    }
    for case in list(&fixture["ids"]) {
        let of = |key: &str| case["input"][key].as_str().unwrap();
        let native = dispatch::background_claim_id(of("workspaceId"), of("conversationId"), of("rowId"), of("snapshotSha256"), of("claimantId"), of("actor"));
        compare(&mut out, "claim id", &case["claimId"], &json!(native));
    }
    for case in list(&fixture["settlement"]) {
        let of = |key: &str| case["input"][key].as_str().unwrap();
        let native = dispatch::settlement_key(of("kind"), of("workspaceId"), of("conversationId"), of("rowId"), of("claimId"));
        compare(&mut out, "settlement key", &case["key"], &json!(native));
    }
    same(out);
}

/// The app's own routes, as one script answers them.
struct Routes {
    script: String,
    calls: Mutex<Vec<Value>>,
}
impl transport::QueueRouteDispatch for Routes {
    fn post(&self, _: &ProjectsContext, path: &str, body: &Value) -> Option<Value> {
        self.calls.lock().unwrap().push(json!({"path": path, "body": body}));
        let refused = |stage: &str| self.script == format!("{stage}_refused");
        Some(match path.rsplit('/').next().unwrap() {
            "input" => json!({"ok": !refused("input")}),
            "run" => json!({"ok": !refused("run")}),
            _ if refused("start") => json!({"ok": false}),
            _ if self.script == "start_without_run" => json!({"ok": true}),
            _ if self.script == "odd_run_id" => json!({"ok": true, "runId": "../odd"}),
            _ => json!({"ok": true, "runId": "run_7"}),
        })
    }
}

#[test]
fn every_frozen_queued_run_makes_the_same_calls() {
    let fixture = parse(frozen!("queue-transport-node.json"));
    let mut out = vec![];
    for case in list(&fixture["metadata"]) {
        let native = transport::engine_metadata(case["selectedModelId"].as_str(), &case["reasoningEffort"], "manual", &case["modelChoice"]);
        let native = native.map_or(json!("refused"), |engine| engine.unwrap_or(Value::Null));
        let frozen = if case.get("throws").is_some() { json!("refused") } else { case["engine"].clone() };
        compare(&mut out, &format!("{} {} {}", case["selectedModelId"], case["reasoningEffort"], case["modelChoice"]), &frozen, &native);
    }
    // Carried to the routes only; nothing here reads it.
    let ctx = ProjectsContext {
        storage_root: "/w".into(),
        profile_dir: "/w".into(),
        home_dir: "/w".into(),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
        authorization: None,
    };
    for case in list(&fixture["executions"]) {
        let routes = Arc::new(Routes { script: text(&case["script"]), calls: Mutex::default() });
        let mut port = transport::RouteTransport::new(routes.clone());
        port.request_id = Arc::new(|prefix| format!("{prefix}_<uuid>"));
        let input = queue_tick::run_input(&case["request"], &fixture["binding"], &json!("/w/root"), "ws_1", "conv-1");
        let handed = std::cell::Cell::new(false);
        let run = port.start(&ctx, &input);
        let ended = run.as_deref().is_some_and(|run| port.input(&ctx, run, &input) && port.run(&ctx, run, &|| handed.set(true)));
        // Why it ended is told by the last call made; the frozen reason has no reader on this side.
        let native = json!({"calls": *routes.calls.lock().unwrap(), "handedOff": handed.get(), "runId": run.filter(|_| ended)});
        let calls: Vec<Value> = list(&case["calls"]).iter().map(|c| json!({"path": c["path"], "body": c["body"]})).collect();
        let frozen = json!({"calls": calls, "handedOff": case["handedOff"], "runId": case["outcome"]["runId"]});
        compare(&mut out, &format!("{} {}", case["name"], case["script"]), &frozen, &native);
    }
    same(out);
}

#[test]
fn every_frozen_command_and_tool_gets_the_same_permission() {
    let fixture = parse(frozen!("run-policy-node.json"));
    let mut out = vec![];
    for case in list(&fixture["commands"]) {
        let native = policy::command_decision(case["command"].as_str().unwrap());
        compare(&mut out, &case["command"].to_string(), &json!([case["risk"], case["reason"]]), &json!([native["risk"], native["reason"]]));
    }
    for (index, case) in list(&fixture["cases"]).iter().enumerate() {
        let (state, tool) = (&case["state"], &case["state"]["toolCalls"][0]);
        compare(&mut out, &format!("requirement {}", tool["capabilityId"]), &case["requirement"], &policy::requirement(tool["capabilityId"].as_str().unwrap()));
        compare(&mut out, &format!("case {index} {}", tool["capabilityId"]), &case["actions"], &json!(policy::next_actions(state, list(&case["events"]))));
    }
    for case in list(&fixture["risks"]) {
        compare(&mut out, &case["input"].to_string(), &case["expected"], &json!(policy::terminal_risk_key(&case["input"])));
    }
    for (index, case) in list(&fixture["contexts"]).iter().enumerate() {
        let context = policy::provider_context(&case["state"], &case["action"], list(&case["events"]));
        compare(&mut out, &format!("context {index}"), &case["expected"], &context);
        compare(&mut out, &format!("failure {index}"), &case["failure"], &policy::context_failure(&case["state"], &case["action"], &context));
    }
    for case in list(&fixture["deadlines"]) {
        let input = &case["input"];
        let native = operations::infer_deadline(&input["toolInput"], input.get("explicitDeadlineAt"), input["occurredAt"].as_str().unwrap());
        let native = native.unwrap_or_else(|error| json!({"error": error.code}));
        let frozen = case.get("error").map_or(case["expected"].clone(), |code| json!({"error": code}));
        compare(&mut out, &format!("deadline {input}"), &frozen, &native);
    }
    same(out);
}

#[test]
fn every_frozen_picture_is_kept_the_same() {
    let fixture = parse(&on_this_system(frozen!("generated-image-store-node.json"), "/data/profile"));
    let home = tempfile::tempdir().unwrap();
    let kept = home.path().join(generated_images::DIRECTORY);
    std::fs::write(home.path().join("afile"), "x").unwrap();
    let mut out = vec![];
    for case in list(&fixture["cases"]) {
        let picture = match case["base64"].as_str() {
            Some(text) => text.to_owned(),
            None => case["base64"]["repeat"].as_str().unwrap().repeat(case["base64"]["length"].as_u64().unwrap() as usize),
        };
        let root = case["root"].as_str().map(|root| match root {
            "<store>" => kept.clone(),
            "<root>/afile" => home.path().join("afile"),
            other => other.into(),
        });
        let native = match generated_images::store(&picture, root.as_deref()) {
            Ok(reference) => json!({"ok": true, "ref": reference}),
            Err(reason) => json!({"ok": false, "reason": reason}),
        };
        let mut files: Vec<String> = std::fs::read_dir(&kept)
            .unwrap()
            .map(|entry| entry.unwrap())
            .map(|entry| format!("{}/{}:{}", generated_images::DIRECTORY, entry.file_name().to_string_lossy(), entry.metadata().unwrap().len()))
            .collect();
        files.push("afile:1".into());
        files.sort();
        let name = case["name"].as_str().unwrap();
        compare(&mut out, name, &json!({"result": case["result"], "files": case["files"]}), &json!({"result": native, "files": files}));
    }
    for case in list(&fixture["roots"]) {
        let native = generated_images::root(case["env"]["CODEVALANCHE_DESKTOP_USER_DATA_DIR"].as_str());
        // As paths, because each system joins folders with its own sign.
        let frozen = case["root"].as_str().map(std::path::PathBuf::from);
        if frozen != native {
            out.push(format!("{}\n  frozen {frozen:?}\n  native {native:?}", case["env"]));
        }
    }
    same(out);
}

/// One frozen beat: who owns, runs and answers what.
struct Beat<'a> {
    beat: &'a Value,
    asked: Mutex<Vec<Value>>,
}
impl resume::ResumePorts for Beat<'_> {
    fn ownership(&self, candidate: &resume::Candidate) -> Result<(), String> {
        let id = candidate.run_id.as_str();
        if self.beat["ownershipThrows"].as_array().is_some_and(|ids| ids.iter().any(|one| one == id)) {
            return Err("ownership_lookup_failed".into());
        }
        self.beat["foreign"][id].as_str().map_or(Ok(()), |detail| Err(detail.into()))
    }
    fn active(&self, run_id: &str) -> bool {
        self.beat["active"].as_array().is_some_and(|ids| ids.iter().any(|one| one == run_id))
    }
    fn resume(&self, run_id: &str) -> Result<resume::Resumed, String> {
        self.asked.lock().unwrap().push(json!(run_id));
        let settled = |ok: bool, error: Option<&str>, declined: bool| {
            Ok(resume::Resumed::Settled { ok, status: ok.then(|| "running".into()), error: error.map(str::to_owned), declined })
        };
        match self.beat["outcomes"][run_id].as_str().unwrap() {
            "claimed" => Ok(resume::Resumed::Claimed),
            "settled_ok" => settled(true, None, false),
            "failed" => settled(false, Some("provider_failed"), false),
            "declined" => settled(false, Some("workspace_subscription_quota_readiness_reset_not_reached"), false),
            "declined_flag" => settled(false, Some("subscription_quota_resume_in_progress"), true),
            "throw" => Err("executor_threw".into()),
            other => panic!("{other}"),
        }
    }
}

#[test]
fn every_frozen_parked_run_is_taken_up_the_same() {
    let fixture = parse(frozen!("background-resume-node.json"));
    assert_eq!(fixture["maxRunsPerBeat"], resume::MAX_RUNS_PER_BEAT);
    let mut out = vec![];
    let parked: Vec<Value> = list(&fixture["classification"]["runs"])
        .iter()
        .map(|run| kernel::replay(list(&run["events"])).unwrap())
        .filter(resume::resume_eligible)
        .map(|state| resume::Candidate { run_id: text(&state["runId"]), workspace_root: resume::local_workspace_root(&state["workspace"]["rootRef"]) }.to_json())
        .collect();
    compare(&mut out, "parked runs", &fixture["classification"]["candidates"], &json!(parked));
    // Without a session, or under another account, there is no sweep to ask: the native one starts from its own session.
    for case in list(&fixture["policy"]).iter().filter(|case| case["tenant"] == "match") {
        let mut state = resume::TenantResumeState::default();
        for (index, frozen) in list(&case["beats"]).iter().enumerate() {
            let beat = &frozen["beat"];
            for landed in beat["land"].as_array().into_iter().flatten() {
                state.flights.remove(landed.as_str().unwrap());
            }
            let candidates = list(&beat["candidates"]).iter().map(|c| resume::Candidate { run_id: text(&c["runId"]), workspace_root: maybe(&c["workspaceRoot"]) });
            let survey = resume::Survey { candidates: candidates.collect(), ..Default::default() };
            let ports = Beat { beat, asked: Mutex::default() };
            let report = resume::sweep(&survey, &ports, &mut state, resume::MAX_RUNS_PER_BEAT);
            let mut told = report.to_json();
            // Held runs came after the frozen answers; none is held here.
            assert_eq!(told.as_object_mut().unwrap().remove("skippedHeld"), Some(json!(0)));
            let native = json!({"beat": beat, "asked": *ports.asked.lock().unwrap(), "events": report.events_json(), "report": told});
            compare(&mut out, &format!("{} beat {index}", case["name"]), frozen, &native);
        }
    }
    same(out);
}

#[test]
fn every_frozen_profile_has_the_same_accounts_with_work() {
    let mut out = vec![];
    for case in list(&parse(frozen!("scheduler-tenants-node.json"))["cases"]) {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("profile");
        for path in case["layout"].as_array().into_iter().flatten() {
            let path = path.as_str().unwrap();
            let target = root.join(path);
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            if path.ends_with('/') {
                std::fs::create_dir_all(&target).unwrap();
            } else {
                std::fs::write(&target, "{}").unwrap();
            }
        }
        compare(&mut out, case["name"].as_str().unwrap(), &case["tenants"], &json!(resume::scheduler_tenants(&root)));
    }
    same(out);
}

/// What differs inside one answer, field by field.
fn fields(out: &mut Vec<String>, at: &str, frozen: Option<&Value>, native: Option<&Value>) {
    match (frozen, native) {
        (Some(Value::Object(a)), Some(Value::Object(b))) => {
            for key in a.keys().chain(b.keys().filter(|key| !a.contains_key(*key))) {
                fields(out, &format!("{at}.{key}"), a.get(key), b.get(key));
            }
        }
        (Some(Value::Array(a)), Some(Value::Array(b))) => {
            for index in 0..a.len().max(b.len()) {
                fields(out, &format!("{at}[{index}]"), a.get(index), b.get(index));
            }
        }
        // `0` and `0.0` are one number to the screen.
        (Some(Value::Number(a)), Some(Value::Number(b))) if a.as_f64() == b.as_f64() => {}
        _ if frozen != native => out.push(format!("{at}: frozen {frozen:?} native {native:?}")),
        _ => {}
    }
}

#[test]
fn every_frozen_run_is_shown_the_same() {
    let fixture = parse(frozen!("runs-projections-node.json"));
    let mut out = vec![];
    for case in list(&fixture["cases"]) {
        let events = list(&case["events"]);
        let state = kernel::replay(events).unwrap();
        let native = json!({
            "state": state,
            "runOs": runs::run_os::bundle(&state, events, fixture["now"].as_str().unwrap()).unwrap(),
            "history": runs::history::row(events).unwrap(),
            "steps": steps::fold_run_steps(events).unwrap(),
            "subagents": steps::fold_subagent_summaries(events).unwrap(),
            "running": runs::history::running(events, case["running"]["serverNowMs"].as_i64().unwrap(), false).unwrap(),
        });
        for (part, native) in native.as_object().unwrap() {
            fields(&mut out, &format!("{} {part}", case["name"].as_str().unwrap()), Some(&case[part]), Some(native));
        }
    }
    same(out);
}

#[test]
fn every_frozen_claude_limit_pauses_the_same() {
    let fixture = parse(frozen!("claude-quota-producer-node.json"));
    let mut out = vec![];
    let clock = "2026-10-29T09:00:00.000Z";
    for case in list(&fixture["cases"]) {
        let input = &case["input"];
        let observation = quota_cli::ClaudeQuotaObservation {
            rate_limit: input["rateLimit"].clone(),
            assistant_message: text(&input["assistantMessage"]),
            has_terminal_result: input["hasTerminalResult"] == true,
            has_terminal_outcome: input["hasTerminalOutcome"] == true,
            session_id: maybe(&input["sessionId"]),
            collector_failure: false,
            pending_background_tasks: 0,
            native_exit: Some(1),
        };
        let route = quota_cli::ClaudeQuotaRoute { model_id: text(&input["modelId"]), goal: text(&input["goal"]), reasoning_effort: maybe(&input["reasoningEffort"]) };
        let native = quota_cli::claude_cli_subscription_quota(&observation, &route, clock).map_or(Value::Null, |pause| {
            let mut details = pause.details;
            if details["observedAt"] == clock {
                details["observedAt"] = json!("<clock>");
            }
            json!({"details": details, "providerRequest": pause.provider_request, "observedAtValid": true})
        });
        compare(&mut out, case["name"].as_str().unwrap(), &case["outcome"], &native);
    }
    for case in list(&fixture["turns"]) {
        compare(&mut out, case["name"].as_str().unwrap(), &case["expected"], &json!(quota_cli::claude_current_turn(&case["input"])));
    }
    same(out);
}

#[test]
fn every_frozen_codex_picture_leaves_its_reference_in_the_journal() {
    use codevalanche_codex_adapter::{ImageStoreResult, OutputProjector};
    let fixture = parse(&on_this_system(frozen!("generated-image-store-node.json"), "/data/profile"));
    let mut out = vec![];
    for case in list(&fixture["keep"]) {
        let answer = case["answer"].clone();
        let mut projector = OutputProjector::new(vec![]);
        projector.set_image_store(Box::new(move |_| match answer["ok"] == true {
            true => ImageStoreResult::Kept(answer["ref"].clone()),
            false => ImageStoreResult::Refused(text(&answer["reason"])),
        }));
        projector.push("item/completed", case["params"].clone());
        projector.finish();
        let events = projector.take_events();
        assert_eq!(events.len(), 1);
        let mut native = parse(events[0]["entry"]["content"].as_str().unwrap())["raw"].take();
        native.as_object_mut().unwrap().remove("type");
        compare(&mut out, case["name"].as_str().unwrap(), &case["kept"], &native);
    }
    same(out);
}

#[test]
fn every_frozen_word_to_a_sub_agent_is_sent_the_same() {
    let fixture = parse(frozen!("subagent-control-node.json"));
    let mut out = vec![];
    let told = |command: Option<ControlCommand>| match command {
        Some(ControlCommand::Subagent { stop: true, child_id, .. }) => json!({"action": "stop", "childId": child_id}),
        Some(ControlCommand::Subagent { child_id, message, message_id, .. }) => {
            json!({"action": "message", "childId": child_id, "message": message, "messageId": message_id})
        }
        _ => Value::Null,
    };
    // A long text is frozen as `{repeat, times}`.
    let whole = |body: &Value| {
        let mut body = body.clone();
        for value in body.as_object_mut().into_iter().flat_map(|fields| fields.values_mut()) {
            if let (Some(piece), Some(times)) = (value["repeat"].as_str(), value["times"].as_u64()) {
                *value = json!(piece.repeat(times as usize));
            }
        }
        body
    };
    for case in list(&fixture["body"]) {
        let native = told(subagent::command(&whole(&case["input"])));
        let same = case["valid"] == !native.is_null() && whole(&case["command"]) == native;
        compare(&mut out, &case["input"].to_string(), &json!(true), &json!(same));
    }
    let send = |case: &Value, live: bool| {
        let command = &case["command"];
        let word = |key: &str| command[key].as_str().unwrap_or_default().to_owned();
        subagent::request(command["action"] == "stop", &word("childId"), &word("message"), &word("messageId"), live, &|id| {
            let child = &case["children"][id];
            (child["agent"] == true).then(|| maybe(&child["turn"]))
        })
    };
    for (index, case) in list(&fixture["control"]).iter().enumerate() {
        let native = match send(case, true) {
            Ok((method, params)) => json!({"requests": [{"method": method, "params": params}], "error": case["failing"].as_bool().unwrap().then_some("failed")}),
            Err(reason) => json!({"requests": [], "error": reason}),
        };
        let requests: Vec<Value> = list(&case["requests"]).iter().map(|r| json!({"method": r["method"], "params": r["params"]})).collect();
        // What the app-server's own refusal is called is the live control's to say, not this request's.
        let error = if case["failing"] == true && !requests.is_empty() { json!("failed") } else { case["result"]["error"].clone() };
        compare(&mut out, &format!("control {index} {}", case["command"]), &json!({"requests": requests, "error": error}), &native);
    }
    assert_eq!(json!(send(&list(&fixture["control"])[0], false).unwrap_err()), fixture["notLive"]["error"]);
    same(out);
}

struct FrozenClock;
impl RuntimeClock for FrozenClock {
    fn now(&self) -> String {
        "2026-11-02T22:11:02.403Z".into()
    }
    fn unix_ms(&self) -> u64 {
        0
    }
}
struct Alive(Vec<u32>);
impl parked::ProcessLiveness for Alive {
    fn alive(&self, pid: u32) -> AgentResult<bool> {
        Ok(self.0.contains(&pid))
    }
}
#[derive(Default)]
struct Traced(Mutex<Vec<Value>>);
impl parked::ParkedTrace for Traced {
    fn trace(&self, run: &str, step: &str, details: Value) {
        self.0.lock().unwrap().push(json!({"runId": run, "step": step, "details": details}));
    }
}

#[test]
fn every_frozen_background_work_ends_with_its_process_the_same() {
    let fixture = parse(frozen!("parked-settlement-node.json"));
    let own = fixture["ownPid"].as_u64().unwrap() as u32;
    let mut out = vec![];
    for case in list(&fixture["cases"]) {
        let name = case["name"].as_str().unwrap();
        let profile = tempfile::tempdir().unwrap();
        let folder = profile.path().join("claude-parked-work");
        let alive = Alive(list(&case["alive"]).iter().map(|pid| pid.as_u64().unwrap() as u32).collect());
        let trace = Arc::new(Traced::default());
        let ledger =
            parked::NativeParkedLedger::new(profile.path().into(), own, text(&fixture["ownToken"]), Arc::new(FrozenClock), Arc::new(alive), trace.clone()).unwrap();
        for (file, content) in case["files"].as_object().unwrap() {
            std::fs::write(folder.join(file), content.as_str().unwrap()).unwrap();
        }
        let ask = |queries: &Value| -> Value {
            let answer = |q: &Value| {
                let of = |key: &str| q["query"][key].as_str().unwrap();
                let found = ledger.conversation_dropped(of("workspaceId"), of("conversationId")).unwrap();
                json!({"query": q["query"], "dropped": found.map(|(run, count)| json!({"runId": run, "taskCount": count}))})
            };
            list(queries).iter().map(answer).collect()
        };
        compare(&mut out, &format!("{name}: before"), &case["before"], &ask(&case["before"]));
        compare(&mut out, &format!("{name}: dropped"), &case["result"]["dropped"], &json!(ledger.sweep().unwrap()));
        compare(&mut out, &format!("{name}: trace"), &case["trace"], &json!(*trace.0.lock().unwrap()));
        let left: serde_json::Map<String, Value> = std::fs::read_dir(&folder)
            .unwrap()
            .map(|entry| entry.unwrap())
            .map(|entry| (entry.file_name().to_string_lossy().into_owned(), json!(std::fs::read_to_string(entry.path()).unwrap().replace(&FrozenClock.now(), "<clock>"))))
            .collect();
        fields(&mut out, &format!("{name}: files"), Some(&case["after"]), Some(&Value::Object(left)));
        compare(&mut out, &format!("{name}: after"), &case["afterQueries"], &ask(&case["afterQueries"]));
    }
    same(out);
}

#[test]
fn every_frozen_queue_change_and_workspace_check_is_the_same() {
    let fixture = parse(frozen!("workspace-domain-node.json"));
    let mut out = vec![];
    let mut rows = 0;
    // One row id after another; a new generation carries a fixed id.
    let mut id = |prefix: &str| {
        if prefix != "pqr" {
            return format!("{prefix}_11111111-1111-4111-8111-111111111111");
        }
        rows += 1;
        format!("{prefix}_fixture{rows}")
    };
    for (index, case) in list(&fixture["queueCases"]).iter().enumerate() {
        let native = queue::reduce(&case["before"], &case["intent"], case["now"].as_str().unwrap(), QueueRunStatus::Failed, ClaimRecoveryEvidence::Unknown, &mut id);
        let native = native.unwrap_or_else(|error| json!(error.message));
        let frozen = case.get("result").unwrap_or(&case["refusal"]);
        fields(&mut out, &format!("queue {index} {}", case["intent"]["kind"]), Some(frozen), Some(&native));
    }
    for (index, case) in list(&fixture["bindingCases"]).iter().enumerate() {
        compare(&mut out, &format!("binding {index}"), &case["result"], &json!(queue::verify_run_request_against_payload(&case["payload"], &case["request"])));
    }
    let manifest = json!({"updatedAt": "2026-10-29T00:00:00.000Z"});
    for case in list(&fixture["coordinationCases"]) {
        let input = &case["input"];
        let paths = input["changedPaths"].as_array().cloned().unwrap_or_default();
        let native = coordination::decision(&manifest, input["expectedRevision"].as_str(), input["selectedPath"].as_str(), &paths, &[]);
        fields(&mut out, &case["input"].to_string(), Some(&case["result"]), Some(&native));
    }
    for case in list(&fixture["recoveryCases"]) {
        compare(&mut out, &case["recovery"].to_string(), &case["summary"], &json!(coordination::recovery_summary(&case["recovery"])));
    }
    same(out);
}

/// The conversation's journal and workspace, as one case describes them.
struct Shared<'a> {
    case: &'a Value,
    reads: Mutex<Vec<Value>>,
    asked: Mutex<Vec<Value>>,
}
impl resolver::ResolverPorts for Shared<'_> {
    fn durable(&self) -> bool {
        self.case["durable"] != false
    }
    fn read_history(&self, identity: &MaterialIdentity, run_ids: &[String]) -> AgentResult<Value> {
        self.reads.lock().unwrap().push(json!({"identity": {"tenantId": identity.tenant_id, "userId": identity.user_id, "workspaceId": identity.workspace_id,
            "conversationId": identity.conversation_id, "workspaceRootRef": identity.workspace_root_ref}, "runIds": run_ids}));
        match self.case["history"] == "throws" {
            true => Err(codevalanche_agent_runtime::AgentError::new(500, "unreadable", "unreadable")),
            false => Ok(self.case["history"].clone()),
        }
    }
    fn workspace(&self, _: &str, _: &str) -> Result<resolver::WorkspaceAuthority, String> {
        let workspace = &self.case["workspace"];
        if let Some(refusal) = workspace["throws"].as_str() {
            return Err(refusal.into());
        }
        let root = text(&workspace["rootDir"]);
        Ok(resolver::WorkspaceAuthority { workspace_id: text(&workspace["id"]), root_dir: root.clone().into(), metadata_root: root.into() })
    }
    fn materialize(&self, workspace: &resolver::WorkspaceAuthority, run_id: &str, batch_id: &str, ids: &[String], expected: &[Value]) -> Result<Vec<NativeAttachment>, String> {
        let root = workspace.root_dir.to_str().unwrap();
        self.asked.lock().unwrap().push(json!({"workspaceRoot": root, "runId": run_id, "attachmentBatchId": batch_id, "attachmentIds": ids, "expectedAttachments": expected}));
        if let Some(refusal) = self.case["materialize"]["throws"].as_str() {
            return Err(refusal.into());
        }
        let file = |one: &Value| {
            let relative = format!(".creator/chat-attachments/native/{run_id}/{}", one["id"].as_str().unwrap());
            NativeAttachment {
                kind: text(&one["kind"]),
                file_name: text(&one["fileName"]),
                absolute_path: format!("{root}/{relative}").into(),
                workspace_relative_path: relative,
                mime_type: text(&one["mimeType"]),
                bytes: None,
            }
        };
        Ok(expected.iter().map(file).collect())
    }
}

#[test]
fn every_frozen_file_is_handed_to_the_next_agent_the_same() {
    let fixture = parse(&on_this_system(frozen!("handoff-materials-node.json"), "/fixture"));
    let mut out = vec![];
    for case in list(&fixture["cases"]) {
        let (run_id, root_ref) = (text(&case["runId"]), text(&case["rootRef"]));
        let run = resolver::ResolverRun {
            run_id: &run_id,
            tenant_id: "tenant",
            user_id: "actor",
            policy_actor_id: case["actorUser"].as_str().unwrap_or("actor"),
            workspace_id: "workspace",
            conversation_id: case["conversationId"].as_str().unwrap_or("conversation"),
            workspace_root_ref: &root_ref,
            choice: &case["choice"],
            supports_images: case["supportsImages"] != false,
        };
        let ports = Shared { case, reads: Mutex::default(), asked: Mutex::default() };
        let given = resolver::resolve(&run, &ports, list(&case["selected"]));
        let files: Vec<Value> = given
            .attachments
            .iter()
            .map(|a| json!({"kind": a.kind, "fileName": a.file_name, "absolutePath": a.absolute_path, "workspaceRelativePath": a.workspace_relative_path, "mimeType": a.mime_type}))
            .collect();
        let refused: Vec<Value> = given.refused.iter().map(|r| json!({"messageId": r.message_id, "reason": r.reason})).collect();
        let native = json!({"readCalls": *ports.reads.lock().unwrap(), "materializeCalls": *ports.asked.lock().unwrap(), "result": {"attachments": files, "refused": refused}});
        for part in ["readCalls", "materializeCalls", "result"] {
            fields(&mut out, &format!("{} {part}", case["name"].as_str().unwrap()), Some(&case[part]), Some(&native[part]));
        }
    }
    same(out);
}
