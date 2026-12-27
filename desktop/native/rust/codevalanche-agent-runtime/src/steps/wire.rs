//! Step rows are built at the fold, before the existing journal string encoder.
use serde::Serialize;

#[cfg(test)]
use serde_json::{json, Value};

#[cfg(test)]
pub(super) trait Shape {
    fn shape() -> Value;
}
#[cfg(test)]
impl Shape for String { fn shape() -> Value { json!({"type":"string"}) } }
#[cfg(test)]
impl Shape for &'static str { fn shape() -> Value { String::shape() } }
#[cfg(test)]
impl Shape for bool { fn shape() -> Value { json!({"type":"boolean"}) } }
#[cfg(test)]
impl Shape for usize { fn shape() -> Value { json!({"type":"integer","minimum":0}) } }
#[cfg(test)]
impl Shape for f64 { fn shape() -> Value { json!({"type":"number"}) } }
#[cfg(test)]
impl<T: Shape> Shape for Vec<T> { fn shape() -> Value { json!({"type":"array","items":T::shape()}) } }
#[cfg(test)]
impl<T: Shape> Shape for Option<T> { fn shape() -> Value { json!({"anyOf":[T::shape(),{"type":"null"}]}) } }

macro_rules! row {
    ($name:ident { $($field:ident: $ty:ty => $key:literal,)+ } $(optional { $($extra:ident: $inner:ty => $other:literal,)+ })?) => {
        #[derive(Clone, Debug, Serialize)]
        pub(crate) struct $name {
            $(#[serde(rename = $key)] pub $field: $ty,)+
            $($(#[serde(rename = $other, skip_serializing_if = "Option::is_none")] pub $extra: Option<$inner>,)+)?
        }
        #[cfg(test)]
        impl Shape for $name {
            fn shape() -> Value {
                json!({"type":"object","required":[$($key),+],"properties":{
                    $($key: <$ty>::shape(),)+ $($($other: <$inner>::shape(),)+)?
                }})
            }
        }
    };
}

row!(Lines {
    lines: Vec<String> => "lines", omitted_line_count: usize => "omittedLineCount", omitted: &'static str => "omitted",
});
row!(Question {
    prompt: String => "prompt", options: Vec<String> => "options", answer: Option<Vec<String>> => "answer",
});
row!(Child {
    path: Option<String> => "path", task: Option<String> => "task", result: Option<String> => "result",
});
row!(Review {
    reviewer: &'static str => "reviewer", status: String => "status", rationale: Option<String> => "rationale",
});
row!(Step {
    id: String => "id", kind: &'static str => "kind", file_action: Option<&'static str> => "fileAction",
    label: String => "label", tool_name: Option<String> => "toolName", status: &'static str => "status",
    started_at: Option<String> => "startedAt", duration_ms: Option<f64> => "durationMs",
    exit_code: Option<f64> => "exitCode", output: Option<Lines> => "output", output_hidden: bool => "outputHidden",
} optional {
    description: String => "description", background: &'static str => "background",
    questions: Vec<Question> => "questions", subagent: Child => "subagent", review: Review => "review",
});
row!(Limit {
    metric: &'static str => "metric", severity: String => "severity", current: f64 => "current", limit: f64 => "limit",
} optional { scope: &'static str => "scope", });
row!(Narration {
    id: String => "id", kind: &'static str => "kind", text: String => "text", before_step_id: Option<String> => "beforeStepId",
} optional { message_id: String => "messageId", run_limit: Limit => "runLimit", notice: &'static str => "notice", });
row!(Mark {
    head: String => "head", tail: String => "tail", before_step_id: Option<String> => "beforeStepId",
    after_narration_id: Option<String> => "afterNarrationId",
});
row!(Snapshot {
    format: &'static str => "format", run_id: Option<String> => "runId", steps: Vec<Step> => "steps",
    total: usize => "totalStepCount", omitted: usize => "omittedStepCount", settled: bool => "settled",
    narration: Vec<Narration> => "narration", omitted_narration: usize => "omittedNarrationCount",
} optional { marks: Vec<Mark> => "answerMarks", expired: bool => "detailsExpired", });
row!(Summary {
    child_id: String => "childId", parent_child_id: Option<String> => "parentChildId", source: &'static str => "source",
    label: String => "label", role: Option<String> => "role", status: &'static str => "status",
    started_at: Option<String> => "startedAt", ended_at: Option<String> => "endedAt",
    duration_ms: Option<f64> => "durationMs", tokens: Option<f64> => "tokens", estimated: bool => "tokensEstimated",
    tool_uses: Option<f64> => "toolUses", model: Option<String> => "model",
});
#[derive(Serialize)]
pub(crate) struct Transcript {
    pub format: &'static str,
    #[serde(flatten)]
    pub summary: Summary,
    pub prompt: Option<String>,
    pub report: Option<String>,
    pub progress: Option<String>,
    pub steps: Option<Snapshot>,
}

// Preserve the key order of the three variants in the journal's JSON encoder.
#[derive(Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub(super) enum Reply<'a> {
    Steps { ok: bool, run_id: &'a str, steps: Snapshot },
    Transcript { ok: bool, run_id: &'a str, transcript: Transcript },
    Children { ok: bool, run_id: &'a str, subagents: Vec<Summary> },
    Refused { ok: bool, error: &'a str },
}
