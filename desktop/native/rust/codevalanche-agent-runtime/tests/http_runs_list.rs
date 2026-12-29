// GET /agent/runs and GET /agent/running against the retained Node owners
// (the retired runs-list oracle).
#[path = "support/agent_message_wire.rs"]
mod agent_message_wire;
#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}
use codevalanche_agent_runtime::{
    http::{
        response::AgentResponse,
        runs::{history, service::RunsService},
        AgentRequest, RequestLease,
    },
    workspace::BodyState,
    runtime::NativeRuntime,
    AgentContext, AgentResult,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{atomic::AtomicBool, Arc},
};

const RUNS: &str = "/api/codevalanche-desktop/agent/runs";
const RUNNING: &str = "/api/codevalanche-desktop/agent/running";

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
struct FixedClock(String);
impl codevalanche_agent_runtime::RuntimeClock for FixedClock {
    fn now(&self) -> String {
        self.0.clone()
    }
    fn unix_ms(&self) -> u64 {
        chrono::DateTime::parse_from_rfc3339(&self.0)
            .unwrap()
            .timestamp_millis() as u64
    }
}
fn node() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/runs-list-node.json"
    ))
    .unwrap()
}
fn replace_root(value: &mut Value, from: &str, to: &str) {
    match value {
        Value::String(s) => *s = s.replace(from, to),
        Value::Array(a) => a.iter_mut().for_each(|v| replace_root(v, from, to)),
        Value::Object(o) => o.values_mut().for_each(|v| replace_root(v, from, to)),
        _ => {}
    }
}
fn get(path: &str, query: &[(&str, String)], headers: &[(&str, &str)]) -> AgentRequest {
    let pairs: Vec<(String, String)> = query.iter().map(|(k, v)| ((*k).into(), v.clone())).collect();
    let mut first = BTreeMap::new();
    for (k, v) in &pairs {
        first.entry(k.clone()).or_insert(v.clone());
    }
    AgentRequest {
        method: "GET".into(),
        path: path.into(),
        query: first,
        query_pairs: pairs,
        headers: headers.iter().map(|(k, v)| ((*k).into(), (*v).into())).collect(),
        body: BodyState::Absent,
        cancelled: Arc::new(AtomicBool::new(false)),
    }
}
fn body(response: &AgentResponse) -> Value {
    serde_json::from_slice(&response.body).unwrap()
}

/// The shared runtime fixture (its own non-terminal run in the temp root),
/// the oracle's terminal runs in that root, and one run in a root this
/// caller is not authorized for.
fn fixture(clock: Option<&str>) -> (tempfile::TempDir, tempfile::TempDir, Arc<NativeRuntime>, AgentContext, String) {
    let f = node();
    let (temp, mut runtime, ctx, run, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    if let Some(now) = clock {
        Arc::get_mut(&mut runtime).unwrap().clock = Arc::new(FixedClock(now.into()));
    }
    let root = temp.path().to_str().unwrap().to_owned();
    for event in f["events"].as_array().unwrap() {
        let mut payload = event["payload"].clone();
        replace_root(&mut payload, "local:/fixture", &format!("local:{root}"));
        runtime
            .store
            .append(event["runId"].as_str().unwrap(), event["kind"].as_str().unwrap(), &payload, event["ts"].as_str().unwrap())
            .unwrap();
    }
    let elsewhere =
        tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let mut start = f["events"][0]["payload"].clone();
    start["workspace"]["rootRef"] = json!(format!("local:{}", elsewhere.path().display()));
    start["workspace"]["id"] = json!("workspace_elsewhere");
    runtime.store.append("run_foreign", "run.started", &start, f["now"].as_str().unwrap()).unwrap();
    (temp, elsewhere, runtime, ctx, run)
}

#[test]
fn run_history_lists_this_tenants_runs_in_node_order_with_node_filters() {
    let f = node();
    let (temp, _elsewhere, runtime, ctx, fixture_run) = fixture(None);
    // Live work: a worker of this process holds the run's lease. Without it, a
    // run admitted days ago whose tool never started is closed on read (Node's
    // start-grace rule) and is no longer live work.
    let leases = codevalanche_agent_durable_writer::worker_leases::WorkerLeases::current(
        runtime.store.journal_root(),
    )
    .unwrap();
    leases
        .claim(&fixture_run, "owner", "runtime", &runtime.clock.now())
        .unwrap();
    let lease = leases.path(&fixture_run).unwrap();
    let mut held: Value = serde_json::from_str(&std::fs::read_to_string(&lease).unwrap()).unwrap();
    held["expiresAt"] = json!("2099-01-01T00:00:00.000Z");
    std::fs::write(&lease, held.to_string()).unwrap();
    let root = temp.path().to_str().unwrap().to_owned();
    let service = RunsService::new(runtime.clone());
    for list in f["lists"].as_array().unwrap() {
        let query: Vec<(&str, String)> = list["query"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str().unwrap().replace("/fixture", &root)))
            .collect();
        let response = service.dispatch(&ctx, &get(RUNS, &query, &[]), &Lease).expect("native runs list");
        assert_eq!(response.status, 200, "{list}");
        assert_eq!(
            json!(response.headers),
            json!({"cache-control":"no-store, max-age=0","content-type":"application/json"})
        );
        let mut observed = body(&response);
        assert_eq!(observed["ok"], true);
        let runs = observed["runs"].as_array_mut().unwrap();
        // The fixture's own run is live work in the same root: admitted and
        // reconciled first, then listed whenever its filters match.
        let wanted = list["query"]["workspaceRoot"].as_str().map_or(true, |r| r.starts_with("/fixture"))
            && list["query"]["capabilityId"].as_str().map_or(true, |c| c == "external_agent.run");
        let position = runs.iter().position(|r| r["runId"] == json!(fixture_run));
        // (Its journal is the fixture's day before, so it sorts last.)
        assert_eq!(position, wanted.then(|| runs.len() - 1), "{list}");
        runs.retain(|r| r["runId"] != json!(fixture_run));
        assert!(runs.iter().all(|r| r["runId"] != "run_foreign"), "a foreign root is never listed");
        replace_root(&mut observed, &root, "/fixture");
        assert_eq!(observed["runs"], list["runs"], "{}", list["query"]);
    }
    // The live run was reconciled before its row was read, and its row is the
    // owner's row over what the journal holds now.
    let response = service.dispatch(&ctx, &get(RUNS, &[], &[]), &Lease).unwrap();
    let listed = body(&response);
    let live = listed["runs"].as_array().unwrap().iter().find(|r| r["runId"] == json!(fixture_run)).unwrap().clone();
    let events: Vec<Value> = runtime.store.read_run(&fixture_run).unwrap();
    assert_eq!(live, history::row(&events).unwrap()["item"]);

    // Owner, 8 Nov 2026: rows are kept between requests and refreshed by a
    // run's event count. A run started after a list appears on the next one,
    // with the row its events give, and the rest of the answer is unchanged.
    let before = listed["runs"].as_array().unwrap().len();
    let mut start = f["events"][0]["payload"].clone();
    replace_root(&mut start, "local:/fixture", &format!("local:{root}"));
    runtime.store.append("run_after_list", "run.started", &start, f["now"].as_str().unwrap()).unwrap();
    let again = body(&service.dispatch(&ctx, &get(RUNS, &[], &[]), &Lease).unwrap());
    let rows = again["runs"].as_array().unwrap();
    assert_eq!(rows.len(), before + 1);
    let added = rows.iter().find(|r| r["runId"] == "run_after_list").expect("the new run is listed");
    let events: Vec<Value> = runtime.store.read_run("run_after_list").unwrap();
    assert_eq!(*added, history::row(&events).unwrap()["item"]);
    let mut without = again.clone();
    without["runs"].as_array_mut().unwrap().retain(|r| r["runId"] != "run_after_list");
    assert_eq!(without["runs"], listed["runs"]);
}

#[test]
fn native_run_history_keeps_diff_presentation_and_reports_lifecycle_through_settlement() {
    use codevalanche_agent_durable_writer::worker_leases::WorkerLeases;
    use codevalanche_agent_runtime::runtime::{diffs::settled_decision, operations::append_tool};

    let (temp, runtime, ctx, run, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    let now = runtime.clock.now();
    let events = runtime.store.read_run(&run).unwrap();
    assert_eq!(events[0]["payload"]["nativeRunBinding"]["runId"], run);
    let request = &events
        .iter()
        .find(|event| event["kind"] == "tool.requested")
        .unwrap()["payload"];
    let owner = request["operation"]["ownerId"].as_str().unwrap();
    let instance = request["operation"]["runtimeInstanceId"].as_str().unwrap();
    WorkerLeases::current(runtime.store.journal_root())
        .unwrap()
        .claim(&run, owner, instance, &now)
        .unwrap();
    let tool = json!({
        "toolCallId": request["toolCallId"],
        "capabilityId": request["capabilityId"],
        "providerId": request["providerId"],
    });
    append_tool(&runtime.store, &run, "tool.started", &tool, &now, owner, instance).unwrap();
    let mut resolved = tool.clone();
    resolved["output"] = json!({
        "assistantMessage": "Updated the manifest.",
        "worktreePath": temp.path(),
        "diffArtifact": {
            "artifactId": "fixture_diff",
            "format": "unified_diff",
            "content": "diff --git a/manifest.txt b/manifest.txt\n--- a/manifest.txt\n+++ b/manifest.txt\n@@ -1 +1 @@\n-before\n+after\n",
        },
    });
    append_tool(&runtime.store, &run, "tool.resolved", &resolved, &now, owner, instance).unwrap();
    let output = &resolved["output"];
    let decision = settled_decision(tool["toolCallId"].as_str().unwrap(), &output["diffArtifact"], output);
    runtime.store.append(&run, "external_diff.decided", &decision, &now).unwrap();

    let service = RunsService::new(runtime.clone());
    let read_row = || {
        let response = service.dispatch(&ctx, &get(RUNS, &[], &[]), &Lease).expect("native runs list");
        assert_eq!(response.status, 200);
        body(&response)["runs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["runId"] == run.as_str())
            .expect("the admitted run is listed")
            .clone()
    };
    let active = read_row();
    assert_eq!(active["status"], "external_diff_decided");
    let listed = service.dispatch(&ctx, &get(RUNS, &[], &[]), &Lease).unwrap();
    assert_eq!(active["nativeRunStatus"], "running", "the diff precedes run.finished");
    let contract = agent_message_wire::contract();
    let running_list = || {
        let response = service.dispatch(&ctx, &get(RUNNING, &[], &[]), &Lease).expect("native running list");
        assert_eq!(response.status, 200);
        let payload = body(&response);
        agent_message_wire::assert_payload(
            "runs.running.response",
            &contract["operations"]["runs.running"]["response"],
            &payload,
        );
        payload
    };
    let running_row = |payload: &Value| {
        payload["runs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["runId"] == run.as_str())
            .cloned()
    };
    let working = running_list();
    let running = running_row(&working).expect("the signed run remains listed until run.finished");
    assert_eq!(running["status"], active["nativeRunStatus"]);
    assert_eq!(running["summary"], active["summary"]);
    let legacy = history::running(
        &runtime.store.read_run(&run).unwrap(), runtime.clock.unix_ms() as i64, true,
    ).unwrap();
    assert_eq!(legacy["items"], json!([]), "the legacy presentation keeps its existing eligibility");

    runtime.store
        .append(&run, "run.finished", &json!({"reason":"external_agent_conversation_completed"}), &now)
        .unwrap();
    let finished = read_row();
    assert_eq!(finished["status"], "external_diff_decided");
    assert_eq!(finished["nativeRunStatus"], "finished");
    assert_eq!(finished["lastSeq"].as_u64(), active["lastSeq"].as_u64().map(|seq| seq + 1));
    let settled = running_list();
    assert!(running_row(&settled).is_none(), "the signed run leaves Running work after run.finished");
    agent_message_wire::studio_peer("running", &json!({"input": [working, settled]}));
    agent_message_wire::studio_peer("screen", &json!({"runId":run, "input":[{
        "method":"GET", "path":RUNS, "status":listed.status, "body":body(&listed)
    }]}));

    let before_reload = service.history_runs_read_from_journal();
    service.forget_history_kept_in_memory();
    assert_eq!(read_row(), finished, "the signed disk cache preserves both statuses");
    assert_eq!(service.history_runs_read_from_journal(), before_reload);
}

#[test]
fn run_history_projects_only_signed_native_attachment_delivery() {
    use codevalanche_agent_runtime::runtime::accepted_material::{delivery_evidence, input_digest};
    use codevalanche_agent_runtime::runtime::operations::append_tool;
    use sha2::{Digest, Sha256};

    let (_temp, runtime, ctx, fixture_run, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    let fixture_events = runtime.store.read_run(&fixture_run).unwrap();
    let mut start = fixture_events[0]["payload"].clone();
    let fixture_request = fixture_events
        .iter()
        .find(|event| event["kind"] == "tool.requested")
        .unwrap();
    let operation = &fixture_request["payload"]["operation"];
    let owner = operation["ownerId"].as_str().unwrap();
    let instance = operation["runtimeInstanceId"].as_str().unwrap();
    let choice = json!({"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"});
    start["engine"]["modelChoice"] = choice.clone();
    let append = |run: &str, kind: &str, payload: &Value| {
        runtime.store.append(run, kind, payload, &ctx.now)
            .unwrap_or_else(|error| panic!("{run} {kind}: {error:?}"));
    };
    let append_tool_event = |run: &str, kind: &str, payload: &Value| {
        append_tool(&runtime.store, run, kind, payload, &ctx.now, owner, instance)
            .unwrap_or_else(|error| panic!("{run} {kind}: {error:?}"));
    };
    let evidence = |tool: &str, content: String| {
        json!({"kind":"artifact","toolCallId":tool,"capabilityId":"external_agent.run","providerId":"external-agent","content":content})
    };
    let digest = |content: &str| format!("{:x}", Sha256::digest(content.as_bytes()));
    let input = json!({"prompt":"synthetic","attachmentBatchId":"b1","attachmentIds":["a1"],"modelChoice":choice});
    for (run, confirmation) in [
        ("confirmed", "valid"),
        ("confirmed_then_failed", "valid"),
        ("saved_only", "absent"),
        ("wrong_receipt", "mismatch"),
        ("unsigned_receipt", "unsigned"),
    ] {
        append(run, "run.started", &start);
        let tool = format!("external_{run}");
        append_tool_event(run, "tool.requested", &json!({
            "toolCallId": tool, "capabilityId": "external_agent.run", "providerId": "external-agent",
            "input": input,
        }));
        let scope = json!({
            "tenantId":ctx.projects.tenant_id,"userId":start["actor"]["id"],"workspaceId":start["workspace"]["id"],
            "conversationId":start["workspace"]["conversationId"],"runId":run,"messageId":tool,"batchId":"b1",
            "driverId":"opaque","modelId":"opaque","connectionId":"fixture","harnessId":"claude-code","harnessConnectionId":null,
        });
        let attachments = json!([{"id":"a1","batchId":"b1","fileName":"image.png","mimeType":"image/png","kind":"image","sizeBytes":3,"sha256":"a".repeat(64)}]);
        let mut snapshot = json!({"format":"codevalanche.accepted_attachments.v1","scope":scope,"attachments":attachments});
        snapshot["digest"] = json!(digest(&codevalanche_projects::fs::json_stringify(&snapshot, false)));
        let mut checkpoint = json!({
            "format":"codevalanche.attachment_manifest_checkpoint.v1","phase":"prepared","snapshot":snapshot,
            "actorId":start["actor"]["id"],"workspaceRootRef":start["workspace"]["rootRef"],
            "requestedInputDigest":input_digest(&input),"observedAt":ctx.now,"deliveryEvidenceDigest":null,
        });
        let prepared = runtime.store.sign_accepted_attachment_manifest(&checkpoint).unwrap();
        append(run, "evidence.added", &evidence(&tool, prepared.to_string()));
        if confirmation != "absent" {
            let delivered = delivery_evidence(&snapshot, true);
            append(run, "evidence.added", &evidence(&tool, delivered.clone()));
            checkpoint["phase"] = json!("delivered");
            checkpoint["deliveryEvidenceDigest"] = json!(digest(if confirmation == "mismatch" { "other receipt" } else { &delivered }));
            let mut signed = runtime.store.sign_accepted_attachment_manifest(&checkpoint).unwrap();
            if confirmation == "unsigned" {
                signed["proof"]["mac"] = json!("0".repeat(64));
            }
            append(run, "evidence.added", &evidence(&tool, signed.to_string()));
        }
        if run == "confirmed_then_failed" {
            append_tool_event(run, "tool.failed", &json!({
                "toolCallId": tool, "capabilityId": "external_agent.run", "providerId": "external-agent",
                "error": { "code": "fixture_failure", "message": "fixture failure" },
            }));
            append(run, "run.failed", &json!({"reason":"fixture failure"}));
        } else {
            append_tool_event(run, "tool.resolved", &json!({
                "toolCallId": tool, "capabilityId": "external_agent.run", "providerId": "external-agent",
                "output": {},
            }));
            append(run, "run.finished", &json!({"summary":"completed"}));
        }
    }
    let service = RunsService::new(runtime.clone());
    let read = || body(&service.dispatch(&ctx, &get(RUNS, &[], &[]), &Lease).unwrap());
    let first = read();
    assert_eq!(first["ok"], true, "{first}");
    let rows = first["runs"].as_array().unwrap();
    let row = |id| rows.iter().find(|row| row["runId"] == id).unwrap();
    for proved in ["confirmed", "confirmed_then_failed"] {
        assert_eq!(row(proved)["confirmedAttachments"], json!([{"id":"a1","batchId":"b1"}]));
    }
    for unproved in ["saved_only", "wrong_receipt", "unsigned_receipt"] {
        assert!(row(unproved).get("confirmedAttachments").is_none(), "{unproved}");
    }
    assert_eq!(read(), first, "the existing history cache retains the same facts");
}

#[test]
fn running_answers_only_what_it_can_join_and_revalidates_with_node_validator() {
    let f = node();
    let now = chrono::DateTime::from_timestamp_millis(f["nowMs"].as_i64().unwrap())
        .unwrap()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string();
    let (_temp, _elsewhere, runtime, ctx, fixture_run) = fixture(Some(&now));
    let service = RunsService::new(runtime.clone());
    // A visible live row has a project root: Node labels such rows from that
    // project's automation ledger, now read natively. This fixture workspace
    // has no registry manifest, so its ledger is unreadable and the row keeps
    // its conversation origin (Node drops the badge, never the row).
    let response = service.dispatch(&ctx, &get(RUNNING, &[], &[]), &Lease).expect("answered natively");
    assert_eq!(response.status, 200);
    let answered = body(&response);
    let row = answered["runs"].as_array().unwrap().iter().find(|r| r["runId"] == json!(fixture_run)).unwrap().clone();
    assert_eq!((row["origin"].clone(), row["automationId"].clone()), (json!("conversation"), Value::Null));
    let mut late = ctx.clone();
    late.now = now.clone();
    late.projects.now = now.clone();
    runtime.cancel(&late, &fixture_run, "user_requested").unwrap();
    assert!(runtime.store.read_run(&fixture_run).unwrap().iter().any(|e| e["kind"] == "run.cancelled"));
    // Seven runs, one live (the foreign one, which this caller never sees).
    let expected = &f["answers"][1];
    let response = service.dispatch(&ctx, &get(RUNNING, &[], &[]), &Lease).expect("answered");
    assert_eq!(response.status, 200);
    assert_eq!(String::from_utf8(response.body.clone()).unwrap(), expected["body"].as_str().unwrap());
    assert_eq!(
        json!(response.headers),
        json!({"cache-control":"no-store, max-age=0","content-type":"application/json","etag":expected["etag"]})
    );
    let etag = expected["etag"].as_str().unwrap();
    let padded = format!(" {etag} ");
    let response = service.dispatch(&ctx, &get(RUNNING, &[], &[("if-none-match", &padded)]), &Lease).unwrap();
    assert_eq!(json!(response.status), expected["revalidated"]);
    assert!(response.body.is_empty());
    assert_eq!(json!(response.headers), json!({"cache-control":"no-store, max-age=0","etag":etag}));
    let weak = format!("W/{etag}");
    let response = service.dispatch(&ctx, &get(RUNNING, &[], &[("if-none-match", &weak)]), &Lease).unwrap();
    assert_eq!(json!(response.status), expected["weak"]);
    // The validator over rows drops exactly the two clock-derived fields.
    for answer in f["answers"].as_array().unwrap() {
        let stringify = |v: &Value| serde_json::to_string(v).unwrap();
        assert_eq!(history::running_etag(&answer["payload"], &stringify), answer["etag"].as_str().unwrap());
        assert_eq!(stringify(&answer["payload"]), answer["body"].as_str().unwrap());
    }
}

#[test]
fn running_keeps_the_journal_revision_of_the_current_native_approval() {
    use codevalanche_agent_runtime::{JournalConfig, RuntimeStore};

    let (temp, runtime, ctx, run, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    let now = runtime.clock.now();
    let events = runtime.store.read_run(&run).unwrap();
    let tool = &events.iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"];
    let approval = json!({
        "approvalId": "fixture_approval",
        "scope": "remote.execute",
        "toolCallId": tool["toolCallId"],
        "capabilityId": tool["capabilityId"],
        "providerId": tool["providerId"],
        "boundary": "run",
        "nativeRequest": {"harnessId": "codex", "method": "fixture.request"},
    });
    let mut rejection = approval.clone();
    rejection["grant"] = json!("deny");
    let append = |kind: &str, payload: &Value| runtime.store.append(&run, kind, payload, &now).unwrap();
    let service = RunsService::new(runtime.clone());
    let read = |service: &RunsService| {
        let response = service.dispatch(&ctx, &get(RUNNING, &[], &[]), &Lease).unwrap();
        assert_eq!(response.status, 200);
        let etag = response.headers.get("etag").unwrap().clone();
        let row = body(&response)["runs"].as_array().unwrap().iter()
            .find(|row| row["runId"] == run.as_str()).unwrap().clone();
        (row, etag)
    };

    assert!(read(&service).0.get("attentionRevision").is_none());
    let first = append("approval.requested", &approval);
    let (initial, initial_etag) = read(&service);
    assert_eq!(initial["status"], "waiting_remote_approval");
    assert_eq!(initial["attentionId"], approval["approvalId"]);
    assert_eq!(initial["attentionRevision"], first["seq"]);

    append("approval.rejected", &rejection);
    let second = append("approval.requested", &approval);
    append("run.checkpointed", &json!({}));
    let (replacement, replacement_etag) = read(&service);
    assert_eq!(replacement["status"], initial["status"]);
    assert_eq!(replacement["attentionId"], initial["attentionId"]);
    assert_ne!(replacement["attentionRevision"], initial["attentionRevision"]);
    assert_eq!(replacement["attentionRevision"], second["seq"]);
    assert_ne!(replacement["attentionRevision"], replacement["lastSeq"]);
    assert_ne!(replacement_etag, initial_etag);
    assert!(replacement.get("attentionCount").is_none(), "one approval waits");

    // An older approval of the same turn waits beside the latest: its end is seen on the row.
    let mut older = approval.clone();
    older["approvalId"] = json!("fixture_older");
    append("approval.requested", &older);
    let both = read(&service).0;
    assert_eq!((&both["attentionId"], &both["attentionCount"]), (&json!("fixture_older"), &json!(2)));
    older["grant"] = json!("deny");
    append("approval.rejected", &older);
    assert!(read(&service).0.get("attentionCount").is_none());

    let unsigned_root = temp.path().join("unsigned-journal");
    std::fs::create_dir(&unsigned_root).unwrap();
    let lines = runtime.store.read_run(&run).unwrap().iter().map(Value::to_string).collect::<Vec<_>>();
    std::fs::write(unsigned_root.join("events.jsonl"), lines.join("\n") + "\n").unwrap();
    let unsigned = RuntimeStore::open(JournalConfig {
        root_dir: unsigned_root,
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: now.clone(),
    }).unwrap();
    assert_eq!(unsigned.runtime_truth().unwrap()["verification"]["verified"], false);
    let unsigned_service = RunsService::new(NativeRuntime::new(
        unsigned, runtime_fixture::fixture_services(temp.path()), runtime.clock.clone(),
    ));
    let (unsigned_row, _) = read(&unsigned_service);
    assert_eq!(unsigned_row["status"], replacement["status"]);
    assert_eq!(unsigned_row["attentionId"], replacement["attentionId"]);
    assert!(unsigned_row.get("attentionRevision").is_none(), "unsigned history cannot attest the revision");

    append("approval.rejected", &rejection);
    assert!(read(&service).0.get("attentionRevision").is_none());
    let mut unknown = approval;
    unknown["scope"] = json!("fixture.unknown");
    append("approval.requested", &unknown);
    assert!(read(&service).0.get("attentionRevision").is_none(), "a previously displayed occurrence cannot supply the new revision");
}

#[test]
fn running_summarizes_a_provably_stale_run_like_the_indexed_source() {
    let f = node();
    let start = f["events"][0].clone();
    let mut started = start.clone();
    started["runId"] = json!("run_stale");
    started["ts"] = json!("2026-10-29T08:00:00.000Z");
    let tool = json!({"v":1,"runId":"run_stale","seq":2,"ts":"2026-10-29T08:00:00.000Z","kind":"tool.requested","payloadV":1,
        "payload":{"toolCallId":"tool_fixture","capabilityId":"external_agent.run","providerId":"external-agent","input":{"prompt":"x"},"cancelPolicy":"boundary_only"}});
    let events = vec![started.clone(), tool.clone()];
    let now_ms = f["nowMs"].as_i64().unwrap();
    let stale = 10 * 60 * 1000;
    let snapshot = history::running_from_candidates(vec![("run_stale".into(), events.clone())], 3, now_ms, stale, &|_| false).unwrap();
    assert_eq!(snapshot["scanned"], json!({"runs":3,"replayed":1}));
    assert_eq!(
        snapshot["items"][0],
        json!({
            "runId":"run_stale","origin":"conversation","automationId":null,"status":"interrupted","summary":"",
            "workspaceId":"workspace_fixture","workspaceRoot":"/fixture","workspaceRootRef":"local:/fixture",
            "conversationId":"conversation_fixture","engineLabel":null,"startedAt":"2026-10-29T08:00:00.000Z",
            "needsAttention":null,"attentionId":null,"currentActivity":null,"currentStepTitle":null,
            "activeChildCount":0,"childCount":0,"cancelRequested":false,
            "lastTs":"2026-10-29T08:00:00.000Z","lastSeq":2,
            "elapsedMs": now_ms - 1_793_260_800_000i64,"lastEventAgeMs": now_ms - 1_793_260_800_000i64,
            "liveness":"stale","rescuedByWorkerLease":false,
        })
    );
    // A worker still holding the run, or a pending affordance, means replay.
    let replayed = history::running_from_candidates(vec![("run_stale".into(), events.clone())], 1, now_ms, stale, &|_| true).unwrap();
    let whole = history::running_with(&events, now_ms, stale, &|_| true).unwrap();
    assert_eq!(replayed["items"], whole["items"]);
    assert_eq!(replayed["items"][0]["status"], "running_external_agent");
    let mut asked = events.clone();
    asked.push(json!({"v":1,"runId":"run_stale","seq":3,"ts":"2026-10-29T08:00:00.000Z","kind":"approval.requested","payloadV":1,
        "payload":{"approvalId":"remote_x","scope":"remote.execute","grant":"ask","boundary":"run"}}));
    let attention = history::running_from_candidates(vec![("run_stale".into(), asked.clone())], 1, now_ms, stale, &|_| false).unwrap();
    assert_eq!(attention["items"], history::running_with(&asked, now_ms, stale, &|_| false).unwrap()["items"]);
    assert!(attention["items"][0].get("attentionRevision").is_none(), "legacy rows keep their existing shape");
    // A terminal candidate is neither listed nor counted as replayed.
    let mut ended = events;
    ended.push(json!({"v":1,"runId":"run_stale","seq":3,"ts":"2026-10-29T08:00:00.000Z","kind":"run.finished","payloadV":1,"payload":{"reason":"completed"}}));
    let none = history::running_from_candidates(vec![("run_stale".into(), ended)], 1, now_ms, stale, &|_| false).unwrap();
    assert_eq!(none["scanned"], json!({"runs":1,"replayed":0}));
    assert_eq!(none["items"], json!([]));
}

/// A locator that maps every root to one ledger file in the test's temp dir.
struct LedgerAt(std::path::PathBuf);
impl codevalanche_agent_runtime::http::runs::automation_origins::AutomationLedgerLocator for LedgerAt {
    fn ledger_path(
        &self,
        _: &AgentContext,
        workspace_id: &str,
        _: &str,
    ) -> Result<Option<std::path::PathBuf>, codevalanche_agent_runtime::http::runs::automation_origins::LedgerUnreadable> {
        assert_eq!(workspace_id, "workspace_fixture", "the row's attested workspace locates its ledger");
        Ok(self.0.exists().then(|| self.0.clone()))
    }
}

#[test]
fn running_labels_rows_from_the_projects_automation_ledger() {
    let (temp, _elsewhere, runtime, ctx, fixture_run) = fixture(None);
    let ledger = temp.path().join("automation-runs.json");
    let service = RunsService::new(runtime.clone()).with_automation_ledgers(Arc::new(LedgerAt(ledger.clone())));
    let origin = |service: &RunsService| {
        let response = service.dispatch(&ctx, &get(RUNNING, &[], &[]), &Lease).expect("answered natively");
        assert_eq!(response.status, 200);
        let answered = body(&response);
        let row = answered["runs"].as_array().unwrap().iter().find(|r| r["runId"] == json!(fixture_run)).unwrap().clone();
        let keys: Vec<String> = row.as_object().unwrap().keys().cloned().collect();
        (row["origin"].clone(), row["automationId"].clone(), keys)
    };
    let (o, a, conversation_keys) = origin(&service);
    assert_eq!((o, a), (json!("conversation"), Value::Null), "no ledger file: no badge");
    let run = |run_id: &str, automation: &str, finished: Option<&str>| {
        let mut row = json!({"runId":run_id,"automationId":automation,"triggerFired":"schedule","startedAt":"2026-10-29T08:00:00.000Z",
            "outcome":"running","mode":"local","findings":[],"changedPaths":[]});
        if let Some(f) = finished { row["finishedAt"] = json!(f); }
        row
    };
    std::fs::write(&ledger, serde_json::to_string(&json!([run(&fixture_run, "auto-nightly", None)])).unwrap()).unwrap();
    let (o, a, keys) = origin(&service);
    assert_eq!((o, a), (json!("automation"), json!("auto-nightly")));
    assert_eq!(keys, conversation_keys, "the label is stamped in place");
    // A finished ledger row does not claim the run; an empty finishedAt does.
    std::fs::write(&ledger, serde_json::to_string(&json!([run(&fixture_run, "auto-nightly", Some("2026-10-29T08:01:00.000Z"))])).unwrap()).unwrap();
    assert_eq!(origin(&service).0, json!("conversation"));
    std::fs::write(&ledger, serde_json::to_string(&json!([run(&fixture_run, "auto-nightly", Some(""))])).unwrap()).unwrap();
    assert_eq!(origin(&service).0, json!("automation"));
    // One row the schema refuses makes the whole ledger unreadable: no badge.
    let mut bad = run("other", "auto-2", None);
    bad["outcome"] = json!("exploded");
    std::fs::write(&ledger, serde_json::to_string(&json!([run(&fixture_run, "auto-nightly", None), bad])).unwrap()).unwrap();
    assert_eq!(origin(&service).0, json!("conversation"));
}

/// A locator with one ledger file per project, as the registry keeps them.
struct LedgerPerProject(std::path::PathBuf);
impl codevalanche_agent_runtime::http::runs::automation_origins::AutomationLedgerLocator for LedgerPerProject {
    fn ledger_path(
        &self,
        _: &AgentContext,
        workspace_id: &str,
        _: &str,
    ) -> Result<Option<std::path::PathBuf>, codevalanche_agent_runtime::http::runs::automation_origins::LedgerUnreadable> {
        let path = self.0.join(format!("{workspace_id}.json"));
        Ok(path.exists().then_some(path))
    }
}

/// ui-1141 item 4 (9 Nov 2026): several projects may share one folder and each
/// keeps its own automation ledger. The join read one ledger per FOLDER, the
/// first project's, so the second project's automation runs lost their badge.
#[test]
fn running_reads_each_projects_own_ledger_on_a_shared_folder() {
    let (temp, _elsewhere, runtime, ctx, fixture_run) = fixture(None);
    let mut start = runtime.store.read_run(&fixture_run).unwrap()[0]["payload"].clone();
    start["workspace"]["id"] = json!("workspace_second");
    start["workspace"]["conversationId"] = json!("conversation_second");
    runtime.store.append("run_second", "run.started", &start, "2026-10-29T08:00:00.000Z").unwrap();
    let ledgers = temp.path().join("ledgers");
    std::fs::create_dir_all(&ledgers).unwrap();
    let row = |run_id: &str, automation: &str| json!({"runId":run_id,"automationId":automation,"triggerFired":"schedule",
        "startedAt":"2026-10-29T08:00:00.000Z","outcome":"running","mode":"local","findings":[],"changedPaths":[]});
    std::fs::write(ledgers.join("workspace_fixture.json"), serde_json::to_string(&json!([row(&fixture_run, "auto-first")])).unwrap()).unwrap();
    std::fs::write(ledgers.join("workspace_second.json"), serde_json::to_string(&json!([row("run_second", "auto-second")])).unwrap()).unwrap();
    let service = RunsService::new(runtime.clone()).with_automation_ledgers(Arc::new(LedgerPerProject(ledgers)));
    let response = service.dispatch(&ctx, &get(RUNNING, &[], &[]), &Lease).expect("answered natively");
    assert_eq!(response.status, 200);
    let answered = body(&response);
    let badge = |run_id: &str| {
        let row = answered["runs"].as_array().unwrap().iter().find(|r| r["runId"] == json!(run_id)).unwrap_or_else(|| panic!("{run_id} listed: {answered}"));
        (row["workspaceRoot"].clone(), row["automationId"].clone())
    };
    let (first_root, first) = badge(&fixture_run);
    let (second_root, second) = badge("run_second");
    assert_eq!(first_root, second_root, "both runs are on one folder");
    assert_eq!((first, second), (json!("auto-first"), json!("auto-second")), "each run is labelled from its own project's ledger");
}

// Maintainer, 14 Nov 2026: every run list read each of ~180 old runs' conversation
// scope and archive record again, one after another (6–16 s per request).
// 28 Nov 2026 (Maintainer's PC: the first history request of every start read the whole journal,
// 10 to 26 s). The rows of ended runs are kept in a signed file next to the journal; after a
// start none of them is read from the journal again, and the answer is the same. A file changed
// by hand is not believed: the runs are read from the journal and the answer is still the same.
#[test]
fn a_start_reads_no_ended_run_from_the_journal_again_and_a_changed_file_is_not_believed() {
    const SETTLED: u64 = 20;
    let f = node();
    let (temp, _elsewhere, runtime, ctx, _) = fixture(None);
    let root = temp.path().to_str().unwrap().to_owned();
    let mut start = f["events"][0]["payload"].clone();
    replace_root(&mut start, "local:/fixture", &format!("local:{root}"));
    for i in 0..SETTLED {
        let run = format!("run_settled_{i:03}");
        runtime.store.append(&run, "run.started", &start, "2026-10-29T08:00:00.000Z").unwrap();
        runtime.store.append(&run, "run.finished", &json!({"reason": "completed"}), "2026-10-29T08:00:01.000Z").unwrap();
    }
    let service = RunsService::new(runtime.clone());
    let list = || {
        let response = service.dispatch(&ctx, &get(RUNS, &[], &[]), &Lease).expect("native runs list");
        assert_eq!(response.status, 200);
        body(&response)
    };
    let read = || service.history_runs_read_from_journal();

    // The first list of this journal reads every run and keeps the ended ones on disk.
    let first = list();
    let read_first = read();
    assert!(read_first >= SETTLED, "{read_first}");
    let file = runtime.store.journal_root().join("events.history-rows.json");
    let kept = std::fs::read_to_string(&file).expect("the ended runs were kept on disk");
    assert!(kept.contains("run_settled_007"));
    // A second list in the same process reads nothing (as before).
    assert_eq!(list(), first);
    assert_eq!(read(), read_first);

    // A start: nothing in memory, the file on disk. Runs still open are read again (they may
    // have moved); no ended run is.
    service.forget_history_kept_in_memory();
    assert_eq!(list(), first, "the same rows after a start");
    let read_after_start = read() - read_first;
    assert!(
        read_after_start <= read_first - SETTLED,
        "{read_after_start} runs read after a start; the first list read {read_first}, {SETTLED} of them ended"
    );

    // The file changed by hand: not believed, every run is read from the journal again, and
    // the rows are the journal's.
    std::fs::write(&file, kept.replace("run_settled_007", "run_settled_0O7")).unwrap();
    service.forget_history_kept_in_memory();
    let before = read();
    assert_eq!(list(), first, "the journal's rows, not the file's");
    assert!(read() - before >= SETTLED, "{} runs read", read() - before);
    // And the file was written again, good this time.
    service.forget_history_kept_in_memory();
    let before = read();
    assert_eq!(list(), first);
    assert!(read() - before <= read_first - SETTLED);
}

// 27 Dec 2026: the kept rows are written at the end of the request. One that fails after reading
// the runs leaves them to the next, which reads none of them again and still writes them.
#[test]
fn rows_read_by_a_request_that_failed_are_kept_on_disk_by_the_next_one() {
    let f = node();
    let (temp, elsewhere, runtime, ctx, _) = fixture(None);
    let root = temp.path().to_str().unwrap().to_owned();
    let service = RunsService::new(runtime.clone());
    let status = |query: &[(&str, String)]| service.dispatch(&ctx, &get(RUNS, query, &[]), &Lease).expect("native runs list").status;
    let file = runtime.store.journal_root().join("events.history-rows.json");
    let here = [("workspaceRoot", root.clone())];
    let kept = || std::fs::read_to_string(&file).is_ok_and(|text| text.contains("run_settled"));
    // The fixture's own open run is recovered by this one, so only the failed request reads an ended run below.
    assert_eq!(status(&here), 200);
    let start = |root: &str| {
        let mut start = f["events"][0]["payload"].clone();
        replace_root(&mut start, "local:/fixture", &format!("local:{root}"));
        start
    };
    let mut detached = start(elsewhere.path().to_str().unwrap());
    detached["workspace"]["id"] = json!("fixture_detached_volume");
    for (run, start) in [("run_settled", start(&root)), ("run_detached", detached)] {
        runtime.store.append(run, "run.started", &start, "2026-10-29T08:00:00.000Z").unwrap();
        runtime.store.append(run, "run.finished", &json!({"reason": "completed"}), "2026-10-29T08:00:01.000Z").unwrap();
    }
    assert_eq!(status(&[]), 500);
    assert!(!kept());
    assert_eq!(status(&here), 200);
    assert!(kept(), "the rows the failed request read");
}

// Settled runs of one conversation now cost one read of it per request; each
// run is still decided by its own root and archived id.
#[test]
fn a_list_over_two_hundred_settled_runs_reads_each_conversation_once() {
    let f = node();
    let (temp, _elsewhere, runtime, ctx, _) = fixture(None);
    let root = temp.path().to_str().unwrap().to_owned();
    let mut start = f["events"][0]["payload"].clone();
    replace_root(&mut start, "local:/fixture", &format!("local:{root}"));
    for i in 0..200 {
        let run = format!("run_settled_{i:03}");
        runtime.store.append(&run, "run.started", &start, "2026-10-29T08:00:00.000Z").unwrap();
        runtime.store.append(&run, "run.finished", &json!({"reason": "completed"}), "2026-10-29T08:00:01.000Z").unwrap();
    }
    let service = RunsService::new(runtime.clone());
    let written = service.history_rows_written_to_disk();
    let before = runtime_fixture::READ_SCOPES.load(std::sync::atomic::Ordering::SeqCst);
    let started = std::time::Instant::now();
    let response = service.dispatch(&ctx, &get(RUNS, &[], &[]), &Lease).expect("native runs list");
    let elapsed = started.elapsed();
    let reads = runtime_fixture::READ_SCOPES.load(std::sync::atomic::Ordering::SeqCst) - before;
    assert_eq!(response.status, 200);
    let listed = body(&response)["runs"].as_array().unwrap().len();
    assert!(listed >= 200, "every settled run is still listed: {listed}");
    assert!(reads <= 10, "{reads} scope reads over {listed} runs: one per conversation, not one per run");
    assert!(elapsed < std::time::Duration::from_secs(5), "{elapsed:?}");
    // The fixture's own open run is recovered and read a second time by this request.
    assert_eq!(service.history_rows_written_to_disk() - written, 1, "the kept rows are written once per answer");
}

/// A run at work, in this caller's own root, whose only tool takes output.
fn at_work() -> (tempfile::TempDir, Arc<NativeRuntime>, AgentContext, String, Value) {
    let (temp, runtime, ctx, _, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    let now = runtime.clock.now();
    let mut start = node()["events"][0]["payload"].clone();
    replace_root(&mut start, "local:/fixture", &format!("local:{}", temp.path().display()));
    let tool = json!({"toolCallId": "tool_fixture", "capabilityId": "external_agent.run",
        "providerId": "external-agent", "input": {"prompt": "x"}, "cancelPolicy": "boundary_only"});
    runtime.store.append("run_at_work", "run.started", &start, &now).unwrap();
    runtime.store.append("run_at_work", "tool.requested", &tool, &now).unwrap();
    (temp, runtime, ctx, "run_at_work".into(), tool)
}

/// Reads after every event, so the list is built from what it kept, and each
/// answer is held against one that replays the whole run.
#[test]
fn running_answers_the_same_after_every_event_as_a_whole_replay() {
    let (_temp, runtime, ctx, run, tool) = at_work();
    let now = runtime.clock.now();
    let out = |line: Value| ("tool.stdout", json!({"toolCallId": tool["toolCallId"], "chunk": line.to_string()}));
    let child = |id: &str, status: &str| out(json!({"format": "codevalanche.child_activity.v1", "source": "claude_cli",
        "childId": id, "label": "Reads the code", "status": status}));
    let plan = |second: &str| out(json!({"format": "codevalanche.agent_plan.v1", "source": "claude_cli",
        "planId": "plan", "updatedAt": now, "currentStepId": "2", "steps": [
            {"id": "1", "title": "Read", "state": "done"}, {"id": "2", "title": second, "state": "in_progress"}]}));
    let approval = |id: &str| json!({"approvalId": id, "scope": "remote.execute", "toolCallId": tool["toolCallId"],
        "capabilityId": tool["capabilityId"], "providerId": tool["providerId"], "boundary": "run",
        "nativeRequest": {"harnessId": "codex", "method": "fixture.request"}});
    let denied = |id: &str| { let mut p = approval(id); p["grant"] = json!("deny"); p };
    let steps = [
        out(json!({"type": "assistant"})),
        child("one", "working"),
        plan("Write"),
        ("approval.requested", approval("first")),
        child("two", "working"),
        ("approval.rejected", denied("first")),
        child("one", "finished"),
        ("approval.requested", approval("second")),
        ("approval.requested", approval("third")),
        ("approval.rejected", denied("third")),
        plan("Check"),
        ("run.checkpointed", json!({})),
        ("run.cancel.requested", json!({"reason": "user_requested"})),
    ];
    let service = RunsService::new(runtime.clone());
    let mut seen = std::collections::BTreeSet::new();
    for (kind, payload) in steps {
        runtime.store.append(&run, kind, &payload, &now).unwrap();
        let answer = body(&service.dispatch(&ctx, &get(RUNNING, &[], &[]), &Lease).unwrap());
        let mut row = answer["runs"].as_array().unwrap().iter().find(|row| row["runId"] == run.as_str()).cloned().unwrap_or(Value::Null);
        let whole = history::running_with(
            &runtime.store.read_run(&run).unwrap(), answer["serverNowMs"].as_i64().unwrap(),
            history::STALE_AFTER_MS, &|_| true,
        ).unwrap();
        // Only the live route attests the approval's revision.
        if let Some(row) = row.as_object_mut() {
            row.shift_remove("attentionRevision");
        }
        assert_eq!(row, whole["items"][0], "after {kind}");
        seen.insert(json!([row["status"], row["activeChildCount"], row["currentStepTitle"], row["attentionId"]]).to_string());
    }
    assert!(seen.len() >= 9, "the steps must change the row: {seen:?}");
}

/// F01: "said by the agent, just now" is the time it declared the step, not its last event.
#[test]
fn running_says_since_when_the_run_is_on_its_step() {
    let (_temp, runtime, ctx, run, tool) = at_work();
    let service = RunsService::new(runtime.clone());
    let on = |step: Option<&str>, at: &str| {
        let line = json!({"format": "codevalanche.agent_plan.v1", "source": "claude_cli", "planId": "plan", "updatedAt": at, "currentStepId": step,
            "steps": [{"id": "1", "title": "Read", "state": "in_progress"}, {"id": "2", "title": "Write", "state": "pending"}]});
        runtime.store.append(&run, "tool.stdout", &json!({"toolCallId": tool["toolCallId"], "chunk": line.to_string()}), &runtime.clock.now()).unwrap();
        let answer = body(&service.dispatch(&ctx, &get(RUNNING, &[], &[]), &Lease).unwrap());
        answer["runs"].as_array().unwrap().iter().find(|row| row["runId"] == run.as_str()).unwrap()["currentStepAt"].clone()
    };
    let (first, later, last) = ("2026-12-23T10:00:00.000Z", "2026-12-23T10:05:00.000Z", "2026-12-23T10:09:00.000Z");
    assert_eq!(on(Some("1"), first), first);
    assert_eq!(on(Some("1"), later), first, "the plan said again is no new step");
    assert_eq!(on(Some("2"), later), later);
    assert_eq!(on(None, last), Value::Null, "no step is named");
    assert_eq!(on(Some("2"), last), last);
}

/// 22 Dec 2026: every read replayed every active run from its first event
/// (0.66 s with eight agents on long turns), and it is asked on every change.
#[test]
fn running_does_not_read_a_long_turn_again_for_one_new_event() {
    let (_temp, runtime, ctx, run, tool) = at_work();
    let now = runtime.clock.now();
    let line = json!({"type": "assistant", "text": "x".repeat(2_000)}).to_string();
    let append = || runtime.store.append(&run, "tool.stdout", &json!({"toolCallId": tool["toolCallId"], "chunk": line}), &now).unwrap();
    for _ in 0..1_500 {
        append();
    }
    let service = RunsService::new(runtime.clone());
    let read = || {
        let from = std::time::Instant::now();
        assert_eq!(service.dispatch(&ctx, &get(RUNNING, &[], &[]), &Lease).unwrap().status, 200);
        from.elapsed()
    };
    let first = read();
    let next = (0..5).map(|_| { append(); read() }).min().unwrap();
    assert!(next * 4 < first, "first read {first:?}, after one event {next:?}");
}

/// The state keeps the last 64 KiB of a tool's output. Cut through an emoji,
/// that tail made the whole list refuse, for a row which never shows it.
#[test]
fn running_lists_a_run_whose_output_tail_was_cut_through_an_emoji() {
    let (_temp, runtime, ctx, run, tool) = at_work();
    let now = runtime.clock.now();
    let service = RunsService::new(runtime.clone());
    for chunk in ["\u{1F600}".repeat(20_000), "\u{1F600}".repeat(20_000), "a".into(), "a".into()] {
        runtime.store.append(&run, "tool.stdout", &json!({"toolCallId": tool["toolCallId"], "chunk": chunk}), &now).unwrap();
        let response = service.dispatch(&ctx, &get(RUNNING, &[], &[]), &Lease).unwrap();
        assert_eq!(response.status, 200, "{}", String::from_utf8_lossy(&response.body));
    }
}
