//! What a replayed client run did, in the shape the removed TypeScript clients were recorded in.
#![allow(dead_code)] // each recording uses its own part
use serde_json::{json, Value};
use std::time::Duration;

macro_rules! recorded {
    ($name:literal) => {
        serde_json::from_str::<Value>(include_str!(concat!("../../../../../tests/fixtures/fn3-agent-runtime/", $name))).unwrap()
    };
}
pub fn list(value: &Value) -> &Vec<Value> {
    value.as_array().unwrap()
}
pub fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}
pub fn ms(value: &Value) -> Option<Duration> {
    value.as_u64().map(Duration::from_millis)
}

/// What one recorded run did: lines and notices in order, and how each numbered call ended.
#[derive(Default)]
pub struct Seen {
    pub sync: Vec<Value>,
    calls: usize,
    pub settled: Vec<Value>,
}
impl Seen {
    pub fn call(&mut self) -> usize {
        self.calls += 1;
        self.calls
    }
    pub fn wrote(&mut self, line: &str) -> Value {
        let frame: Value = serde_json::from_str(line).unwrap();
        self.sync.push(json!({"write": frame}));
        frame
    }
    pub fn ended(&mut self, call: &str, n: usize, result: Result<Value, (String, bool, Option<Value>)>) {
        let mut row = json!({"call": call, "n": n});
        match result {
            Ok(value) => row["value"] = value,
            Err((code, executed, native)) => {
                row["error"] = json!(code);
                row["mayHaveExecuted"] = json!(executed);
                if let Some(native) = native {
                    row["nativeCode"] = native;
                }
            }
        }
        self.settled.push(row);
    }
}
/// The calls in the order they were made: two that end at the same moment have no order a person could see.
pub fn by_call(settled: &[Value]) -> Vec<Value> {
    let mut rows = settled.to_vec();
    rows.sort_by_key(|row| row["n"].as_u64());
    rows
}
