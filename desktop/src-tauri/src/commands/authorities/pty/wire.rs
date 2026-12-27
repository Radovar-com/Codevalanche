//! Terminal IPC receipts only. The host protocol and the journal keep their own formats.
use super::super::pty_plan::{fields::*, Owner, SpawnPlan, SUPPORTED_SHELLS};
use super::super::pty_replay::ReplayResult;
use serde::{Serialize, Serializer};
use serde_json::{json, Value};
use std::collections::VecDeque;

literal!(Unknown, "unknown_session");
literal!(EndedState, "ended");
literal!(DataTag, "data");
literal!(ExitTag, "exit");
literal!(OrderingReason, "startup_ordering_unavailable");
literal!(StartFailed, "codevalanche_pty_start_failed");
literal!(UnauthorizedSender, "codevalanche_pty_unauthorized_sender");

record!(WriteAck { ok: bool => "ok", });
record!(ResizeAck { ok: bool => "ok", cols: u16 => "cols", rows: u16 => "rows", });
record!(InterruptAck { ok: bool => "ok", escalated: bool => "escalated", });
record!(Closed<'a> {
    ok: Yes => "ok", cancelled_before_spawn: bool => "cancelledBeforeSpawn",
    session_id: &'a str => "sessionId", closed: Yes => "closed", pid: u32 => "pid",
});
record!(Missing<'a> {
    ok: Yes => "ok", cancelled_before_spawn: bool => "cancelledBeforeSpawn",
    session_id: &'a str => "sessionId", closed: No => "closed", reason: Unknown => "reason",
});
record!(OrderingFailure {
    ok: No => "ok", error: StartFailed => "error", reason: OrderingReason => "reason", message: () => "message",
});
record!(Unauthorized { ok: No => "ok", error: UnauthorizedSender => "error", });

record!(User<'a> {
    kind: &'a str => "kind", seam: &'a str => "seam",
    agent_id: () => "agentId", agent_label: () => "agentLabel", agent_run_id: () => "agentRunId",
});
record!(Agent<'a> {
    kind: &'a str => "kind", seam: &'a str => "seam",
    agent_id: &'a str => "agentId", agent_label: &'a str => "agentLabel", agent_run_id: &'a str => "agentRunId",
});

// Never mint a stamp during projection. Preserve even a mismatched pair so
// the adapter can refuse it instead of repairing it into a valid identity.
pub struct Stamp<'a>(pub &'a Owner);
impl Serialize for Stamp<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self.0 {
            Owner::User {
                kind,
                seam,
                agent_id,
                agent_label,
                agent_run_id,
            } => User {
                kind,
                seam,
                agent_id: *agent_id,
                agent_label: *agent_label,
                agent_run_id: *agent_run_id,
            }
            .serialize(s),
            Owner::Agent {
                kind,
                seam,
                agent_id,
                agent_label,
                agent_run_id,
            } => Agent {
                kind,
                seam,
                agent_id,
                agent_label,
                agent_run_id,
            }
            .serialize(s),
        }
    }
}
impl Field for Stamp<'_> {
    fn schema() -> Value {
        json!({"anyOf":[User::schema(), Agent::schema()]})
    }
}

pub struct Shell<'a>(pub &'a str);
impl Serialize for Shell<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(self.0)
    }
}
impl Field for Shell<'_> {
    fn schema() -> Value {
        json!({"type":"string","enum":SUPPORTED_SHELLS})
    }
}

record!(InvocationView<'a> { executable: &'a str => "executable", args: &'a [String] => "args", });
record!(PlanView<'a> {
    workspace_root: &'a str => "workspaceRoot", cwd: &'a str => "cwd", shell: Shell<'a> => "shell",
    invocation: InvocationView<'a> => "invocation", risk: &'a str => "risk", reason: Option<&'a str> => "reason",
    cols: u16 => "cols", rows: u16 => "rows", owner: Stamp<'a> => "owner",
});
impl<'a> From<&'a SpawnPlan> for PlanView<'a> {
    fn from(plan: &'a SpawnPlan) -> Self {
        Self {
            workspace_root: &plan.workspace_root,
            cwd: &plan.cwd,
            shell: Shell(&plan.shell),
            invocation: InvocationView {
                executable: &plan.invocation.executable,
                args: &plan.invocation.args,
            },
            risk: plan.risk,
            reason: plan.reason.as_deref(),
            cols: plan.cols,
            rows: plan.rows,
            owner: Stamp(&plan.owner),
        }
    }
}

record!(Planned<'a> { ok: Yes => "ok", session_id: &'a str => "sessionId", plan: PlanView<'a> => "plan", });
record!(Environment<'a> {
    allowed_names: &'a [String] => "allowedNames", withheld_count: usize => "withheldCount",
    refused_names: &'a [String] => "refusedNames",
});
record!(Started<'a> {
    ok: Yes => "ok", session_id: &'a str => "sessionId", pid: u32 => "pid",
    started_at: &'a str => "startedAt", owner: Stamp<'a> => "owner", environment: Environment<'a> => "environment",
});
record!(Drops { dropped_bytes: u64 => "droppedBytes", dropped_chunks: u64 => "droppedChunks", });
record!(Live<'a> {
    session_id: &'a str => "sessionId", pid: u32 => "pid", cwd: &'a str => "cwd",
    workspace_root: &'a str => "workspaceRoot", workspace_id: Option<&'a str> => "workspaceId",
    shell: Shell<'a> => "shell", owner: Stamp<'a> => "owner", started_at: &'a str => "startedAt",
    scrollback_bytes: u64 => "scrollbackBytes", produced_bytes: u64 => "producedBytes",
    retained_from_offset: u64 => "retainedFromOffset", total_drops: Drops => "totalDrops",
    redacted_spans: u64 => "redactedSpans", native_operation_results: [(); 0] => "nativeOperationResults",
    redaction_fingerprints: [(); 0] => "redactionFingerprints", redaction_failed_bytes: u64 => "redactionFailedBytes",
});
record!(Ended<'a> {
    session_id: &'a str => "sessionId", state: EndedState => "state",
    owner: Stamp<'a> => "owner", shell: Shell<'a> => "shell", cwd: &'a str => "cwd",
    workspace_root: &'a str => "workspaceRoot", workspace_id: Option<&'a str> => "workspaceId",
    pid: u32 => "pid", started_at: &'a str => "startedAt", ended_at: Option<&'a str> => "endedAt",
    exit_code: Option<i64> => "exitCode", signal: () => "signal", closed_by_user: bool => "closedByUser",
    produced_bytes: u64 => "producedBytes", total_drops: Drops => "totalDrops",
    redacted_spans: u64 => "redactedSpans", native_operation_results: [(); 0] => "nativeOperationResults",
});

// The in-memory directory already contains encoded records, including rows
// from previous versions. Forward those verbatim, without a second decoding.
pub struct EndedRows<'a>(pub &'a VecDeque<Value>);
impl Serialize for EndedRows<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        self.0.serialize(s)
    }
}
impl Field for EndedRows<'_> {
    fn schema() -> Value {
        Vec::<Ended>::schema()
    }
}
record!(Directory<'a> {
    ok: Yes => "ok", sessions: Vec<Live<'a>> => "sessions", ended: EndedRows<'a> => "ended",
    supports_bounded_replay: Yes => "supportsBoundedReplay",
});
record!(Replayed { ok: Yes => "ok", replay: ReplayResult => "replay", });
record!(Data<'a> {
    tag: DataTag => "type", session_id: &'a str => "sessionId", data: &'a str => "data",
    from_offset: u64 => "fromOffset", to_offset: u64 => "toOffset", drops: Option<Drops> => "drops",
});
record!(Exit<'a> {
    tag: ExitTag => "type", session_id: &'a str => "sessionId", exit_code: Option<i64> => "exitCode",
    signal: () => "signal", ended_at: &'a str => "endedAt", closed_by_user: bool => "closedByUser",
    total_drops: Drops => "totalDrops", redacted_spans: u64 => "redactedSpans",
    native_operation_results: [(); 0] => "nativeOperationResults", redaction_failed_bytes: u64 => "redactionFailedBytes",
});

macro_rules! routes {
    ($($route:ident => $path:literal [$($body:ty),+]),+ $(,)?) => {
        $(
            pub enum $route {}
            $(impl Receipt for $body { type Route = $route; })+
        )+
        pub fn schemas() -> Value {
            fn receipt<R, T: Receipt<Route = R>>() -> Value { T::schema() }
            json!({
                "routes": { $($path: [$(receipt::<$route, $body>()),+]),+ },
                "failure": Failure::schema(),
                "unauthorized": Unauthorized::schema(),
            })
        }
    };
}
routes! {
    Write => "pty.write" [WriteAck],
    Resize => "pty.resize" [ResizeAck],
    Interrupt => "pty.interrupt" [InterruptAck],
    Close => "pty.close" [Closed<'_>, Missing<'_>],
    Plan => "pty.plan" [Planned<'_>],
    Start => "pty.start" [Started<'_>, OrderingFailure],
    List => "pty.list" [Directory<'_>],
    Replay => "pty.replay" [Replayed],
    Subscribe => "pty.subscribe" [Data<'_>, Exit<'_>],
}
impl Receipt for Unauthorized {
    type Route = RefusedRoute;
}
