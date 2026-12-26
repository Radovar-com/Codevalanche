//! Run the real Claude actor and helper against an inert protocol peer.
//! The child reports its own launch limits. The client compaction clock is simulated.
use super::*;
use std::time::Duration;

struct Peer(ClaudeWindow);
impl ModelReservation for Peer {
    fn facts(&self) -> &ModelFacts { self.0.facts() }
    fn assert_current(&self) -> AgentResult<()> { self.0.assert_current() }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        let mut launch = self.0.launch_material(args)?;
        launch.args.splice(..0, ["claude-handoff".into(), "claude-read-budget".into()]);
        Ok(launch)
    }
    fn holds_local_engine(&self) -> bool { self.0.holds_local_engine() }
    fn local_engine_context(&self) -> Option<LocalEngineContext> { self.0.local_engine_context() }
}

const OUTPUT: &str = "CLAUDE_CODE_MAX_OUTPUT_TOKENS";

fn received(root: &std::path::Path, mut held: ClaudeWindow, plan: actors::claude::ClaudeRun) -> u64 {
    let loaded = held.loaded;
    let log = root.join("input.jsonl");
    held.model.env.insert("FN3_FIXTURE_LOG".into(), log.display().to_string());
    let (runner, _captured, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut resources = support::resources(root, runner, sink.clone());
    let peer = Arc::new(Peer(held));
    let reservation = peer.planned_launch(&[]).unwrap().environment;
    resources.model = peer.clone();
    let actor = actors::claude::spawn(resources, plan, 4);
    let done = actor.completion.recv_timeout(Duration::from_secs(12)).unwrap();
    assert!(done.closure_confirmed);
    assert_eq!(done.failure, None);
    assert_eq!(sink.1.lock().unwrap().last().unwrap().answer, "fixture answer");
    assert_eq!(peer.planned_launch(&[]).unwrap().environment, reservation);
    let [window, compact, read, output]: [u64; 4] =
        serde_json::from_slice(&std::fs::read(log.with_extension("limits")).unwrap()).unwrap();
    assert_eq!((window, compact), (loaded, loaded));
    assert_eq!(read, reservation["CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS"].parse::<u64>().unwrap());
    assert!(output <= reservation[OUTPUT].parse::<u64>().unwrap());
    println!("child window={window} compact={compact} read={read} reserved={} output={output}", reservation[OUTPUT]);
    output
}

fn sized_plan(loaded: u64, bytes: usize, resume: bool)
    -> AgentResult<(tempfile::TempDir, ClaudeWindow, actors::claude::ClaudeRun)>
{
    let (root, ctx, scope, mut model, mut sources, mut request) = fixture(true, resume);
    let source = Arc::get_mut(&mut sources).unwrap();
    source.trusted = true;
    source.claude_session = "11111111-1111-4111-8111-111111111111";
    request.effective_effort = None;
    request.input["attachmentIds"] = json!([]);
    request.input["prompt"] = json!("p".repeat(bytes));
    request.input["displayPrompt"] = request.input["prompt"].clone();
    model.facts.choice.driver_id = codevalanche_agent_runtime::provider_routes::engine::DRIVER_ID.into();
    model.facts.choice.model_id = "fixture-model".into();
    model.env = support::environment();
    model.env.extend([
        ("CLAUDE_CODE_MAX_CONTEXT_TOKENS".into(), loaded.to_string()),
        ("CLAUDE_CODE_AUTO_COMPACT_WINDOW".into(), loaded.to_string()),
        (OUTPUT.into(), (if loaded < 49_152 { 4096 } else { loaded / 4 }).to_string()),
        ("CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS".into(), (loaded / 6).clamp(4096, 25_000).to_string()),
    ]);
    let held = ClaudeWindow { model, loaded };
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
    let NativeActorPlan::Claude(plan) = plans.prepare(&ctx, &scope, &held, &request)?
    else { panic!("expected Claude") };
    Ok((root, held, plan))
}

#[test]
fn the_child_uses_all_remaining_output_after_counting_the_initial_message() {
    for (loaded, bytes, expected) in [
        (49_152, 4096, 10_170),
        (40_960, 4096, 1_978),
        (40_960, 442 * 4, 2_560),
        (40_960, 442 * 4 + 1, 2_559),
        (49_152, 442 * 4, 10_752),
        (49_152, 442 * 4 + 1, 10_751),
        (40_960, 1466 * 4, 1_536),
        (49_152, 9658 * 4, 1_536),
        (65_536, 4096, 16_384),
        (65_536, 11_194 * 4, 16_384),
    ] {
        for resume in [false, true] {
            let (root, held, plan) = sized_plan(loaded, bytes, resume)
                .unwrap_or_else(|e| panic!("window={loaded} prompt={bytes}: {}", e.code));
            println!("initial_bytes={bytes} resume={resume}");
            let output = received(root.path(), held, plan);
            assert_eq!(output, expected);
            assert!(28_000 + 9958 + bytes.div_ceil(4) as u64 + output <= loaded);
        }
    }
}

#[test]
fn insufficient_room_for_a_summary_is_refused_before_launch() {
    for (loaded, bytes) in [
        (32_768, 4096), (40_960, 1466 * 4 + 1), (49_152, 9658 * 4 + 1),
        (40_960, 24_000), (65_536, 26_042 * 4 + 1),
    ] {
        for resume in [false, true] {
            let Err(error) = sized_plan(loaded, bytes, resume) else {
                panic!("window={loaded} prompt={bytes} leaves less than the summary minimum");
            };
            assert_eq!(error.code, "local_engine_context_too_small_for_claude_code");
        }
    }
}

fn result_pair(i: usize) -> [Value; 2] {
    let start = format!("begin-{i:02}");
    let end = format!("finish-{i:02}");
    let payload = format!("{start}{}{end}", "x".repeat(8192 - start.len() - end.len()));
    let id = format!("read-{i}");
    [json!({"role":"assistant","content":[{"type":"tool_use","id":id,
        "name":"Read","input":{"file_path":format!("chapter-{i}.txt")}}]}),
     json!({"role":"user","content":[{"type":"tool_result","tool_use_id":id,"content":payload}]})]
}

fn simulate(window: u64, output: u64) {
    let room = window - 15_000 - 13_000 - output;
    let mut seen = Vec::new();
    let mut compacted = Vec::new();
    for group in 0..3 {
        let summary = format!("seen={seen:?}");
        let mut turns = vec![json!({"role":"user","content":"Compare the chapters."}),
            json!({"role":"assistant","content":format!("{summary}{}", "s".repeat(6144-summary.len()))})];
        let mut costs = Vec::new();
        for i in (4*group+1)..=(4*group+4) {
            turns.extend(result_pair(i));
            let wire = serde_json::to_vec(&turns).unwrap();
            let cost = wire.len().div_ceil(4) as u64;
            costs.push(cost);
            let restored: Vec<Value> = serde_json::from_slice(&wire).unwrap();
            assert_eq!(restored, turns);
            let text = restored.last().unwrap()["content"][0]["content"].as_str().unwrap();
            assert_eq!(text.len(), 8192);
            assert!(text.starts_with(&format!("begin-{i:02}")) && text.ends_with(&format!("finish-{i:02}")));
            seen.push(i);
        }
        println!("group={} costs={costs:?} room={room}", group + 1);
        assert_eq!(costs[3], if group == 2 { 9958 } else { 9956 });
        assert!(costs.iter().all(|cost| *cost <= room), "four reads exceeded child budget {room}");
        if group < 2 {
            let next = seen.len() + 1;
            turns.extend(result_pair(next));
            let projected = serde_json::to_vec(&turns).unwrap().len().div_ceil(4) as u64;
            assert!(projected > room);
            assert!(projected + 15_000 + output <= window);
            compacted.push(seen.len());
        }
    }
    assert_eq!(seen, (1..=12).collect::<Vec<_>>());
    assert_eq!(compacted, [4, 8]);
}

#[test]
fn twelve_reads_use_the_child_budget_on_start_and_resume() {
    for (loaded, expected) in [(40_960, 2560), (49_152, 10_752)] {
        for resume in [false, true] {
            let (root, held, plan) = managed_claude_plan(loaded, resume).unwrap();
            let output = received(root.path(), held, plan);
            simulate(loaded, output);
            assert_eq!(output, expected);
        }
    }
}

#[test]
fn retained_launch_identity_tracks_the_effective_output() {
    let (_a, _, start) = managed_claude_plan(40_960, false).unwrap();
    let (_b, _, resume) = managed_claude_plan(40_960, true).unwrap();
    let (_c, _, larger) = managed_claude_plan(49_152, true).unwrap();
    assert!(start.reuse_key() == resume.reuse_key());
    assert!(start.reuse_key() != larger.reuse_key(), "different tool budgets must not share a child");
}

#[test]
fn large_initial_message_cannot_consume_the_four_read_reserve() {
    let (_tmp, held, _) = managed_claude_plan(40_960, false).unwrap();
    let (_dir, ctx, scope, _, sources, mut request) = fixture(true, false);
    request.input["attachmentIds"] = json!([]);
    request.effective_effort = None;
    request.input["prompt"] = json!("word".repeat(6000));
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
    let Err(error) = plans.prepare(&ctx, &scope, &held, &request) else {
        panic!("initial message would crowd out four reads");
    };
    assert_eq!(error.code, "local_engine_context_too_small_for_claude_code");
}

#[test]
fn independent_reservation_and_large_windows_keep_their_caps() {
    for loaded in [65_536, 98_304] {
        let (root, held, plan) = managed_claude_plan(loaded, false).unwrap();
        assert_eq!(received(root.path(), held, plan), loaded / 4);
    }
    for voice in [false, true] {
        let (root, mut held, mut plan) = managed_claude_plan(40_960, false).unwrap();
        if voice {
            plan.launch_options["restrictedVoiceDialogue"] = json!(true);
        } else {
            held.model.facts.choice.driver_id = "lmstudio".into();
        }
        assert_eq!(received(root.path(), held, plan), 4096);
    }
}
