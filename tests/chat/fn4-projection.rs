use codevalanche_conversations::{
    conversations,
    messages::{self, Message},
    projection::{self, HandoffRun, HandoffScope, ProjectionOwner, SourceSnapshot},
    Context,
};
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::json;
use std::{
    collections::BTreeMap,
    fs,
    path::PathBuf,
    process::Command,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};
fn fixture() -> (tempfile::TempDir, Context, String, String) {
    let parent = PathBuf::from(std::env::var_os("FN4_TEST_ROOT").expect("set FN4_TEST_ROOT"));
    fs::create_dir_all(&parent).unwrap();
    let temp = tempfile::tempdir_in(parent).unwrap();
    let seq = AtomicU64::new(1);
    let ctx = Context {
        projects: ProjectsContext {
            storage_root: temp.path().join("projects"),
            profile_dir: temp.path().join("profile"),
            home_dir: temp.path().join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "projection-owner".into(),
            now: "2026-10-29T01:00:00.000Z".into(),
            authorization: None,
        },
        ids: Arc::new(move || {
            format!(
                "00000000-0000-4000-8000-{:012}",
                seq.fetch_add(1, Ordering::SeqCst)
            )
        }),
    };
    let wid = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Projection fixture"}),
    )
    .unwrap()["workspace"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let cid=conversations::create(&ctx,&wid,&json!({"title":"Source","modelId":"source-model","reasoningEffort":"medium","permissionMode":"ask"})).unwrap()["id"].as_str().unwrap().to_owned();
    (temp, ctx, wid, cid)
}
struct Owner {
    sources: SourceSnapshot,
    handoff: Option<HandoffRun>,
}
impl ProjectionOwner for Owner {
    fn sources(
        &self,
        _ctx: &Context,
        _wid: &str,
        _cid: &str,
    ) -> codevalanche_conversations::Result<SourceSnapshot> {
        Ok(self.sources.clone())
    }
    fn handoff_run(
        &self,
        _scope: &HandoffScope<'_>,
    ) -> codevalanche_conversations::Result<HandoffRun> {
        self.handoff.clone().ok_or_else(|| {
            codevalanche_conversations::Error::new(
                503,
                "fn3_handoff_owner_required",
                "FN3 handoff owner required",
            )
        })
    }
}
#[test]
fn anchored_windows_overlap_after_anchor_removal_and_never_skip() {
    let ids = (0..205)
        .map(|i| {
            (
                format!("message:{i}"),
                format!("2026-10-29T00:{:02}:{:02}.000Z", i / 60, i % 60),
            )
        })
        .collect::<Vec<_>>();
    let first = projection::window(&ids, 120, 0, None, None);
    assert_eq!((first.start, first.end), (85, 205));
    let anchored = projection::window(&ids, 120, 120, Some(&ids[85].0), Some(&ids[85].1));
    assert_eq!(
        (anchored.start, anchored.end, anchored.anchor.as_str()),
        (0, 85, "id")
    );
    let mut changed = ids.clone();
    changed.remove(85);
    let fallback = projection::window(&changed, 120, 120, Some(&ids[85].0), Some(&ids[85].1));
    assert_eq!(
        (fallback.start, fallback.end, fallback.anchor.as_str()),
        (0, 85, "timestamp")
    );
}
#[test]
fn fork_uses_complete_anchored_history_and_retains_earliest_origin() {
    let (_temp, ctx, wid, cid) = fixture();
    let rows = (0..140)
        .map(|i| Message {
            id: format!("message-{i}"),
            conversation_id: cid.clone(),
            role: if i % 2 == 0 { "user" } else { "assistant" }.into(),
            title: "Title".into(),
            body: format!("Body {i}").into(),
            created_at: format!("2026-10-29T00:{:02}:{:02}.000Z", i / 60, i % 60),
            model_id: "".into(),
            origin_conversation_id: Some("original-task".into()),
            run_id: None,
            run_status: None,
            steer_segment_lead: None,
            extra: Default::default(),
        })
        .collect::<Vec<_>>();
    messages::append(&ctx, &wid, &cid, &rows, messages::AppendAuthority::Fork).unwrap();
    let owner=Owner{sources:serde_json::from_value(json!({"activity":{"entries":[]},"agentLoops":{"runs":[]},"assistantHistory":{"turns":[]},"readiness":null,"canonicalEvidence":{"state":"missing"}})).unwrap(),handoff:None};
    let fork = projection::fork(
        &ctx,
        &wid,
        &cid,
        &json!({"sourceMessageId":"message:message-125"}),
        &owner,
    )
    .unwrap();
    let copied = messages::list(&ctx, &wid, fork["id"].as_str().unwrap()).unwrap();
    assert_eq!(copied.len(), 126);
    assert!(copied
        .iter()
        .all(|m| m.origin_conversation_id.as_deref() == Some("original-task")));
    assert_eq!(copied[125].body, "Body 125");
    assert_eq!(fork["modelId"], "source-model");
    assert_eq!(fork["reasoningEffort"], "medium");
    assert!(projection::fork(
        &ctx,
        &wid,
        &cid,
        &json!({"sourceMessageId":"missing"}),
        &owner
    )
    .is_err());
}
fn empty_sources() -> SourceSnapshot {
    serde_json::from_value(json!({"activity":{"entries":[]},"agentLoops":{"runs":[]},"assistantHistory":{"turns":[]},"readiness":null,"canonicalEvidence":{"state":"missing"}})).unwrap()
}
#[test]
fn harness_fallback_annotation_roundtrips_only_for_native_owned_user_rows() {
    let (_temp, ctx, wid, cid) = fixture();
    let make = |run: &str, id: String, role: &str, marker: &str| -> Message {
        serde_json::from_value(json!({"id":id,"conversationId":cid,"role":role,"title":"Harness turn",
            "body":"Started by Claude Code","createdAt":"2026-11-13T01:00:00Z","runId":run,
            "promptOrigin":"harness_turn","promptBodyKind":marker})).unwrap()
    };
    let mut native = make("native", "desktop-run-user:native".into(), "user", "harness_turn_fallback");
    native.extra.insert("queueRowId".into(), json!("pqr_1"));
    messages::append(&ctx, &wid, &cid, &[native], messages::AppendAuthority::Runtime).unwrap();
    for (run, role, id, marker) in [
        ("notice", "user", "desktop-run-user:notice", ""),
        ("quote", "assistant", "desktop-run-assistant:quote", "harness_turn_fallback"),
        ("custom", "user", "custom-row", "harness_turn_fallback"),
        ("future", "user", "desktop-run-user:future", "future-format"),
    ] {
        messages::append(&ctx, &wid, &cid, &[make(run, id.into(), role, marker)], messages::AppendAuthority::Runtime).unwrap();
    }
    for (run, authority) in [("client", messages::AppendAuthority::Client), ("import", messages::AppendAuthority::Import), ("fork", messages::AppendAuthority::Fork)] {
        messages::append(&ctx, &wid, &cid, &[make(run, format!("desktop-run-user:{run}"), "user", "harness_turn_fallback")], authority).unwrap();
    }
    let mut unbound = make("unbound", "desktop-run-user:unbound".into(), "user", "harness_turn_fallback");
    unbound.extra.remove("promptOrigin");
    messages::append(&ctx, &wid, &cid, &[unbound], messages::AppendAuthority::Runtime).unwrap();
    let reopened = Context::new(ctx.projects.clone());
    let rows = messages::list(&reopened, &wid, &cid).unwrap();
    assert_eq!(rows.len(), 9);
    for row in &rows {
        assert_eq!(row.body, "Started by Claude Code", "metadata never erases stored text");
        let serialized = serde_json::to_value(row).unwrap();
        if row.run_id.as_deref() == Some("native") {
            assert_eq!(serialized["promptBodyKind"], "harness_turn_fallback");
        } else {
            assert!(serialized.get("promptBodyKind").is_none(), "{serialized}");
        }
    }
    let owner = Owner { sources: empty_sources(), handoff: None };
    let report = serde_json::to_value(projection::report(&reopened, &wid, &cid, &projection::ReportOptions::default(), &owner).unwrap()).unwrap();
    let entries = report["entries"].as_array().unwrap();
    let native = entries.iter().find(|entry| entry["id"] == "message:desktop-run-user:native").unwrap();
    assert_eq!(native["promptBodyKind"], "harness_turn_fallback");
    assert_eq!(native["promptOrigin"], "harness_turn");
    assert_eq!(native["queueRowId"], "pqr_1");
    assert_eq!(native["body"], "Started by Claude Code");
    assert!(entries.iter().filter(|entry| entry["id"] != native["id"]).all(|entry| entry.get("promptBodyKind").is_none()));
}
#[test]
fn raw_configuration_and_revision_match_the_actual_report_and_revision_helpers() {
    use codevalanche_conversations::imports::raw::Json;
    let output = Command::new(std::env::var_os("FN4_NODE_EXECUTABLE").unwrap())
        .arg("--experimental-test-module-mocks")
        .arg(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../../../tests/chat/fn4-projection-config-oracle.mjs"),
        )
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let expected: Json = serde_json::from_slice(&output.stdout).unwrap();
    let (_root, ctx, wid, cid) = fixture();
    let path = ctx
        .creator_root(&wid, "workspace.read")
        .unwrap()
        .join("conversations.json");
    let mut document: Json = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    if let Json::Object(map) = &mut document {
        if let Some(Json::Array(rows)) = map.get_mut(
            &codevalanche_conversation_import::JsString::from("conversations"),
        ) {
            let row = rows.iter_mut().find(|row| row.get("id").eq(&cid)).unwrap();
            for key in [
                "modelId",
                "reasoningEffort",
                "permissionMode",
                "updatedAt",
                "lastActivityOrder",
                "lastRunId",
            ] {
                row[key] = expected.get("record").get(key).clone();
            }
        }
    }
    fs::write(path, document.stringify(false)).unwrap();
    let owner = Owner {
        sources: empty_sources(),
        handoff: None,
    };
    let result = projection::slice(
        &ctx,
        &wid,
        &cid,
        &projection::PageRequest::default(),
        &owner,
    )
    .unwrap();
    let result: Json = serde_json::from_str(&serde_json::to_string(&result).unwrap()).unwrap();
    for key in ["modelId", "reasoningEffort", "permissionMode"] {
        assert_eq!(
            result
                .get("slice")
                .get("conversationReport")
                .get(key)
                .string(),
            expected.get(key).string()
        );
    }
    assert_eq!(
        result.get("revision").string(),
        expected.get("revision").string()
    );
}
/// The report asks which prompts were committed with their send; this owner has
/// none, and any other question to it is one a report must not ask.
struct NoCommittedPrompts;
impl messages::RuntimeMessageEvidence for NoCommittedPrompts {
    fn read_send_prompts(
        &self,
        _: &Context,
        _: &str,
        _: &str,
    ) -> codevalanche_conversations::Result<Vec<messages::CommittedSendPrompt>> {
        Ok(Vec::new())
    }
    fn run_status(&self, _: &str, _: &str) -> codevalanche_conversations::Result<Option<String>> {
        panic!("a report reads no run status")
    }
    fn terminal_settlement(
        &self,
        _: &str,
        _: &str,
        _: &str,
    ) -> codevalanche_conversations::Result<Option<messages::NativeSettlement>> {
        panic!("a report settles nothing")
    }
}
struct ReportServices(Owner);
impl codevalanche_conversations::services::NativeServices for ReportServices {
    fn workspace_authorization(&self) -> Arc<dyn codevalanche_projects::WorkspaceAuthorization> {
        Arc::new(codevalanche_projects::OwnerUnboundAuthorization)
    }
    fn authorize(&self, _: &Context, action: &str) -> codevalanche_conversations::Result<()> {
        assert_eq!(action, "workspace.read");
        Ok(())
    }
    fn projection(&self) -> &dyn ProjectionOwner {
        &self.0
    }
    fn upload_admission(
        &self,
        _: &Context,
    ) -> codevalanche_conversations::Result<Option<codevalanche_conversations::http::Response>>
    {
        panic!("unexpected upload owner")
    }
    fn conversation_history_paging_enabled(
        &self,
        _: &Context,
    ) -> codevalanche_conversations::Result<bool> {
        panic!("unexpected paging owner")
    }
    fn message_evidence(&self) -> &dyn messages::RuntimeMessageEvidence {
        &NoCommittedPrompts
    }
    fn goal_evidence(&self) -> Option<&dyn codevalanche_conversations::goals::GoalEvidence> {
        panic!("unexpected goal owner")
    }
    fn conversation_mutation(
        &self,
    ) -> &dyn codevalanche_conversations::services::ConversationMutation {
        panic!("unexpected mutation owner")
    }
    fn import_service(
        &self,
        _: &Context,
    ) -> codevalanche_conversations::Result<Arc<codevalanche_conversations::imports::ImportService>>
    {
        panic!("unexpected import owner")
    }
    fn archive_services(&self) -> codevalanche_conversations::archive::http::ArchiveServices<'_> {
        panic!("unexpected archive owner")
    }
    fn voice(
        &self,
        _: &Context,
        _: &codevalanche_conversations::http::Request<'_>,
        _: &std::sync::atomic::AtomicBool,
    ) -> codevalanche_conversations::Result<codevalanche_conversations::http::Response> {
        panic!("unexpected voice owner")
    }
}
#[test]
fn report_http_uses_raw_history_without_a_scalar_view_in_the_response() {
    use codevalanche_conversations::{
        http::Request, imports::raw::Json, projection::RawLegacySources,
    };
    let (_root, ctx, wid, cid) = fixture();
    let mut source = empty_sources();
    let raw:Json=serde_json::from_str(&format!(r#"{{"runs":[{{"id":"r","conversationId":"{cid}","prompt":"p\ud800","summary":"s\udfff","changedPaths":[],"startedAt":"2026-10-29T00:00:00.000Z","completedAt":"2026-10-29T00:00:01.000Z"}}]}}"#)).unwrap();
    source.raw_legacy = Some(RawLegacySources {
        activity: serde_json::from_str(r#"{"entries":[]}"#).unwrap(),
        assistant_history: serde_json::from_str(r#"{"turns":[]}"#).unwrap(),
        agent_loops: raw.clone(),
    });
    let services = ReportServices(Owner {
        sources: source,
        handoff: None,
    });
    let path = format!("/api/codevalanche/workspaces/{wid}/conversations/{cid}/report");
    let query = BTreeMap::new();
    let headers = BTreeMap::new();
    let response = codevalanche_conversations::conversation_http::handle(
        &ctx,
        &Request {
            method: "GET",
            path: &path,
            query: &query,
            headers: &headers,
            body: b"",
        },
        &services,
    )
    .unwrap();
    assert_eq!(response.status, 200);
    let body: Json = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(
        codevalanche_conversations::canonical_turns::stable_json(body.get("agentLoopHistory")),
        codevalanche_conversations::canonical_turns::stable_json(raw.get("runs"))
    );
}
#[test]
fn report_slice_counts_complete_history_and_pages_around_stable_anchor() {
    let (_temp, ctx, wid, cid) = fixture();
    let rows = (0..205)
        .map(|i| Message {
            id: format!("m{i:03}"),
            conversation_id: cid.clone(),
            role: "user".into(),
            title: "Question".into(),
            body: format!("Body {i}").into(),
            created_at: format!("2026-10-29T00:{:02}:{:02}.000Z", i / 60, i % 60),
            model_id: "".into(),
            origin_conversation_id: None,
            run_id: None,
            run_status: None,
            steer_segment_lead: None,
            extra: Default::default(),
        })
        .collect::<Vec<_>>();
    messages::append(&ctx, &wid, &cid, &rows, messages::AppendAuthority::Client).unwrap();
    let owner = Owner {
        sources: empty_sources(),
        handoff: None,
    };
    let report = projection::report(
        &ctx,
        &wid,
        &cid,
        &projection::ReportOptions::default(),
        &owner,
    )
    .unwrap();
    assert_eq!(report.entry_total, 205);
    assert_eq!(report.entries.len(), 80);
    assert!(report.entries_truncated);
    let first = projection::slice(
        &ctx,
        &wid,
        &cid,
        &projection::PageRequest {
            limit: Some(120),
            ..Default::default()
        },
        &owner,
    )
    .unwrap();
    assert_eq!(first.page.get("olderRemaining").number(), Some(85.0));
    assert_eq!(
        first.slice.conversation_report.entries[0].id,
        "message:m085"
    );
    let older = projection::slice(
        &ctx,
        &wid,
        &cid,
        &projection::PageRequest {
            limit: Some(120),
            before: Some(120),
            before_entry_id: Some("message:m085".into()),
            before_entry_created_at: Some(rows[85].created_at.clone()),
            if_revision: Some("older-revision".into()),
            ..Default::default()
        },
        &owner,
    )
    .unwrap();
    assert!(older.page.get("anchor").eq("id"));
    assert_eq!(older.page.get("returned").number(), Some(85.0));
    assert_eq!(older.page.get("olderRemaining").number(), Some(0.0));
    assert!(older.page.get("revisionChanged").bool());
    assert_eq!(
        older.slice.conversation_report.entries.last().unwrap().id,
        "message:m084"
    );
}
#[test]
fn handoff_requires_verified_same_scope_terminal_run_and_resolves_worktree_binding() {
    let (_temp, ctx, wid, cid) = fixture();
    let row = Message {
        id: "desktop-run-assistant:run-handoff".into(),
        conversation_id: cid.clone(),
        role: "assistant".into(),
        title: "Result".into(),
        body: "Answer".into(),
        created_at: "2026-10-29T01:00:00.000Z".into(),
        model_id: "".into(),
        origin_conversation_id: None,
        run_id: Some("run-handoff".into()),
        run_status: Some("completed".into()),
        steer_segment_lead: None,
        extra: Default::default(),
    };
    messages::append(&ctx, &wid, &cid, &[row], messages::AppendAuthority::Runtime).unwrap();
    let manifest = ctx.workspace(&wid, "workspace.read").unwrap();
    let mut state = HandoffRun {
        verified: true,
        clean: true,
        tenant_id: ctx.projects.tenant_id.clone(),
        workspace_id: wid.clone(),
        conversation_id: cid.clone(),
        root_ref: format!("local:{}", manifest["rootDir"].as_str().unwrap()),
        status: "running".into(),
        execution_context: None,
    };
    let absent = Owner {
        sources: empty_sources(),
        handoff: None,
    };
    let refused = projection::handoff(&ctx, &wid, &cid, &absent).unwrap_err();
    assert_eq!(
        (refused.status, refused.code.as_str()),
        (503, "fn3_handoff_owner_required"),
        "the host relays this read only while the code survives"
    );
    let owner = |state: HandoffRun| Owner {
        sources: empty_sources(),
        handoff: Some(state),
    };
    assert_eq!(
        projection::handoff(&ctx, &wid, &cid, &owner(state.clone()))
            .unwrap_err()
            .message,
        "studio.handoff.stopUnconfirmed"
    );
    // Node b6ae50316: an unverified or unclean journal no longer fails the
    // read; the history is the conversation's own, only the worktree (the
    // execution context) needs the journal, so it is left null and none of
    // the run's checks apply.
    for (verified, clean) in [(true, false), (false, true), (false, false)] {
        let mut unverified = state.clone();
        unverified.verified = verified;
        unverified.clean = clean;
        unverified.conversation_id = "other".into();
        unverified.execution_context = Some(json!({"additionalFolderPaths":[],"environment":null}));
        let read = projection::handoff(&ctx, &wid, &cid, &owner(unverified)).unwrap();
        assert_eq!(read.entries.len(), 1);
        assert!(read.execution_context.is_none());
    }
    state.status = "finished".into();
    state.conversation_id = "other".into();
    assert_eq!(
        projection::handoff(&ctx, &wid, &cid, &owner(state.clone()))
            .unwrap_err()
            .message,
        "studio.handoff.changed"
    );
    state.conversation_id = cid.clone();
    let environment = json!({"kind":"new-worktree","branch":"feature","startPoint":"main"});
    state.execution_context = Some(json!({"additionalFolderPaths":[],"environment":environment}));
    let root = ctx.creator_root(&wid, "workspace.edit").unwrap();
    fs::create_dir_all(root.join("conversation-execution")).unwrap();
    let path = root
        .join("conversation-execution")
        .join(format!("{cid}.json"));
    fs::write(&path,serde_json::to_vec(&json!({"workspaceId":wid,"conversationId":cid,"path":"generated-worktree","requested":serde_json::to_string(&environment).unwrap()})).unwrap()).unwrap();
    let result = projection::handoff(&ctx, &wid, &cid, &owner(state.clone())).unwrap();
    assert_eq!(result.entries.len(), 1);
    assert_eq!(
        result.execution_context.unwrap()["environment"],
        json!({"kind":"existing-worktree","path":"generated-worktree"})
    );
    fs::write(path, b"{}").unwrap();
    assert_eq!(
        projection::handoff(&ctx, &wid, &cid, &owner(state))
            .unwrap_err()
            .message,
        "studio.handoff.changed"
    );
}

#[test]
fn handoff_route_answers_the_readers_own_refusal_code() {
    for (message, expected) in [
        ("studio.handoff.changed", "studio.handoff.changed"),
        (
            "studio.handoff.stopUnconfirmed",
            "studio.handoff.stopUnconfirmed",
        ),
        (
            "studio.handoff.historyFailed",
            "studio.handoff.historyFailed",
        ),
        ("Conversation not found.", "studio.handoff.historyFailed"),
        (
            "workspace_execution_context_invalid",
            "studio.handoff.historyFailed",
        ),
    ] {
        assert_eq!(
            projection::handoff_route_code(&codevalanche_conversations::Error::new(
                409, "", message
            )),
            expected
        );
    }
}
