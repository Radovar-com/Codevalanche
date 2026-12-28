//! Replays the recorded answers of the removed TypeScript run routes through today's code: a run read,
//! stopped, finished and steered, a pause for the subscription limit, a deleted chat's run, and the
//! project's own review decisions and undo.
include!("support/run_runtime.rs");
use codevalanche_agent_runtime::{
    http::{runs::service::RunsService, AgentRequest, RequestLease},
    workspace::{review, undo, BodyState},
    RuntimeClock,
};
#[path = "../../../../../tests/support/frozen.rs"]
mod frozen;
use frozen::Frozen;

macro_rules! recorded {
    ($name:literal) => {
        serde_json::from_str::<Value>(&frozen::on_this_system(include_str!(concat!("../../../../../tests/fixtures/fn3-agent-runtime/", $name)), "/fixture")).unwrap()
    };
}
fn list(value: &Value) -> &Vec<Value> {
    value.as_array().unwrap()
}
fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}
struct Admitted;
impl RequestLease for Admitted {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
struct Clock(String);
impl RuntimeClock for Clock {
    fn now(&self) -> String {
        self.0.clone()
    }
    fn unix_ms(&self) -> u64 {
        chrono::DateTime::parse_from_rfc3339(&self.0).unwrap().timestamp_millis() as u64
    }
}
/// The project folder of the recordings, and the deletions its chats' archive answers.
struct Project {
    owners: Arc<Owners>,
    deletions: Value,
    rows: Arc<Mutex<Vec<Value>>>,
}
impl ConversationOwner for Project {
    /// A record that cannot be read is an error, as the desktop's reader answers it
    /// (native_composition/frozen_archive_tests.rs replays the files themselves).
    fn archive_deletions(&self, _: &AgentContext, _: &RunScope) -> AgentResult<Vec<ArchiveDeletion>> {
        let unreadable = || AgentError::new(500, "workspace_archive_deletions_invalid", "workspace_archive_deletions_invalid");
        let read = |row: &Value| {
            let runs = row["runIds"].as_array().ok_or_else(unreadable)?;
            Ok(ArchiveDeletion { conversation_id: text(&row["conversationId"]).into(), run_ids: runs.iter().map(|id| text(id).into()).collect() })
        };
        self.deletions.as_array().ok_or_else(unreadable)?.iter().map(read).collect()
    }
    fn read_scope(&self, c: &AgentContext, w: &str, id: Option<&str>, key: Option<&str>) -> AgentResult<RunScope> {
        self.owners.read_scope(c, w, id, key)
    }
    fn resolve(&self, c: &AgentContext, w: &str, id: Option<&str>, key: Option<&str>) -> AgentResult<RunScope> {
        self.owners.resolve(c, w, id, key)
    }
    fn persist(&self, c: &AgentContext, w: &TranscriptWrite) -> AgentResult<()> {
        self.rows.lock().unwrap().push(json!({"id": w.message_id, "conversationId": w.scope.conversation_id, "role": w.role, "title": w.metadata["title"],
            "body": w.text, "createdAt": w.created_at, "modelId": w.metadata["modelId"]}));
        self.owners.persist(c, w)
    }
}
struct Desk {
    _temp: tempfile::TempDir,
    runtime: Arc<NativeRuntime>,
    ctx: AgentContext,
    /// The chat rows the runs wrote.
    rows: Arc<Mutex<Vec<Value>>>,
}
impl Desk {
    fn new(now: &str, deletions: Value) -> Self {
        let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required")).unwrap();
        let store = RuntimeStore::open(JournalConfig {
            root_dir: temp.path().join("journal"),
            owner_id: "fixture-owner".into(),
            external_key: None,
            created_at: now.into(),
        })
        .unwrap();
        let rows: Arc<Mutex<Vec<Value>>> = Arc::default();
        let mut services = fixture_services(temp.path());
        services.conversations = Arc::new(Project { owners: Arc::new(Owners { log: Arc::default(), root: frozen::here("/fixture").into() }), deletions, rows: rows.clone() });
        let runtime = NativeRuntime::new(store, services, Arc::new(Clock(now.into())));
        let folder: std::path::PathBuf = temp.path().into();
        let projects = codevalanche_projects::ProjectsContext {
            storage_root: folder.clone(),
            profile_dir: folder.clone(),
            home_dir: folder,
            tenant_id: "tenant_fixture".into(),
            owner_id: "fixture-user".into(),
            now: now.into(),
            authorization: None,
        };
        Self { _temp: temp, runtime, ctx: AgentContext { projects, request_id: "request_fixture".into(), now: now.into() }, rows }
    }
    fn journal(&self, kind: &str, payload: &Value) {
        self.runtime.store.append("run_fixture", kind, payload, &self.ctx.now).unwrap();
    }
    fn ask(&self, method: &str, run: &str, tail: &str, query: &[(String, String)], body: BodyState) -> Value {
        let tail = if tail.is_empty() { String::new() } else { format!("/{tail}") };
        let request = AgentRequest {
            method: method.into(),
            path: format!("/api/codevalanche-desktop/agent/runs/{run}{tail}"),
            query: query.iter().rev().cloned().collect(),
            query_pairs: query.to_vec(),
            headers: Default::default(),
            body,
            cancelled: Default::default(),
        };
        let reply = RunsService::new(self.runtime.clone()).dispatch(&self.ctx, &request, &Admitted).unwrap();
        json!({"status": reply.status, "headers": reply.headers, "body": serde_json::from_slice::<Value>(&reply.body).unwrap()})
    }
}
/// What an answer says today beside everything it said when it was recorded.
const ADDED: [(&str, &str, &str); 5] = [
    ("/state", "turnModel", "the model the agent itself reported for the turn"),
    ("/state", "stopBoundary", "how far a Stop got, so that the screen need not guess it"),
    ("/runtimeTruth", "snapshotCache", "whether the start used the saved state of the journal"),
    ("/codevalancheRun/projection", "lifecycle", "the run's end read once in Rust, not from several fields on the screen"),
    ("", "stoppedRunId", "which run a Stop ended"),
];
/// The answer without the added facts; each one taken away is noted in `seen`.
fn recorded_facts(frozen: &Value, mut native: Value, seen: &mut std::collections::BTreeSet<&'static str>) -> Value {
    for (place, key, _) in ADDED {
        let told = frozen.pointer(place).is_some_and(|part| part.get(key).is_some());
        if let Some(part) = native.pointer_mut(place).and_then(Value::as_object_mut).filter(|_| !told) {
            if part.shift_remove(key).is_some() {
                seen.insert(key);
            }
        }
    }
    native
}
/// A whole journal row travels packed, with its size and digest: the recorded folder inside it is
/// written as this system writes it, and the size and digest are those of that row.
fn packed_here(mut answer: Value) -> Value {
    use base64::Engine;
    use sha2::Digest;
    let base64 = base64::engine::general_purpose::STANDARD;
    let digest = |bytes: &[u8]| format!("{:x}", sha2::Sha256::digest(bytes));
    if let Some(detail) = answer.get_mut("detail").filter(|detail| detail["complete"] == true && detail["offset"] == 0) {
        let recorded = String::from_utf8(base64.decode(text(&detail["chunk"])).unwrap()).unwrap();
        assert_eq!((&detail["sha256"], &detail["totalBytes"]), (&json!(digest(recorded.as_bytes())), &json!(recorded.len())));
        let row = frozen::on_this_system(&recorded, "/fixture");
        detail["chunk"] = json!(base64.encode(&row));
        detail["sha256"] = json!(digest(row.as_bytes()));
        detail["totalBytes"] = json!(row.len());
        detail["nextOffset"] = json!(row.len());
    }
    answer
}
/// The recorded journal's own start of a run.
fn started() -> Value {
    list(&recorded!("runs-route-node.json")["events"])[0]["payload"].clone()
}

#[test]
fn every_frozen_run_route_answers_the_same() {
    let fixture = recorded!("runs-route-node.json");
    let desk = Desk::new(text(&fixture["now"]), json!([]));
    for event in list(&fixture["events"]) {
        desk.journal(text(&event["kind"]), &event["payload"]);
    }
    let (mut out, mut added) = (Frozen::default(), Default::default());
    for (index, case) in list(&fixture["cases"]).iter().enumerate() {
        let (method, tail) = (text(&case["method"]), text(&case["tail"]));
        let pairs = case["query"].as_array().into_iter().flatten();
        let query: Vec<(String, String)> = pairs.map(|pair| (text(&pair[0]).into(), text(&pair[1]).into())).collect();
        let body = match case["raw"].as_str().map(serde_json::from_str) {
            None => BodyState::Absent,
            Some(Ok(value)) => BodyState::Json(value),
            Some(Err(_)) => BodyState::Malformed,
        };
        let mut native = desk.ask(method, text(&case["runId"]), tail, &query, body);
        let mut case = case.clone();
        case["body"] = packed_here(case["body"].take());
        native["body"] = recorded_facts(&case["body"], native["body"].take(), &mut added);
        for part in ["status", "headers", "body"] {
            out.fields(&format!("{index} {method} {tail} {part}"), case.get(part), native.get(part));
        }
    }
    out.same();
    assert_eq!(added.len(), ADDED.len(), "an added fact is told nowhere: {added:?}");
}

#[test]
fn every_frozen_run_action_answers_the_same() {
    let fixture = recorded!("run-api-actions-node.json");
    let mut out = Frozen::default();
    for case in list(&fixture["cases"]) {
        let (name, now) = (text(&case["name"]), text(&fixture["now"]));
        let desk = Desk::new(now, json!([]));
        let mut start = started();
        start["goal"] = Value::Null;
        desk.journal("run.started", &start);
        match case["setup"].as_str() {
            Some("tool") => desk.journal(
                "tool.requested",
                &json!({"toolCallId":"tool_fixture","capabilityId":"fs.read_file","providerId":"fixture","input":{"relativePath":"file.txt"},"cancelPolicy":"boundary_only"}),
            ),
            Some("cancel") => {
                desk.runtime.cancel(&desk.ctx, "run_fixture", "user").unwrap();
            }
            _ => {}
        }
        let before = desk.runtime.store.read_run("run_fixture").unwrap().len();
        let message = json!({"id":"request_fixture","timestamp":now,"payload":case["payload"]});
        let reply = desk.ask("POST", "run_fixture", "", &[], BodyState::Json(message));
        let native = recorded_facts(&case["response"], reply["body"].clone(), &mut Default::default());
        out.fields(name, Some(&case["response"]), Some(&native));
        let events = desk.runtime.store.read_run("run_fixture").unwrap();
        let tail: Vec<Value> = events[before..].iter().map(|event| json!({"kind": event["kind"], "payload": event["payload"]})).collect();
        out.fields(&format!("{name} journal"), Some(&case["tail"]), Some(&json!(tail)));
    }
    out.same();
}

#[test]
fn every_frozen_deleted_chat_closes_its_runs() {
    let mut out = Frozen::default();
    for case in list(&recorded!("run-archive-node.json")["cases"]) {
        let desk = Desk::new("2026-10-29T13:00:00.000Z", case["records"].clone());
        desk.journal("run.started", &started());
        let native = match desk.runtime.authorize_run(&desk.ctx, "run_fixture") {
            Ok(_) => json!({"ok": true, "workspaceId": "workspace_fixture"}),
            Err(error) => json!({"ok": false, "error": error.code}),
        };
        out.row(text(&case["name"]), &case["expected"], &native);
    }
    out.same();
}

#[test]
fn every_frozen_limit_pause_is_tried_again_the_same() {
    let mut out = Frozen::default();
    for case in list(&recorded!("run-quota-flow-node.json")["cases"]) {
        let native = match quota_flow::retry_source(&case["state"], &case["checkpoint"]) {
            Ok((source, existing)) => json!({"source": source["toolCallId"], "existing": existing}),
            Err(error) => json!({"error": error.code}),
        };
        out.row(text(&case["variant"]), &case["expected"], &native);
    }
    out.same();
}

/// The proof is what the agent's acceptance writes; the receipt and the chat row are made from it, as
/// after a restart between the acceptance and the row.
#[test]
fn the_frozen_steer_leaves_the_same_proof_receipt_and_row() {
    let fixture = recorded!("run-steer-flow-node.json");
    let of = |key: &str| text(&fixture[key]);
    let (evidence, receipt, row) = (&fixture["evidence"], &fixture["receipt"], &fixture["projection"]["messages"][0]);
    let native = acceptance_evidence(&fixture["scope"], of("message"), text(&evidence["source"]), of("nativeSessionId"), fixture["turnId"].as_str(), of("deliveredAt"));
    let mut out = Frozen::default();
    out.fields("evidence", Some(evidence), Some(&native));

    let desk = Desk::new(text(&receipt["createdAt"]), json!([]));
    let mut start = started();
    start["engine"] = json!({"selectedModelId": row["modelId"], "modelChoice": {"harnessId": receipt["native"]["harnessId"]}});
    desk.journal("run.started", &start);
    let tool = json!({"toolCallId":"tool_fixture","capabilityId":"external_agent.run","providerId":"external-agent"});
    let with = |more: Value| {
        let mut payload = tool.clone();
        payload.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        payload
    };
    desk.journal("tool.requested", &with(json!({"input":{"prompt":"Go"},"cancelPolicy":"boundary_only"})));
    desk.journal("evidence.added", &with(json!({"kind":"artifact","content":native.to_string()})));
    let ask = json!({"action":"reconcile","messageId":fixture["scope"]["intentId"],"message":fixture["message"]});
    let told = desk.runtime.steer(&desk.ctx, "run_fixture", &ask).unwrap();
    assert_eq!(told["status"], "accepted", "{told}");
    for part in ["scope", "message", "createdAt"] {
        out.row(&format!("receipt {part}"), &receipt[part], &told["receipt"][part]);
    }
    for part in ["harnessId", "acceptedAt"] {
        out.row(&format!("receipt {part}"), &receipt["native"][part], &told["receipt"]["native"][part]);
    }
    let written = desk.rows.lock().unwrap().clone();
    out.fields("row", Some(&json!([row])), Some(&json!(written)));
    out.same();
}

#[test]
fn every_frozen_review_and_undo_answers_the_same() {
    let fixture = recorded!("workspace-writes-node.json");
    let desk = Desk::new(text(&fixture["now"]), json!([]));
    let projects = &desk.ctx.projects;
    let created = codevalanche_projects::registry::handle(projects, "POST", None, &Default::default(), &json!({"name":"Fixture"})).unwrap();
    let manifest = &created["workspace"];
    let project = text(&manifest["id"]);
    // Ids are random: each recorded one stands for the one made at the same step.
    let mut ids = vec![(text(&fixture["workspaceId"]).to_owned(), project.to_owned())];
    fn swap(value: &Value, ids: &[(String, String)]) -> Value {
        let text = ids.iter().fold(value.to_string(), |text, (recorded, made)| text.replace(recorded.as_str(), made));
        serde_json::from_str(&text).unwrap()
    }
    let mut out = Frozen::default();
    for (index, case) in list(&fixture["reviewCases"]).iter().enumerate() {
        let (_, native) = review::write(projects, manifest, &swap(&case["request"], &ids)).unwrap();
        ids.push((text(&case["result"]["id"]).to_owned(), text(&native["id"]).to_owned()));
        out.fields(&format!("review {index}"), Some(&swap(&case["result"], &ids)), Some(&native));
    }
    out.fields("decisions", Some(&swap(&fixture["decisions"], &ids)), Some(&review::read(projects, manifest).unwrap()));
    let history = projects.metadata_root(manifest).unwrap().join(".creator/operation-history.json");
    for (index, case) in list(&fixture["undoCases"]).iter().enumerate() {
        if let Some(revision) = case["result"].get("operationRevision") {
            out.row(&format!("undo {index} revision"), revision, &json!(undo::selection_revision(list(&case["entries"]))));
        }
        let entries = swap(&case["entries"], &ids);
        std::fs::write(&history, json!({"version":1,"entries":entries}).to_string()).unwrap();
        let native = undo::plan(projects, manifest, case["runId"].as_str()).unwrap();
        // The revision is a digest of the entries, project id included.
        let mut expected = case["result"].clone();
        if expected.get("operationRevision").is_some() {
            expected["operationRevision"] = json!(undo::selection_revision(list(&entries)));
        }
        out.fields(&format!("undo {index}"), Some(&expected), Some(&native));
    }
    out.same();
}
