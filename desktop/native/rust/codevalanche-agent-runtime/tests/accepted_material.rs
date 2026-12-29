use codevalanche_agent_runtime::runtime::accepted_material::{
    input_digest, native_file_name, normalize_identity,
};
use serde_json::{json, Value};

use base64::Engine;
use codevalanche_agent_runtime::{
    ports::{BoundUsage, LaunchMaterial, ModelChoice, ModelFacts, ModelReservation},
    runtime::accepted_material::*,
    runtime::{ConversationOwner, NativeToolRequest, RunScope, TranscriptWrite},
    AgentContext, AgentError, AgentResult, JournalConfig, RuntimeClock, RuntimeStore,
};
use std::{path::PathBuf, sync::Arc};
const NOW: &str = "2026-10-29T12:00:00.000Z";
struct Clock;
impl RuntimeClock for Clock {
    fn now(&self) -> String {
        NOW.into()
    }
    fn unix_ms(&self) -> u64 {
        chrono::DateTime::parse_from_rfc3339(NOW)
            .unwrap()
            .timestamp_millis() as u64
    }
}
struct Images(ImageSupport);
impl ImageSupportOwner for Images {
    fn supports_images(&self, _: &AgentContext, _: &ModelFacts) -> AgentResult<ImageSupport> {
        Ok(self.0)
    }
}
struct Conversation(RunScope);
impl ConversationOwner for Conversation {
    fn archive_deletions(
        &self,
        _: &AgentContext,
        _: &RunScope,
    ) -> AgentResult<Vec<codevalanche_agent_runtime::runtime::ArchiveDeletion>> {
        Ok(vec![])
    }
    fn read_scope(
        &self,
        _: &AgentContext,
        workspace: &str,
        conversation: Option<&str>,
        _: Option<&str>,
    ) -> AgentResult<RunScope> {
        if workspace == self.0.workspace_id && conversation == Some(self.0.conversation_id.as_str())
        {
            Ok(self.0.clone())
        } else {
            Err(AgentError::new(
                403,
                "fixture_scope_refused",
                "fixture_scope_refused",
            ))
        }
    }
    fn resolve(
        &self,
        ctx: &AgentContext,
        workspace: &str,
        conversation: Option<&str>,
        key: Option<&str>,
    ) -> AgentResult<RunScope> {
        self.read_scope(ctx, workspace, conversation, key)
    }
    fn persist(&self, _: &AgentContext, _: &TranscriptWrite) -> AgentResult<()> {
        Err(AgentError::new(
            409,
            "fixture_transcript_not_requested",
            "fixture_transcript_not_requested",
        ))
    }
}
struct Model(ModelFacts);
impl ModelReservation for Model {
    fn facts(&self) -> &ModelFacts {
        &self.0
    }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
        Err(AgentError::new(
            409,
            "fixture_no_process_launch",
            "fixture_no_process_launch",
        ))
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
struct Fixture {
    _temporary: tempfile::TempDir,
    ctx: AgentContext,
    scope: RunScope,
    model: Model,
    request: NativeToolRequest,
    store: Arc<RuntimeStore>,
    conversation: Arc<dyn ConversationOwner>,
    root: PathBuf,
    storage: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        Self::new_for("claude-code")
    }
    fn new_for(harness: &str) -> Self {
        Self::new_kind(harness, false)
    }
    fn new_kind(harness: &str, adopted: bool) -> Self {
        Self::new_choice(adopted, json!({"driverId":"future-driver","modelId":"future-model","connectionId":"account","harnessId":harness}))
    }
    fn new_choice(adopted: bool, choice: Value) -> Self {
        let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
        let temporary = tempfile::tempdir_in(root).unwrap();
        let projects = codevalanche_projects::ProjectsContext {
            storage_root: temporary.path().join("projects"),
            profile_dir: temporary.path().join("profile"),
            home_dir: temporary.path().join("home"),
            tenant_id: "tenant".into(),
            owner_id: "actor".into(),
            now: NOW.into(),
            authorization: None,
        };
        std::fs::create_dir_all(&projects.home_dir).unwrap();
        let external = projects.home_dir.join("external");
        if adopted {
            std::fs::create_dir_all(&external).unwrap();
            std::fs::write(external.join("keep.txt"), "unchanged external code").unwrap();
        }
        let mut create = json!({"name":"Accepted material fixture"});
        if adopted {
            create["rootDir"] = json!(external);
        }
        let workspace = codevalanche_projects::registry::handle(
            &projects,
            "POST",
            None,
            &Default::default(),
            &create,
        )
        .unwrap()["workspace"]
            .clone();
        let root = PathBuf::from(workspace["rootDir"].as_str().unwrap());
        let storage =
            codevalanche_projects::registry::metadata_root(&projects, &workspace).unwrap();
        let ctx = AgentContext {
            projects,
            request_id: "request-fixture".into(),
            now: NOW.into(),
        };
        let scope = RunScope {
            tenant_id: "tenant".into(),
            actor_id: "actor".into(),
            workspace_id: workspace["id"].as_str().unwrap().into(),
            workspace_root: root.clone(),
            conversation_id: "conversation".into(),
        };
        let model = Model(ModelFacts {
            choice: ModelChoice {
                driver_id: "future-driver".into(),
                model_id: choice["modelId"].as_str().unwrap_or("").into(),
                connection_id: "account".into(),
                harness_id: choice["harnessId"].as_str().unwrap().into(),
            },
            account: Value::Null,
            bound_usage: BoundUsage::Unknown,
            model: json!({}),
            connection: json!({}),
            credential_generation: "native-generation".into(),
        });
        let input = json!({"prompt":"Read the files","attachmentBatchId":"batch","attachmentIds":["document","image"]});
        let actor = json!({"id":"actor","kind":"local_user"});
        let public_workspace = json!({"id":scope.workspace_id,"rootRef":format!("local:{}",root.display()),"conversationId":"conversation"});
        let store = RuntimeStore::open(JournalConfig {
            root_dir: temporary.path().join("journal"),
            owner_id: "accepted-material-fixture".into(),
            external_key: None,
            created_at: NOW.into(),
        })
        .unwrap();
        store.append("run_fixture","run.started",&json!({"actor":actor,"workspace":public_workspace,"permissionSnapshot":[],"engine":{"modelChoice":choice}}),NOW).unwrap();
        store.append("run_fixture","tool.requested",&json!({"toolCallId":"tool_fixture","capabilityId":"external_agent.run","providerId":"external-agent","input":input,"cancelPolicy":"boundary_only"}),NOW).unwrap();
        let request = NativeToolRequest {
            run_id: "run_fixture".into(),
            tool_call_id: "tool_fixture".into(),
            capability_id: "external_agent.run".into(),
            provider_id: "external-agent".into(),
            input,
            operation: Value::Null,
            policy_context: json!({"actor":actor,"workspace":public_workspace,"runId":"run_fixture","modelChoice":choice}),
            user_question_resume: None,
            effective_effort: None,
            quota_replay: None,
            accepted_material: None,
        };
        let conversation: Arc<dyn ConversationOwner> = Arc::new(Conversation(scope.clone()));
        let png=base64::engine::general_purpose::STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lcB6WQAAAABJRU5ErkJggg==").unwrap();
        let mut rows = vec![];
        for (id, name, mime, kind, bytes) in [
            (
                "document",
                "Report File.txt",
                "text/plain",
                "document",
                b"document bytes\r\n".to_vec(),
            ),
            ("image", "image.png", "image/png", "image", png),
        ] {
            let relative = format!(".creator/chat-attachments/batch/{id}.base64");
            codevalanche_projects::fs::write_atomic(
                &storage.join(&relative),
                base64::engine::general_purpose::STANDARD
                    .encode(&bytes)
                    .as_bytes(),
            )
            .unwrap();
            rows.push(json!({"id":id,"batchId":"batch","runId":null,"fileName":name,"mimeType":mime,"sizeBytes":bytes.len(),"kind":kind,"assetRelativePath":relative,"createdAt":NOW,"consumedAt":null}));
        }
        codevalanche_projects::fs::write_json(&storage.join(".creator/chat-attachments/index.json"),&json!({"version":1,"workspaceId":scope.workspace_id,"attachments":rows,"updatedAt":NOW})).unwrap();
        Self {
            _temporary: temporary,
            ctx,
            scope,
            model,
            request,
            store,
            conversation,
            root,
            storage,
        }
    }
    fn prepare(&self, support: ImageSupport) -> AgentResult<Option<Arc<PreparedMaterial>>> {
        AcceptedMaterialProducer::new(Arc::new(Images(support))).prepare(
            &self.ctx,
            &self.scope,
            &self.model,
            &self.request,
            self.store.clone(),
            Arc::new(Clock),
            self.conversation.clone(),
        )
    }
    fn materialize(
        &self,
        prepared: &PreparedMaterial,
    ) -> AgentResult<Vec<codevalanche_agent_runtime::runtime::native_plans::NativeAttachment>> {
        let identity = normalize_identity(&self.request.input)?;
        prepared.materialize(
            &self.request.run_id,
            &self.root,
            &identity.batch_id,
            &identity.ids,
        )
    }
    fn evidence(&self, content: &str) -> Value {
        self.store.append(&self.request.run_id,"evidence.added",&json!({"kind":"artifact","toolCallId":self.request.tool_call_id,"capabilityId":"external_agent.run","providerId":self.request.provider_id,"content":content}),NOW).unwrap()
    }
    fn phases(&self) -> Vec<String> {
        self.store
            .read_run(&self.request.run_id)
            .unwrap()
            .iter()
            .filter_map(|event| {
                serde_json::from_str::<Value>(event["payload"]["content"].as_str()?).ok()
            })
            .filter_map(|value| value["checkpoint"]["phase"].as_str().map(str::to_owned))
            .collect()
    }
}

/// "Automatic" names no model: its files go to the agent bound to that, and a
/// choice that merely lost its model is still refused.
#[test]
fn a_file_sent_on_automatic_is_delivered_and_bound_to_no_model() {
    for harness in ["claude-code", "codex"] {
        let f = Fixture::new_choice(false, json!({"kind":"agent_default","driverId":"future-driver","connectionId":"account","harnessId":harness}));
        let prepared = f.prepare(ImageSupport::Supported).unwrap().unwrap();
        let scope = &prepared.snapshot()["scope"];
        assert_eq!(scope.get("modelId"), Some(&Value::Null), "{harness}");
        assert_eq!((&scope["conversationId"], &scope["runId"], &scope["connectionId"]), (&json!("conversation"), &json!("run_fixture"), &json!("account")));
        assert_eq!(f.materialize(&prepared).unwrap().len(), 2, "{harness}");
    }
    let lost = Fixture::new_choice(false, json!({"driverId":"future-driver","connectionId":"account","harnessId":"codex"}));
    assert_eq!(lost.prepare(ImageSupport::Supported).err().unwrap().code, "attachment_scope_invalid");
}

#[test]
fn no_materialization_no_evidence_or_unconfirmed_never_ratifies_delivery() {
    for mode in ["missing", "early", "wrong-content", "unconfirmed", "forged"] {
        let f = Fixture::new();
        let prepared = f.prepare(ImageSupport::Supported).unwrap().unwrap();
        let content = delivery_evidence(&prepared.snapshot(), true);
        let early = if mode == "early" {
            Some(f.evidence(&content))
        } else {
            None
        };
        if mode != "missing" {
            f.materialize(&prepared).unwrap();
        }
        let content = if mode == "wrong-content" {
            let mut body: Value = serde_json::from_str(&content).unwrap();
            body["totalBytes"] = json!(0);
            body.to_string()
        } else if mode == "unconfirmed" {
            delivery_evidence(&prepared.snapshot(), false)
        } else {
            content
        };
        let mut event = early.unwrap_or_else(|| f.evidence(&content));
        if mode == "forged" {
            event["seq"] = json!(99999)
        }
        assert_eq!(
            prepared.observe_committed(&event).unwrap(),
            MaterialObservation::Ignored,
            "{mode}"
        );
        assert_eq!(f.phases(), vec!["prepared"]);
    }
}
#[test]
fn bound_materializer_refuses_foreign_roots_ids_order_and_changed_bytes() {
    let f = Fixture::new();
    let prepared = f.prepare(ImageSupport::Supported).unwrap().unwrap();
    let ids = vec!["document".into(), "image".into()];
    for (run, root, batch, ids) in [
        ("wrong", f.root.clone(), "batch", ids.clone()),
        (
            "run_fixture",
            f._temporary.path().into(),
            "batch",
            ids.clone(),
        ),
        ("run_fixture", f.root.clone(), "wrong", ids.clone()),
        (
            "run_fixture",
            f.root.clone(),
            "batch",
            vec!["image".into(), "document".into()],
        ),
    ] {
        assert!(
            matches!(prepared.materialize(run,&root,batch,&ids),Err(error)if error.code=="accepted_attachment_materializer_binding_mismatch")
        );
    }
    std::fs::write(
        f.root
            .join(".creator/chat-attachments/batch/document.base64"),
        base64::engine::general_purpose::STANDARD.encode("replacement"),
    )
    .unwrap();
    assert!(f.materialize(&prepared).is_err());
    assert_eq!(f.phases(), vec!["prepared"]);
    assert!(!f.root.join(".creator/chat-attachments/native").exists());
}

#[test]
fn resume_nonexternal_and_no_refs_never_wrap_provider() {
    for mode in ["resume", "other", "empty"] {
        let mut f = Fixture::new();
        match mode {
            "resume" => f.request.user_question_resume = Some(json!({"requestId":"question"})),
            "other" => f.request.capability_id = "other".into(),
            _ => f.request.input["attachmentIds"] = json!([]),
        }
        assert!(f.prepare(ImageSupport::Unknown).unwrap().is_none());
        assert!(f.phases().is_empty());
    }
}
#[test]
fn prepared_ack_failure_blocks_invoke_and_delivery_publication_failure_is_unknown() {
    let f = Fixture::new();
    std::fs::write(
        f.store.journal_root().join("events.audit.key"),
        "changed-secret-material-000000000000000000000",
    )
    .unwrap();
    assert!(
        matches!(f.prepare(ImageSupport::Supported),Err(error)if error.code=="attachment_manifest_prepare_not_durable")
    );
    let f = Fixture::new();
    let prepared = f.prepare(ImageSupport::Supported).unwrap().unwrap();
    f.materialize(&prepared).unwrap();
    let event = f.evidence(&delivery_evidence(&prepared.snapshot(), true));
    std::fs::write(
        f.store.journal_root().join("events.audit.key"),
        "changed-secret-material-000000000000000000000",
    )
    .unwrap();
    assert_eq!(
        prepared.observe_committed(&event).unwrap(),
        MaterialObservation::PublicationUnknown
    );
    assert_eq!(f.phases(), vec!["prepared"]);
    assert_eq!(
        prepared.observe_committed(&event).unwrap(),
        MaterialObservation::Ignored
    );
}
#[test]
fn private_atomic_material_write_preserves_bytes() {
    use codevalanche_projects::fs::{private_stream, write_atomic};

    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let file = temp.path().join("private.txt");
    write_atomic(&file, private_stream(|file| Ok(file.write_all(b"first")?))).unwrap();
    write_atomic(&file, private_stream(|file| Ok(file.write_all(b"replacement")?))).unwrap();
    assert_eq!(std::fs::read(&file).unwrap(), b"replacement");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}
#[path = "support/actors.rs"]
mod actor_support;
use codevalanche_agent_runtime::actors::{self, ActorEventSink, ActorResult, ControlCommand};
use std::sync::{atomic::AtomicBool, Mutex};
use std::time::Duration;
struct ProcessModel {
    facts: ModelFacts,
    root: PathBuf,
    env: std::collections::BTreeMap<String, String>,
    protocol: &'static str,
}
impl ModelReservation for ProcessModel {
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        let mut command = vec![self.protocol.into()];
        command.extend_from_slice(args);
        Ok(LaunchMaterial {
            executable: actor_support::fixture(),
            args: command,
            cwd: self.root.clone(),
            environment: self.env.clone(),
        })
    }
}
struct JournalSink {
    store: Arc<RuntimeStore>,
    material: Arc<PreparedMaterial>,
    events: Mutex<Vec<Value>>,
    results: Mutex<Vec<ActorResult>>,
}
impl ActorEventSink for JournalSink {
    fn result(&self, result: ActorResult) -> AgentResult<()> {
        self.results.lock().unwrap().push(result);
        Ok(())
    }
    fn commit(&self, event: Value) -> AgentResult<()> {
        self.events.lock().unwrap().push(event.clone());
        if event["kind"] == "evidence" {
            let mut entry = event["entry"].clone();
            entry["toolCallId"] = json!("tool_fixture");
            entry["providerId"] = json!("external-agent");
            entry["capabilityId"] = json!("external_agent.run");
            let committed = self
                .store
                .append("run_fixture", "evidence.added", &entry, NOW)?;
            if self.material.observe_committed(&committed)?
                == MaterialObservation::PublicationUnknown
            {
                self.events.lock().unwrap().push(
                    json!({"kind":"stderr","text":"attachment_manifest_publication_unknown\n"}),
                );
            }
        } else {
            self.store.append("run_fixture","evidence.added",&json!({"kind":"fixture_native_event","toolCallId":"tool_fixture","providerId":"external-agent","capabilityId":"external_agent.run","content":event.to_string()}),NOW)?;
        }
        Ok(())
    }
}
#[test]
fn actual_claude_write_and_codex_echo_produce_only_their_matching_delivery() {
    for (protocol, echo) in [("claude", false), ("codex", true), ("codex", false)] {
        let f = Fixture::new_for(if protocol == "claude" {
            "claude-code"
        } else {
            "codex"
        });
        let material = f.prepare(ImageSupport::Supported).unwrap().unwrap();
        let attachments = f.materialize(&material).unwrap();
        let sink = Arc::new(JournalSink {
            store: f.store.clone(),
            material: material.clone(),
            events: Mutex::new(vec![]),
            results: Mutex::new(vec![]),
        });
        let mut env = actor_support::environment();
        if protocol == "codex" {
            env.insert("FN3_FIXTURE_AUTO_ANSWER".into(), "1".into());
        }
        let read_log = f._temporary.path().join("native-read.json");
        if echo {
            env.insert("FN3_FIXTURE_ATTACHMENT_ECHO".into(), "1".into());
            env.insert(
                "FN3_FIXTURE_MATERIAL_READ".into(),
                read_log.to_str().unwrap().into(),
            );
        }
        let (runner, _, release) = actor_support::runner();
        release.send(true).unwrap();
        let resources = actors::ActorResources {
            model: Arc::new(ProcessModel {
                facts: f.model.0.clone(),
                root: f.root.clone(),
                env,
                protocol,
            }),
            authority: Arc::new(actor_support::Authority(Arc::new(AtomicBool::new(true)))),
            runner,
            sink: sink.clone(),
            accepted_material: Some(material.clone()),
        };
        let actor = if protocol == "claude" {
            actors::claude::spawn(
                resources,
                actors::claude::ClaudeRun {
                    helper: actor_support::helper(),
                    launch_options: json!({"model":"fixture-model","streamInput":true}),
                    collector_options: json!({}),
                    initial_input: json!({"type":"user","message":{"role":"user","content":codevalanche_agent_runtime::runtime::native_plans::claude_content("Read files",&attachments).unwrap()}}),
                    accepts_effort: true,
                    mcp: None,
                    parked: None,
                    plugin: None,
                },
                4,
            )
        } else {
            actors::codex::spawn(
                resources,
                actors::codex::CodexRun {
                    helper: actor_support::helper(),
                    args: vec![],
                    initialize: json!({"clientInfo":{"name":"fixture","version":"1"}}),
                    thread: actors::codex::ThreadAction::Start(json!({})),
                    turn: json!({"input":codevalanche_agent_runtime::runtime::native_plans::codex_input("Read files",None,&attachments)}),
                    startup: Default::default(),
                    operation: actors::codex::CodexOperation::Turn,
                    known_secrets: vec![],
                    base_time_ms: 0,
                    image_store: Box::new(|| {
                        Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)
                    }),
                    plugin: None,
                },
                4,
            )
        };
        if protocol == "claude" {
            actor_support::wait_until(|| {
                sink.events
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|event| event["kind"] == "native_request")
            });
            actor
                .handle
                .submit(ControlCommand::Respond {
                    id: json!("permission-fixture"),
                    result: json!({"behavior":"allow","updatedInput":{}}),
                    error: None,
                })
                .unwrap()
                .recv_timeout(Duration::from_secs(3))
                .unwrap();
        }
        let done = match actor.completion.recv_timeout(Duration::from_secs(7)) {
            Ok(done) => done,
            Err(error) => {
                actor.handle.retire();
                let _ = actor.completion.recv_timeout(Duration::from_secs(5));
                panic!("actor failed to settle: {error}")
            }
        };
        assert!(
            done.closure_confirmed && done.failure.is_none(),
            "{protocol} {echo}: {:?}",
            done
        );
        assert_eq!(
            f.phases(),
            if protocol == "claude" || echo {
                vec!["prepared", "delivered"]
            } else {
                vec!["prepared"]
            },
            "protocol {protocol} echo {echo}; artifacts {:?}",
            sink.events
                .lock()
                .unwrap()
                .iter()
                .filter(|e| e["entry"]["kind"] == "artifact")
                .collect::<Vec<_>>()
        );
        if echo {
            let reads: Value = serde_json::from_slice(&std::fs::read(read_log).unwrap()).unwrap();
            for (read, expected) in reads
                .as_array()
                .unwrap()
                .iter()
                .zip(material.snapshot()["attachments"].as_array().unwrap())
            {
                assert_eq!(read["sha256"], expected["sha256"]);
                assert_eq!(read["sizeBytes"], expected["sizeBytes"]);
            }
        }
        if protocol == "codex" && !echo {
            assert!(sink
                .events
                .lock()
                .unwrap()
                .iter()
                .any(|event| event["entry"]["content"]
                    .as_str()
                    .is_some_and(|s| s.contains("native_attachments.unconfirmed.v1"))));
        }
    }
}
#[test]
fn prepared_proof_reopens_and_requires_authoritative_recovery() {
    let f = Fixture::new();
    let material = f.prepare(ImageSupport::Supported).unwrap().unwrap();
    let events = f.store.read_run(&f.request.run_id).unwrap();
    let signed: Value = serde_json::from_str(
        events.last().unwrap()["payload"]["content"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    let root = f.store.journal_root().to_path_buf();
    drop(material);
    let Fixture {
        _temporary,
        ctx,
        scope,
        model,
        request,
        store,
        conversation,
        root: _,
        storage: _,
    } = f;
    drop(store);
    let reopened = RuntimeStore::open(JournalConfig {
        root_dir: root,
        owner_id: "reopened-fixture".into(),
        external_key: None,
        created_at: NOW.into(),
    })
    .unwrap();
    assert!(reopened.verify_accepted_attachment_manifest(&signed));
    assert!(
        matches!(AcceptedMaterialProducer::new(Arc::new(Images(ImageSupport::Supported))).prepare(&ctx,&scope,&model,&request,reopened,Arc::new(Clock),conversation),Err(error)if error.code=="attachment_manifest_recovery_required")
    );
    drop(_temporary);
}

#[test]
fn adopted_workspace_material_stays_in_sidecar_without_mutating_external_code() {
    let f = Fixture::new_kind("claude-code", true);
    let prepared = f.prepare(ImageSupport::Supported).unwrap().unwrap();
    let files = f.materialize(&prepared).unwrap();
    assert!(!f.root.join(".creator").exists());
    assert_eq!(
        std::fs::read_to_string(f.root.join("keep.txt")).unwrap(),
        "unchanged external code"
    );
    for file in files {
        assert!(file.absolute_path.starts_with(&f.storage));
        assert!(std::path::Path::new(&file.workspace_relative_path).is_absolute());
    }
}

#[path = "accepted_material/native_files.rs"]
mod native_files;
#[path = "accepted_material/frozen.rs"]
mod frozen_answers;
