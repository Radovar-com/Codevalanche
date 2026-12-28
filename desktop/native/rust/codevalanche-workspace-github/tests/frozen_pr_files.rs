//! Replays tests/fixtures/fn7-l7b/pr-files-node.json: the changed-files answer of a pull request
//! for every scripted `gh`, with the same `gh` calls, time left and output left.
use codevalanche_github::GithubError;
use codevalanche_workspace_github::{
    files::{Failure, Run, StatsGh},
    pull_request_files,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::cell::RefCell;

#[path = "../../../../../tests/support/frozen.rs"]
mod frozen;

fn whole(number: f64) -> Value {
    json!(number as i64)
}
struct Script<'a> {
    steps: &'a [Value],
    calls: &'a RefCell<Vec<Value>>,
}
impl StatsGh for Script<'_> {
    fn run(&mut self, args: &[String], repository: Option<&str>, timeout_ms: f64, max_buffer: f64, deadline_at: f64) -> Result<Run, Failure> {
        let step = self.steps.get(self.calls.borrow().len()).cloned().unwrap_or_else(|| json!({ "exitCode": 1, "stderr": "script exhausted" }));
        self.calls.borrow_mut().push(json!({ "args": args, "cwd": "/work/repo", "timeoutMs": timeout_ms, "maxBuffer": whole(max_buffer),
            "repositoryBinding": repository, "deadlineAt": deadline_at }));
        if let Some(thrown) = step.get("throws") {
            return Err(Failure {
                error: None,
                stdout_bytes: thrown["stdoutBytes"].as_f64(),
                timed_out: thrown["timedOut"] == true,
                output_exceeded: thrown["outputExceeded"] == true,
                buffer_code: thrown["code"] == "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            });
        }
        Ok(Run {
            exit_code: step["exitCode"].as_i64().unwrap_or(0) as i32,
            stdout: match step.get("stdout") {
                None => String::new(),
                Some(Value::String(text)) => text.clone(),
                Some(payload) => payload.to_string(),
            },
            stderr: step["stderr"].as_str().unwrap_or_default().to_owned(),
            stdout_bytes: step["stdoutBytes"].as_f64(),
        })
    }
}
/// `byCalls` is the time after that many `gh` calls, `sequence` the time at each reading; the last one stays.
fn time(clock: &Value, calls: usize, reading: usize) -> f64 {
    let at = |list: &Value, index: usize| list.as_array().map(|list| list[index.min(list.len() - 1)].as_f64().unwrap());
    at(&clock["byCalls"], calls).or_else(|| at(&clock["sequence"], reading)).unwrap_or(1_000_000.0)
}
/// Numbers by value: a recorded `5000` and a computed `5000.0` are the same time.
fn plain(value: &Value) -> Value {
    match value {
        Value::Number(number) => json!(number.as_f64()),
        Value::Array(items) => items.iter().map(plain).collect(),
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, value)| (key.clone(), plain(value))).collect()),
        other => other.clone(),
    }
}

#[test]
fn every_frozen_pull_request_reads_the_same_files() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn7-l7b/pr-files-node.json")).unwrap();
    let mut out = frozen::Frozen::default();
    for case in fixture["cases"].as_array().unwrap() {
        let (name, expected) = (case["name"].as_str().unwrap(), &case["expected"]);
        let calls = RefCell::new(vec![]);
        let (mut readings, mut opened) = (0, 0);
        let mut clock = || {
            readings += 1;
            time(&case["clock"], calls.borrow().len(), readings - 1)
        };
        let mut open = || -> Result<Box<dyn StatsGh + '_>, GithubError> {
            opened += 1;
            if case["workspace"] == "throws" {
                return Err(GithubError::new("pull_request_unavailable", "Workspace not found."));
            }
            Ok(Box::new(Script { steps: case["steps"].as_array().unwrap(), calls: &calls }))
        };
        let url = format!("http://127.0.0.1/api/pull-requests/x/files{}", case["url"].as_str().unwrap());
        let answer = pull_request_files(case["number"].as_str(), &url, case["budgetMs"].as_f64(), &mut clock, &mut open);
        let body = answer.body.to_string();
        let hash: String = Sha256::digest(body.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
        if let Some(recorded) = expected["body"].as_str() {
            out.text(&format!("{name} body"), recorded, &body);
        }
        out.row(
            name,
            &json!({ "status": expected["status"], "sha256": expected["bodySha256"], "calls": plain(&expected["calls"]), "opened": expected["workspaceCalls"].as_array().unwrap().len() }),
            &json!({ "status": answer.status, "sha256": hash, "calls": plain(&json!(calls.into_inner())), "opened": opened }),
        );
    }
    out.same();
}
