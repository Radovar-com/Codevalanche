// SDK explicit timeout remains live while reading the SSE body.
pub const ORIGINAL_TIMEOUT_JSON: &str = r###"{"deltas":["first"],"timeoutError":{"name":"AbortError","aborted":true},"timerAppliesAfterHeaders":true}"###;
