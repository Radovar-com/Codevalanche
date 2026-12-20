//! Replays recorded CLI output through the collector, for fixtures and tests.
use super::*;

pub fn replay(input: &Value) -> Value {
    replay_with_clock(input, epoch_ms)
}
pub fn replay_with_clock(input: &Value, clock: fn() -> u64) -> Value {
    let mut collector = Collector::with_clock(input["options"].clone(), clock);
    if input["continueResults"] == true {
        collector.set_turn_result_policy(|_| TurnVerdict::Continue)
    }
    if let Some(chunks) = input["chunks"].as_array() {
        for chunk in chunks {
            collector.ingest_stdout(text(chunk))
        }
    }
    if let Some(chunks) = input["stderr"].as_array() {
        for chunk in chunks {
            collector.ingest_stderr(text(chunk))
        }
    }
    collector.finalize();
    if input["releaseBackgroundHold"] == true {
        collector.release_background_hold();
    }
    collector.snapshot()
}
