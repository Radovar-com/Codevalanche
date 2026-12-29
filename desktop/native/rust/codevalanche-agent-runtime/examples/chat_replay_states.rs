//! The state the engine reads after every event of a conversation. One JSON list of events per
//! input line; one line `{"states":[…]}` or `{"error":…}` back. `scripts/astra123/replay-bank.mts` reads it.
use codevalanche_agent_runtime::kernel;
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

fn states(line: &str) -> Result<Vec<Value>, String> {
    let events: Vec<Value> = serde_json::from_str(line).map_err(|_| "events_unreadable".to_owned())?;
    (1..=events.len()).map(|through| kernel::replay(&events[..through]).map_err(|e| e.to_string())).collect()
}

fn main() -> io::Result<()> {
    let mut out = io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let answer = match states(&line?) {
            Ok(states) => json!({ "states": states }),
            Err(error) => json!({ "error": error }),
        };
        writeln!(out, "{answer}")?;
    }
    out.flush()
}
