use codevalanche_conversations::{
    archive::{self, Admission},
    http::{Request, Response},
    projection::{ActivitySource, AgentLoopSource, AssistantSource, HandoffRun, HandoffScope,
        ProjectionOwner, SourceSnapshot},
    services::{ConversationMutation, NativeServices},
    *,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
};
#[path = "fn4-resume.rs"]
mod resume;
struct Services {
    denied: bool,
    calls: Mutex<Vec<String>>,
    reserve: AtomicUsize,
    evidence: AtomicUsize,
    mutation_unavailable: bool,
    projection_unavailable: bool,
    paging_enabled: bool,
    paging_unavailable: bool,
    upload_denied: bool,
    active_conversations: Vec<String>,
    assistant_turns: Vec<Value>,
    native_projection: Option<projection_sources::NativeConversationSources>,
}
impl Services {
    fn new() -> Self {
        Self {
            denied: false,
            calls: Mutex::new(Vec::new()),
            reserve: AtomicUsize::new(0),
            evidence: AtomicUsize::new(0),
            mutation_unavailable: false,
            projection_unavailable: false,
            paging_enabled: true,
            paging_unavailable: false,
            upload_denied: false,
            active_conversations: Vec::new(),
            assistant_turns: Vec::new(),
            native_projection: None,
        }
    }
}
struct Guard;
impl Admission for Guard {
    fn check_current(&self) -> Result<()> {
        Ok(())
    }
}
impl archive::ArchiveEvidence for Services {
    fn reserve(&self, _: &Context, _: &str, _: &str) -> Result<Box<dyn Admission>> {
        unreachable!("a transcript read must not reserve admission")
    }
    fn active_conversation_ids(&self, _: &Context, _: &Value) -> Result<Vec<String>> {
        Ok(self.active_conversations.clone())
    }
    fn queued_conversation_ids(&self, _: &Context, _: &Value, _: &[String]) -> Result<Vec<String>> {
        unreachable!("a transcript read must not query the prompt queue")
    }
    fn remove_purged_queue(&self, _: &Context, _: &Value, _: &str) -> Result<()> {
        unreachable!("a transcript read must not mutate the prompt queue")
    }
}
impl ConversationMutation for Services {
    fn reserve(
        &self,
        _: &Context,
        _: &str,
        _: &str,
        actor: &str,
        refuse: bool,
    ) -> Result<Box<dyn Admission>> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("reserve:{actor}:{refuse}"));
        self.reserve.fetch_add(1, Ordering::SeqCst);
        if self.mutation_unavailable {
            return Err(Error::new(
                503,
                "fn3_owner_required",
                "FN3 admission owner required",
            ));
        }
        Ok(Box::new(Guard))
    }
    fn retire_retained_and_cancel_wakes(&self, _: &Context, _: &str, _: &str) -> Result<()> {
        self.calls.lock().unwrap().push("retire".into());
        Ok(())
    }
    fn conversation_erased(&self, _: &Context, _: &str, _: &str) {
        self.calls.lock().unwrap().push("erased".into());
    }
}
impl messages::RuntimeMessageEvidence for Services {
    fn run_status(&self, _: &str, _: &str) -> Result<Option<String>> {
        self.evidence.fetch_add(1, Ordering::SeqCst);
        Ok(Some("completed_with_warnings".into()))
    }
    fn terminal_settlement(
        &self,
        _: &str,
        _: &str,
        _: &str,
    ) -> Result<Option<messages::NativeSettlement>> {
        panic!("public messages cannot request terminal authority")
    }
}
impl ProjectionOwner for Services {
    fn supports_slice_witness(&self) -> bool { self.native_projection.is_some() }
    fn sources(&self, ctx: &Context, wid: &str, cid: &str) -> Result<SourceSnapshot> {
        self.calls.lock().unwrap().push("sources".into());
        if self.projection_unavailable {
            return Err(Error::new(
                503,
                "fn3_owner_required",
                "FN3 projection owner required",
            ));
        }
        if let Some(native) = &self.native_projection {
            return native.sources(ctx, wid, cid);
        }
        Ok(SourceSnapshot {
            activity: ActivitySource { entries: vec![] },
            agent_loops: AgentLoopSource { runs: vec![] },
            assistant_history: AssistantSource { turns: self.assistant_turns.clone() },
            readiness: None,
            canonical_evidence: json!({}),
            raw_canonical_evidence: None,
            raw_legacy: None,
        })
    }
    fn handoff_run(&self, _: &HandoffScope<'_>) -> Result<HandoffRun> {
        Err(Error::new(503, "fn3_owner_required", "FN3 owner required"))
    }
}
impl NativeServices for Services {
    fn workspace_authorization(&self) -> Arc<dyn codevalanche_projects::WorkspaceAuthorization> {
        Arc::new(codevalanche_projects::OwnerUnboundAuthorization)
    }
    fn authorize(&self, _: &Context, action: &str) -> Result<()> {
        self.calls.lock().unwrap().push(action.into());
        if self.denied {
            Err(Error::new(403, "forbidden", "Forbidden"))
        } else {
            Ok(())
        }
    }
    fn upload_admission(&self, _: &Context) -> Result<Option<Response>> {
        self.calls.lock().unwrap().push("upload_admission".into());
        if self.upload_denied {
            let mut response = Response::json(
                429,
                &json!({"ok":false,"error":"rate_limit_exceeded","errorInfo":{"code":"rate_limit_exceeded","area":"limits","messageKey":"errors.limits.exceeded","retryable":true},"rateLimit":{"class":"upload-heavy","limit":20,"retryAfterSeconds":5}}),
            )?;
            response.headers.insert("Retry-After".into(), "5".into());
            response
                .headers
                .insert("X-RateLimit-Limit".into(), "20".into());
            response
                .headers
                .insert("X-RateLimit-Remaining".into(), "0".into());
            response
                .headers
                .insert("X-RateLimit-Reset".into(), "1000".into());
            Ok(Some(response))
        } else {
            Ok(None)
        }
    }
    fn conversation_history_paging_enabled(&self, _: &Context) -> Result<bool> {
        self.calls.lock().unwrap().push("paging".into());
        if self.paging_unavailable {
            return Err(Error::new(
                503,
                "fn7_owner_required",
                "FN7 verified paging flag owner required",
            ));
        }
        Ok(self.paging_enabled)
    }
    fn projection(&self) -> &dyn ProjectionOwner {
        self
    }
    fn message_evidence(&self) -> &dyn messages::RuntimeMessageEvidence {
        self
    }
    fn goal_evidence(&self) -> Option<&dyn goals::GoalEvidence> {
        None
    }
    fn conversation_mutation(&self) -> &dyn ConversationMutation {
        self
    }
    fn import_service(&self, _: &Context) -> Result<Arc<imports::ImportService>> {
        panic!("not a workspace route")
    }
    fn archive_services(&self) -> archive::http::ArchiveServices<'_> {
        archive::http::ArchiveServices {
            evidence: self,
            policy: &archive::UnavailableArchiveOwners,
            automation: &codevalanche_projects::registry::NoScheduledProjectAuthorities,
            lifecycle: &codevalanche_projects::registry::NoProjectAgentState,
        }
    }
    fn voice(&self, _: &Context, _: &Request<'_>, _: &AtomicBool) -> Result<Response> {
        panic!("not a workspace route")
    }
}
fn fixture() -> (tempfile::TempDir, Context) {
    std::env::set_var("CODEVALANCHE_WORKSPACE_GIT_INIT", "0");
    let root =
        tempfile::tempdir_in(std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required"))
            .unwrap();
    let ctx = Context::new(ProjectsContext {
        storage_root: root.path().join("projects"),
        profile_dir: root.path().join("profile"),
        home_dir: root.path().join("home"),
        tenant_id: "tenant".into(),
        owner_id: "owner".into(),
        now: "2026-10-29T12:00:00.000Z".into(),
        authorization: None,
    });
    (root, ctx)
}
fn direct(
    ctx: &Context,
    services: &Services,
    path: &str,
    method: &str,
    body: &str,
    query: &BTreeMap<String, String>,
) -> Response {
    conversation_http::handle(
        ctx,
        &Request {
            method,
            path,
            query,
            headers: &BTreeMap::new(),
            body: body.as_bytes(),
        },
        services,
    )
    .unwrap_or_else(Response::from_error)
}
fn decoded(response: &Response) -> imports::raw::Json {
    serde_json::from_slice(&response.body).unwrap()
}
fn project(ctx: &Context) -> String {
    codevalanche_projects::registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"HTTP fixture"}),
    )
    .unwrap()["workspace"]["id"]
        .as_str()
        .unwrap()
        .into()
}
fn call(
    ctx: &Context,
    services: &Services,
    kind: &str,
    method: &str,
    body: &str,
    query: &BTreeMap<String, String>,
) -> Response {
    let suffix = match kind {
        "summary" => "conversations/c",
        "messages" => "conversations/c/messages",
        "activity" => "conversations/c/activity-context",
        "fork" => "conversations/c/fork",
        "goals" => "conversations/c/goals",
        "search" => "conversations/search",
        "generated" => "chat-attachments/generated",
        "produced" => "chat-attachments/produced",
        kind => kind,
    };
    let path = format!("/api/codevalanche/workspaces/w/{suffix}");
    conversation_http::handle(
        ctx,
        &Request {
            method,
            path: &path,
            query,
            headers: &BTreeMap::new(),
            body: body.as_bytes(),
        },
        services,
    )
    .unwrap_or_else(Response::from_error)
}
#[test]
fn actual_actions_are_authorized_before_parse_and_lookup() {
    let (_root, ctx) = fixture();
    let mut services = Services::new();
    services.denied = true;
    for (kind, method, action) in [
        ("conversations", "POST", "agent.run"),
        ("messages", "POST", "workspace.edit"),
        ("activity", "PATCH", "workspace.edit"),
        ("goals", "POST", "agent.run"),
        ("conversation", "GET", "workspace.read"),
        ("generated", "GET", "workspace.read"),
    ] {
        let response = call(&ctx, &services, kind, method, "{", &BTreeMap::new());
        assert_eq!(response.status, 403);
        assert_eq!(services.calls.lock().unwrap().last().unwrap(), action);
        assert!(!ctx.projects.storage_root.exists());
    }
}

#[test]
fn visible_read_conversation_list_revision_matches_only_the_complete_preimage() {
    const HEADER: &str = "x-codevalanche-conversation-list-revision";
    const STAMP: &str = "x-codevalanche-conversation-list-storage-stamp";
    let (_root, ctx) = fixture();
    let services = Services::new();
    let wid = project(&ctx);
    let list = format!("/api/codevalanche/workspaces/{wid}/conversations");
    let active = conversations::create(&ctx, &wid, &json!({"title":"Visible"})).unwrap();
    let other = conversations::create(&ctx, &wid, &json!({"title":"Other"})).unwrap();
    let cid = active["id"].as_str().unwrap();
    let other_id = other["id"].as_str().unwrap();
    let read = || direct(&ctx, &services, &list, "GET", "", &BTreeMap::from([("archived".into(), "include".into())]));
    let patch = |revision: &str, body: &str| conversation_http::handle(
        &ctx,
        &Request {
            method: "PATCH",
            path: &format!("{list}/{cid}"),
            query: &BTreeMap::new(),
            headers: &BTreeMap::from([(HEADER.into(), revision.into())]),
            body: body.as_bytes(),
        },
        &services,
    ).unwrap();

    let initial = read();
    let token = initial.headers.get(HEADER).expect("complete list has a revision");
    assert_eq!(token.len(), 64);
    let matched = r#"{"read":true,"readActivity":{"id":null,"order":null}}"#;
    let committed = patch(token, matched);
    assert_eq!(committed.status, 200);
    let row: Value = serde_json::from_slice(&committed.body).unwrap();
    assert!(row["conversation"]["readAt"].is_string());
    let fresh = read();
    let new_token = committed.headers.get(HEADER).expect("read exposes its successor revision");
    let stamp = committed.headers.get(STAMP).expect("read exposes its storage witness");
    let check_stamp = || codevalanche_projects::registry::handle(
        &ctx.projects, "GET", Some(&wid), &BTreeMap::from([("conversationListStorageStamp".into(), stamp.clone())]), &Value::Null,
    ).unwrap()["conversationListStorageStamp"].clone();
    let registry_selection = |id: &str| codevalanche_projects::registry::handle(
        &ctx.projects, "GET", None,
        &BTreeMap::from([("studioWorkspaceId".into(), id.into()), ("conversationListStorageStamp".into(), stamp.clone())]),
        &Value::Null,
    ).unwrap();
    assert_eq!(Some(new_token), fresh.headers.get(HEADER));
    assert_ne!(token, new_token);
    assert_eq!(check_stamp(), json!(stamp));
    let selected = registry_selection(&wid);
    assert_eq!(selected["studioSelection"]["workspace"]["id"], wid);
    assert!(selected["studioSelection"].get("studioModelPreference").is_some());
    assert!(selected["studioSelection"].get("tree").is_none());
    assert_eq!(selected["studioSelection"]["conversationListStorageStamp"], *stamp);
    assert!(registry_selection("absent").get("studioSelection").is_none());
    let before_json: Value = serde_json::from_slice(&initial.body).unwrap();
    let fresh_json: Value = serde_json::from_slice(&fresh.body).unwrap();
    let mut merged = before_json["conversations"].as_array().unwrap().clone();
    *merged.iter_mut().find(|row| row["id"] == cid).unwrap() = row["conversation"].clone();
    assert_eq!(json!(merged), fresh_json["conversations"]);

    let renamed = conversations::update(&ctx, &wid, other_id, &json!({"title":"Renamed"})).unwrap();
    assert_eq!(renamed["updatedAt"], other["updatedAt"], "the fixture holds its clock");
    assert_eq!(check_stamp(), Value::Null, "a write after the read ACK breaks the file identity proof");
    assert_eq!(registry_selection(&wid)["studioSelection"]["conversationListStorageStamp"], Value::Null);
    let stale_token = patch(new_token, matched);
    assert!(!stale_token.headers.contains_key(HEADER));
    assert_eq!(stale_token.body, committed.body, "the PATCH does not send the list");
    println!(
        "list_body_bytes={} patch_body_bytes={} extra_header_value_bytes={}",
        fresh.body.len(), committed.body.len(), token.len() + new_token.len() + stamp.len(),
    );
    let renamed_list = read();
    let renamed_token = renamed_list.headers.get(HEADER).unwrap();
    let wrong_activity = r#"{"read":true,"readActivity":{"id":"superseded","order":null}}"#;
    assert!(!patch(renamed_token, wrong_activity).headers.contains_key(HEADER));
    let mixed_edit = r#"{"read":true,"readActivity":{"id":null,"order":null},"title":"Different"}"#;
    assert!(!patch(renamed_token, mixed_edit).headers.contains_key(HEADER));

    let before_delete = read();
    let before_delete_token = before_delete.headers.get(HEADER).unwrap();
    let metadata = ctx.metadata_root(&wid, "workspace.read").unwrap().join(".creator");
    std::fs::write(metadata.join("archive-deletions.json"), json!([{"conversationId":other_id}]).to_string()).unwrap();
    assert!(!patch(before_delete_token, matched).headers.contains_key(HEADER));
}

#[test]
fn project_read_matches_the_activity_seen_before_each_new_reply() {
    // Timeline: the first assistant message is observed, another answer
    // arrives either before or after PATCH, then a fresh context reads disk.
    for (timing, same_run) in [("before", false), ("before", true), ("after", false), ("none", false)] {
        let (_root, mut ctx) = fixture();
        let services = Services::new();
        let wid = project(&ctx);
        let list = format!("/api/codevalanche/workspaces/{wid}/conversations");
        let chat = conversations::create(&ctx, &wid, &json!({"title":"Unread"})).unwrap();
        let cid = chat["id"].as_str().unwrap();
        let mutation = format!("{list}/{cid}");
        let read = |ctx: &Context| {
            let query = BTreeMap::from([("archived".into(), "include".into())]);
            let response = direct(ctx, &services, &list, "GET", "", &query);
            assert_eq!(response.status, 200);
            let payload: Value = serde_json::from_slice(&response.body).unwrap();
            payload["conversations"].as_array().unwrap().iter().find(|row| row["id"] == cid).unwrap().clone()
        };
        let add = |ctx: &Context, name: &str, role: &str| {
            let mut message = json!({"id":name,"role":role,"title":"Fixture","body":name,"createdAt":ctx.projects.now});
            if same_run {
                message["runId"] = json!("same-run");
            }
            let response = direct(ctx, &services, &format!("{mutation}/messages"), "POST",
                &json!({"messages":[message]}).to_string(), &BTreeMap::new());
            assert_eq!(response.status, 201);
        };
        add(&ctx, "first", if same_run { "user" } else { "assistant" });
        let seen = read(&ctx);
        assert!(seen["readAt"].is_null() && seen["lastActivityId"].is_string());
        ctx.projects.now = "2026-10-29T12:00:01.000Z".into();
        if timing == "before" {
            add(&ctx, "answer", "assistant");
            let current = read(&ctx);
            assert_eq!(current["lastActivityId"] == seen["lastActivityId"], same_run);
            assert_ne!(current["lastActivityOrder"], seen["lastActivityOrder"]);
        }
        ctx.projects.now = "2026-10-29T12:00:02.000Z".into();
        let body = json!({"read":true,"readActivity":{"id":seen["lastActivityId"],"order":seen["lastActivityOrder"]}});
        let answer = direct(&ctx, &services, &mutation, "PATCH", &body.to_string(), &BTreeMap::new());
        assert_eq!(answer.status, 200);
        ctx.projects.now = "2026-10-29T12:00:03.000Z".into();
        if timing == "after" {
            add(&ctx, "answer", "assistant");
        }
        let reopened = Context::new(ctx.projects.clone());
        let latest = read(&reopened);
        let stored = conversations::get(&reopened, &wid, cid).unwrap().unwrap();
        assert_eq!(latest["readAt"], stored["readAt"]);
        assert_eq!(latest["readAt"].is_null(), timing != "none");
        let unread = codevalanche_projects::notifications::project_unread(
            &json!({"id":wid,"name":"Fixture"}), &[stored],
        ).unwrap();
        assert_eq!(unread.as_array().unwrap().len(), usize::from(timing != "none"));
    }
}

#[test]
fn visible_read_slice_reuses_after_read_mark_until_any_transcript_source_moves() {
    const REVISION: &str = "x-codevalanche-transcript-source-revision";
    const PROBES: &str = "x-codevalanche-transcript-source-probes";
    const LIST: &str = "x-codevalanche-conversation-list-revision";
    let (_root, ctx) = fixture();
    let mut services = Services::new();
    services.native_projection = Some(projection_sources::NativeConversationSources::new(None, None));
    let wid = project(&ctx);
    let chat = conversations::create(&ctx, &wid, &json!({"title":"Visible reply"})).unwrap();
    let cid = chat["id"].as_str().unwrap();
    let base = format!("/api/codevalanche/workspaces/{wid}");
    let mutation = format!("{base}/conversations/{cid}");
    let message = |name: &str| direct(
        &ctx, &services, &format!("{mutation}/messages"), "POST",
        &json!({"messages":[{"id":name,"role":"assistant","title":"Assistant","body":name,"createdAt":ctx.projects.now}]}).to_string(),
        &BTreeMap::new(),
    );
    assert!(message("Initial reply").status < 300);
    let slice = |ctx: &Context, revision: Option<&str>| conversation_http::handle(
        ctx,
        &Request {
            method: "GET", path: &format!("{base}/conversation"),
            query: &BTreeMap::from([("slice".into(),"1".into()),("limit".into(),"80".into()),("conversationId".into(),cid.into())]),
            headers: &revision.into_iter().map(|v| (REVISION.into(), v.to_owned())).collect(),
            body: b"",
        },
        &services,
    ).unwrap_or_else(Response::from_error);
    let first = slice(&ctx, Some("capture"));
    assert_eq!(first.status, 200);
    let revision = first.headers.get(REVISION).expect("native slice must bind all source files");
    let mark = || {
        let list = direct(&ctx, &services, &format!("{base}/conversations"), "GET", "",
            &BTreeMap::from([("archived".into(),"include".into())]));
        let list_body: Value = serde_json::from_slice(&list.body).unwrap();
        let row = list_body["conversations"].as_array().unwrap().iter().find(|row| row["id"] == cid).unwrap();
        conversation_http::handle(
        &ctx,
        &Request { method: "PATCH", path: &mutation, query: &BTreeMap::new(),
            headers: &BTreeMap::from([(LIST.into(),list.headers[LIST].clone())]),
            body: json!({"read":true,"readActivity":{"id":row["lastActivityId"],"order":row["lastActivityOrder"]}}).to_string().as_bytes(),
        },
        &services,
        ).unwrap()
    };
    assert!(mark().headers.contains_key(LIST));

    let source_calls = || services.calls.lock().unwrap().iter().filter(|call| *call == "sources").count();
    let before = source_calls();
    let warm = slice(&ctx, Some(revision));
    assert_eq!(warm.status, 200);
    assert_eq!(serde_json::from_slice::<Value>(&warm.body).unwrap(), json!({"ok":true,"unchanged":true}));
    assert_eq!(source_calls(), before);
    let short_probes: usize = warm.headers[PROBES].parse().unwrap();
    assert!(short_probes < 96);
    println!("entries=1 source_probes={short_probes} cold_slice_bytes={} unchanged_slice_bytes={} slice_materializations=1->0",
        first.body.len(), warm.body.len());

    let mut other_user = ctx.clone();
    other_user.projects.owner_id = "another-user".into();
    assert_ne!(serde_json::from_slice::<Value>(&slice(&other_user,Some(revision)).body).unwrap()["unchanged"], true);
    assert!(message("Concurrent reply").status < 300);
    let changed = slice(&ctx, Some(revision));
    assert!(String::from_utf8_lossy(&changed.body).contains("Concurrent reply"));
    assert_eq!(source_calls(), before + 1);

    let root = ctx.metadata_root(&wid, "workspace.read").unwrap();
    let creator = root.join(".creator");
    let mut fresh_token = changed.headers[REVISION].clone();
    for (relative, body) in [
        ("activity.json", json!({"workspaceId":wid,"entries":[]})),
        ("agent-loops.json", json!({"workspaceId":wid,"runs":[]})),
        ("assistant-history.json", json!({"workspaceId":wid,"turns":[]})),
        ("snapshots/index.json", json!({"workspaceId":wid,"snapshots":[]})),
    ] {
        let path = creator.join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        codevalanche_projects::fs::write_json(&path, &body).unwrap();
        let prior = source_calls();
        let refreshed = slice(&ctx, Some(&fresh_token));
        assert_eq!(refreshed.status, 200);
        assert_eq!(source_calls(), prior + 1, "{relative} must force a new slice");
        fresh_token = refreshed.headers[REVISION].clone();
    }

    // A restore or external repair of a journal page does not need to change
    // HEAD. The actual pages read for the slice are part of its witness.
    let marker: Value = codevalanche_projects::fs::read_json(&creator.join("conversation-messages.json")).unwrap();
    let store = marker["storeId"].as_str().unwrap();
    let generation = creator.join("conversation-messages-v2").join(store);
    let conversation_store = std::fs::read_dir(generation).unwrap().next().unwrap().unwrap().path();
    let journal_page = std::fs::read_dir(conversation_store.join("pages")).unwrap().next().unwrap().unwrap().path();
    let mut page: Value = codevalanche_projects::fs::read_json(&journal_page).unwrap();
    page["operations"][0]["message"]["body"] = json!("Restored page");
    codevalanche_projects::fs::write_json(&journal_page, &page).unwrap();
    let changed_page = slice(&ctx, Some(&fresh_token));
    assert_eq!(changed_page.status, 200);
    assert!(String::from_utf8_lossy(&changed_page.body).contains("Restored page"));
    fresh_token = changed_page.headers[REVISION].clone();

    // Exercise the checkpoint-backed shape with an actual populated store,
    // then apply another real read mark before measuring the warm request.
    let bulk: Vec<Value> = (0..1200).map(|index| json!({
        "id":format!("bulk-{index}"),"conversationId":cid,"role":"assistant",
        "title":"Assistant","body":format!("Long history entry {index}"),"createdAt":ctx.projects.now,
    })).collect();
    messages::append_raw(&ctx, &wid, cid, &json!(bulk).to_string(), messages::AppendAuthority::Client).unwrap();
    let cold_long = slice(&ctx, Some(&fresh_token));
    assert_eq!(cold_long.status, 200);
    let history: Value = serde_json::from_slice(&cold_long.body).unwrap();
    assert_eq!(history["slice"]["conversationReport"]["entryTotal"], 1202);
    assert!(mark().headers.contains_key(LIST));
    fresh_token = cold_long.headers[REVISION].clone();
    let before_long = source_calls();
    let warm_long = slice(&ctx, Some(&fresh_token));
    assert_eq!(serde_json::from_slice::<Value>(&warm_long.body).unwrap(), json!({"ok":true,"unchanged":true}));
    assert_eq!(source_calls(), before_long);
    let long_probes: usize = warm_long.headers[PROBES].parse().unwrap();
    assert!(long_probes > short_probes && long_probes < 96);
    println!("entries=1202 source_probes={long_probes} cold_slice_bytes={} unchanged_slice_bytes={} slice_materializations=1->0",
        cold_long.body.len(), warm_long.body.len());

    let identity = canonical_turns::Identity {
        tenant_id: ctx.projects.tenant_id.as_str().into(),
        workspace_id: wid.as_str().into(),
        conversation_id: cid.into(),
    };
    let canonical = canonical_turns::paths(&ctx.projects.profile_dir.join("context-os"), &identity, canonical_turns::Domains::Canonical).unwrap();
    std::fs::create_dir_all(&canonical.ledger_dir).unwrap();
    std::fs::write(canonical.ledger_file, b"{corrupt}\n").unwrap();
    let bad_ledger = slice(&ctx, Some(&fresh_token));
    assert_ne!(serde_json::from_slice::<Value>(&bad_ledger.body).unwrap()["unchanged"], true);
}

#[test]
fn goal_draft_retries_share_the_creation_key_but_not_just_the_title() {
    let (_root, ctx) = fixture();
    let services = Services::new();
    let wid = project(&ctx);
    let path = format!("/api/codevalanche/workspaces/{wid}/conversations");
    let title = "Same title";
    let create = |key: &str| {
        let body = json!({"title":title,"idempotencyKey":key});
        let response = direct(&ctx, &services, &path, "POST", &body.to_string(), &BTreeMap::new());
        assert_eq!(response.status, 201);
        serde_json::from_slice::<Value>(&response.body).unwrap()["conversation"]["id"]
            .as_str().unwrap().to_owned()
    };
    let id = create("first-visit");
    assert_eq!(create("first-visit"), id);
    let post = direct(
        &ctx, &services, &format!("{path}/{id}/goals"), "POST",
        r#"{"action":"set_goal","objective":"Same title"}"#, &BTreeMap::new(),
    );
    assert_eq!(post.status, 201);
    assert_eq!(create("first-visit"), id);
    let other = create("second-visit");
    assert_ne!(other, id);
    let next = Context::new(ctx.projects.clone());
    let rows = conversations::list(&next, &wid, "all").unwrap();
    assert_eq!(rows.iter().filter(|row| row["title"] == title).count(), 2);
    assert_eq!(goals::list(&next, &wid, &id, true).unwrap()["activeGoal"]["objective"], title);
    assert!(goals::list(&next, &wid, &other, true).unwrap()["activeGoal"].is_null());
}

#[test]
fn full_goal_ledger_reports_a_specific_conflict_through_the_native_route() {
    let (_root, ctx) = fixture();
    let services = Services::new();
    let wid = project(&ctx);
    let add = |cid: &str| direct(
        &ctx, &services, &format!("/api/codevalanche/workspaces/{wid}/conversations/{cid}/goals"),
        "POST", r#"{"action":"set_goal","objective":"New"}"#, &BTreeMap::new(),
    );
    let response = add("first");
    assert_eq!(response.status, 201);
    let template = serde_json::from_slice::<Value>(&response.body).unwrap()["goal"].clone();
    let rows: Vec<_> = (0..500).map(|i| {
        let mut row = template.clone();
        row["id"] = json!(format!("goal_{i}"));
        row["conversationId"] = json!(format!("thread-{i}"));
        row
    }).collect();
    let file = ctx.creator_root(&wid, "workspace.read").unwrap().join("conversation-goals.json");
    let before = serde_json::to_vec(&json!({"workspaceId":wid,"goals":rows})).unwrap();
    std::fs::write(&file, &before).unwrap();
    let result = add("another");
    assert_eq!(result.status, 409);
    assert_eq!(serde_json::from_slice::<Value>(&result.body).unwrap()["error"], "goal_capacity_reached");
    assert_eq!(std::fs::read(file).unwrap(), before);
}

#[test]
fn an_unreadable_goal_ledger_is_named_by_its_code_and_left_as_it_is() {
    let (_root, ctx) = fixture();
    let services = Services::new();
    let wid = project(&ctx);
    let path = format!("/api/codevalanche/workspaces/{wid}/conversations/first/goals");
    let set = r#"{"action":"set_goal","objective":"New"}"#;
    assert_eq!(direct(&ctx, &services, &path, "POST", set, &BTreeMap::new()).status, 201);
    let file = ctx.creator_root(&wid, "workspace.read").unwrap().join("conversation-goals.json");
    let mut saved: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    saved["goals"][0]["status"] = json!("unknown");
    let before = serde_json::to_vec(&saved).unwrap();
    std::fs::write(&file, &before).unwrap();
    for (method, body) in [("GET", ""), ("POST", set)] {
        let result = direct(&ctx, &services, &path, method, body, &BTreeMap::new());
        assert_eq!(result.status, 500, "{method}");
        assert_eq!(serde_json::from_slice::<Value>(&result.body).unwrap()["error"], "goal_ledger_invalid");
    }
    assert_eq!(std::fs::read(file).unwrap(), before);
}

#[test]
fn native_crud_messages_context_goals_projection_and_reservations_keep_real_bytes_and_authority() {
    let (_root, ctx) = fixture();
    let services = Services::new();
    let wid = project(&ctx);
    let base = format!("/api/codevalanche/workspaces/{wid}");
    let empty = BTreeMap::new();
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations"),
        "POST",
        r#"{"title":"Title \ud800","reasoningEffort":17,"permissionMode":false,"unknown":"stripped"}"#,
        &empty,
    );
    assert_eq!(
        response.status,
        201,
        "{}",
        String::from_utf8_lossy(&response.body)
    );
    let row = decoded(&response);
    let cid = row.get("conversation").get("id").text().unwrap();
    assert!(row
        .get("conversation")
        .get("title")
        .string()
        .unwrap()
        .units()
        .contains(&0xd800));
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations/{cid}/messages"),
        "POST",
        r#"{"messages":[{"id":"client","conversationId":"forged","role":"assistant","title":"Reply","body":"body \udfff","createdAt":"2026-10-29T12:00:00.000Z","runId":"run-1","runStatus":"completed","runtimeProvenance":{"kind":"forged","label":"\ud800"},"hasRuntimeGeneratedNormalSuccessReceipt":true,"originConversationId":"other"}]}"#,
        &empty,
    );
    assert_eq!(
        response.status,
        201,
        "{}",
        String::from_utf8_lossy(&response.body)
    );
    let saved = messages::list(&ctx, &wid, &cid).unwrap();
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].conversation_id, cid);
    assert!(saved[0].body.units().contains(&0xdfff));
    assert_eq!(saved[0].origin_conversation_id, None);
    assert_eq!(
        saved[0].run_status.as_deref(),
        Some("completed_with_warnings")
    );
    assert!(!messages::canonical(&saved[0]));
    assert!(!saved[0].extra.contains_key("runtimeProvenance"));
    assert!(!saved[0]
        .extra
        .contains_key("hasRuntimeGeneratedNormalSuccessReceipt"));
    assert_eq!(services.evidence.load(Ordering::SeqCst), 1);
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations/{cid}"),
        "PATCH",
        r#"{"title":"Renamed \udfff","read":true}"#,
        &empty,
    );
    assert_eq!(response.status, 200);
    let row = decoded(&response);
    assert!(row
        .get("conversation")
        .get("title")
        .string()
        .unwrap()
        .units()
        .contains(&0xdfff));
    let query = BTreeMap::from([("limit".into(), "1".into())]);
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations"),
        "GET",
        "",
        &query,
    );
    assert_eq!(response.status, 200);
    assert!(decoded(&response).get("conversations").array()[0]
        .get("title")
        .string()
        .unwrap()
        .units()
        .contains(&0xdfff));
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations/{cid}/activity-context"),
        "PATCH",
        r#"{"expectedRevision":0,"mutation":{"kind":"set_notes","text":"notes \ud800"}}"#,
        &empty,
    );
    assert_eq!(
        response.status,
        200,
        "{}",
        String::from_utf8_lossy(&response.body)
    );
    assert!(decoded(&response)
        .get("context")
        .get("notes")
        .string()
        .unwrap()
        .units()
        .contains(&0xd800));
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations/{cid}/activity-context"),
        "PATCH",
        r#"{"expectedRevision":0,"mutation":{"kind":"set_notes","text":"stale"}}"#,
        &empty,
    );
    assert_eq!(response.status, 409);
    assert_eq!(
        serde_json::from_slice::<Value>(&response.body).unwrap(),
        json!({"ok":false,"error":"Activity context changed in another request.","currentRevision":1})
    );
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations/{cid}/goals"),
        "POST",
        r#"{"action":"set_goal","objective":"Finish fixture"}"#,
        &empty,
    );
    assert_eq!(
        response.status,
        201,
        "{}",
        String::from_utf8_lossy(&response.body)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&response.body).unwrap()["activeGoal"]["objective"],
        "Finish fixture"
    );
    let goal_path = format!("{base}/conversations/{cid}/goals");
    let reviewed = serde_json::from_slice::<Value>(&response.body).unwrap()["activeGoal"].clone();
    let update = json!({"action":"set_goal","objective":"Already saved",
        "goalId":reviewed["id"],"expectedControlRevision":reviewed["controlRevision"]});
    let save_goal = |body: &Value| direct(&ctx, &services, &goal_path, "POST", &body.to_string(), &empty);
    let response = save_goal(&update);
    assert_eq!(response.status, 201);
    let updated = serde_json::from_slice::<Value>(&response.body).unwrap()["goal"].clone();
    assert_eq!(updated["objective"], "Already saved");
    assert_eq!(updated["controlRevision"], 2);
    for stale in [update, json!({"action":"set_goal","objective":"Legacy edit"})] {
        let response = save_goal(&stale);
        assert_eq!(response.status, 409);
        assert_eq!(serde_json::from_slice::<Value>(&response.body).unwrap()["error"], "goal_control_conflict");
    }

    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations/{cid}/fork"),
        "POST",
        r#"{"title":"Fork \ud800"}"#,
        &empty,
    );
    assert_eq!(
        response.status,
        201,
        "{}",
        String::from_utf8_lossy(&response.body)
    );
    let fork = decoded(&response)
        .get("conversation")
        .get("id")
        .text()
        .unwrap();
    assert_eq!(
        messages::list(&ctx, &wid, &fork).unwrap()[0]
            .origin_conversation_id
            .as_deref(),
        Some(cid.as_str())
    );
    // Side chat (owner, 2 Nov 2026): the native route keeps the flag Node keeps,
    // so the list hides it until its first question and nests it under its source.
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations/{cid}/fork"),
        "POST",
        r#"{"sideChat":true}"#,
        &empty,
    );
    assert_eq!(response.status, 201, "{}", String::from_utf8_lossy(&response.body));
    let side: Value = serde_json::from_slice::<Value>(&response.body).unwrap()["conversation"].clone();
    assert_eq!(side["sideChat"], true);
    assert_eq!(side["title"], "Side chat");
    assert_eq!(side["titleSource"], "default");
    assert_eq!(side["forkedFromConversationId"], cid.as_str());
    for (path, query) in [
        (
            format!("{base}/conversation"),
            BTreeMap::from([
                ("conversationId".into(), cid.clone()),
                ("slice".into(), "1".into()),
            ]),
        ),
        (
            format!("{base}/conversations/{cid}/report"),
            BTreeMap::new(),
        ),
    ] {
        let response = direct(&ctx, &services, &path, "GET", "", &query);
        assert_eq!(
            response.status,
            200,
            "{}",
            String::from_utf8_lossy(&response.body)
        );
        assert!(String::from_utf8_lossy(&response.body).contains("\\udfff"));
    }
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations/{cid}"),
        "PATCH",
        r#"{"archived":true,"archiveReason":"auto_inactive"}"#,
        &empty,
    );
    assert_eq!(response.status, 200);
    assert!(services
        .calls
        .lock()
        .unwrap()
        .contains(&"reserve:conversation-archived:true".into()));
    assert!(services.calls.lock().unwrap().contains(&"retire".into()));
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations/{fork}"),
        "DELETE",
        "{",
        &empty,
    );
    assert_eq!(response.status, 200, "{}", String::from_utf8_lossy(&response.body));
    assert!(services
        .calls
        .lock()
        .unwrap()
        .contains(&"reserve:conversation-deleted:false".into()));
    // Delete is permanent (13 Nov 2026): the id now reads as deleted for every reader.
    assert_eq!(conversations::get(&ctx, &wid, &fork).unwrap_err().status, 410);
    assert!(services.calls.lock().unwrap().contains(&"erased".into()), "its owners (queue, Missions) are told");
}
#[test]
fn native_attachment_routes_forward_opaque_pdf_generated_and_produced_bytes() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let (_root, ctx) = fixture();
    let services = Services::new();
    let wid = project(&ctx);
    let base = format!("/api/codevalanche/workspaces/{wid}");
    let pdf = b"%PDF-1.7\nfixture\n%%EOF";
    let response=direct(&ctx,&services,&format!("{base}/chat-attachments"),"POST",&json!({"batchId":"batch-http","fileName":"Report.pdf","mimeType":"application/pdf","contentBase64":STANDARD.encode(pdf)}).to_string(),&BTreeMap::new());
    assert_eq!(
        response.status,
        201,
        "{}",
        String::from_utf8_lossy(&response.body)
    );
    let id = serde_json::from_slice::<Value>(&response.body).unwrap()["attachment"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/chat-attachments"),
        "GET",
        "",
        &BTreeMap::from([("attachmentId".into(), id)]),
    );
    assert_eq!(response.status, 200);
    assert_eq!(response.body, pdf);
    assert_eq!(response.headers["Content-Type"], "application/pdf");
    let png = b"\x89PNG\r\n\x1a\nfixture";
    let image = attachments::store_generated(
        &ctx.projects.profile_dir.join("generated-images"),
        &STANDARD.encode(png),
    )
    .unwrap();
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/chat-attachments/generated"),
        "GET",
        "",
        &BTreeMap::from([("id".into(), image["id"].as_str().unwrap().into())]),
    );
    assert_eq!(response.status, 200);
    assert_eq!(response.body, png);
    assert_eq!(
        response.headers["Cache-Control"],
        "private, max-age=31536000, immutable"
    );
    let registry = ctx.projects.workspace_dir(&wid).unwrap();
    std::fs::write(registry.join("output.txt"), b"produced fixture").unwrap();
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/chat-attachments/produced"),
        "GET",
        "",
        &BTreeMap::from([("path".into(), "output.txt".into())]),
    );
    assert_eq!(response.status, 200);
    assert_eq!(response.body, b"produced fixture");
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/chat-attachments/produced"),
        "GET",
        "",
        &BTreeMap::from([("path".into(), ".creator/workspace.json".into())]),
    );
    assert_eq!(response.status, 403);
    assert_eq!(
        serde_json::from_slice::<Value>(&response.body).unwrap()["code"],
        "protected_workspace_path"
    );
}
#[test]
fn missing_mutation_owner_never_archives_or_deletes_and_caps_prevent_writes() {
    let (_root, ctx) = fixture();
    let mut services = Services::new();
    let wid = project(&ctx);
    let cid = conversations::create(&ctx, &wid, &json!({"title":"Retained"})).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let base = format!("/api/codevalanche/workspaces/{wid}");
    services.mutation_unavailable = true;
    let before = conversations::raw_get(&ctx, &wid, &cid).unwrap().unwrap();
    for (method, body) in [("PATCH", r#"{"archived":true}"#), ("DELETE", "")] {
        let response = direct(
            &ctx,
            &services,
            &format!("{base}/conversations/{cid}"),
            method,
            body,
            &BTreeMap::new(),
        );
        assert_eq!(response.status, 503);
        assert_eq!(
            conversations::raw_get(&ctx, &wid, &cid).unwrap().unwrap(),
            before
        );
    }
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations"),
        "POST",
        &" ".repeat(1024 * 1024 + 1),
        &BTreeMap::new(),
    );
    assert_eq!(response.status, 413);
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/chat-attachments"),
        "POST",
        &" ".repeat(14 * 1024 * 1024 + 1),
        &BTreeMap::new(),
    );
    assert_eq!(response.status, 413);
    assert!(!ctx
        .projects
        .workspace_dir(&wid)
        .unwrap()
        .join(".creator/chat-attachments")
        .exists());
}
#[test]
fn workspace_authority_precedes_fork_runtime_source_reads() {
    let (_root, ctx) = fixture();
    let wid = project(&ctx);
    let cid = conversations::create(&ctx, &wid, &json!({"title":"Private"})).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut other = ctx.clone();
    other.projects.owner_id = "other-user".into();
    let services = Services::new();
    let response = direct(
        &other,
        &services,
        &format!("/api/codevalanche/workspaces/{wid}/conversations/{cid}/fork"),
        "POST",
        "{}",
        &BTreeMap::new(),
    );
    assert_eq!(response.status, 403);
    assert!(
        !services.calls.lock().unwrap().contains(&"sources".into()),
        "runtime source owner was queried before workspace authorization"
    );
}
#[test]
fn remaining_read_routes_page_flags_search_and_handoff_use_real_sources() {
    let (_root, ctx) = fixture();
    let mut services = Services::new();
    let wid = project(&ctx);
    let cid = conversations::create(&ctx, &wid, &json!({"title":"Read routes"})).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let base = format!("/api/codevalanche/workspaces/{wid}");
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations/{cid}/messages"),
        "POST",
        r#"{"messages":[{"id":"read-message","role":"user","title":"Input","body":"needle phrase","createdAt":"2026-10-29T12:00:00.000Z"}]}"#,
        &BTreeMap::new(),
    );
    assert_eq!(response.status, 201);
    for suffix in [
        format!("conversations/{cid}/activity-context"),
        format!("conversations/{cid}/goals"),
        format!("conversations/{cid}/handoff"),
    ] {
        let response = direct(
            &ctx,
            &services,
            &format!("{base}/{suffix}"),
            "GET",
            "",
            &BTreeMap::new(),
        );
        assert_eq!(
            response.status,
            200,
            "{suffix} {}",
            String::from_utf8_lossy(&response.body)
        );
        if suffix.ends_with("handoff") {
            assert_eq!(response.headers["cache-control"], "no-store");
            assert!(decoded(&response)
                .get("source")
                .get("entries")
                .array()
                .iter()
                .any(|e| e.get("body").text().is_some_and(|s| s == "needle phrase")));
        }
    }
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations/search"),
        "GET",
        "",
        &BTreeMap::from([
            ("q".into(), "needle".into()),
            ("limit".into(), "1.0".into()),
        ]),
    );
    assert_eq!(
        response.status,
        200,
        "{}",
        String::from_utf8_lossy(&response.body)
    );
    let value: Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(value["totalMatches"], 1);
    assert_eq!(value["results"].as_array().unwrap().len(), 1);
    direct(
        &ctx,
        &services,
        &format!("{base}/conversations/{cid}/messages"),
        "POST",
        r#"{"messages":[{"id":"second-message","role":"user","title":"Input","body":"needle again","createdAt":"2026-10-29T12:00:01.000Z"}]}"#,
        &BTreeMap::new(),
    );
    for (group, count) in [("", 2), ("conversation", 1)] {
        let query = BTreeMap::from([("q".into(), "needle".into()), ("group".into(), group.into())]);
        let response = direct(&ctx, &services, &format!("{base}/conversations/search"), "GET", "", &query);
        let value: Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(value["totalMatches"], count, "{group}");
        assert_eq!(value["results"][0]["messageId"], "second-message", "{group}");
    }
    services.paging_enabled = false;
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations"),
        "GET",
        "",
        &BTreeMap::from([("limit".into(), "1".into())]),
    );
    assert_eq!(response.status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&response.body).unwrap()["paged"],
        false
    );
    services.paging_unavailable = true;
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations"),
        "GET",
        "",
        &BTreeMap::from([("limit".into(), "1".into())]),
    );
    assert_eq!(response.status, 503);
    services.projection_unavailable = true;
    let before = conversations::raw_list(&ctx, &wid, "include").unwrap();
    let response = direct(
        &ctx,
        &services,
        &format!("{base}/conversations/{cid}/fork"),
        "POST",
        "{}",
        &BTreeMap::new(),
    );
    assert_eq!(response.status, 503);
    assert_eq!(
        conversations::raw_list(&ctx, &wid, "include").unwrap(),
        before
    );
}
#[test]
fn upload_rate_owner_refusal_is_forwarded_before_json_and_files() {
    let (_root, ctx) = fixture();
    let mut services = Services::new();
    services.upload_denied = true;
    let response = call(
        &ctx,
        &services,
        "chat-attachments",
        "POST",
        "{",
        &BTreeMap::new(),
    );
    assert_eq!(response.status, 429);
    assert_eq!(response.headers["Retry-After"], "5");
    assert_eq!(response.headers["X-RateLimit-Limit"], "20");
    assert_eq!(response.headers["X-RateLimit-Remaining"], "0");
    assert_eq!(response.headers["X-RateLimit-Reset"], "1000");
    assert_eq!(
        serde_json::from_slice::<Value>(&response.body).unwrap()["errorInfo"]["messageKey"],
        "errors.limits.exceeded"
    );
    assert_eq!(
        *services.calls.lock().unwrap(),
        vec!["workspace.edit", "upload_admission"]
    );
    assert!(!ctx.projects.storage_root.exists());
}
/// H98 on the native routes: a conversation keeps the model picked for it. A
/// New task sends only `modelPreference`, an "Automatic" pick PATCHes only it,
/// and the preference 1.1.0 saved on each row must survive any native write
/// and carry over to a branch.
#[test]
fn conversation_model_preference_is_stored_kept_and_inherited() {
    let (_root, ctx) = fixture();
    let services = Services::new();
    let wid = project(&ctx);
    let base = format!("/api/codevalanche/workspaces/{wid}");
    let empty = BTreeMap::new();
    let send = |method: &str, path: &str, body: &str| -> (u16, Value) {
        let response = direct(
            &ctx,
            &services,
            &format!("{base}{path}"),
            method,
            body,
            &empty,
        );
        (
            response.status,
            serde_json::from_slice::<Value>(&response.body).unwrap(),
        )
    };
    let automatic = json!({"modelChoice":{"kind":"agent_default","connectionId":"codex","driverId":"codex","harnessId":"codex"},"reasoningEffort":null});
    let exact = json!({"modelChoice":{"connectionId":"anthropic","driverId":"anthropic","modelId":"claude-opus"},"reasoningEffort":"high"});

    // New task with an Automatic pick: born with it, no exact modelId.
    let (status, body) = send(
        "POST",
        "/conversations",
        &json!({"title":"Auto task","modelPreference":automatic}).to_string(),
    );
    assert_eq!(status, 201, "{body}");
    let auto_id = body["conversation"]["id"].as_str().unwrap().to_owned();
    assert_eq!(body["conversation"]["modelPreference"], automatic);
    assert_eq!(body["conversation"]["modelId"], Value::Null);

    // New task with an exact pick: the preference plus its legacy mirror.
    let (status, body) = send(
        "POST",
        "/conversations",
        &json!({"title":"Exact task","modelPreference":{"modelChoice":exact["modelChoice"],"reasoningEffort":" high "}}).to_string(),
    );
    assert_eq!(status, 201, "{body}");
    let exact_id = body["conversation"]["id"].as_str().unwrap().to_owned();
    assert_eq!(body["conversation"]["modelPreference"], exact);
    assert_eq!(body["conversation"]["modelId"], "anthropic:claude-opus");

    // Picking Automatic in a conversation on an exact model.
    let (status, body) = send(
        "PATCH",
        &format!("/conversations/{exact_id}"),
        &json!({"modelPreference":automatic}).to_string(),
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["conversation"]["modelPreference"], automatic);
    assert_eq!(body["conversation"]["modelId"], Value::Null);

    // A bare modelId pick retires the saved preference.
    let (status, body) = send(
        "PATCH",
        &format!("/conversations/{exact_id}"),
        r#"{"modelId":"codex:gpt-5"}"#,
    );
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["conversation"]["modelPreference"], Value::Null);
    assert_eq!(body["conversation"]["modelId"], "codex:gpt-5");

    // A chat archived with its project says so, until it comes back.
    let path = format!("/conversations/{exact_id}");
    let (status, body) = send("PATCH", &path, r#"{"archived":true,"archivedWithProject":true}"#);
    assert_eq!(status, 200, "{body}");
    assert!(body["conversation"]["archivedWithProject"].is_string(), "{body}");
    let (status, body) = send("PATCH", &path, r#"{"archived":true,"archivedWithProject":"yes"}"#);
    assert_eq!(status, 400, "{body}");
    let (status, body) = send("PATCH", &path, r#"{"archived":false}"#);
    assert_eq!(status, 200, "{body}");
    assert!(body["conversation"].get("archivedWithProject").is_none(), "{body}");

    // Refusals, as the TS routes answer them.
    let (status, body) = send(
        "PATCH",
        &format!("/conversations/{exact_id}"),
        &json!({"modelId":"codex:gpt-5","modelPreference":exact}).to_string(),
    );
    assert_eq!(
        (status, body["error"].clone()),
        (400, json!("conflicting_model_preferences"))
    );
    let (status, body) = send(
        "PATCH",
        &format!("/conversations/{exact_id}"),
        r#"{"modelPreference":{"modelChoice":{"kind":"agent_default","connectionId":"x","driverId":"openai","harnessId":"codex"},"reasoningEffort":null}}"#,
    );
    assert_eq!(
        (status, body["error"].clone()),
        (400, json!("native_default_route_unqualified"))
    );
    let (status, body) = send(
        "PATCH",
        &format!("/conversations/{exact_id}"),
        r#"{"modelPreference":{"modelChoice":{"driverId":"nobody"}}}"#,
    );
    assert_eq!(
        (status, body["error"].clone()),
        (400, json!("Invalid conversation update."))
    );

    // The list (what the companion and a restarted app read) carries it, and
    // a refused write changed nothing.
    let (status, body) = send("GET", "/conversations", "");
    assert_eq!(status, 200, "{body}");
    let listed = |id: &str| {
        body["conversations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == id)
            .unwrap()
            .clone()
    };
    assert_eq!(listed(&auto_id)["modelPreference"], automatic);
    assert_eq!(listed(&exact_id)["modelId"], "codex:gpt-5");
    assert_eq!(listed(&exact_id)["modelPreference"], Value::Null);

    // A branch of a conversation with no run keeps the source's saved choice.
    let (status, body) = send("POST", &format!("/conversations/{auto_id}/fork"), "{}");
    assert_eq!(status, 201, "{body}");
    assert_eq!(body["conversation"]["modelPreference"], automatic);
    assert_eq!(body["conversation"]["modelId"], Value::Null);
    let branch_id = body["conversation"]["id"].as_str().unwrap().to_owned();

    // Rows 1.1.0 (Node) saved round-trip unchanged through a native write to
    // another row: an exact choice with its mirror, and an Automatic one (the
    // branch) that has no mirror, so dropping it would lose it for good.
    let file = ctx
        .creator_root(&wid, "workspace.read")
        .unwrap()
        .join("conversations.json");
    let mut document: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    let rows = document["conversations"].as_array_mut().unwrap();
    let legacy = rows
        .iter_mut()
        .find(|row| row["id"] == exact_id.as_str())
        .unwrap();
    legacy["modelPreference"] = exact.clone();
    legacy["modelId"] = json!("anthropic:claude-opus");
    // A malformed stored choice must not fail the ledger read either.
    let malformed = json!({"modelChoice":{"driverId":"nobody"},"extra":1});
    let broken = rows
        .iter_mut()
        .find(|row| row["id"] == branch_id.as_str())
        .unwrap();
    broken["modelPreference"] = malformed.clone();
    let before = document.clone();
    std::fs::write(&file, serde_json::to_vec(&document).unwrap()).unwrap();
    let (status, body) = send(
        "PATCH",
        &format!("/conversations/{auto_id}"),
        r#"{"title":"Renamed"}"#,
    );
    assert_eq!(status, 200, "{body}");
    let after: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    let rows = |document: &Value| document["conversations"].as_array().unwrap().clone();
    assert_eq!(rows(&after).len(), 3);
    for mut expected in rows(&before) {
        let id = expected["id"].as_str().unwrap().to_owned();
        let actual = rows(&after)
            .into_iter()
            .find(|row| row["id"] == id.as_str())
            .unwrap();
        if id == auto_id {
            expected["title"] = json!("Renamed");
            expected["updatedAt"] = actual["updatedAt"].clone();
        }
        assert_eq!(actual, expected, "{id}");
        assert!(actual["modelPreference"].is_object(), "{id}");
    }
    let (status, body) = send("GET", "/conversations", "");
    assert_eq!(status, 200, "{body}");
    let listed = body["conversations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == branch_id.as_str())
        .unwrap()
        .clone();
    assert_eq!(listed["modelPreference"], malformed);
    // Readers treat it as no saved choice: a branch does not inherit it.
    let (status, body) = send("POST", &format!("/conversations/{branch_id}/fork"), "{}");
    assert_eq!(status, 201, "{body}");
    assert_eq!(body["conversation"]["modelPreference"], Value::Null);
}

/// V14: the exported file is a copy to keep or give away, so it holds no key
/// that was written in the conversation; the conversation itself is unchanged.
#[test]
fn conversation_transfer_exports_no_key() {
    let (_temp, ctx) = fixture();
    let source = project(&ctx);
    let services = Services::new();
    let secret = "aB3xQ9mK2pL7vR4t".repeat(5);
    let (vendor, named) = (format!("{}{secret}", "xai-"), format!("MY_API_KEY={secret}"));
    let conversation = conversations::create(&ctx, &source, &json!({"title":format!("Use {vendor}")})).unwrap();
    let id = conversation["id"].as_str().unwrap();
    let messages = json!([
        {"id":"first","conversationId":id,"role":"user","title":"Prompt","body":format!("Use {vendor} to deploy"),"createdAt":"2026-10-29T12:01:00.000Z"},
        {"id":"second","conversationId":id,"role":"assistant","title":"Answer","body":format!("Saved {named}\nand token = getToken()"),"createdAt":"2026-10-29T12:02:00.000Z"}
    ]);
    messages::append_raw(&ctx, &source, id, &messages.to_string(), messages::AppendAuthority::Import).unwrap();
    let exported = direct(&ctx, &services, &format!("/api/codevalanche/workspaces/{source}/conversations/{id}/export"), "GET", "", &BTreeMap::new());
    assert_eq!(exported.status, 200, "{exported:?}");
    let file = String::from_utf8(exported.body).unwrap();
    assert!(!file.contains(&secret[..8]), "{file}");
    assert!(file.contains(" to deploy") && file.contains("Saved MY_API_KEY=") && file.contains("and token = getToken()"), "{file}");
    // Its checksum is of what it holds, so it is imported as any other.
    let destination = project(&ctx);
    let preview = direct(&ctx, &services, &format!("/api/codevalanche/workspaces/{destination}/conversations/transfer/preview"), "POST", &file, &BTreeMap::new());
    assert_eq!(preview.status, 200, "{preview:?}");
    let kept = messages::list(&ctx, &source, id).unwrap();
    assert!(kept[0].body.to_utf8_lossy().contains(&vendor) && kept[1].body.to_utf8_lossy().contains(&named));
}

#[test]
fn conversation_transfer_exports_verifiable_messages_and_imports_once() {
    let (_temp, ctx) = fixture();
    let source = project(&ctx);
    let destination = project(&ctx);
    let services = Services::new();
    let conversation = conversations::create(&ctx, &source, &json!({"title":"Transfer fixture"})).unwrap();
    let id = conversation["id"].as_str().unwrap();
    let messages = json!([
        {"id":"first","conversationId":id,"role":"user","title":"Prompt","body":"first\nline","createdAt":"2026-10-29T12:01:00.000Z"},
        {"id":"second","conversationId":id,"role":"assistant","title":"Answer","body":"second 🧪","createdAt":"2026-10-29T12:01:00.000Z"}
    ]);
    messages::append_raw(&ctx, &source, id, &messages.to_string(), messages::AppendAuthority::Import).unwrap();
    let export = format!("/api/codevalanche/workspaces/{source}/conversations/{id}/export");
    let import = format!("/api/codevalanche/workspaces/{destination}/conversations/transfer/import");
    let preview = format!("/api/codevalanche/workspaces/{destination}/conversations/transfer/preview");
    let query = BTreeMap::new();
    let exported = direct(&ctx, &services, &export, "GET", "", &query);
    assert_eq!(exported.status, 200, "{:?}", exported);
    let file = std::str::from_utf8(&exported.body).unwrap();
    let archive: Value = serde_json::from_str(file).unwrap();
    let rows = archive["transcript"]["messages"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["role"], "user");
    assert_eq!(rows[0]["body"], "first\nline");
    assert_eq!(rows[1]["role"], "assistant");
    assert_eq!(rows[1]["body"], "second 🧪");
    assert_eq!(archive["sha256"].as_str().unwrap().len(), 64);
    let tampered = file.replace("second 🧪", "changed");
    assert_ne!(tampered, file);
    assert_eq!(direct(&ctx, &services, &import, "POST", &tampered, &query).status, 400);
    let prepare = || -> Value {
        let response = direct(&ctx, &services, &preview, "POST", file, &query);
        assert_eq!(response.status, 200, "{:?}", response);
        serde_json::from_slice(&response.body).unwrap()
    };
    assert_eq!(prepare()["messages"], archive["transcript"]["messages"]);
    assert_eq!(prepare()["pending"], 2);
    assert!(conversations::list(&ctx, &destination, "include").unwrap().is_empty());
    let commit = || -> Value {
        let response = direct(&ctx, &services, &import, "POST", file, &query);
        assert_eq!(response.status, 200, "{:?}", response);
        serde_json::from_slice(&response.body).unwrap()
    };
    let first = commit();
    assert_eq!(first["imported"], 2);
    assert_eq!(prepare()["pending"], 0);
    assert_eq!(prepare()["messages"], json!([]));
    let second = commit();
    assert_eq!(second["imported"], 0);
    assert_eq!(first["conversationId"], second["conversationId"]);
    let target_id = first["conversationId"].as_str().unwrap();
    assert_eq!(conversations::list(&ctx, &destination, "include").unwrap().len(), 1);
    assert_eq!(messages::list(&ctx, &destination, target_id).unwrap().len(), 2);
    let second_export = format!("/api/codevalanche/workspaces/{destination}/conversations/{target_id}/export");
    assert_eq!(direct(&ctx, &services, &second_export, "GET", "", &query).body, exported.body);
}

#[test]
fn conversation_transfer_preview_describes_only_the_pending_rows() {
    let (_temp, ctx) = fixture();
    let services = Services::new();
    let (_, wid, file) = transfer_fixture(&ctx, &services);
    let query = BTreeMap::new();
    let import = format!("/api/codevalanche/workspaces/{wid}/conversations/transfer/import");
    let imported = direct(&ctx, &services, &import, "POST", &file, &query);
    assert_eq!(imported.status, 200, "{imported:?}");
    let result: Value = serde_json::from_slice(&imported.body).unwrap();
    let cid = result["conversationId"].as_str().unwrap();
    let root = ctx.metadata_root(&wid, "workspace.read").unwrap();
    let marker: Value = serde_json::from_slice(
        &std::fs::read(root.join(".creator/conversation-messages.json")).unwrap(),
    ).unwrap();
    let store = messages::journal::Store::new(&root, &wid, cid, marker["storeId"].as_str().unwrap()).unwrap();
    let mut first = messages::list(&ctx, &wid, cid).unwrap().remove(0);
    first.run_id = Some("fixture-missing-row".into());
    store.append(&ctx, vec![first]).unwrap();
    store.remove_runs(&ctx, &["fixture-missing-row".into()]).unwrap();

    let preview = direct(&ctx, &services, &import.replace("/import", "/preview"), "POST", &file, &query);
    assert_eq!(preview.status, 200, "{preview:?}");
    let preview: Value = serde_json::from_slice(&preview.body).unwrap();
    let archive: Value = serde_json::from_str(&file).unwrap();
    assert_eq!(preview["total"], 2);
    assert_eq!(preview["pending"], 1);
    assert_eq!(preview["messages"], json!([archive["transcript"]["messages"][0]]));
    assert_eq!(messages::list(&ctx, &wid, cid).unwrap().len(), 1);
    let retried = direct(&ctx, &services, &import, "POST", &file, &query);
    assert_eq!(serde_json::from_slice::<Value>(&retried.body).unwrap()["imported"], 1);
    assert_eq!(messages::list(&ctx, &wid, cid).unwrap().len(), 2);
    let export = format!("/api/codevalanche/workspaces/{wid}/conversations/{cid}/export");
    assert_eq!(direct(&ctx, &services, &export, "GET", "", &query).body, file.as_bytes());
}

#[test]
fn conversation_transfer_keeps_whitespace_and_an_empty_transcript_without_silent_omissions() {
    let (_temp, ctx) = fixture();
    let mut services = Services::new();
    let source = project(&ctx);
    let dest = project(&ctx);
    let row = conversations::create(&ctx, &source, &json!({"title":"Whitespace transcript"})).unwrap();
    let cid = row["id"].as_str().unwrap();
    let base = format!("/api/codevalanche/workspaces/{source}/conversations");
    let export = format!("{base}/{cid}/export");
    let import = format!("/api/codevalanche/workspaces/{dest}/conversations/transfer/import");
    let query = BTreeMap::new();
    services.active_conversations.push(cid.into());
    assert_eq!(direct(&ctx, &services, &export, "GET", "", &query).status, 409);
    services.active_conversations.clear();
    let empty = direct(&ctx, &services, &export, "GET", "", &query);
    assert_eq!(empty.status, 200, "{empty:?}");
    let empty = std::str::from_utf8(&empty.body).unwrap();
    assert_eq!(serde_json::from_str::<Value>(empty).unwrap()["transcript"]["messages"], json!([]));
    let preview = import.replace("/import", "/preview");
    for creates in [true, false] {
        let before = conversations::list(&ctx, &dest, "include").unwrap();
        let plan = direct(&ctx, &services, &preview, "POST", empty, &query);
        assert_eq!(plan.status, 200, "{plan:?}");
        let plan: Value = serde_json::from_slice(&plan.body).unwrap();
        assert_eq!(plan["pending"], 0);
        assert_eq!(plan["messages"], json!([]));
        assert_eq!(plan["willCreateConversation"], creates);
        assert_eq!(conversations::list(&ctx, &dest, "include").unwrap(), before);
        let result = direct(&ctx, &services, &import, "POST", empty, &query);
        assert_eq!(result.status, 200, "{result:?}");
        let result: Value = serde_json::from_slice(&result.body).unwrap();
        assert_eq!(result["imported"], 0);
        assert_eq!(result["createdConversation"], creates);
    }
    assert_eq!(conversations::list(&ctx, &dest, "include").unwrap().len(), 1);

    let root = ctx.metadata_root(&source, "workspace.read").unwrap();
    let legacy = json!({"workspaceId":source,"messages":[
        {"id":"a","conversationId":cid,"role":"user","title":"First","body":" text ","createdAt":"2026-10-29T12:01:00.000Z"},
        {"id":"b","conversationId":cid,"role":"assistant","title":"Whitespace","body":" \t ","createdAt":"2026-10-29T12:01:00.000Z"}
    ]});
    std::fs::write(root.join(".creator/conversation-messages.json"), legacy.to_string()).unwrap();
    let file = direct(&ctx, &services, &export, "GET", "", &query);
    assert_eq!(file.status, 200, "{file:?}");
    let content: Value = serde_json::from_slice(&file.body).unwrap();
    assert_eq!(content["transcript"]["messages"][0]["body"], " text ");
    assert_eq!(content["transcript"]["messages"][1]["body"], " \t ");
    let result = direct(&ctx, &services, &import, "POST", std::str::from_utf8(&file.body).unwrap(), &query);
    assert_eq!(result.status, 200, "{result:?}");
    let copied = serde_json::from_slice::<Value>(&result.body).unwrap();
    assert_eq!(messages::list(&ctx, &dest, copied["conversationId"].as_str().unwrap()).unwrap()[1].body.to_utf8_lossy(), " \t ");
}

#[test]
fn conversation_transfer_reports_unrepresentable_metadata_as_a_format_error() {
    let (_temp, ctx) = fixture();
    let wid = project(&ctx);
    let row = conversations::create(&ctx, &wid, &json!({"title":"Legacy transcript"})).unwrap();
    let cid = row["id"].as_str().unwrap();
    let mut services = Services::new();
    services.assistant_turns.push(json!({
        "conversationId": cid, "id": "legacy", "prompt": "Representable prompt",
        "summary": "Representable reply", "createdAt": "invalid-timestamp"
    }));
    let path = format!("/api/codevalanche/workspaces/{wid}/conversations/{cid}/export");
    let response = direct(&ctx, &services, &path, "GET", "", &BTreeMap::new());
    assert_eq!(response.status, 422, "{response:?}");
    let error: Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(error["errorCode"], "conversation_transfer_unrepresentable");
    assert_eq!(error["error"], "The conversation cannot be exported in the transfer format.");
}

fn transfer_fixture(ctx: &Context, services: &Services) -> (String, String, String) {
    let source = project(ctx);
    let destination = project(ctx);
    let row = conversations::create(ctx, &source, &json!({"title":"Épreuve"})).unwrap();
    let id = row["id"].as_str().unwrap();
    let rows = json!([
        {"id":"a","conversationId":id,"role":"user","title":"First","body":"e\u{301} 🧪\nfirst","createdAt":"2026-10-29T12:01:00.000Z"},
        {"id":"b","conversationId":id,"role":"assistant","title":"Second","body":"é 🧪 second","createdAt":"2026-10-29T12:01:00.000Z"}
    ]);
    messages::append_raw(ctx, &source, id, &rows.to_string(), messages::AppendAuthority::Import).unwrap();
    let path = format!("/api/codevalanche/workspaces/{source}/conversations/{id}/export");
    let file = direct(ctx, services, &path, "GET", "", &BTreeMap::new());
    assert_eq!(file.status, 200, "{file:?}");
    (source, destination, String::from_utf8(file.body).unwrap())
}

#[test]
fn conversation_transfer_a_failed_batch_leaves_no_published_summary() {
    let (_temp, ctx) = fixture();
    let services = Services::new();
    let (_, wid, file) = transfer_fixture(&ctx, &services);
    let import = format!("/api/codevalanche/workspaces/{wid}/conversations/transfer/import");
    let interrupted = Context::with_ids(ctx.projects.clone(), Arc::new(|| "invalid-journal-id".into()));
    let failed = direct(&interrupted, &services, &import, "POST", &file, &BTreeMap::new());
    assert_eq!(failed.status, 500, "{failed:?}");
    assert!(conversations::list(&ctx, &wid, "include").unwrap().is_empty());
    assert!(messages::list_all(&ctx, &wid).unwrap().is_empty());

    let retried = direct(&ctx, &services, &import, "POST", &file, &BTreeMap::new());
    assert_eq!(retried.status, 200, "{retried:?}");
    assert_eq!(serde_json::from_slice::<Value>(&retried.body).unwrap()["imported"], 2);
    assert_eq!(conversations::list(&ctx, &wid, "include").unwrap().len(), 1);
}

#[test]
fn conversation_transfer_resumes_when_the_journal_is_durable_but_summary_publication_failed() {
    use codevalanche_projects::files::lease::DirectoryLease;
    let (_temp, ctx) = fixture();
    let services = Services::new();
    let (_, wid, file) = transfer_fixture(&ctx, &services);
    let root = ctx.metadata_root(&wid, "workspace.read").unwrap();
    let index = DirectoryLease::acquire(
        &ctx.projects, &root, ".creator/conversations.json.lock", "test_index_lock",
    ).unwrap();
    let import = format!("/api/codevalanche/workspaces/{wid}/conversations/transfer/import");
    let query = BTreeMap::new();
    let failed = direct(&ctx, &services, &import, "POST", &file, &query);
    assert_eq!(failed.status, 500, "{failed:?}");
    let marker = root.join(".creator/conversation-messages.json");
    assert!(marker.is_file(), "the batch must reach the journal before the index");
    let marker: Value = serde_json::from_slice(&std::fs::read(marker).unwrap()).unwrap();
    let store_id = marker["storeId"].as_str().unwrap();
    let heads = messages::journal::heads(&root, &wid, store_id).unwrap();
    assert_eq!(heads.len(), 1);
    let cid = &heads[0].conversation_id;
    let journal = messages::journal::Store::new(&root, &wid, cid, store_id).unwrap();
    assert_eq!(journal.read_all().unwrap().len(), 2);
    assert!(conversations::list(&ctx, &wid, "include").unwrap().is_empty());
    assert!(messages::list(&ctx, &wid, cid).unwrap().is_empty());
    assert!(messages::list_all(&ctx, &wid).unwrap().is_empty());
    assert_eq!(search::search(&ctx, &wid, "second", 20, None).unwrap()["totalMatches"], 0);
    let preview = format!("/api/codevalanche/workspaces/{wid}/conversations/transfer/preview");
    let previewed = direct(&ctx, &services, &preview, "POST", &file, &query);
    assert_eq!(previewed.status, 200, "{previewed:?}");
    assert_eq!(serde_json::from_slice::<Value>(&previewed.body).unwrap()["pending"], 2);
    index.finish().unwrap();

    let retried = direct(&ctx, &services, &import, "POST", &file, &query);
    assert_eq!(retried.status, 200, "{retried:?}");
    let result: Value = serde_json::from_slice(&retried.body).unwrap();
    assert_eq!(result["conversationId"], *cid);
    assert_eq!(result["imported"], 2);
    assert_eq!(journal.head().unwrap().unwrap().revision, heads[0].revision);
    assert_eq!(messages::list(&ctx, &wid, cid).unwrap().len(), 2);
    assert_eq!(conversations::list(&ctx, &wid, "include").unwrap().len(), 1);
    assert_eq!(search::search(&ctx, &wid, "second", 20, None).unwrap()["totalMatches"], 1);
}

#[test]
fn conversation_transfer_concurrent_import_preserves_projects_and_ordinal_unicode() {
    use sha2::{Digest, Sha256};
    let (_temp, ctx) = fixture();
    let services = Services::new();
    let (source, target, file) = transfer_fixture(&ctx, &services);
    let query = BTreeMap::new();
    let archive: Value = serde_json::from_str(&file).unwrap();
    assert_eq!(archive["transcript"]["messages"][0]["body"], "e\u{301} 🧪\nfirst");
    assert_eq!(archive["transcript"]["messages"][1]["body"], "é 🧪 second");
    let transcript = file.split_once("\"transcript\":").unwrap().1.rsplit_once(",\"sha256\":").unwrap().0;
    assert_eq!(archive["sha256"], format!("{:x}", Sha256::digest(transcript.as_bytes())));
    let altered = file.replace("e\u{301} 🧪", "é 🧪");
    assert_ne!(altered, file);
    let import = format!("/api/codevalanche/workspaces/{target}/conversations/transfer/import");
    assert_eq!(direct(&ctx, &services, &import, "POST", &altered, &query).status, 400);

    let source_before = conversations::list(&ctx, &source, "include").unwrap();
    let incumbent = conversations::create(&ctx, &target, &json!({"title":"Keep this task"})).unwrap();
    let incumbent_id = incumbent["id"].as_str().unwrap();
    let projects_before = codevalanche_projects::registry::list(&ctx.projects).unwrap();
    let manifest = ctx.workspace(&target, "workspace.read").unwrap();
    let root = ctx.metadata_root(&target, "workspace.read").unwrap();
    let sentinel = root.join("preserve.txt");
    std::fs::write(&sentinel, b"keep these project bytes").unwrap();
    let gate = std::sync::Barrier::new(2);
    let responses = std::thread::scope(|threads| {
        let confirm = || {
            gate.wait();
            let response = direct(&ctx, &services, &import, "POST", &file, &query);
            assert_eq!(response.status, 200, "{response:?}");
            serde_json::from_slice::<Value>(&response.body).unwrap()
        };
        let first = threads.spawn(confirm);
        let second = threads.spawn(confirm);
        [first.join().unwrap(), second.join().unwrap()]
    });
    assert_eq!(responses[0]["conversationId"], responses[1]["conversationId"]);
    let mut imported = responses.map(|response| response["imported"].as_u64().unwrap());
    imported.sort();
    assert_eq!(imported, [0, 2]);
    assert_eq!(ctx.workspace(&target, "workspace.read").unwrap(), manifest);
    assert_eq!(codevalanche_projects::registry::list(&ctx.projects).unwrap(), projects_before);
    assert_eq!(std::fs::read(sentinel).unwrap(), b"keep these project bytes");
    assert_eq!(conversations::get(&ctx, &target, incumbent_id).unwrap().unwrap(), incumbent);
    assert_eq!(conversations::list(&ctx, &source, "include").unwrap(), source_before);
    assert_eq!(conversations::list(&ctx, &target, "include").unwrap().len(), 2);
    assert_eq!(messages::list_all(&ctx, &target).unwrap().len(), 2);
}

/// Node's `forkWorkspaceConversation` (bara-figma edd215612): the copied
/// messages are what the person already has on screen, so a fork (a side chat
/// first of all) is born read up to the activity it copied; a turn of its own
/// is unread again.
#[test]
fn a_fork_is_born_read_up_to_the_activity_it_copied() {
    let (root, ctx) = fixture();
    let services = Services::new();
    // The same store a few minutes later: a turn's activity is ordered by the
    // clock, so the copy's own turn lands after the activity it copied.
    let later = Context::new(ProjectsContext {
        storage_root: root.path().join("projects"),
        profile_dir: root.path().join("profile"),
        home_dir: root.path().join("home"),
        tenant_id: "tenant".into(),
        owner_id: "owner".into(),
        now: "2026-10-29T12:05:00.000Z".into(),
        authorization: None,
    });
    let wid = project(&ctx);
    let base = format!("/api/codevalanche/workspaces/{wid}");
    let empty = BTreeMap::new();
    let created = direct(&ctx, &services, &format!("{base}/conversations"), "POST", r#"{"title":"Source"}"#, &empty);
    assert_eq!(created.status, 201);
    let cid = serde_json::from_slice::<Value>(&created.body).unwrap()["conversation"]["id"].as_str().unwrap().to_owned();
    let posted = direct(
        &ctx,
        &services,
        &format!("{base}/conversations/{cid}/messages"),
        "POST",
        r#"{"messages":[{"id":"m1","role":"user","title":"You","body":"Hello","createdAt":"2026-10-29T12:00:00.000Z"},{"id":"m2","role":"assistant","title":"Reply","body":"Hi","createdAt":"2026-10-29T12:00:01.000Z"}]}"#,
        &empty,
    );
    assert_eq!(posted.status, 201, "{}", String::from_utf8_lossy(&posted.body));
    for body in ["{}", r#"{"sideChat":true}"#] {
        let forked = direct(&ctx, &services, &format!("{base}/conversations/{cid}/fork"), "POST", body, &empty);
        assert_eq!(forked.status, 201, "{}", String::from_utf8_lossy(&forked.body));
        let row = serde_json::from_slice::<Value>(&forked.body).unwrap()["conversation"].clone();
        let fid = row["id"].as_str().unwrap().to_owned();
        assert!(row["lastActivityId"].as_str().is_some_and(|s| !s.is_empty()), "{body}: {row}");
        assert!(row["readAt"].is_string(), "{body}: the copy is born read: {row}");
        // A turn of the copy's own is a new reply: unread again.
        let own = direct(
            &later,
            &services,
            &format!("{base}/conversations/{fid}/messages"),
            "POST",
            r#"{"messages":[{"id":"own","role":"assistant","title":"Reply","body":"Its own answer","createdAt":"2026-10-29T12:05:00.000Z"}]}"#,
            &empty,
        );
        assert_eq!(own.status, 201, "{}", String::from_utf8_lossy(&own.body));
        let after: Value = serde_json::from_str(&conversations::raw_get(&ctx, &wid, &fid).unwrap().unwrap()).unwrap();
        assert!(after["readAt"].is_null(), "{body}: its own turn is unread: {after}");
    }
}

// 14 Nov 2026 (1.1.69.1, "Test 1167"): a project deleted while its tab stayed open.
// A new conversation in it is a plain "project not found" (404), never a 500.
#[test]
fn a_new_conversation_in_a_deleted_project_is_not_found_never_500() {
    let (_root, ctx) = fixture();
    let services = Services::new();
    let id = project(&ctx);
    let empty = BTreeMap::new();
    let path = format!("/api/codevalanche/workspaces/{id}/conversations");
    let made = direct(&ctx, &services, &path, "POST", r#"{"title":"Before"}"#, &empty);
    assert_eq!(made.status, 201, "{}", String::from_utf8_lossy(&made.body));
    // What a project delete leaves: its registry folder is gone.
    std::fs::remove_dir_all(ctx.projects.workspace_dir(&id).unwrap()).unwrap();
    let after = direct(&ctx, &services, &path, "POST", r#"{"initialPrompt":"hi"}"#, &empty);
    let body = String::from_utf8_lossy(&after.body).into_owned();
    assert_eq!(after.status, 404, "{body}");
    assert!(body.contains("workspace_not_found"), "{body}");
    // An id that never existed reads the same.
    let never = direct(&ctx, &services, "/api/codevalanche/workspaces/cws_never-was/conversations", "POST", "{}", &empty);
    assert_eq!(never.status, 404, "{}", String::from_utf8_lossy(&never.body));
}
/// COR-media (1.1.78.6): the Windows probe's `<video>` got 415 for an agent's
/// `media/film.webm` and sat at "no supported source". Real media types are
/// served with their Content-Type, and the player's byte ranges are answered.
#[test]
fn produced_media_is_served_with_its_type_and_byte_ranges() {
    let (_root, ctx) = fixture();
    let services = Services::new();
    let wid = project(&ctx);
    let base = format!("/api/codevalanche/workspaces/{wid}/chat-attachments/produced");
    let registry = ctx.projects.workspace_dir(&wid).unwrap();
    std::fs::create_dir_all(registry.join("media")).unwrap();
    let film: Vec<u8> = (0..1000u32).map(|i| (i % 251) as u8).collect();
    let get = |path: &str, range: Option<&str>| {
        let query = BTreeMap::from([("path".to_string(), path.to_string())]);
        let headers = range.map(|r| BTreeMap::from([("range".to_string(), r.to_string())])).unwrap_or_default();
        conversation_http::handle(
            &ctx,
            &Request { method: "GET", path: &base, query: &query, headers: &headers, body: b"" },
            &services,
        )
        .unwrap_or_else(Response::from_error)
    };
    for (file, mime) in [
        ("film.webm", "video/webm"),
        ("film.mp4", "video/mp4"),
        ("film.mov", "video/quicktime"),
        ("song.mp3", "audio/mpeg"),
        ("song.wav", "audio/wav"),
        ("song.ogg", "audio/ogg"),
    ] {
        std::fs::write(registry.join("media").join(file), &film).unwrap();
        let response = get(&format!("media/{file}"), None);
        assert_eq!(response.status, 200, "{file}: {}", String::from_utf8_lossy(&response.body));
        assert_eq!(response.headers["Content-Type"], mime, "{file}");
        assert_eq!(response.headers["Accept-Ranges"], "bytes", "{file}");
        assert_eq!(response.headers["X-Content-Type-Options"], "nosniff");
        assert_eq!(response.body, film, "{file}");
    }
    let response = get("media/film.webm", Some("bytes=100-199"));
    assert_eq!(response.status, 206);
    assert_eq!(response.headers["Content-Range"], "bytes 100-199/1000");
    assert_eq!(response.headers["Content-Length"], "100");
    assert_eq!(response.body, film[100..200]);
    let response = get("media/film.webm", Some("bytes=0-"));
    assert_eq!(response.status, 206);
    assert_eq!(response.headers["Content-Range"], "bytes 0-999/1000");
    assert_eq!(response.body, film);
    let response = get("media/film.webm", Some("bytes=-10"));
    assert_eq!(response.headers["Content-Range"], "bytes 990-999/1000");
    assert_eq!(response.body, film[990..]);
    assert_eq!(get("media/film.webm", Some("bytes=5000-")).status, 416);
    // Same checks as before: unknown types, escapes and protected files stay refused.
    std::fs::write(registry.join("media").join("tool.exe"), b"MZ").unwrap();
    assert_eq!(get("media/tool.exe", None).status, 415);
    assert_eq!(get("../outside.webm", None).status, 400);
    assert_eq!(get("media/missing.webm", None).status, 404);
    // A document never answers a range: the whole file, no Accept-Ranges.
    std::fs::write(registry.join("notes.txt"), b"produced fixture").unwrap();
    let response = get("notes.txt", Some("bytes=0-3"));
    assert_eq!(response.status, 200);
    assert_eq!(response.body, b"produced fixture");
    assert!(!response.headers.contains_key("Accept-Ranges"));
}
#[test]
fn produced_media_range_parser_is_bounded() {
    use codevalanche_conversations::attachments::parse_produced_range as parse;
    assert_eq!(parse(None, 10), Ok(None));
    assert_eq!(parse(Some("bytes=0-4"), 10), Ok(Some((0, 4))));
    assert_eq!(parse(Some("bytes=8-100"), 10), Ok(Some((8, 9))));
    assert_eq!(parse(Some("bytes=0-1,4-5"), 10), Ok(None), "multipart: the whole file");
    assert_eq!(parse(Some("bytes=10-"), 10), Err(()));
    assert_eq!(parse(Some("bytes=-0"), 10), Err(()));
    let big = 100 * 1024 * 1024;
    assert_eq!(parse(Some("bytes=0-"), big), Ok(Some((0, 8 * 1024 * 1024 - 1))), "each answer is bounded");
}

#[test]
fn restored_transfer_stays_deleted_across_process_restarts() {
    // Re-enter this test in fresh processes. No retained Context or cached list can help.
    const KEY: &str = "FN4_DELETION_RESTART_FIXTURE";
    if let Some(path) = std::env::var_os(KEY) {
        let path = std::path::PathBuf::from(path);
        let data: Value = serde_json::from_slice(&std::fs::read(path.join("restart.json")).unwrap()).unwrap();
        let ctx = Context::new(ProjectsContext {
            storage_root: path.join("projects"),
            profile_dir: path.join("profile"),
            home_dir: path.join("home"),
            tenant_id: "tenant".into(),
            owner_id: "owner".into(),
            now: "2026-10-29T12:05:00.000Z".into(),
            authorization: None,
        });
        let services = Services::new();
        let dest = data["dest"].as_str().unwrap();
        let cid = data["cid"].as_str().unwrap();
        let file = data["file"].as_str().unwrap();
        let marker = data["marker"].as_str().unwrap();
        let base = format!("/api/codevalanche/workspaces/{dest}/conversations");
        let query = BTreeMap::new();
        for (route, method, body) in [
            (format!("{base}/{cid}/export"), "GET", ""),
            (format!("{base}/transfer/preview"), "POST", file),
            (format!("{base}/transfer/import"), "POST", file),
        ] {
            let response = direct(&ctx, &services, &route, method, body, &query);
            assert_eq!(response.status, 410, "{route}");
            assert!(!String::from_utf8_lossy(&response.body).contains(marker));
        }
        let source = data["export"].as_str().unwrap();
        assert_eq!(direct(&ctx, &services, source, "GET", "", &query).body, file.as_bytes());
        assert_eq!(search::search(&ctx, dest, marker, 20, None).unwrap()["totalMatches"], 0);
        return;
    }
    let (temp, ctx) = fixture();
    let (source, dest) = (project(&ctx), project(&ctx));
    let marker = format!("ERASE{}", uuid::Uuid::new_v4().simple());
    let row = conversations::create(&ctx, &source, &json!({"title":marker})).unwrap();
    let id = row["id"].as_str().unwrap();
    let messages = json!([{"id":"first","conversationId":id,"role":"user","title":"Prompt",
        "body":marker,"createdAt":"2026-10-29T12:01:00.000Z"}]);
    messages::append_raw(&ctx, &source, id, &messages.to_string(), messages::AppendAuthority::Import).unwrap();
    let services = Services::new();
    let export = format!("/api/codevalanche/workspaces/{source}/conversations/{id}/export");
    let base = format!("/api/codevalanche/workspaces/{dest}/conversations");
    let query = BTreeMap::new();
    let exported = direct(&ctx, &services, &export, "GET", "", &query);
    assert_eq!(exported.status, 200);
    let file = std::str::from_utf8(&exported.body).unwrap();
    assert!(file.contains(&marker));
    let imported = direct(&ctx, &services, &format!("{base}/transfer/import"), "POST", file, &query);
    assert_eq!(imported.status, 200);
    let info: Value = serde_json::from_slice(&imported.body).unwrap();
    let cid = info["conversationId"].as_str().unwrap();
    let creator = ctx.creator_root(&dest, "workspace.read").unwrap();
    let summary = std::fs::read(creator.join("conversations.json")).unwrap();
    assert_eq!(direct(&ctx, &services, &format!("{base}/{cid}"), "DELETE", "", &query).status, 200);
    assert_eq!(direct(&ctx, &services, &format!("{base}/{cid}/export"), "GET", "", &query).status, 410);
    std::fs::rename(creator.join("archive-deletions.json"), temp.path().join("post-delete.json")).unwrap();
    std::fs::write(creator.join("conversations.json"), summary).unwrap();
    let data = json!({"file":file, "dest":dest, "cid":cid, "export":export, "marker":marker});
    std::fs::write(temp.path().join("restart.json"), data.to_string()).unwrap();
    let projects = ctx.projects.clone();
    drop(ctx);
    for _ in 0..2 {
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "restored_transfer_stays_deleted_across_process_restarts", "--nocapture"])
            .env(KEY, temp.path()).status().unwrap();
        assert!(status.success());
    }
    // A transfer is a user-owned transcript with no source id. A deliberate
    // import elsewhere creates a different chat and never clears the tombstone.
    let fresh = Context::new(projects);
    let other = project(&fresh);
    let route = format!("/api/codevalanche/workspaces/{other}/conversations/transfer/import");
    let copy = direct(&fresh, &services, &route, "POST", file, &query);
    assert_eq!(copy.status, 200);
    let result: Value = serde_json::from_slice(&copy.body).unwrap();
    assert_ne!(result["conversationId"], cid);
    assert_eq!(result["imported"], 1);
    assert_eq!(conversations::get_import(&fresh, &dest, cid).unwrap_err().status, 410);
}
