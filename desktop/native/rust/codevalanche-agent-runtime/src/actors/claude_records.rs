//! Writes the records of a Claude turn to its journal, each one once.
use crate::actors::{ActorEventSink, ActorOutcome, ActorResources, ActorResult};
use codevalanche_claude_adapter::Collector;
use serde_json::Value;

pub(crate) fn is_result_pair(result: &Value, telemetry: &Value) -> bool {
    result["type"] == "evidence"
        && result["kind"] == "stream_json"
        && result["content"]["type"] == "result"
        && telemetry["type"] == "evidence"
        && telemetry["kind"] == "artifact"
        && telemetry["content"]["format"] == codevalanche_claude_adapter::usage_rows::RUN_TELEMETRY_FORMAT
}

/// Writes the records of `events`, the whole turn so far, that are not written yet.
pub(super) fn commit_events(
    events: &[Value],
    emitted: &mut usize,
    sink: &dyn ActorEventSink,
) -> Result<(), String> {
    let mut pending = events.iter().skip(*emitted).peekable();
    while let Some(event) = pending.next() {
        // The collector already produced both records. Never wait for telemetry
        // or batch across a control. The final drain skips the durable prefix.
        if let Some(telemetry) = pending.next_if(|next| is_result_pair(event, next)) {
            let end = *emitted + 2;
            sink.commit_batch(vec![event.clone(), telemetry.clone()], &mut |n| *emitted += n)
                .map_err(|e| e.code)?;
            if *emitted != end {
                return Err("claude_result_commit_incomplete".into());
            }
        } else {
            sink.commit(event.clone()).map_err(|e| e.code)?;
            *emitted += 1;
        }
    }
    Ok(())
}

/// What a stopped turn used is said only in its own `result`, after the run
/// ended: it goes to that run's owner as one more fact, never to the answer.
pub(super) fn late_usage(resources: &ActorResources, collector: &mut Collector, frame: &Value) {
    let usage = collector.late_usage(frame);
    if usage.is_object() {
        let _ = resources.sink.result(ActorResult {
            identity: None,
            answer: String::new(),
            outcome: ActorOutcome::Observed,
            usage: Some(usage),
            context: None,
        });
    }
}
pub(super) fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}
