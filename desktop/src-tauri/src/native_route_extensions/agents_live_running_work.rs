use super::{denied, extension};
use crate::proxy::http_ingress::extensions::{ExtensionResponse, ExtensionStream, StreamFrame};
use ::http::Method;
use codevalanche_agent_runtime::{
    http::{
        response::AgentResponse,
        runs::{
            execution::stream_headers,
            service::{RunningWorkFrame, RunningWorkObservation, RunsService},
        },
        RequestLease,
    },
    sse::protocol::frame,
    AgentContext, AgentError,
};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};

type Answer = (ExtensionResponse, Option<Box<dyn ExtensionStream>>);

pub(super) fn matches(definition: &str) -> bool {
    definition.ends_with("/agent/live/stream")
}

pub(super) fn open(
    runs: &Arc<RunsService>,
    context: AgentContext,
    lease: &dyn RequestLease,
    method: &Method,
    allow: &[&str],
) -> Answer {
    let head = *method == Method::HEAD;
    if *method != Method::GET {
        let (status, mut headers) = match *method {
            Method::HEAD => (200, stream_headers()),
            Method::OPTIONS => (204, Default::default()),
            _ => (405, Default::default()),
        };
        headers.insert("allow".into(), allow.join(", "));
        return (
            extension(AgentResponse {
                status,
                headers,
                body: Vec::new(),
            }),
            None,
        );
    }
    match lease
        .assert_current()
        .and_then(|_| runs.open_running_work_observation(context, true))
    {
        Ok(Some((first, observation))) => (
            extension(AgentResponse {
                status: 200,
                headers: stream_headers(),
                body: Vec::new(),
            }),
            Some(Box::new(RunningWorkStream {
                first: Some(first),
                observation,
                frames: RunningWorkFrames::default(),
            })),
        ),
        Ok(None) => (disabled(head), None),
        Err(error) => (denied(error, head), None),
    }
}

pub(super) fn disabled(head: bool) -> ExtensionResponse {
    denied(
        AgentError::new(404, "feature_disabled", "feature_disabled"),
        head,
    )
}

pub(super) fn unavailable(head: bool) -> ExtensionResponse {
    denied(
        AgentError::new(
            503,
            "agent_services_unavailable",
            "agent_services_unavailable",
        ),
        head,
    )
}

struct RunningWorkStream {
    first: Option<RunningWorkFrame>,
    observation: RunningWorkObservation,
    frames: RunningWorkFrames,
}

impl ExtensionStream for RunningWorkStream {
    fn next_frame(&mut self, wait: Duration) -> StreamFrame {
        let snapshot = match self.first.take() {
            Some(first) => first,
            None => match self.observation.wait_change(wait) {
                Ok(Some(snapshot)) => snapshot,
                Ok(None) => return StreamFrame::Pending,
                Err(_) => return StreamFrame::End,
            },
        };
        self.frames
            .encode(snapshot.generation, snapshot.seq, snapshot.running)
            .map_or(StreamFrame::End, StreamFrame::Data)
    }
}

#[derive(Default)]
struct RunningWorkFrames {
    previous: Option<RunningWorkBasis>,
}

struct RunningWorkBasis {
    epoch: String,
    seq: u64,
    rows: Vec<Value>,
    hint: Option<Value>,
}

struct IndexedRows<'a> {
    order: Vec<&'a str>,
    by_id: HashMap<&'a str, &'a Value>,
}

impl<'a> IndexedRows<'a> {
    fn new(rows: &'a [Value]) -> Option<Self> {
        let mut order = Vec::with_capacity(rows.len());
        let mut by_id = HashMap::with_capacity(rows.len());
        for row in rows {
            let id = row.get("runId")?.as_str().filter(|id| !id.is_empty())?;
            if by_id.insert(id, row).is_some() {
                return None;
            }
            order.push(id);
        }
        Some(Self { order, by_id })
    }
}

impl RunningWorkFrames {
    fn encode(&mut self, epoch: String, seq: u64, running: Value) -> Option<Vec<u8>> {
        let Value::Object(mut running) = running else {
            return None;
        };
        let Value::Array(rows) = running.remove("runs")? else {
            return None;
        };
        let now = running.remove("serverNowMs").filter(Value::is_number)?;
        let hint = running.remove("coordinatorSummaryHint");
        let current = IndexedRows::new(&rows)?;
        let (kind, payload) = match &self.previous {
            Some(previous) if previous.epoch == epoch && previous.seq >= seq => return None,
            Some(previous)
                if previous.epoch == epoch && previous.seq.checked_add(1) == Some(seq) =>
            {
                let old = IndexedRows::new(&previous.rows)?;
                let mut payload = delta_payload(&epoch, seq, &now, &old, &current);
                if hint != previous.hint {
                    payload["coordinatorSummaryHint"] = hint.clone().unwrap_or(Value::Null);
                }
                ("delta", payload)
            }
            _ => {
                let mut payload = json!({"kind":"snapshot","epoch":epoch,"seq":seq,"rows":rows,"serverNowMs":now});
                if let Some(hint) = &hint {
                    payload["coordinatorSummaryHint"] = hint.clone();
                }
                ("snapshot", payload)
            }
        };
        self.previous = Some(RunningWorkBasis {
            epoch,
            seq,
            rows,
            hint,
        });
        Some(frame(kind, &payload.to_string()))
    }
}

fn delta_payload(
    epoch: &str,
    seq: u64,
    now: &Value,
    old: &IndexedRows<'_>,
    current: &IndexedRows<'_>,
) -> Value {
    let changed: Vec<_> = current
        .order
        .iter()
        .filter_map(|id| {
            let row = current.by_id.get(id)?;
            (old.by_id.get(id) != Some(row)).then_some(*row)
        })
        .collect();
    let deleted: Vec<_> = old
        .order
        .iter()
        .copied()
        .filter(|id| !current.by_id.contains_key(id))
        .collect();
    let mut payload = json!({
        "kind":"delta","epoch":epoch,"seq":seq,"changed":changed,"deleted":deleted,"serverNowMs":now
    });
    // JS Map keeps surviving entries in their old order and appends new ids.
    let default_order = old
        .order
        .iter()
        .copied()
        .filter(|id| current.by_id.contains_key(id))
        .chain(
            current
                .order
                .iter()
                .copied()
                .filter(|id| !old.by_id.contains_key(id)),
        );
    if default_order.ne(current.order.iter().copied()) {
        payload["runOrder"] = json!(current.order);
    }
    payload
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot_bytes(epoch: String, seq: u64, running: Value) -> Option<Vec<u8>> {
        RunningWorkFrames::default().encode(epoch, seq, running)
    }

    #[test]
    fn studio_observes_the_native_snapshot_and_removal_delta() {
        use std::{io::Write, path::Path, process::{Command, Stdio}};

        let mut frames = RunningWorkFrames::default();
        let working = json!({"runs":[{
            "runId":"run_a", "status":"running", "liveness":"live", "origin":"conversation"
        }], "serverNowMs":500});
        let mut wire = frames.encode("boot".into(), 4, working).unwrap();
        let settled = json!({"runs":[], "serverNowMs":510});
        wire.extend(frames.encode("boot".into(), 5, settled).unwrap());

        let peer = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/contracts/agent-live-wire-peer.mts");
        let mut child = Command::new("node")
            .arg(peer)
            .stdin(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("Node for the Studio live stream reader");
        child.stdin.take().unwrap().write_all(&wire).unwrap();
        let result = child.wait_with_output().unwrap();
        assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    }

    #[test]
    fn snapshot_keeps_authorized_rows_and_never_exposes_unfiltered_counts() {
        let input =
            json!({"runs":[{"runId":"run_b"},{"runId":"run_a"}],"serverNowMs":500,"scanned":99});
        let expected = json!({"kind":"snapshot","epoch":"boot","seq":4,"rows":input["runs"],"serverNowMs":500});
        assert_eq!(
            snapshot_bytes("boot".into(), 4, input),
            Some(frame("snapshot", &expected.to_string()))
        );
        assert!(snapshot_bytes("boot".into(), 5, json!({"serverNowMs":500})).is_none());
    }

    #[test]
    fn adjacent_frames_send_only_changes_and_preserve_native_order() {
        let mut frames = RunningWorkFrames::default();
        let before = json!({
            "runs": [{"runId":"a"},{"runId":"b","state":"working"},{"runId":"e"}],
            "serverNowMs": 500, "coordinatorSummaryHint": {"revision":"one"}, "scanned": 99
        });
        assert_eq!(
            frames.encode("boot".into(), 4, before.clone()),
            snapshot_bytes("boot".into(), 4, before)
        );

        let next = json!({
            "runs": [{"runId":"c"},{"runId":"e"},{"runId":"b","state":"waiting"}],
            "serverNowMs": 501, "coordinatorSummaryHint": {"revision":"one"}, "scanned": 100
        });
        let expected = json!({
            "kind":"delta","epoch":"boot","seq":5,
            "changed":[{"runId":"c"},{"runId":"b","state":"waiting"}],"deleted":["a"],"serverNowMs":501,
            "runOrder":["c","e","b"]
        });
        assert_eq!(
            frames.encode("boot".into(), 5, next),
            Some(frame("delta", &expected.to_string()))
        );

        let ordered = json!({"runs":[{"runId":"e"},{"runId":"b","state":"waiting"},{"runId":"d"}],"serverNowMs":502});
        let expected = json!({
            "kind":"delta","epoch":"boot","seq":6,
            "changed":[{"runId":"d"}],"deleted":["c"],"serverNowMs":502,"coordinatorSummaryHint":null
        });
        assert_eq!(
            frames.encode("boot".into(), 6, ordered),
            Some(frame("delta", &expected.to_string()))
        );

        let reordered = json!({"runs":[{"runId":"d"},{"runId":"e"},{"runId":"b","state":"waiting"}],"serverNowMs":503});
        let expected = json!({
            "kind":"delta","epoch":"boot","seq":7,"changed":[],"deleted":[],"serverNowMs":503,
            "runOrder":["d","e","b"]
        });
        assert_eq!(
            frames.encode("boot".into(), 7, reordered),
            Some(frame("delta", &expected.to_string()))
        );
    }

    #[test]
    fn gaps_epochs_and_reconnection_restart_with_a_complete_image() {
        let mut frames = RunningWorkFrames::default();
        let initial = json!({"runs":[{"runId":"a"}],"serverNowMs":1});
        assert_eq!(
            frames.encode("boot".into(), 4, initial.clone()),
            snapshot_bytes("boot".into(), 4, initial)
        );

        let duplicate = json!({"runs":[{"runId":"c"},{"runId":"c"}],"serverNowMs":2});
        assert!(frames.encode("boot".into(), 5, duplicate).is_none());
        let valid = json!({"runs":[{"runId":"a"}],"serverNowMs":2});
        let expected = json!({"kind":"delta","epoch":"boot","seq":5,"changed":[],"deleted":[],"serverNowMs":2});
        assert_eq!(
            frames.encode("boot".into(), 5, valid),
            Some(frame("delta", &expected.to_string()))
        );
        let later = json!({"runs":[{"runId":"b"}],"serverNowMs":3,"scanned":100});
        assert_eq!(
            frames.encode("boot".into(), 7, later.clone()),
            snapshot_bytes("boot".into(), 7, later.clone())
        );
        assert_eq!(
            frames.encode("fresh".into(), 1, later.clone()),
            snapshot_bytes("fresh".into(), 1, later.clone())
        );
        assert_eq!(
            RunningWorkFrames::default().encode("boot".into(), 8, later.clone()),
            snapshot_bytes("boot".into(), 8, later)
        );
    }
}
