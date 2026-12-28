#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    actors::{self, ActorOutcome, ActorResult, NativeIdentity},
    ports::*,
    runtime::{native_plans::*, ActorPlanOwner, NativeActorPlan, NativeToolRequest, RunScope},
    AgentContext, AgentError, AgentResult,
};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
struct Sources {
    claude: bool,
    trusted: bool,
    exact_exclusion: bool,
    claude_session: &'static str,
    resume: bool,
    codex_thread_config: Mutex<Value>,
    history: Mutex<Value>,
    root: PathBuf,
    writes: Mutex<Vec<Value>>,
    fail_write: AtomicBool,
    material_mode: Mutex<String>,
    gemini: AtomicBool,
    gemini_tools: AtomicBool,
    /// The run offers the reaction tool, and a stored thread lacks it.
    reactions: AtomicBool,
    dirs: Mutex<Vec<PathBuf>>,
    fork: Mutex<Option<codevalanche_agent_runtime::runtime::fork_announcement::ForkAnnouncement>>,
}
impl NativePlanSources for Sources {
    fn claude_exact_agents_exclusion(&self, _: &dyn ModelReservation, _: &std::path::Path) -> bool {
        self.exact_exclusion
    }
    fn persist_result(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &NativeToolRequest,
        _: &dyn ModelReservation,
        result: &ActorResult,
        delivery: Option<&Value>,
    ) -> AgentResult<()> {
        if self.fail_write.load(Ordering::SeqCst) {
            return Err(AgentError::new(
                507,
                "fixture_persist_failed",
                "fixture_persist_failed",
            ));
        }
        self.writes
            .lock()
            .unwrap()
            .push(json!({"delivery":delivery,"answer":result.answer}));
        Ok(())
    }
    fn known_secrets(
        &self,
        _: &AgentContext,
        _: &dyn ModelReservation,
    ) -> AgentResult<Vec<String>> {
        Ok(vec!["native-private-key".into()])
    }
    fn historical_attachments(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &dyn ModelReservation,
        _: &str,
        selected: &[Value],
    ) -> AgentResult<HistoricalMaterials> {
        let mode = self.material_mode.lock().unwrap().clone();
        let refusal = |id: &str, reason: &str| HistoricalRefusal {
            message_id: id.into(),
            reason: reason.into(),
        };
        let file = |name: &str| NativeAttachment {
            kind: "document".into(),
            file_name: name.into(),
            absolute_path: self.root.join("report.txt"),
            workspace_relative_path: name.into(),
            mime_type: "text/plain".into(),
            bytes: None,
        };
        Ok(match mode.as_str() {
            "history-images" => HistoricalMaterials {
                attachments: selected.iter().flat_map(|item| item["attachments"].as_array().unwrap())
                    .map(|image| {
                        let name = image["fileName"].as_str().unwrap();
                        NativeAttachment {
                            kind: "image".into(),
                            file_name: name.into(),
                            absolute_path: self.root.join("attachments").join(name),
                            workspace_relative_path: format!("attachments/{name}"),
                            mime_type: "image/png".into(),
                            bytes: Some(vec![0; image["sizeBytes"].as_u64().unwrap() as usize]),
                        }
                    }).collect(),
                refused: vec![],
            },
            "mixed" => HistoricalMaterials {
                attachments: vec![file("ok.txt")],
                refused: vec![
                    refusal("permanent", "attachment_material_unavailable"),
                    refusal("transient", "attachment_handoff_material_unavailable"),
                ],
            },
            "permanent" => HistoricalMaterials {
                attachments: vec![],
                refused: vec![refusal("permanent", "attachment_material_unavailable")],
            },
            "transient" => HistoricalMaterials {
                attachments: vec![],
                refused: vec![refusal("permanent", "attachment_handoff_material_unavailable")],
            },
            "unavailable" => HistoricalMaterials::resolver_unavailable(selected),
            "thrown" => {
                return Err(AgentError::new(
                    409,
                    "fixture_resolver_failed",
                    "fixture_resolver_failed",
                ))
            }
            _ => {
                return Err(AgentError::new(
                    409,
                    "fixture_no_historical_materials",
                    "fixture_no_historical_materials",
                ))
            }
        })
    }
    fn transport(
        &self,
        _: &AgentContext,
        _: &RunScope,
        model: &dyn ModelReservation,
    ) -> AgentResult<TransportFacts> {
        if self.gemini.load(Ordering::SeqCst) {
            return Ok(TransportFacts::Gemini(GeminiFacts {
                wire_model: model.facts().choice.model_id.clone(),
                file_mentions: true,
            }));
        }
        Ok(if self.claude {
            TransportFacts::Claude(ClaudeFacts {
                wire_model: model.facts().choice.model_id.clone(),
                accepts_effort: true,
                replay_user_messages: true,
                repository_settings_trusted: self.trusted,
                extra_args: vec![],
                pre_allowed_tools: vec![],
                restricted_voice_instructions: None,
                collector_facts: json!({}),
                plugin: None,
            })
        } else {
            TransportFacts::Codex(CodexFacts {
                api_key_environment: Some("NATIVE_KEY".into()),
                runtime_version: Some("0.156.1".into()),
                wire_model: model.facts().choice.model_id.clone(),
                model_provider: None,
                thread_config: self.codex_thread_config.lock().unwrap().clone(),
                dynamic_tools: [json!({"name":"owned-tool"})].into_iter()
                    .chain(self.reactions.load(Ordering::SeqCst).then(|| json!({"name":"codevalanche_react"})))
                    .collect(),
                app_server_args: vec![],
                plugin: None,
            })
        })
    }
    fn conversation(
        &self,
        _: &AgentContext,
        _: &RunScope,
        model: &dyn ModelReservation,
    ) -> AgentResult<ConversationFacts> {
        Ok(ConversationFacts {
            choice: model.facts().choice.clone(),
            credential_generation: model.facts().credential_generation.clone(),
            continuity: if self.claude {
                if self.resume {
                    Continuity::ClaudeResume {
                        session_id: self.claude_session.into(),
                    }
                } else {
                    Continuity::ClaudeStart {
                        session_id: self.claude_session.into(),
                    }
                }
            } else if self.resume {
                Continuity::CodexResume {
                    thread_id: provider_switch::CODEX.into(),
                }
            } else {
                Continuity::Fresh
            },
            history: self.history.lock().unwrap().clone(),
            fork: self.fork.lock().unwrap().clone(),
        })
    }
    fn additional_directories(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &NativeToolRequest,
    ) -> AgentResult<Vec<PathBuf>> {
        Ok(self.dirs.lock().unwrap().clone())
    }
    fn attachments(
        &self,
        _: &AgentContext,
        _: &RunScope,
        ids: &[String],
    ) -> AgentResult<Vec<NativeAttachment>> {
        ids.iter()
            .map(|id| {
                if id != "owned-doc" {
                    return Err(AgentError::new(
                        403,
                        "attachment_unowned",
                        "attachment_unowned",
                    ));
                }
                Ok(NativeAttachment {
                    kind: "document".into(),
                    file_name: "report.txt".into(),
                    absolute_path: self.root.join("report.txt"),
                    workspace_relative_path: "report.txt".into(),
                    mime_type: "text/plain".into(),
                    bytes: None,
                })
            })
            .collect()
    }
    fn image_store(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &str,
    ) -> AgentResult<actors::codex::ImageStoreFactory> {
        let path = self.root.join("saved-image");
        Ok(Box::new(move || {
            Box::new(move |data| match std::fs::write(&path, data.as_bytes()) {
                Ok(()) => codevalanche_codex_adapter::ImageStoreResult::Kept(json!({"path":path})),
                Err(_) => codevalanche_codex_adapter::ImageStoreResult::Refused(
                    "fixture_write_failed".into(),
                ),
            })
        }))
    }
    fn mcp(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &dyn ModelReservation,
        _: &NativeToolRequest,
    ) -> AgentResult<Option<McpPrimitives>> {
        Ok(None)
    }
    fn gemini_mcp(&self, _: &AgentContext, _: &RunScope, _: &dyn ModelReservation, _: &NativeToolRequest) -> AgentResult<Option<McpPrimitives>> {
        use codevalanche_claude_permission_bridge::host::RunOptions;
        Ok(self.gemini_tools.load(Ordering::SeqCst).then(|| McpPrimitives {
            options: RunOptions::new(&self.root, "/opt/codevalanche/peer-server".into(), "run").enable("CODEVALANCHE_PEER_TOOLS_ENABLED"),
            callback: Arc::new(|_, _| panic!("no tool call in this fixture")),
        }))
    }
    fn reactions(&self, _: &AgentContext, _: &RunScope, _: &dyn ModelReservation, _: &NativeToolRequest, thread: Option<&str>) -> AgentResult<Option<McpPrimitives>> {
        use codevalanche_claude_permission_bridge::host::RunOptions;
        assert_eq!(thread, Some(provider_switch::CODEX), "only a stored thread is asked about");
        Ok(Some(McpPrimitives {
            options: RunOptions::new(&self.root, "/opt/codevalanche/tools-server".into(), "run").enable("CODEVALANCHE_REACTION_TOOL_ENABLED"),
            callback: Arc::new(|body, _| Ok(json!({"content":[{"type":"text","text":body["arguments"]["emoji"]}]}))),
        }))
    }
    fn parked(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &NativeToolRequest,
    ) -> AgentResult<Option<actors::parked::ParkedContext>> {
        Ok(None)
    }
}
fn fixture(
    claude: bool,
    resume: bool,
) -> (
    tempfile::TempDir,
    AgentContext,
    RunScope,
    support::Model,
    Arc<Sources>,
    NativeToolRequest,
) {
    let tmp = support::temporary();
    std::fs::write(tmp.path().join("report.txt"), "actual attachment").unwrap();
    let now = "2026-10-29T00:00:00.000Z";
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: tmp.path().into(),
            profile_dir: tmp.path().into(),
            home_dir: tmp.path().into(),
            tenant_id: "tenant".into(),
            owner_id: "actor".into(),
            now: now.into(),
            authorization: None,
        },
        request_id: "request".into(),
        now: now.into(),
    };
    let scope = RunScope {
        tenant_id: "tenant".into(),
        actor_id: "actor".into(),
        workspace_id: "workspace".into(),
        workspace_root: tmp.path().into(),
        conversation_id: "conversation".into(),
    };
    let sources = Arc::new(Sources {
        claude,
        trusted: false,
        exact_exclusion: false,
        claude_session: "e6402432-1044-4bd1-8de7-54f842e56492",
        resume,
        codex_thread_config: Mutex::new(json!({})),
        history: Mutex::new(json!({"messages":[],"windowTokens":16384})),
        root: tmp.path().into(),
        writes: Mutex::new(vec![]),
        fail_write: AtomicBool::new(false),
        material_mode: Mutex::new(String::new()),
        gemini: AtomicBool::new(false),
        gemini_tools: AtomicBool::new(false),
        reactions: AtomicBool::new(false),
        dirs: Mutex::new(vec![]),
        fork: Mutex::new(None),
    });
    let model = support::Model {
        facts: ModelFacts {
            choice: ModelChoice {
                connection_id: "opaque-account".into(),
                driver_id: "future-vendor".into(),
                model_id: "future-native-model".into(),
                harness_id: if claude { "claude-code" } else { "codex" }.into(),
            },
            account: json!({}),
            bound_usage: BoundUsage::Unknown,
            model: json!({}),
            connection: json!({}),
            credential_generation: "generation".into(),
        },
        root: tmp.path().into(),
        env: [("NATIVE_KEY".into(), "native-private-key".into())].into(),
    };
    let request = NativeToolRequest {
        effective_effort: Some("Future-Effort".into()),
        quota_replay: None,
        accepted_material: None,
        run_id: "run".into(),
        tool_call_id: "tool".into(),
        capability_id: "external_agent.run".into(),
        provider_id: "external-agent".into(),
        input: json!({"prompt":"Read it","displayPrompt":"Read it","attachmentIds":["owned-doc"],"reasoningEffort":"Future-Effort","sessionId":"forged-session","repositorySettingsTrusted":true,"mcpConfigPath":"forged-path","helper":"forged-helper","nativePermission":{"contractId":if claude{"claude-code"}else{"codex"},"value":"codevalanche:harness-default","native":{}}}),
        operation: json!({}),
        policy_context: json!({}),
        user_question_resume: None,
    };
    (tmp, ctx, scope, model, sources, request)
}

#[test]
fn next_message_keeps_history_without_resuming_an_oversized_local_request() {
    use codevalanche_agent_runtime::runtime::native_plans_context::session_key;
    const LIMIT: usize = 8 * 1024 * 1024;
    for claude in [true, false] {
        let (_tmp, ctx, scope, mut model, sources, mut request) = fixture(claude, true);
        model.facts.choice.driver_id = "creator-local".into();
        let old = if claude { sources.claude_session } else { provider_switch::CODEX };
        let destination = json!({"driverId":"creator-local", "harnessId":model.facts.choice.harness_id,
            "connectionId":model.facts.choice.connection_id});
        let mut history = json!({"windowTokens":32768, "completeHistory":true, "messages":[]});
        for (i, name) in ["left.png", "right.png"].into_iter().enumerate() {
            let at = format!("2026-10-29T10:00:0{i}.000Z");
            let run = format!("prior-{i}");
            history["messages"].as_array_mut().unwrap().extend([
                json!({"id":format!("text-{i}"), "runId":run, "createdAt":at, "role":"user",
                    "body":if i == 0 {"Check the coastline"} else {"Compare the piers"},
                    "nativeAccepted":i == 0, "nativeCutShort":i == 1, "nativeSessionKey":session_key(old),
                    "destination":destination}),
                json!({"id":format!("file-{i}"), "runId":run, "createdAt":at, "role":"user",
                    "body":"", "nativeAccepted":true, "source":"material", "nativeSessionKey":session_key(old),
                    "destination":destination, "acceptedMaterial":{"source":destination, "attachments":[{
                        "fileName":name, "mimeType":"image/png", "kind":"image", "sizeBytes":3145728
                    }]}})
            ]);
        }
        *sources.material_mode.lock().unwrap() = "history-images".into();
        // Both CLI histories carry the same two image payloads. Each fits alone.
        let prior = history["messages"].as_array().unwrap().iter()
            .filter_map(|m| m.get("acceptedMaterial").cloned()).collect::<Vec<_>>();
        let photos = sources.historical_attachments(&ctx, &scope, &model, "prior-1", &prior).unwrap().attachments;
        let blocks = claude_content("", &photos).unwrap();
        let replay = |count: usize| {
            let images = &blocks.as_array().unwrap()[..count];
            let body = if claude {
                json!({"messages":[{"role":"user","content":images},{"role":"user","content":"Next question"}]})
            } else {
                let input = images.iter().map(|b| json!({"type":"input_image",
                    "image_url":format!("data:image/png;base64,{}", b["source"]["data"].as_str().unwrap())})).collect::<Vec<_>>();
                json!({"input":[{"role":"user","content":input},{"role":"user","content":"Next question"}]})
            };
            serde_json::to_vec(&body).unwrap().len()
        };
        assert!(replay(1) < LIMIT && replay(2) > LIMIT);
        request.input["prompt"] = json!("Next question");
        request.input["displayPrompt"] = json!("Next question");
        request.input["attachmentIds"] = json!([]);
        let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources.clone());
        for (matching, same_model, same_session) in [(false, true, false), (false, false, true), (true, true, true)] {
            history["localBodyLimit"] = json!({"runId":"prior-1", "destination":destination,
                "modelId":if same_model {"future-native-model"} else {"another"},
                "nativeSessionKey":session_key(if same_session {old} else {"other"})});
            *sources.history.lock().unwrap() = history.clone();
            request.run_id = if matching { "next" } else { "control" }.into();
            let (fresh, content, identity) = match plans.prepare(&ctx, &scope, &model, &request).unwrap() {
                NativeActorPlan::Claude(plan) => {
                    let id = plan.launch_options["sessionId"].as_str().unwrap();
                    (plan.launch_options["resume"] == false && id != old,
                     plan.initial_input["message"]["content"].clone(), NativeIdentity::Claude { session_id: id.into() })
                }
                NativeActorPlan::Codex(plan) => (
                    matches!(plan.thread, actors::codex::ThreadAction::Start(_)),
                    plan.turn["input"].clone(),
                    NativeIdentity::Codex { thread_id:"next-thread".into(), turn_id:"next-turn".into() }
                ),
                _ => panic!("unexpected route"),
            };
            assert_eq!(fresh, matching);
            if !matching { continue; }
            let wire = serde_json::to_string(&content).unwrap();
            assert!(wire.len() < LIMIT);
            assert!(!wire.contains("localImage") && !wire.contains("base64") && !wire.contains("@attachments/") && !wire.contains("mention"));
            for needle in ["Check the coastline", "Compare the piers", "attachments/left.png", "attachments/right.png", "Next question"] {
                assert!(wire.contains(needle), "{needle}");
            }
            assert_eq!(wire.matches("Next question").count(), 1);
            let coverage = plans.handoff_materialization("next").unwrap();
            assert_eq!(coverage["omittedMessages"], 0);
            for name in ["file-0", "file-1"] {
                assert!(coverage["materialMessageIds"].as_array().unwrap().iter().any(|id| id == name));
            }
            assert_eq!(*sources.history.lock().unwrap(), history);
            assert!(plans.take_handoff_delivery("next").is_none());
            let result = ActorResult { identity:Some(identity), answer:"done".into(),
                outcome:ActorOutcome::Completed, usage:None, context:None };
            plans.observe_result(&ctx, &scope, &request, &model, &result).unwrap();
            let receipt = plans.take_handoff_delivery("next").unwrap();
            assert_ne!(receipt["nativeSessionId"], session_key(old));
            assert!(plans.take_handoff_delivery("next").is_none());
        }
    }
}

#[path = "support/claude_read_budget.rs"]
mod claude_read_budget;

struct ClaudeWindow {
    model: support::Model,
    loaded: u64,
}

impl ModelReservation for ClaudeWindow {
    fn facts(&self) -> &ModelFacts { self.model.facts() }
    fn assert_current(&self) -> AgentResult<()> { self.model.assert_current() }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.model.launch_material(args)
    }
    fn holds_local_engine(&self) -> bool { true }
    fn local_engine_context(&self) -> Option<LocalEngineContext> {
        Some(LocalEngineContext {
            effective_window_tokens: Some(self.loaded),
            max_window_tokens: Some(131_072),
            model_label: "fixture-model".into(),
        })
    }
}

fn managed_claude_plan(loaded: u64, resume: bool)
    -> AgentResult<(tempfile::TempDir, ClaudeWindow, actors::claude::ClaudeRun)>
{
    let (root, ctx, scope, mut model, mut sources, mut request) = fixture(true, resume);
    let source = Arc::get_mut(&mut sources).unwrap();
    source.trusted = true;
    source.claude_session = "11111111-1111-4111-8111-111111111111";
    request.input["attachmentIds"] = json!([]);
    request.effective_effort = None;
    model.facts.choice.driver_id = codevalanche_agent_runtime::provider_routes::engine::DRIVER_ID.into();
    model.facts.choice.model_id = "fixture-model".into();
    // Start at the reservation boundary, including the independent response and file limits.
    model.env = support::environment();
    model.env.extend([
        ("CLAUDE_CODE_MAX_CONTEXT_TOKENS".into(), loaded.to_string()),
        ("CLAUDE_CODE_AUTO_COMPACT_WINDOW".into(), loaded.to_string()),
        ("CLAUDE_CODE_MAX_OUTPUT_TOKENS".into(), (if loaded < 49_152 { 4096 } else { loaded / 4 }).to_string()),
        ("CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS".into(), (loaded / 6).clamp(4096, 25_000).to_string()),
    ]);
    let held = ClaudeWindow { model, loaded };
    // The reservation itself must always report the real limits, even when
    // this particular harness will not have enough room to work with tools.
    let material = held.planned_launch(&[]).unwrap();
    for key in ["CLAUDE_CODE_MAX_CONTEXT_TOKENS", "CLAUDE_CODE_AUTO_COMPACT_WINDOW"] {
        assert_eq!(material.environment[key], loaded.to_string());
    }
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
    let NativeActorPlan::Claude(plan) = plans.prepare(&ctx, &scope, &held, &request)?
    else { panic!("expected Claude") };
    Ok((root, held, plan))
}

#[test]
fn managed_claude_refuses_an_insufficient_loaded_window_before_spawn() {
    for loaded in [24_576, 8192] {
        for resume in [false, true] {
            let Err(error) = managed_claude_plan(loaded, resume) else {
                panic!("Claude was planned with only {loaded} tokens");
            };
            assert_eq!(error.code, "local_engine_context_too_small_for_claude_code");
            assert!(error.message.contains(&loaded.to_string()));
        }
    }
}

#[test]
fn managed_claude_keeps_supported_windows_available() {
    for loaded in [40_960, 49_152, 65_536] {
        for resume in [false, true] {
            let (_dir, held, _plan) = managed_claude_plan(loaded, resume).unwrap();
            let material = held.planned_launch(&[]).unwrap();
            for key in ["CLAUDE_CODE_MAX_CONTEXT_TOKENS", "CLAUDE_CODE_AUTO_COMPACT_WINDOW"] {
                assert_eq!(material.environment[key], loaded.to_string());
            }
        }
    }
}

#[test]
fn managed_claude_checks_three_reads_after_a_summary() {
    // The fixture uses the facade's four-character estimate. Include the
    // serialized tool call and result framing, not just file contents.
    let mut turns = vec![json!({"role":"user","content":"Compare the chapters."}),
                         json!({"role":"assistant","content":"data".repeat(1536)})];
    let mut costs = Vec::new();
    for i in 0..4 {
        let id = format!("read-{i}");
        turns.push(json!({"role":"assistant","content":[{"type":"tool_use","id":id,
            "name":"Read","input":{"file_path":format!("chapter-{i}.txt")}}]}));
        turns.push(json!({"role":"user","content":[{"type":"tool_result","tool_use_id":id,
            "content":format!("part{i:03} {}", "data".repeat(2046))}]}));
        costs.push(serde_json::to_vec(&turns).unwrap().len().div_ceil(4) as u64);
    }
    for loaded in [40_960u64, 49_152, 65_536, 32_768] {
        let output = if loaded < 49_152 { 4096 } else { loaded / 4 };
        let room = loaded - output - 13_000 - 15_000;
        let fits = costs[..3].iter().all(|cost| *cost <= room);
        assert_eq!(costs[3] <= room, loaded == 65_536);
        assert_eq!(costs[3] - 1536 + 256 <= room, loaded != 32_768);
        assert_eq!(fits, loaded != 32_768);
        println!("loaded={loaded} after_base={room} summary_and_reads={costs:?}");
        for resume in [false, true] {
            let result = managed_claude_plan(loaded, resume);
            assert_eq!(result.is_ok(), fits, "window={loaded} resume={resume}");
            if let Err(error) = result {
                assert_eq!(error.code, "local_engine_context_too_small_for_claude_code");
                assert!(error.message.contains("32768") && error.message.contains("larger"));
            }
        }
    }
}

#[test]
fn local_claude_excludes_provider_web_search() {
    for driver in ["creator-local", "lmstudio", "openai-compatible-local", "anthropic"] {
        for resume in [false, true] {
            let (_tmp, ctx, scope, mut model, sources, request) = fixture(true, resume);
            model.facts.choice.driver_id = driver.into();
            let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
            let NativeActorPlan::Claude(plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap()
            else { panic!("expected Claude") };
            let args = codevalanche_claude_adapter::build_args(&plan.launch_options).unwrap();
            let denied: Vec<_> = args.windows(2)
                .filter(|pair| pair[0] == "--disallowedTools")
                .map(|pair| pair[1].as_str())
                .collect();
            if driver == "anthropic" {
                assert!(denied.is_empty());
            } else {
                assert_eq!(denied, ["WebSearch"], "{driver} resume={resume}");
            }
        }
    }
}

/// n10 NATIV (SOL-A W12, 15 Nov 2026): Codex's approval reviewer is what
/// native Codex picks for the same choice, nothing added. The app's ":workspace"
/// row is Codex's "Approve for me" (studio.permission.codex.workspaceWrite.label,
/// "Only ask for actions detected as potentially unsafe"), which the official
/// Codex app sends as on-request + auto_review; Codex's own default reviewer
/// (`ApprovalsReviewer::User`) is never overridden when the person picked no
/// mode: on the harness's own mode the app sends no approval setting at all.
#[test]
fn codex_reviewer_is_the_native_one_for_the_picked_mode_and_untouched_on_the_harness_mode() {
    let expected: [(&str, Option<(&str, &str)>); 4] = [
        (":read-only", Some(("on-request", "user"))),
        (":workspace", Some(("on-request", "auto_review"))),
        (":danger-full-access", Some(("never", "user"))),
        ("codevalanche:harness-default", None),
    ];
    for resume in [false, true] {
        for (value, settings) in expected {
            let (_tmp, ctx, scope, model, sources, mut request) = fixture(false, resume);
            let native = if value.starts_with(':') { json!({"permissions": value}) } else { json!({}) };
            request.input["nativePermission"] = json!({"contractId":"codex","value":value,"native":native});
            let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
            let NativeActorPlan::Codex(plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap() else {
                panic!("wrong harness")
            };
            let thread = match plan.thread {
                actors::codex::ThreadAction::Start(v) | actors::codex::ThreadAction::Resume(v) | actors::codex::ThreadAction::Fork(v) => v,
            };
            for params in [&thread, &plan.turn] {
                match settings {
                    Some((policy, reviewer)) => {
                        assert_eq!(params["permissions"], value, "{value}");
                        assert_eq!(params["approvalPolicy"], policy, "{value}");
                        assert_eq!(params["approvalsReviewer"], reviewer, "{value}");
                    }
                    None => {
                        for key in ["permissions", "approvalPolicy", "approvalsReviewer"] {
                            assert!(params.get(key).is_none(), "the harness's own {key} stays Codex's: {params}");
                        }
                    }
                }
            }
        }
    }
}

#[test]
fn local_auto_preserves_approval_policy() {
    use codevalanche_agent_runtime::provider_routes::engine::DRIVER_ID;
    for resume in [false, true] {
        for (driver, selected, expected) in [
            ("future-vendor", "auto", "auto"),
            (DRIVER_ID, "default", "default"),
            (DRIVER_ID, "plan", "plan"),
            (DRIVER_ID, "auto", "default"),
        ] {
            let (_tmp, ctx, scope, mut model, mut sources, mut request) = fixture(true, resume);
            Arc::get_mut(&mut sources).unwrap().trusted = true;
            model.facts.choice.driver_id = driver.into();
            request.input["nativePermission"] = json!({
                "contractId":"claude-code", "value":selected, "native":{"permissionMode":selected}
            });
            let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
            let NativeActorPlan::Claude(plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap()
                else { panic!("wrong transport") };
            let args = codevalanche_claude_adapter::build_args(&plan.launch_options).unwrap();
            let modes: Vec<_> = args.windows(2).filter(|pair| pair[0] == "--permission-mode")
                .map(|pair| pair[1].as_str()).collect();
            assert_eq!(modes, [expected], "{driver} {selected} resume={resume}");
            assert!(args.windows(2).any(|pair| pair == ["--permission-prompt-tool", "stdio"]));
            assert!(!args.iter().any(|arg| arg == "--allowedTools"));
            assert_eq!(request.input["nativePermission"]["value"], selected);
        }
    }
}

#[test]
fn full_permission_is_in_the_prepared_native_harness_plan() {
    for claude in [false, true] {
        for resume in [false, true] {
            let (_tmp, ctx, scope, model, sources, mut request) = fixture(claude, resume);
            request.input["nativePermission"] = if claude {
                json!({"contractId":"claude-code","value":"bypassPermissions","native":{"permissionMode":"bypassPermissions"}})
            } else {
                json!({"contractId":"codex","value":":danger-full-access","native":{"permissions":":danger-full-access"}})
            };
            let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
            match plans.prepare(&ctx, &scope, &model, &request).unwrap() {
                NativeActorPlan::Codex(plan) => {
                    let thread = match plan.thread {
                        actors::codex::ThreadAction::Start(v) | actors::codex::ThreadAction::Resume(v) | actors::codex::ThreadAction::Fork(v) => v,
                    };
                    for params in [&thread, &plan.turn] {
                        assert_eq!(params["permissions"], ":danger-full-access");
                        assert_eq!(params["approvalPolicy"], "never");
                        assert_eq!(params["approvalsReviewer"], "user");
                    }
                    if let Some(fresh) = plan.startup.fresh_on_missing {
                        assert_eq!(fresh.params["permissions"], ":danger-full-access");
                        assert_eq!(fresh.params["approvalPolicy"], "never");
                    }
                }
                NativeActorPlan::Claude(plan) => assert_eq!(plan.launch_options["permissionMode"], "bypassPermissions"),
                _ => panic!("wrong harness"),
            }
        }
    }
}
/// The delete guard judges by the folders the plan gives the agent; another
/// list is another process, never one that keeps the old list.
#[test]
fn the_added_folders_of_a_run_are_the_ones_its_plan_gives_the_agent() {
    for claude in [false, true] {
        for resume in [false, true] {
            let (_tmp, ctx, scope, model, sources, request) = fixture(claude, resume);
            let folders = vec![std::env::temp_dir().join("shared lib"), std::env::temp_dir().join("two")];
            let planned = |dirs: &[PathBuf]| {
                *sources.dirs.lock().unwrap() = dirs.to_vec();
                NativePlans::new(support::helper(), "1.0.1".into(), sources.clone()).prepare(&ctx, &scope, &model, &request).unwrap()
            };
            match (planned(&[]), planned(&folders)) {
                (NativeActorPlan::Codex(none), NativeActorPlan::Codex(mut some)) => {
                    assert!(none.added_folders().is_empty() && some.added_folders() == folders);
                    assert!(none.reuse_key() != some.reuse_key());
                    // `/compact` sends no turn parameters.
                    some.turn = json!({});
                    assert_eq!(some.added_folders(), folders);
                }
                (NativeActorPlan::Claude(none), NativeActorPlan::Claude(some)) => {
                    assert!(none.added_folders().is_empty() && some.added_folders() == folders);
                    assert!(none.reuse_key() != some.reuse_key());
                }
                _ => panic!("wrong harness"),
            }
        }
    }
}
#[test]
fn spoken_claude_turns_share_launch_settings_without_weakening_typed_isolation() {
    use codevalanche_agent_runtime::workspace::queue_coalesce::build_voice;
    let (_tmp, ctx, scope, model, mut sources, mut request) = fixture(true, false);
    Arc::get_mut(&mut sources).unwrap().exact_exclusion = true;
    let mut launch = |resume: bool, words: &str, voice: bool| {
        Arc::get_mut(&mut sources).unwrap().resume = resume;
        request.input["prompt"] = if voice { json!(build_voice(words)) } else { json!(words) };
        let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources.clone());
        let NativeActorPlan::Claude(plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap()
        else { panic!("wrong transport") };
        plan
    };
    let start = launch(false, "First", true);
    let short = launch(true, "Second", true);
    let deep = launch(true, "Third. Explain the tradeoffs.", true);
    let typed = launch(true, "Fourth", false);
    assert!(start.reuse_key() == short.reuse_key());
    assert!(short.reuse_key() == deep.reuse_key());
    assert!(deep.reuse_key() != typed.reuse_key());
    let mut different = launch(true, "Fifth", true);
    different.launch_options["reasoningEffort"] = json!("changed");
    assert!(different.reuse_key() != deep.reuse_key());
}

#[test]
fn native_voice_format_avoids_repeating_the_rule_in_history_and_leaves_typed_turns_alone() {
    for (words, explain) in [("Read it", false), ("Read it. Explain why.", true), ("Read it v1.2.3.", false)] {
        check_voice_guidance(words, explain);
    }
}

fn check_voice_guidance(words: &str, explain: bool) {
    use codevalanche_agent_runtime::workspace::queue_coalesce::build_voice;
    for claude in [true, false] {
        for resume in [true, false] {
            for spoken in [true, false] {
                let (_tmp, ctx, scope, model, mut sources, mut request) = fixture(claude, resume);
                Arc::get_mut(&mut sources).unwrap().exact_exclusion = true;
                if spoken {
                    request.input["prompt"] = json!(build_voice(words));
                }
                let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
                let (message, format) = match plans.prepare(&ctx, &scope, &model, &request).unwrap() {
                    NativeActorPlan::Claude(plan) => {
                        let options = &plan.launch_options;
                        let args = codevalanche_claude_adapter::build_args(options).unwrap();
                        if spoken {
                            assert!(args.windows(2).any(|a| a == ["--system-prompt-snapshot", "off"]));
                        }
                        (plan.initial_input["message"]["content"].to_string(), options["appendSystemPrompt"].clone())
                    }
                    NativeActorPlan::Codex(plan) => {
                        let params = match plan.thread {
                            actors::codex::ThreadAction::Start(p) | actors::codex::ThreadAction::Resume(p) => p,
                            _ => panic!("unexpected fork"),
                        };
                        assert_eq!(plan.turn["effort"], "Future-Effort");
                        assert!(params.get("developerInstructions").is_none(), "Codex ignores it on a resumed thread");
                        (plan.turn["input"].to_string(), plan.turn["additionalContext"]["codevalanche_voice"]["value"].clone())
                    }
                    _ => panic!("wrong transport"),
                };
                assert!(message.contains("Read it") && message.contains("report.txt"));
                assert_eq!(message.contains("Reply by voice."), spoken);
                if spoken {
                    let guidance = format.as_str().unwrap_or(&message);
                    assert_eq!(guidance.contains("Match depth") && guidance.contains("tradeoffs in short sentences"), claude || explain);
                    assert_eq!(guidance.contains("Brief answer first."), claude || !explain);
                }
                assert!(!message.contains("codevalanche_voice_turn"));
                if spoken {
                    assert!(!message.contains("<voice"));
                    let rule = format.as_str().unwrap();
                    assert!(rule.len() < 400 && rule.contains("<voice lang=\"xx\">") && rule.contains("Only if asked to end chat"));
                    assert!(rule.contains("For voice replies") && !rule.contains("Read it"));
                } else {
                    assert!(format.is_null());
                }
            }
        }
    }
}

#[test]
fn concrete_codex_owner_uses_native_facts_and_executes_real_image_store() {
    let (tmp, ctx, scope, model, sources, request) = fixture(false, false);
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
    let NativeActorPlan::Codex(plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap()
    else {
        panic!("wrong transport")
    };
    assert_eq!(plan.helper, support::helper());
    assert_eq!(plan.args, vec!["app-server", "--stdio"]);
    assert_eq!(plan.turn["input"][0]["text"], "Read it\n\nreport.txt");
    assert_eq!(plan.turn["effort"], "Future-Effort");
    assert!(plan.turn.get("permissions").is_none());
    assert_eq!(plan.startup.api_key.as_deref(), Some("native-private-key"));
    let actors::codex::ThreadAction::Start(params) = plan.thread else {
        panic!("wrong continuity")
    };
    assert!(params.get("threadId").is_none());
    assert_eq!(params["dynamicTools"][0]["name"], "owned-tool");
    let mut image = (plan.image_store)();
    assert!(matches!(
        image("actual-image-bytes"),
        codevalanche_codex_adapter::ImageStoreResult::Kept(_)
    ));
    assert_eq!(
        std::fs::read(tmp.path().join("saved-image")).unwrap(),
        b"actual-image-bytes"
    );
}
#[test]
fn concrete_claude_resume_preserves_answer_and_ignores_request_authority() {
    let (_tmp, ctx, scope, model, sources, mut request) = fixture(true, true);
    let oracle: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/native-plans.json"
    ))
    .unwrap();
    request.user_question_resume = Some(oracle["resume"].clone());
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
    let NativeActorPlan::Claude(plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap()
    else {
        panic!("wrong transport")
    };
    assert_eq!(plan.initial_input["message"]["content"], oracle["answer"]);
    assert_eq!(
        plan.launch_options["sessionId"],
        "e6402432-1044-4bd1-8de7-54f842e56492"
    );
    assert_eq!(plan.launch_options["resume"], true);
    assert_eq!(plan.launch_options["repositorySettingsTrusted"], false);
    assert!(plan.launch_options.get("mcpConfigPath").is_none());
    assert!(
        codevalanche_claude_adapter::build_args(&plan.launch_options)
            .unwrap()
            .windows(2)
            .any(|a| a == ["--effort", "Future-Effort"])
    );
}
#[test]
fn private_continuity_persistence_failure_is_not_acknowledged_and_stopped_identity_is_not_delivery()
{
    let (_tmp, ctx, scope, model, sources, request) = fixture(false, false);
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources.clone());
    let _ = plans.prepare(&ctx, &scope, &model, &request).unwrap();
    let mut result = ActorResult {
        identity: Some(NativeIdentity::Codex {
            thread_id: "native-observed".into(),
            turn_id: "native-turn".into(),
        }),
        answer: "safe answer".into(),
        outcome: ActorOutcome::Completed,
        usage: None,
        context: None,
    };
    sources.fail_write.store(true, Ordering::SeqCst);
    assert_eq!(
        plans
            .observe_result(&ctx, &scope, &request, &model, &result)
            .unwrap_err()
            .code,
        "fixture_persist_failed"
    );
    assert!(sources.writes.lock().unwrap().is_empty());
    sources.fail_write.store(false, Ordering::SeqCst);
    result.outcome = ActorOutcome::Stopped;
    plans
        .observe_result(&ctx, &scope, &request, &model, &result)
        .unwrap();
    assert!(sources.writes.lock().unwrap()[0]["delivery"].is_null());
    let _ = plans.prepare(&ctx, &scope, &model, &request).unwrap();
    result.outcome = ActorOutcome::Completed;
    plans
        .observe_result(&ctx, &scope, &request, &model, &result)
        .unwrap();
    assert_eq!(
        sources.writes.lock().unwrap()[1]["delivery"]["nativeSessionId"],
        codevalanche_agent_runtime::runtime::native_plans_context::session_key("native-observed")
    );
}

#[test]
fn full_continuation_never_turns_missing_history_into_empty_success() {
    let (_tmp, ctx, scope, model, sources, mut request) = fixture(false, false);
    request.policy_context["requireFullConversationContext"] = json!(true);
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
    assert!(
        matches!(plans.prepare(&ctx,&scope,&model,&request),Err(error) if error.code=="continuation_context_incomplete")
    );
}

#[test]
fn unknown_exact_quota_handle_never_becomes_a_fresh_cli_turn() {
    let (_tmp, ctx, scope, model, sources, mut request) = fixture(false, false);
    request.quota_replay = Some(codevalanche_agent_runtime::runtime::QuotaReplay {
        provider_request: json!({"modelId":"future-native-model","prompt":"saved exact provider prompt","systemInstruction":"saved native instructions","responseFormat":"text","jsonSchema":null,"reasoningEffort":null,"temperature":null,"maxOutputTokens":null}),
        checkpoint: json!({"resumePolicy":"continue_exact_inflight","attempts":[{"exactContinuationHandle":{"kind":"unqualified-handle","id":"opaque"}}]}),
    });
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources.clone());
    assert!(
        matches!(plans.prepare(&ctx,&scope,&model,&request),Err(error) if error.code=="native_quota_replay_unavailable")
    );
    assert!(sources.writes.lock().unwrap().is_empty());
}
/// A CLI turn parked on its usage limit before the prompt was accepted is
/// checkpointed as `redispatch_same_request`: the resume sends the same tool
/// request again as a new CLI turn, which is what a plan does. Refusing every
/// replay failed each resumed Codex/Claude CLI run (Missions T407, 8 Nov 2026).
#[test]
fn a_same_request_redispatch_after_a_usage_limit_is_a_normal_cli_turn() {
    let (_tmp, ctx, scope, model, sources, mut request) = fixture(false, false);
    request.quota_replay = Some(codevalanche_agent_runtime::runtime::QuotaReplay {
        provider_request: json!({"modelId":"gpt-fixture","prompt":"Fix the bug"}),
        checkpoint: json!({"resumePolicy":"redispatch_same_request","attempts":[{}]}),
    });
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
    plans.prepare(&ctx, &scope, &model, &request).expect("a redispatch is planned like any CLI turn");
}
#[test]
fn observed_identity_does_not_consume_the_prepared_delivery_proposal() {
    let (_tmp, ctx, scope, model, sources, request) = fixture(false, false);
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources.clone());
    let _ = plans.prepare(&ctx, &scope, &model, &request).unwrap();
    let mut result = ActorResult {
        identity: Some(NativeIdentity::Codex {
            thread_id: "observed-thread".into(),
            turn_id: "observed-turn".into(),
        }),
        answer: String::new(),
        outcome: ActorOutcome::Observed,
        usage: None,
        context: None,
    };
    plans
        .observe_result(&ctx, &scope, &request, &model, &result)
        .unwrap();
    assert!(sources.writes.lock().unwrap()[0]["delivery"].is_null());
    result.outcome = ActorOutcome::Completed;
    result.answer = "completed answer".into();
    plans
        .observe_result(&ctx, &scope, &request, &model, &result)
        .unwrap();
    assert_eq!(
        sources.writes.lock().unwrap()[1]["delivery"]["nativeSessionId"],
        codevalanche_agent_runtime::runtime::native_plans_context::session_key("observed-thread")
    );
}

/// 12 Nov 2026 ("Fonctionnaient"): resumed Codex turns never recorded which
/// messages the thread already holds, because the shell drops the delivery
/// receipt, so every turn resent the whole conversation. The receipt of a
/// completed turn is now handed to the run once, to be kept in its record.
#[test]
fn a_completed_turn_hands_its_delivery_receipt_to_the_run_once() {
    let (_tmp, ctx, scope, model, sources, request) = fixture(false, false);
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources.clone());
    let _ = plans.prepare(&ctx, &scope, &model, &request).unwrap();
    let mut result = ActorResult {
        identity: Some(NativeIdentity::Codex {
            thread_id: "resumed-thread".into(),
            turn_id: "resumed-turn".into(),
        }),
        answer: String::new(),
        outcome: ActorOutcome::Observed,
        usage: None,
        context: None,
    };
    plans
        .observe_result(&ctx, &scope, &request, &model, &result)
        .unwrap();
    assert_eq!(plans.take_handoff_delivery("run"), None);
    result.outcome = ActorOutcome::Completed;
    result.answer = "done".into();
    plans
        .observe_result(&ctx, &scope, &request, &model, &result)
        .unwrap();
    let delivery = plans.take_handoff_delivery("run").expect("receipt for the run");
    assert_eq!(
        delivery["nativeSessionId"],
        codevalanche_agent_runtime::runtime::native_plans_context::session_key("resumed-thread")
    );
    assert_eq!(delivery, sources.writes.lock().unwrap()[1]["delivery"]);
    assert_eq!(plans.take_handoff_delivery("run"), None);
    assert_eq!(plans.take_handoff_delivery("another-run"), None);
}

/// 1.1.37: Gemini is no longer a target without a byte channel. The earlier
/// files the handoff selects are resolved and mentioned like its own (they
/// used to settle as `attachment_handoff_target_unsupported`, never sent).
#[test]
fn a_gemini_turn_also_gets_the_earlier_files_the_handoff_selects() {
    let oracle: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/plans-producer-fix-1-node.json"
    ))
    .unwrap();
    let (_tmp, ctx, scope, model, sources, mut request) = fixture(false, false);
    request.input["attachmentIds"] = json!([]);
    request.input["nativePermission"] = json!(null);
    sources.gemini.store(true, Ordering::SeqCst);
    *sources.history.lock().unwrap() = oracle["histories"][0]["history"].clone();
    *sources.material_mode.lock().unwrap() = "mixed".into();
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources.clone());
    let NativeActorPlan::Gemini(plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap() else { panic!("wrong transport") };
    let copy = ctx.projects.profile_dir.join(codevalanche_agent_runtime::runtime::native_plans::GEMINI_ATTACHMENTS).join("run").join("report.txt");
    assert!(plan.prompt.contains(&format!("@{}", codevalanche_agent_runtime::runtime::native_plans::gemini_path(copy.to_str().unwrap()))), "{}", plan.prompt);
    let materialization = plans.handoff_materialization("run").unwrap();
    let issues = materialization["materialIssues"].to_string();
    assert!(!issues.contains("attachment_handoff_target_unsupported"), "{issues}");
}

/// #183: a fork's announcement rides from the plan to the run owner, once.
#[test]
fn a_planned_fork_announcement_is_handed_to_its_run_once() {
    use codevalanche_agent_runtime::runtime::{fork_announcement, plan_stores::fork_lineage::{FreshReason, Lineage}};
    let (_tmp, ctx, scope, model, sources, request) = fixture(false, false);
    let announcement = fork_announcement::plan("codex", false, || Ok(Lineage::Fresh(FreshReason::NeverAnswered)), false).unwrap();
    *sources.fork.lock().unwrap() = Some(announcement.clone());
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources.clone());
    plans.prepare(&ctx, &scope, &model, &request).unwrap();
    assert_eq!(plans.take_fork_announcement("run"), Some(announcement));
    assert_eq!(plans.take_fork_announcement("run"), None);
    *sources.fork.lock().unwrap() = None;
    plans.prepare(&ctx, &scope, &model, &request).unwrap();
    assert_eq!(plans.take_fork_announcement("run"), None);
}

/// The earlier accepted files a missing thread's fresh start needs are copied
/// only then, never on a turn that resumes, and settle like the actual Node
/// handoff (the same histories and resolver answers as the fresh-session cases).
#[test]
fn a_missing_codex_thread_copies_the_earlier_files_only_when_it_starts_the_fresh_one() {
    let oracle: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/plans-producer-fix-1-node.json"
    ))
    .unwrap();
    for case in oracle["histories"].as_array().unwrap().iter().filter(|c| c["strict"] == false && c["output"]["error"].is_null()) {
        let name = format!("{} strict={}", case["mode"], case["strict"]);
        let (_tmp, ctx, scope, model, sources, mut request) = fixture(false, true);
        request.input["attachmentIds"] = json!([]);
        *sources.history.lock().unwrap() = case["history"].clone();
        *sources.material_mode.lock().unwrap() = case["mode"].as_str().unwrap().into();
        let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources.clone());
        let NativeActorPlan::Codex(mut plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap() else { panic!("wrong transport") };
        let expected = &case["output"];
        let fresh = plan.startup.fresh_on_missing.take().expect(&name);
        // The turn that resumes copied the files; the fresh one has not yet.
        let files = expected["files"].as_array().unwrap().iter().map(|f| f.as_str().unwrap().to_owned()).collect::<Vec<_>>();
        assert!(fresh.attachments.is_empty(), "{name}");
        assert_eq!(fresh.prompt, expected["prompt"], "{name}");
        let copied = fresh.materials.map(|copy| copy(&model)).unwrap_or_default();
        assert_eq!(copied.iter().map(|f| f.workspace_relative_path.clone()).collect::<Vec<_>>(), files, "{name}");
        let result = ActorResult {
            identity: Some(NativeIdentity::Codex { thread_id: "native-thread".into(), turn_id: "turn".into() }),
            answer: "answer".into(),
            outcome: ActorOutcome::Completed,
            usage: None,
            context: None,
        };
        plans.observe_result(&ctx, &scope, &request, &model, &result).unwrap();
        assert_eq!(sources.writes.lock().unwrap()[0]["delivery"], expected["delivery"], "{name}");
    }
}

#[test]
fn production_codex_start_resume_mode_and_model_overrides_keep_transport_identity() {
    let (_root, ctx, scope, mut model, first_sources, mut first_request) = fixture(false, false);
    *first_sources.codex_thread_config.lock().unwrap() = json!({"windows.sandbox":"elevated","fixture.setting":"same"});
    first_request.input["nativePermission"] = json!({"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}});
    let first_plans = NativePlans::new(support::helper(), "1.0.1".into(), first_sources);
    let NativeActorPlan::Codex(first) = first_plans.prepare(&ctx,&scope,&model,&first_request).unwrap() else { panic!("wrong native plan") };
    assert!(matches!(first.thread,actors::codex::ThreadAction::Start(_)));
    let (_other, _, _, _, next_sources, mut next_request) = fixture(false, true);
    *next_sources.codex_thread_config.lock().unwrap() = json!({"fixture.setting":"same"});
    next_request.input["nativePermission"] = json!({"contractId":"codex","value":":danger-full-access","native":{"permissions":":danger-full-access"}});
    model.facts.choice.model_id = "future-native-model-2".into();
    let next_plans = NativePlans::new(support::helper(), "1.0.1".into(), next_sources.clone());
    let NativeActorPlan::Codex(next) = next_plans.prepare(&ctx,&scope,&model,&next_request).unwrap() else { panic!("wrong native plan") };
    assert!(matches!(next.thread,actors::codex::ThreadAction::Resume(_)));
    assert_eq!(next.turn["model"],"future-native-model-2");
    assert_eq!(next.turn["permissions"],":danger-full-access");
    assert_eq!(next.turn["approvalPolicy"],"never");
    // Full carries the deletion guard, which only a launch can add.
    assert!(first.reuse_key()!=next.reuse_key(),"Ask→Full needs a launch with the guard");
    *next_sources.codex_thread_config.lock().unwrap() = json!({"fixture.setting":"different-provider-or-header"});
    let NativeActorPlan::Codex(changed) = next_plans.prepare(&ctx,&scope,&model,&next_request).unwrap() else { panic!("wrong native plan") };
    assert!(first.reuse_key()!=changed.reuse_key(),"unrelated native thread configuration must stay fenced");
}

/// 27 Dec 2026: a Codex conversation older than the reaction tool never had
/// it, because opening it again takes no tools. It is given a server with it.
#[test]
fn a_stored_codex_thread_without_the_reaction_tool_is_opened_with_it() {
    let react = |params: &Value| -> Vec<String> {
        params["config"].as_object().into_iter().flatten().map(|(name, _)| name.clone()).filter(|name| name.starts_with("mcp_servers.")).collect()
    };
    let prepare = |resume: bool, offered: bool| {
        let (temp, ctx, scope, model, sources, request) = fixture(false, resume);
        sources.reactions.store(offered, Ordering::SeqCst);
        let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
        let NativeActorPlan::Codex(plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap() else { panic!("wrong native plan") };
        (temp, plan)
    };
    let (_old, resumed) = prepare(true, true);
    let actors::codex::ThreadAction::Resume(params) = &resumed.thread else { panic!("a resumed thread") };
    let server = |field: &str| &params["config"][format!("mcp_servers.emoji_reaction_to_message.{field}")];
    assert_eq!(server("command"), "/opt/codevalanche/tools-server");
    assert_eq!(server("default_tools_approval_mode"), "approve");
    let env = server("env");
    let answered = codevalanche_claude_permission_bridge::post(
        env["CODEVALANCHE_PERMISSION_URL"].as_str().unwrap(), env["CODEVALANCHE_PERMISSION_TOKEN"].as_str().unwrap(),
        &json!({"kind":"reactions","callId":"1","tool":"codevalanche_react","arguments":{"emoji":"like"}}),
    ).unwrap();
    assert_eq!(answered["content"][0]["text"], "like");
    // Started anew because Codex lost it, the thread has the tool of its own.
    let fresh = resumed.startup.fresh_on_missing.as_ref().map(|fresh| react(&fresh.params));
    assert_eq!(fresh.unwrap_or_default(), Vec::<String>::new());
    // The server of one turn never makes the next turn start another CLI.
    let mut without = resumed.thread_params();
    actors::codex::late_reactions::remove(&mut without);
    assert!(react(&without).is_empty() && !react(params).is_empty());

    // Some accounts get the tools in groups.
    let grouped = json!({"type":"namespace","name":"studio_chat","tools":[{"name":"codevalanche_react"}]});
    assert!(actors::codex::late_reactions::offered(&[grouped]) && !actors::codex::late_reactions::offered(&[json!({"name":"owned-tool"})]));

    for (resume, offered) in [(true, false), (false, true)] {
        let (_temp, plan) = prepare(resume, offered);
        assert!(plan.startup.reactions.is_none() && react(&plan.thread_params()).is_empty(), "resume {resume}, offered {offered}");
    }
}

#[test]
fn recovery_context_reaches_fresh_and_resumed_codex_inputs_without_granting_or_repeating() {
    use codevalanche_agent_runtime::runtime::recovery::recovery_run_request;
    for permission_value in [":read-only", ":danger-full-access"] {
        for resume in [false, true] {
            let (_temp, ctx, scope, model, sources, mut request) = fixture(false, resume);
            let original = "RECOVERY_FULL_INTENT_191: create the requested file with the exact original bytes.\nKeep this complete second line and Unicode șț 🧪.";
            let shown = "I allowed the interrupted request. Continue where you left off.";
            let permission = json!({"contractId":"codex","value":permission_value,"native":{"permissions":permission_value}});
            let original_input = json!({"workspaceRoot":scope.workspace_root,"selectedModelId":"future-vendor:future-native-model","modelChoice":json!({"connectionId":model.facts.choice.connection_id,"driverId":model.facts.choice.driver_id,"modelId":model.facts.choice.model_id,"harnessId":model.facts.choice.harness_id}),"mode":"write","nativePermission":permission,"prompt":original,"displayPrompt":original});
            let state = json!({"runId":"interrupted-run","status":"interrupted","workspace":{"rootRef":format!("local:{}",scope.workspace_root.display()),"conversationId":scope.conversation_id},"engine":{"selectedModelId":"future-vendor:future-native-model","modelChoice":json!({"connectionId":model.facts.choice.connection_id,"driverId":model.facts.choice.driver_id,"modelId":model.facts.choice.model_id,"harnessId":model.facts.choice.harness_id})},"recovery":{"uncertainToolCallId":"uncertain","lastConfirmedToolCallId":"completed","verification":"required","lastDecision":null,"handoffRunId":null},"toolCalls":[{"toolCallId":"completed","status":"resolved"},{"toolCallId":"uncertain","capabilityId":"external_agent.run","providerId":"external-agent","status":"failed","input":original_input}]});
            let rebuilt = recovery_run_request(&state, "continue", shown).unwrap();
            assert_eq!(rebuilt["displayPrompt"], shown);
            assert_eq!(rebuilt["nativePermission"], permission);
            assert_eq!(rebuilt["modelChoice"], original_input["modelChoice"]);
            assert_eq!(rebuilt["workspaceRoot"], original_input["workspaceRoot"]);
            request.input = rebuilt;
            let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
            let NativeActorPlan::Codex(plan) =
                plans.prepare(&ctx, &scope, &model, &request).unwrap()
            else {
                panic!("wrong native plan")
            };
            let prompt = plan.turn["input"][0]["text"].as_str().unwrap();
            let (_, context) = prompt
                .split_once("<codevalanche-recovery-context>\n")
                .expect(
                "the engine must receive the original interrupted intent even on a fresh thread",
            );
            let context: Value = serde_json::from_str(
                context
                    .split_once("\n</codevalanche-recovery-context>")
                    .unwrap()
                    .0,
            )
            .unwrap();
            assert_eq!(context["originalUserIntent"], original);
            assert_eq!(context["uncertainToolCallId"], "uncertain");
            assert_eq!(context["lastConfirmedToolCallId"], "completed");
            assert_eq!(context["completedToolCallIds"], json!(["completed"]));
            assert_eq!(context["verification"], "required");
            assert!(prompt.contains("Do not repeat completed work."));
            assert!(
                prompt.contains("A previous approval is not a grant to this replacement process.")
            );
            assert!(prompt.contains("If the current permission policy requires approval, obtain a new live approval before protected actions."));
            let expected_approval = if permission_value == ":read-only" {
                "on-request"
            } else {
                "never"
            };
            assert_eq!(plan.turn["permissions"], permission_value);
            assert_eq!(plan.turn["approvalPolicy"], expected_approval);
            assert_eq!(plan.turn["approvalsReviewer"], "user");
            assert_eq!(
                plan.turn["input"].as_array().unwrap().len(),
                1,
                "recovery supplies context and does not replay a native command"
            );
            match plan.thread {
                actors::codex::ThreadAction::Start(_) => assert!(!resume),
                actors::codex::ThreadAction::Resume(_) => assert!(resume),
                _ => panic!("unexpected fork"),
            }
            if let Some(fresh) = plan.startup.fresh_on_missing {
                assert!(fresh.prompt.contains("RECOVERY_FULL_INTENT_191"));
                assert_eq!(fresh.params["approvalPolicy"], expected_approval);
            }
            assert_eq!(
                recovery_run_request(&state, "repeat", shown).unwrap()["prompt"],
                original
            );
            for missing in [Value::Null, json!(""), json!([]), json!({})] {
                let mut invalid = state.clone();
                invalid["toolCalls"][1]["input"]["prompt"] = missing;
                assert!(recovery_run_request(&invalid, "continue", shown).is_none());
            }
        }
    }
}

/// 1.1.37 (Maintainer: "no agent may have a limit on sending files and images"):
/// a Gemini turn's file reaches the CLI as an `@` mention it can read. The
/// project's own copy sits under `.creator`, which Codevalanche git-excludes
/// and Gemini then skips, so the CLI gets a copy outside every project and
/// that folder through `--include-directories`.
#[test]
fn a_gemini_turn_mentions_its_file_outside_the_project_and_includes_that_folder() {
    let (_tmp, ctx, scope, model, sources, mut request) = fixture(false, false);
    request.input["nativePermission"] = json!(null);
    sources.gemini.store(true, Ordering::SeqCst);
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources.clone());
    let NativeActorPlan::Gemini(plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap() else { panic!("wrong transport") };
    let folder = ctx.projects.profile_dir.join(codevalanche_agent_runtime::runtime::native_plans::GEMINI_ATTACHMENTS).join("run");
    let copy = folder.join("report.txt");
    assert_eq!(std::fs::read_to_string(&copy).unwrap(), "actual attachment");
    let mention = format!("@{}", codevalanche_agent_runtime::runtime::native_plans::gemini_path(copy.to_str().unwrap()));
    assert!(plan.prompt.starts_with("Read it"), "{}", plan.prompt);
    assert!(plan.prompt.ends_with(&mention), "{}", plan.prompt);
    let at = plan.args.iter().position(|arg| arg == "--include-directories").expect("the copies' folder is included");
    assert_eq!(plan.args[at + 1], folder.to_str().unwrap());
    // A second prepare of the same run finds the copy already there.
    assert!(plans.prepare(&ctx, &scope, &model, &request).is_ok());
}

/// The installed CLI (0.68) ignores a server named in settings the app points
/// it at, so a turn offered the app's tools opens an ACP session with them:
/// no settings, and its files as links beside the prompt.
#[test]
fn a_gemini_turn_with_the_apps_tools_opens_an_acp_session_with_them() {
    let (_tmp, ctx, scope, model, sources, mut request) = fixture(false, false);
    request.input["nativePermission"] = json!(null);
    sources.gemini.store(true, Ordering::SeqCst);
    sources.gemini_tools.store(true, Ordering::SeqCst);
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources.clone());
    let NativeActorPlan::Gemini(plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap() else { panic!("wrong transport") };
    assert_eq!(plan.args[0], "--acp");
    assert!(!plan.args.iter().any(|arg| arg == "--output-format" || arg == "--resume"), "{:?}", plan.args);
    // The CLI the app ends must be the one that works, not one that started it.
    assert_eq!(plan.environment_overlay, std::collections::BTreeMap::from([("GEMINI_CLI_NO_RELAUNCH".to_owned(), "true".to_owned())]));
    let acp = plan.acp.as_ref().expect("the ACP session");
    assert!(acp.server_name.starts_with("cvpeer_"));
    assert_eq!(acp.cwd, scope.workspace_root);
    assert_eq!(std::fs::read_to_string(&acp.files[0]).unwrap(), "actual attachment");
    assert!(!plan.prompt.contains("report.txt"), "{}", plan.prompt);
    assert_eq!(plan.mcp.as_ref().unwrap().server()["command"], "/opt/codevalanche/peer-server");
}

/// The run's Gemini copies go when the run ends (its plan is dropped with the
/// actor, whatever the outcome); the person's own file stays as it was.
#[test]
fn a_gemini_runs_copies_are_removed_when_it_ends_and_the_original_stays() {
    let (tmp, ctx, scope, model, sources, mut request) = fixture(false, false);
    request.input["nativePermission"] = json!(null);
    sources.gemini.store(true, Ordering::SeqCst);
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources.clone());
    let NativeActorPlan::Gemini(plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap() else { panic!("wrong transport") };
    let folder = ctx.projects.profile_dir.join(codevalanche_agent_runtime::runtime::native_plans::GEMINI_ATTACHMENTS).join("run");
    assert!(folder.join("report.txt").is_file());
    drop(plan);
    assert!(!folder.exists(), "the run folder is gone");
    assert!(folder.parent().unwrap().is_dir(), "the shared folder stays");
    assert_eq!(std::fs::read_to_string(tmp.path().join("report.txt")).unwrap(), "actual attachment", "the original is intact");
}

/// The startup sweep: old run folders whose run is not active go; an active
/// run's folder, a recent one, and everything outside run folders stay.
#[test]
fn the_startup_sweep_removes_only_old_inactive_run_folders() {
    use codevalanche_agent_runtime::runtime::native_plans::{sweep_gemini_attachments, GEMINI_ATTACHMENTS};
    use std::time::{Duration, SystemTime};
    let (tmp, ctx, scope, model, sources, mut request) = fixture(false, false);
    request.input["nativePermission"] = json!(null);
    sources.gemini.store(true, Ordering::SeqCst);
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources.clone());
    let NativeActorPlan::Gemini(active) = plans.prepare(&ctx, &scope, &model, &request).unwrap() else { panic!("wrong transport") };
    let root = ctx.projects.profile_dir.join(GEMINI_ATTACHMENTS);
    let original = tmp.path().join("report.txt");
    let age = |dir: &std::path::Path, hours: u64| {
        let at = SystemTime::now() - Duration::from_secs(hours * 3600);
        let mut open = std::fs::OpenOptions::new();
        open.read(true);
        #[cfg(windows)]
        {
            open.write(true);
            std::os::windows::fs::OpenOptionsExt::custom_flags(&mut open, 0x0200_0000); // a folder: FILE_FLAG_BACKUP_SEMANTICS
        }
        open.open(dir).unwrap().set_modified(at).unwrap();
    };
    // A left-over run from before a crash: a hard link to the person's file.
    let stale = root.join("old-run");
    std::fs::create_dir_all(&stale).unwrap();
    std::fs::hard_link(&original, stale.join("report.txt")).unwrap();
    age(&stale, 30);
    // A recent run folder, and things that are not run folders.
    let recent = root.join("recent-run");
    std::fs::create_dir_all(&recent).unwrap();
    std::fs::write(recent.join("a.txt"), "a").unwrap();
    std::fs::write(root.join("not-a-run.txt"), "keep").unwrap();
    std::fs::write(tmp.path().join("outside.txt"), "keep").unwrap();
    age(&root.join("run"), 30);

    assert_eq!(sweep_gemini_attachments(&ctx.projects.profile_dir, Duration::from_secs(24 * 3600)), 1);
    assert!(!stale.exists(), "the old inactive run folder is removed");
    assert_eq!(std::fs::read_to_string(&original).unwrap(), "actual attachment", "removing the link leaves the original");
    assert!(root.join("run").join("report.txt").is_file(), "the active run keeps its copies");
    assert!(recent.join("a.txt").is_file(), "a run folder younger than a day stays");
    assert_eq!(std::fs::read_to_string(root.join("not-a-run.txt")).unwrap(), "keep");
    assert_eq!(std::fs::read_to_string(tmp.path().join("outside.txt")).unwrap(), "keep");
    drop(active);
    assert!(!root.join("run").exists());
}

/// n10-NATIV (B1-curat): the app never starts an agent with its MCP servers
/// off; an old `mcpOff` left in a request changes nothing: every tool starts
/// with its MCP servers as in its own CLI, none is refused.
#[test]
fn n10_nativ_mcp_off_is_gone_every_tool_starts_with_its_own_mcp_servers() {
    let (_tmp, ctx, scope, model, sources, mut request) = fixture(false, false);
    request.input["attachmentIds"] = json!([]);
    request.input["nativePermission"] = json!(null);
    request.input["mcpOff"] = json!(true);
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources.clone());
    assert!(plans.prepare(&ctx, &scope, &model, &request).is_ok(), "not refused");
    sources.gemini.store(true, Ordering::SeqCst);
    let NativeActorPlan::Gemini(plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap() else { panic!("wrong transport") };
    assert!(!plan.args.iter().any(|a| a == "--allowed-mcp-server-names" || a == "--extensions"), "its own MCP servers: {:?}", plan.args);
}

/// n10-NATIV audit V4: a Claude plan in a folder that is not trusted says
/// whether the folder carries Claude configuration of its own. A folder
/// with none keeps the owner's own MCP servers (no strict config), as the
/// CLI; a folder with a `.mcp.json` keeps it held until "trust".
#[test]
fn n10_nativ_v4_the_claude_plan_holds_mcp_only_for_a_folder_with_its_own_settings() {
    const TEST: &str = "n10_nativ_v4_the_claude_plan_holds_mcp_only_for_a_folder_with_its_own_settings";
    // Hermetic (RV5): the plan reads the home folder and CLAUDE_CONFIG_DIR and
    // walks the folder's parents up to home. The test runs itself again in a
    // child process whose home is a fresh temporary folder, so neither the
    // machine's real profile nor a `.claude` above the temporary folder is read.
    let Some(home) = std::env::var_os("N10_V4_HERMETIC_HOME") else {
        let home = tempfile::tempdir().unwrap();
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args([TEST, "--exact", "--nocapture", "--test-threads=1"])
            .env("N10_V4_HERMETIC_HOME", home.path())
            .env("HOME", home.path())
            .env("USERPROFILE", home.path())
            .env("CLAUDE_CONFIG_DIR", home.path().join(".claude"))
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&result.stdout);
        eprint!("{}", String::from_utf8_lossy(&result.stderr));
        assert!(stdout.contains("running 1 test"), "the isolated child must run this exact test: {stdout}");
        assert!(result.status.success(), "isolated run failed: {stdout}");
        return;
    };
    let home = std::path::PathBuf::from(home);
    // The owner's own Claude folder in that home never counts.
    std::fs::create_dir_all(home.join(".claude")).unwrap();
    std::fs::write(home.join(".claude").join("settings.json"), r#"{"hooks":{"SessionStart":[]}}"#).unwrap();
    for own_settings in [false, true] {
        let (_tmp, ctx, mut scope, model, sources, request) = fixture(true, false);
        let folder = tempfile::tempdir_in(&home).unwrap();
        scope.workspace_root = folder.path().into();
        if own_settings {
            std::fs::write(folder.path().join(".mcp.json"), r#"{"mcpServers":{}}"#).unwrap();
        }
        let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
        let NativeActorPlan::Claude(plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap() else {
            panic!("wrong transport")
        };
        assert_eq!(plan.launch_options["repositorySettingsTrusted"], false);
        assert_eq!(plan.launch_options["repositorySettingsFound"], own_settings, "{:?}", plan.launch_options);
        let args = codevalanche_claude_adapter::build_args(&plan.launch_options).unwrap();
        assert_eq!(args.iter().any(|a| a == "--strict-mcp-config"), own_settings, "own settings {own_settings}: {args:?}");
        assert!(!args.iter().any(|a| a.contains("disableAllHooks")), "{args:?}");
    }
}

#[cfg(windows)]
#[test]
fn claude_uses_the_current_projects_exact_agents_file_on_start_reuse_and_resume() {
    let (_tmp, ctx, mut scope, model, _, request) = fixture(true, false);
    let (_other, _, neighbor, _, _, _) = fixture(true, false);
    let plan = |scope: &RunScope, resume, supported| {
        let (_temp, _, _, _, mut sources, _) = fixture(true, resume);
        let source = Arc::get_mut(&mut sources).unwrap();
        source.root = scope.workspace_root.clone();
        source.trusted = true;
        source.exact_exclusion = supported;
        let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
        let NativeActorPlan::Claude(run) = plans.prepare(&ctx, scope, &model, &request).unwrap()
        else { panic!("wrong transport") };
        run
    };
    let file = scope.workspace_root.join("AGENTS.md");
    std::fs::write(&file, "project A first").unwrap();
    let first = plan(&scope, false, true);
    let args = codevalanche_claude_adapter::build_args(&first.launch_options).unwrap();
    let at = args.iter().position(|a| a == "--settings").expect("exclude only the appended file");
    let settings: Value = serde_json::from_str(&args[at + 1]).unwrap();
    let exact = file.to_str().unwrap().trim_start_matches(r"\\?\").replace('\\', "/");
    assert_eq!(settings["claudeMdExcludes"], json!([exact]));
    assert_eq!(args.iter().filter(|a| a.contains("project A first")).count(), 1);
    let same = plan(&scope, true, true);
    assert!(first.reuse_key() == same.reuse_key());
    let unknown = plan(&scope, true, false);
    assert!(first.reuse_key() != unknown.reuse_key());
    assert!(unknown.launch_options["appendSystemPrompt"].as_str().unwrap().contains("project A first"));
    assert!(!codevalanche_claude_adapter::build_args(&unknown.launch_options).unwrap().iter().any(|a| a == "--settings"));
    std::fs::write(&file, "project A next").unwrap();
    let next = plan(&scope, true, true);
    assert!(same.reuse_key() != next.reuse_key());
    assert!(next.launch_options["appendSystemPrompt"].as_str().unwrap().ends_with("project A next"));
    std::fs::write(&file, "project A next\n@extra.md").unwrap();
    let imported = plan(&scope, true, true);
    assert!(next.reuse_key() != imported.reuse_key());
    assert!(!codevalanche_claude_adapter::build_args(&imported.launch_options).unwrap().iter().any(|a| a == "--settings"));
    scope.workspace_root = neighbor.workspace_root;
    std::fs::write(scope.workspace_root.join("AGENTS.md"), "project B").unwrap();
    let other = plan(&scope, true, true);
    let args = codevalanche_claude_adapter::build_args(&other.launch_options).unwrap();
    assert!(args.iter().any(|a| a.ends_with("project B")));
    assert!(!args.iter().any(|a| a.contains("project A")));
    assert!(!args.iter().any(|a| a.contains(&exact)));
    assert!(other.reuse_key() != next.reuse_key());
}

/// Treapta 1 (28 Nov 2026): the model picked for THIS send is the one the
/// Claude CLI starts with, also when it changes mid-conversation: the resumed
/// session gets the new `--model`, and the CLI kept warm for the old model is
/// never reused for it (its reuse key differs, so a new process starts).
#[test]
fn a_claude_model_changed_mid_conversation_starts_the_cli_with_the_new_model() {
    let (_first_root, ctx, scope, mut model, first_sources, first_request) = fixture(true, false);
    let first_plans = NativePlans::new(support::helper(), "1.0.1".into(), first_sources);
    let NativeActorPlan::Claude(first) = first_plans.prepare(&ctx, &scope, &model, &first_request).unwrap() else { panic!("wrong transport") };
    let args = codevalanche_claude_adapter::build_args(&first.launch_options).unwrap();
    assert!(args.windows(2).any(|a| a == ["--model", "future-native-model"]), "{args:?}");
    let (_next_root, _, _, _, next_sources, next_request) = fixture(true, true);
    model.facts.choice.model_id = "future-native-model-2".into();
    let next_plans = NativePlans::new(support::helper(), "1.0.1".into(), next_sources);
    let NativeActorPlan::Claude(next) = next_plans.prepare(&ctx, &scope, &model, &next_request).unwrap() else { panic!("wrong transport") };
    let args = codevalanche_claude_adapter::build_args(&next.launch_options).unwrap();
    assert!(args.windows(2).any(|a| a == ["--model", "future-native-model-2"]), "{args:?}");
    assert!(!args.iter().any(|a| a == "future-native-model"), "the old model must not reach the CLI: {args:?}");
    assert!(args.iter().any(|a| a == "--resume"), "the same conversation continues: {args:?}");
    assert_eq!(next.collector_options["expectedIdentity"]["modelId"], "future-native-model-2");
    assert!(first.reuse_key() != next.reuse_key(), "a CLI kept warm for the old model is not reused for the new one");
}

/// DRUM-ZI 28 Nov 2026, "pregătirea lansării": on Maintainer's PC the plan of a
/// turn took 0.5-1.4 s and its timing said only `launch_planned`. Each part of
/// the plan now names itself on the run's start, so the slow one is named.
#[test]
fn the_parts_of_a_claude_turns_plan_are_named_on_its_start() {
    use codevalanche_agent_runtime::runtime::turn_start_trace;
    let (_tmp, ctx, scope, model, sources, mut request) = fixture(true, true);
    request.run_id = "run_plan_parts".into();
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
    let opened = turn_start_trace::open();
    turn_start_trace::bind(&request.run_id);
    drop(opened);
    turn_start_trace::run_step(&request.run_id, "material_prepared");
    let began = std::time::Instant::now();
    let NativeActorPlan::Claude(_) = plans.prepare(&ctx, &scope, &model, &request).unwrap() else { panic!("wrong transport") };
    let ms = began.elapsed().as_millis();
    turn_start_trace::run_step(&request.run_id, "launch_planned");
    turn_start_trace::process_started(&request.run_id);
    let timing = turn_start_trace::timing(&request.run_id).expect("finished");
    eprintln!("plan {ms} ms: {timing}");
    let steps: Vec<&str> = timing["steps"].as_array().unwrap().iter().map(|s| s["step"].as_str().unwrap()).collect();
    assert_eq!(
        steps,
        ["material_prepared", "plan.conversation_read", "plan.folders_read", "plan.attachments_read", "plan.transport_read",
         "plan.prompt_built", "plan.repository_checked", "plan.tools_bridge_ready", "launch_planned", "process_started"],
        "{timing}"
    );
}

#[path = "support/provider_switch.rs"]
mod provider_switch;
#[path = "support/codex_model_requests.rs"]
mod codex_model_requests;
