//! The tokens of a whole run, from what Claude Code says at the end of each of
//! its turns.
use super::{safe_integer, token, Collector};
use serde_json::{json, Value};
use std::collections::BTreeSet;

/// The `result` frames this run already counted, by the id Claude Code gives
/// each one. Equal numbers prove nothing: two turns can cost the same.
#[derive(Default)]
pub(super) struct CountedResults(BTreeSet<String>);
impl CountedResults {
    /// Whether this frame came before; one without an id is always a new one.
    pub(super) fn already(&mut self, e: &Value) -> bool {
        e["uuid"].as_str().is_some_and(|id| !id.is_empty() && !self.0.insert(id.to_owned()))
    }
}

impl Collector {
    /// The run's tokens with the result of the turn a Stop interrupted, which
    /// comes after the run already ended; the frame says nothing else to it.
    pub fn late_usage(&mut self, e: &Value) -> Value {
        if self.counted.already(e) {
            return self.usage.clone();
        }
        let mut last = reported_usage(&e["usage"]);
        let whole = turn_with_helpers(e);
        if last.is_object() {
            last["provenance"] = json!("worker_reported");
            if whole.is_object() {
                last["withHelpers"] = whole;
            }
            self.usage = run_usage(&self.usage, &last);
        }
        self.usage.clone()
    }
}
const TOKEN_FIELDS: [&str; 6] = ["inputTokens", "outputTokens", "totalTokens", "cacheCreationInputTokens", "cacheReadInputTokens", "reasoningOutputTokens"];
/// A run's own tokens so far. One run can end in several `result` frames (a
/// background task that came back, a steered message), each counting its own
/// turn only; everything else the telemetry says is the last result's.
pub(super) fn run_usage(before: &Value, last: &Value) -> Value {
    let mut run = last.clone();
    if !before.is_object() {
        return run;
    }
    add_tokens(&mut run, before);
    match (before.get("withHelpers"), run.get_mut("withHelpers")) {
        (Some(before), Some(whole)) => add_tokens(whole, before),
        // A part without its helpers makes the whole unknown.
        _ => {
            if let Some(run) = run.as_object_mut() {
                run.remove("withHelpers");
            }
        }
    }
    run
}
fn add_tokens(run: &mut Value, before: &Value) {
    for field in TOKEN_FIELDS {
        match (before[field].as_f64(), run[field].as_f64()) {
            (Some(a), Some(b)) => run[field] = token(&json!(a + b)),
            (Some(_), None) => run[field] = before[field].clone(),
            _ => {}
        }
    }
}
/// The turn's tokens with those of the helpers it started, which `usage`
/// leaves out: Claude Code's own count per model since the previous result
/// (it starts again at a resume). `Null` when this version does not say it.
pub(super) fn turn_with_helpers(e: &Value) -> Value {
    let Some(models) = e["model_usage_since_last_result"].as_object() else {
        return Value::Null;
    };
    let mut whole = json!({"inputTokens":0,"outputTokens":0,"cacheCreationInputTokens":0,"cacheReadInputTokens":0});
    for model in models.values() {
        for field in ["inputTokens", "outputTokens", "cacheCreationInputTokens", "cacheReadInputTokens"] {
            let (Some(sum), Some(part)) = (whole[field].as_u64(), safe_integer(&model[field])) else {
                return Value::Null;
            };
            whole[field] = json!(sum + part);
        }
    }
    whole
}
pub(super) fn reported_usage(u: &Value) -> Value {
    if !u.is_object() {
        return Value::Null;
    }
    let fields = [
        ("inputTokens", "input_tokens"),
        ("outputTokens", "output_tokens"),
        ("totalTokens", "total_tokens"),
        ("cacheCreationInputTokens", "cache_creation_input_tokens"),
        ("cacheReadInputTokens", "cache_read_input_tokens"),
    ];
    if fields
        .iter()
        .any(|(_, k)| u[k].as_f64().is_some_and(|v| v < 0.0))
    {
        return Value::Null;
    }
    let mut out = json!({});
    for (dest, src) in fields {
        out[dest] = token(&u[src])
    }
    if let (Some(input), Some(output), Some(total)) = (
        out["inputTokens"].as_f64(),
        out["outputTokens"].as_f64(),
        out["totalTokens"].as_f64(),
    ) {
        if total != input + output {
            out["totalTokens"] = Value::Null
        }
    }
    let mut thinking = Value::Null;
    for k in [
        "reasoning_output_tokens",
        "reasoning_tokens",
        "thinking_tokens",
    ] {
        if u[k].as_f64().is_some_and(|v| v < 0.0) {
            return Value::Null;
        }
        let t = token(&u[k]);
        if !t.is_null() {
            thinking = t;
            break;
        }
    }
    if thinking.is_null() {
        for k in ["reasoning_tokens", "thinking_tokens"] {
            if u["output_tokens_details"][k]
                .as_f64()
                .is_some_and(|v| v < 0.0)
            {
                return Value::Null;
            }
            let t = token(&u["output_tokens_details"][k]);
            if !t.is_null() {
                thinking = t;
                break;
            }
        }
    }
    out["reasoningOutputTokens"] = thinking;
    out
}
