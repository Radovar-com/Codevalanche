//! Workspace reads share one declaration for serialization and the Studio types.
use super::runs::action_reply::{receipt, Flag, Plain, Receipt, Writer};
use crate::workspace::ports::{DroppedWork, HarnessTurn};
use codevalanche_projects::http::NativeResponse;

pub(super) enum Discovery {}
receipt! { Stopped<'a> {
    run_id: &'a str => "runId",
    task_count: u64 => "taskCount",
    reason: &'a str => "reason",
    closure_confirmed: bool => "closureConfirmed",
    closure_assumed: bool => "closureAssumed",
    resumed: bool => "resumed",
} }
receipt! { Turn<'a> {
    ok: Flag<true> => "ok",
    kept: bool => "kept",
    run_id: Option<&'a str> => "runId",
    running: bool => "running",
    dropped: Option<Stopped<'a>> => "dropped",
} }
impl Receipt for Turn<'_> { type Route = Discovery; }
impl Plain for Turn<'_> {}

const DISCOVERY_STATUS: u16 = 200;

pub(crate) fn discovery(turn: HarnessTurn, dropped: Option<DroppedWork>) -> NativeResponse {
    let HarnessTurn { kept, run_id, running } = turn;
    let dropped = dropped.as_ref().map(|work| Stopped {
        run_id: &work.run_id,
        task_count: work.task_count,
        reason: &work.reason,
        closure_confirmed: work.closure_confirmed,
        closure_assumed: work.closure_assumed,
        resumed: work.resumed,
    });
    let (status, body) = Writer::<Discovery>::metadata(DISCOVERY_STATUS, Turn {
        ok: Flag,
        kept,
        run_id: run_id.as_deref(),
        running,
        dropped,
    });
    let mut reply = NativeResponse::json(status, body);
    reply.headers.insert("cache-control".into(), "no-store".into());
    reply
}

#[test]
fn export_workspace_read_schemas() {
    use super::runs::action_reply::Field;
    let binding = super::routes::ROUTES.iter()
        .find(|route| route.path.ends_with("/harness-turn")).unwrap();
    let path = binding.path.replace("[workspaceId]", ":param")
        .replace("[conversationId]", ":param");
    let reads = serde_json::json!({
        "RunSteps": crate::steps::route::contract(),
        "HarnessTurn": {
            "request": {"method": binding.methods[0].0, "path": path, "timeoutMs": 35_000},
            "status": DISCOVERY_STATUS, "body": Turn::schema()
        },
    });
    println!("\nCV_WORKSPACE_READS {reads}");
}
