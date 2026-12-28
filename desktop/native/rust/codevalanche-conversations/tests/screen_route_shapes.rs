//! Ș3 (28 Nov 2026): the shape of the conversation reads a screen makes,
//! pinned in `contracts/workspace_route_shapes/conversations.json`. A renamed,
//! removed or retyped field turns this red, and so does a read that stops
//! answering 2xx (it leaves the pinned document). Since 28 Nov the writes a
//! screen makes (rename, messages, notes, goals, fork, delete) are pinned too,
//! on the same document. Voice and import reads are
//! left out: they start or read real engines and sources on the computer.
//! Regenerate after a deliberate change with
//! `S3_ROUTE_SHAPES_OUT=<that file> cargo test -p codevalanche-conversations --test screen_route_shapes`.
use codevalanche_conversations::{
    archive::{self, http::ArchiveServices, UnavailableArchiveOwners},
    dispatch, goals, http, imports, messages, projection,
    projection_sources::NativeConversationSources,
    services::{ConversationMutation, NativeServices},
    Context, ProjectsContext, Result,
};
use codevalanche_projects::registry::{NoProjectAgentState, NoScheduledProjectAuthorities};
use codevalanche_projects::OwnerUnboundAuthorization;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{atomic::AtomicBool, Arc};

#[path = "support/old_data.rs"]
mod old_data;

fn refused(code: &str) -> codevalanche_conversations::Error {
    codevalanche_conversations::Error::new(503, code, "Not part of the shape contract.")
}

struct NoRuns;
impl messages::RuntimeMessageEvidence for NoRuns {
    fn run_status(&self, _: &str, _: &str) -> Result<Option<String>> { Ok(None) }
    fn terminal_settlement(&self, _: &str, _: &str, _: &str) -> Result<Option<messages::NativeSettlement>> { Ok(None) }
}
/// Nothing runs in this profile, so every reservation is free and stays current.
struct Free;
impl archive::Admission for Free {
    fn check_current(&self) -> Result<()> { Ok(()) }
}
struct NoMutation;
impl ConversationMutation for NoMutation {
    fn reserve(&self, _: &Context, _: &str, _: &str, _: &str, _: bool) -> Result<Box<dyn archive::Admission>> { Ok(Box::new(Free)) }
    fn retire_retained_and_cancel_wakes(&self, _: &Context, _: &str, _: &str) -> Result<()> { Ok(()) }
}
struct Services {
    projection: NativeConversationSources,
    runs: NoRuns,
    mutation: NoMutation,
    archive: UnavailableArchiveOwners,
}
impl NativeServices for Services {
    fn workspace_authorization(&self) -> Arc<dyn codevalanche_projects::WorkspaceAuthorization> { Arc::new(OwnerUnboundAuthorization) }
    fn authorize(&self, _: &Context, _: &str) -> Result<()> { Ok(()) }
    fn upload_admission(&self, _: &Context) -> Result<Option<http::Response>> { Ok(None) }
    fn conversation_history_paging_enabled(&self, _: &Context) -> Result<bool> { Ok(false) }
    fn projection(&self) -> &dyn projection::ProjectionOwner { &self.projection }
    fn message_evidence(&self) -> &dyn messages::RuntimeMessageEvidence { &self.runs }
    fn goal_evidence(&self) -> Option<&dyn goals::GoalEvidence> { None }
    fn conversation_mutation(&self) -> &dyn ConversationMutation { &self.mutation }
    fn import_service(&self, _: &Context) -> Result<Arc<imports::ImportService>> { Err(refused("shape_contract_no_imports")) }
    fn archive_services(&self) -> ArchiveServices<'_> {
        ArchiveServices { evidence: &self.archive, policy: &self.archive, automation: &NoScheduledProjectAuthorities, lifecycle: &NoProjectAgentState }
    }
    fn voice(&self, _: &Context, _: &http::Request<'_>, _: &AtomicBool) -> Result<http::Response> { Err(refused("shape_contract_no_voice")) }
}

fn route_shape(value: &Value) -> Value {
    match value {
        Value::Null => json!("null"),
        Value::Bool(_) => json!("boolean"),
        Value::Number(_) => json!("number"),
        Value::String(_) => json!("string"),
        Value::Array(items) => {
            let mut merged = serde_json::Map::new();
            let mut scalar: Option<Value> = None;
            for item in items {
                match route_shape(item) {
                    Value::Object(fields) => {
                        for (key, shape) in fields {
                            merged.entry(key).or_insert(shape);
                        }
                    }
                    other => scalar = Some(other),
                }
            }
            if merged.is_empty() { json!([scalar.unwrap_or(json!("empty"))]) } else { json!([Value::Object(merged)]) }
        }
        Value::Object(fields) => {
            let mut keys: Vec<_> = fields.keys().cloned().collect();
            keys.sort();
            Value::Object(keys.into_iter().map(|key| { let shape = route_shape(&fields[&key]); (key, shape) }).collect())
        }
    }
}

fn call(ctx: &Context, services: &Services, method: &str, path: &str, query: &[(&str, &str)], body: Value) -> (u16, Value) {
    let query: BTreeMap<String, String> = query.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    let headers = BTreeMap::new();
    let bytes = if body.is_null() { Vec::new() } else { serde_json::to_vec(&body).unwrap() };
    let request = http::Request { method, path, query: &query, headers: &headers, body: &bytes };
    match dispatch::handle(ctx, &request, services, &AtomicBool::new(false)) {
        Ok(response) => (response.status, serde_json::from_slice(&response.body).unwrap_or(Value::Null)),
        Err(error) => (error.status, json!({"error": error.code})),
    }
}

fn screen_workspace() -> (tempfile::TempDir, Context, Services, String) {
    let parent = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../.fn1-tools/test-profiles");
    std::fs::create_dir_all(&parent).unwrap();
    // A profile root spelled with `..` is refused by the profile reader.
    let dir = tempfile::tempdir_in(parent.canonicalize().unwrap()).unwrap();
    let projects = ProjectsContext {
        storage_root: dir.path().join("Projects"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-11-28T10:00:00.000Z".into(),
        authorization: Some(Arc::new(OwnerUnboundAuthorization)),
    };
    std::fs::create_dir_all(&projects.home_dir).unwrap();
    let created = codevalanche_projects::registry::handle(&projects, "POST", None, &BTreeMap::new(), &json!({"name": "Shape contract"})).expect("workspace");
    let workspace_id = created["workspace"]["id"].as_str().expect("workspace id").to_owned();
    let ctx = Context::new(projects);
    let services = Services { projection: NativeConversationSources::new(None, None), runs: NoRuns, mutation: NoMutation, archive: UnavailableArchiveOwners };
    (dir, ctx, services, workspace_id)
}

#[test]
fn deleted_conversation_reads_keep_the_permanent_reason() {
    let (_dir, ctx, services, wid) = screen_workspace();
    let base = format!("/api/codevalanche/workspaces/{wid}");
    let (created, chat) = call(&ctx, &services, "POST", &format!("{base}/conversations"), &[], json!({"title":"Gone"}));
    assert_eq!(created, 201, "{chat}");
    let cid = chat["conversation"]["id"].as_str().unwrap();
    let path = format!("{base}/conversations/{cid}");
    let reads = [
        (format!("{base}/conversation"), vec![("conversationId", cid)]),
        (format!("{base}/conversation"), vec![("conversationId", cid), ("slice", "1"), ("limit", "80")]),
        (format!("{path}/report"), vec![]),
    ];
    for (url, query) in &reads {
        let (status, body) = call(&ctx, &services, "GET", url, query, Value::Null);
        assert_eq!(status, 200, "{url} {query:?} {body}");
    }
    let (status, deleted) = call(&ctx, &services, "DELETE", &path, &[], Value::Null);
    assert_eq!(status, 200, "{deleted}");
    for (url, query) in &reads {
        let (status, body) = call(&ctx, &services, "GET", url, query, Value::Null);
        assert_eq!(status, 410, "{url} {query:?} {body}");
        assert_eq!(body["ok"], false);
        assert_eq!(body["code"], "conversation_permanently_deleted");
    }
}

#[test]
fn malformed_message_store_remains_a_server_error() {
    let (_dir, ctx, services, wid) = screen_workspace();
    let base = format!("/api/codevalanche/workspaces/{wid}");
    let (created, chat) = call(&ctx, &services, "POST", &format!("{base}/conversations"), &[], json!({"title":"Live"}));
    assert_eq!(created, 201, "{chat}");
    let cid = chat["conversation"]["id"].as_str().unwrap();
    let creator = ctx.creator_root(&wid, "workspace.read").unwrap();
    std::fs::write(creator.join("conversation-messages.json"), b"{").unwrap();
    let (status, body) = call(&ctx, &services, "GET", &format!("{base}/conversation"), &[("conversationId", cid)], Value::Null);
    assert_eq!(status, 500, "{body}");
    assert_eq!(body["error"], "conversation_messages_ledger_malformed");
}

#[test]
fn screen_reads_keep_their_response_shape() {
    let (_dir, ctx, services, workspace_id) = screen_workspace();
    let base = format!("/api/codevalanche/workspaces/{workspace_id}");
    let create_path = format!("{base}/conversations");
    let first_send = json!({"title": "Shape contract", "idempotencyKey": "studio-send:draft-first-send"});
    let (status, body) = call(&ctx, &services, "POST", &create_path, &[], first_send.clone());
    assert!((200..300).contains(&status), "creating a conversation answered {status}: {body}");
    let (retry_status, retry) = call(&ctx, &services, "POST", &create_path, &[], first_send);
    assert!((200..300).contains(&retry_status), "retry answered {retry_status}: {retry}");
    assert_eq!(retry["conversation"]["id"], body["conversation"]["id"], "the first response can be lost without creating a second conversation");
    let conversation_id = body["conversation"]["id"].as_str().or(body["id"].as_str()).expect("conversation id").to_owned();
    let conversation = format!("{base}/conversations/{conversation_id}");

    let query = BTreeMap::from([("archived".into(), "include".into())]);
    let request = http::Request {
        method: "GET", path: &create_path, query: &query, headers: &BTreeMap::new(), body: &[],
    };
    let bootstrap = dispatch::handle(&ctx, &request, &services, &AtomicBool::new(false)).unwrap();
    let raw = codevalanche_conversations::conversations::raw_list(&ctx, &workspace_id, "include").unwrap();
    assert_eq!(bootstrap.status, 200);
    assert_eq!(bootstrap.body, format!("{{\"ok\":true,\"conversations\":{raw}}}").into_bytes());
    assert!(bootstrap.headers.get("x-codevalanche-conversation-list-revision").is_some_and(|value| !value.is_empty()));

    let created = (status, body);
    let reads: Vec<(&str, String, Vec<(&str, &str)>)> = vec![
        ("/api/codevalanche/workspaces/:param/conversations", format!("{base}/conversations"), vec![]),
        ("/api/codevalanche/workspaces/:param/conversation", format!("{base}/conversation"), vec![("conversationId", conversation_id.as_str())]),
        ("/api/codevalanche/workspaces/:param/conversations/:param/activity-context", format!("{conversation}/activity-context"), vec![]),
        ("/api/codevalanche/workspaces/:param/conversations/:param/goals", format!("{conversation}/goals"), vec![]),
        ("/api/codevalanche/workspaces/:param/conversations/:param/reactions", format!("{conversation}/reactions"), vec![]),
        ("/api/codevalanche/workspaces/:param/conversations/:param/export", format!("{conversation}/export"), vec![]),
        ("/api/codevalanche/workspaces/:param/conversations/:param/report", format!("{conversation}/report"), vec![]),
        ("/api/codevalanche/workspaces/:param/chat-attachments", format!("{base}/chat-attachments"), vec![("conversationId", conversation_id.as_str())]),
    ];
    let mut document = BTreeMap::new();
    for (route, path, query) in reads {
        let (status, body) = call(&ctx, &services, "GET", &path, &query, Value::Null);
        if (200..300).contains(&status) {
            document.insert(format!("GET {route}"), json!({"status": status, "body": route_shape(&body)}));
        } else {
            eprintln!("not pinned: GET {route} answered {status}: {body}");
        }
    }
    // The writes a screen makes, after the reads so the reads see a fresh
    // conversation. Sending a prompt to an agent is not here: it goes through
    // the agent runtime (harness-turn), which this crate does not answer.
    let revision = call(&ctx, &services, "GET", &format!("{conversation}/activity-context"), &[], Value::Null).1["context"]["revision"].as_u64().unwrap_or(0);
    let (status, forked) = call(&ctx, &services, "POST", &format!("{conversation}/fork"), &[], json!({"title": "Shape contract fork"}));
    let fork_id = forked["conversation"]["id"].as_str().map(str::to_owned);
    let writes: Vec<(&str, &str, String, Value)> = vec![
        ("PATCH", "/api/codevalanche/workspaces/:param/conversations/:param", conversation.clone(), json!({"title": "Shape contract renamed"})),
        ("POST", "/api/codevalanche/workspaces/:param/conversations/:param/messages", format!("{conversation}/messages"), json!({"messages": [
            {"id": "shape-contract-message", "role": "user", "title": "Prompt", "body": "Hello", "createdAt": "2026-11-28T10:00:00.000Z"}
        ]})),
        ("DELETE", "/api/codevalanche/workspaces/:param/conversations/:param/messages", format!("{conversation}/messages"), json!({"runId": "shape-contract-run"})),
        ("PATCH", "/api/codevalanche/workspaces/:param/conversations/:param/activity-context", format!("{conversation}/activity-context"), json!({"expectedRevision": revision, "mutation": {"kind": "set_notes", "text": "Shape contract notes"}})),
        ("PATCH", "/api/codevalanche/workspaces/:param/conversations/:param/reactions", format!("{conversation}/reactions"), json!({"target": "answer:shape-contract-run", "emoji": "like", "on": true})),
        ("POST", "/api/codevalanche/workspaces/:param/conversations/:param/goals", format!("{conversation}/goals"), json!({"action": "set_goal", "objective": "Keep the shape"})),
    ];
    let mut answers = vec![
        ("POST", "/api/codevalanche/workspaces/:param/conversations", created.0, created.1),
        ("POST", "/api/codevalanche/workspaces/:param/conversations/:param/fork", status, forked),
    ];
    for (method, route, path, body) in writes {
        let (status, answer) = call(&ctx, &services, method, &path, &[], body);
        answers.push((method, route, status, answer));
    }
    if let Some(fork_id) = fork_id {
        let (status, answer) = call(&ctx, &services, "DELETE", &format!("{base}/conversations/{fork_id}"), &[], Value::Null);
        answers.push(("DELETE", "/api/codevalanche/workspaces/:param/conversations/:param", status, answer));
    }
    for (method, route, status, body) in answers {
        if (200..300).contains(&status) {
            document.insert(format!("{method} {route}"), json!({"status": status, "body": route_shape(&body)}));
        } else {
            eprintln!("not pinned: {method} {route} answered {status}: {body}");
        }
    }
    let encoded = format!("{}\n", serde_json::to_string_pretty(&document).unwrap());
    if let Ok(out) = std::env::var("S3_ROUTE_SHAPES_OUT") {
        std::fs::write(out, encoded).unwrap();
        return;
    }
    let committed = std::fs::read_to_string(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../contracts/workspace_route_shapes/conversations.json"),
    )
    .expect("missing contracts/workspace_route_shapes/conversations.json")
    .replace("\r\n", "\n");
    assert_eq!(encoded, committed, "a screen read changed shape or stopped answering: look at the screens that read it, then regenerate (see the comment above)");
}

struct Finished;
impl messages::RuntimeMessageEvidence for Finished {
    fn run_status(&self, _: &str, _: &str) -> Result<Option<String>> { Ok(Some("completed".into())) }
    fn terminal_settlement(&self, _: &str, _: &str, _: &str) -> Result<Option<messages::NativeSettlement>> { Ok(None) }
}

/// The sources, the proof and "Compare variants" under the Coordinator's answer
/// find their turn by the run saved with it. The entries a reopened chat reads
/// are kept as `tests/fixtures/coordinator-answer-entries.json`, which the
/// screen's own test (`tests/chat/coordinator-answer-sources-transcript.test.mts`)
/// draws. Regenerate with `COORDINATOR_ANSWER_ENTRIES_OUT=<that file>`.
#[test]
fn a_saved_answer_is_read_back_with_the_run_that_wrote_it() {
    let (_dir, ctx, services, wid) = screen_workspace();
    let base = format!("/api/codevalanche/workspaces/{wid}");
    let (_, chat) = call(&ctx, &services, "POST", &format!("{base}/conversations"), &[], json!({"title": "Coordinator"}));
    let cid = chat["conversation"]["id"].as_str().unwrap();
    // As `agents_owners_transcript::message` writes them; the first is from before answers kept their run.
    let row = |id: &str, role: &str, body: &str, at: &str, run: Option<&str>| {
        let model = "gpt-5.6-codex";
        let mut row = json!({"id": id, "conversationId": cid, "role": role, "title": if role == "user" { "Prompt" } else { model }, "body": body, "createdAt": at, "modelId": model});
        if let Some(run) = run { row["runId"] = json!(run) }
        serde_json::from_value::<messages::Message>(row).unwrap()
    };
    messages::append_runtime(&ctx, &wid, cid, &[
        row("older-answer", "assistant", "An older summary.", "2026-11-28T10:00:00.000Z", None),
        row("desktop-run-user:run_told", "user", "Where are we?", "2026-11-28T10:01:00.000Z", Some("run_told")),
        row("desktop-run-assistant:run_told", "assistant", "Both agents finished.", "2026-11-28T10:02:00.000Z", Some("run_told")),
    ], &Finished).unwrap();
    let (status, read) = call(&ctx, &services, "GET", &format!("{base}/conversation"), &[("conversationId", cid)], Value::Null);
    assert_eq!(status, 200, "{read}");
    let entries = read["report"]["entries"].to_string().replace(cid, "coord").replace(&wid, "w1");
    let encoded = format!("{}\n", serde_json::to_string_pretty(&serde_json::from_str::<Value>(&entries).unwrap()).unwrap());
    if let Ok(out) = std::env::var("COORDINATOR_ANSWER_ENTRIES_OUT") {
        std::fs::write(out, encoded).unwrap();
        return;
    }
    let kept = std::fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/coordinator-answer-entries.json")).unwrap();
    assert_eq!(encoded, kept.replace("\r\n", "\n"));
}

/// "Export as Markdown" asks for `entries=all`; a screen that does not still
/// gets the newest 80 and is told there are more.
#[test]
fn a_report_asked_for_whole_brings_every_message_in_order() {
    let (_dir, ctx, services, wid) = screen_workspace();
    let base = format!("/api/codevalanche/workspaces/{wid}");
    let (_, chat) = call(&ctx, &services, "POST", &format!("{base}/conversations"), &[], json!({"title": "Long"}));
    let cid = chat["conversation"]["id"].as_str().unwrap();
    let rows: Vec<Value> = (1..=205).map(|n| json!({"id": format!("m{n:03}"), "role": "user", "title": "Prompt", "body": format!("M{n}"),
        "createdAt": format!("2026-11-28T10:{:02}:{:02}.000Z", n / 60, n % 60)})).collect();
    let conversation = format!("{base}/conversations/{cid}");
    for page in rows.chunks(20) {
        let (status, saved) = call(&ctx, &services, "POST", &format!("{conversation}/messages"), &[], json!({"messages": page}));
        assert_eq!(status, 201, "{saved}");
    }
    let bodies = |query: &[(&str, &str)]| {
        let (status, read) = call(&ctx, &services, "GET", &format!("{conversation}/report"), query, Value::Null);
        assert_eq!(status, 200, "{read}");
        let report = &read["report"];
        let bodies: Vec<String> = report["entries"].as_array().unwrap().iter().map(|e| e["body"].as_str().unwrap().to_owned()).collect();
        (bodies, report["entryTotal"].as_u64().unwrap(), report["entriesTruncated"].as_bool().unwrap())
    };
    let every: Vec<String> = (1..=205).map(|n| format!("M{n}")).collect();
    assert_eq!(bodies(&[("entries", "all")]), (every.clone(), 205, false));
    assert_eq!(bodies(&[]), (every[125..].to_vec(), 205, true));
}
