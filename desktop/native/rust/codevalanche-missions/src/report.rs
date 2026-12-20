//! The agent's report (MANDAT-FINAL D1.1–D1.3; written in stage 2 for D1).
//!
//! An agent may end its final answer with a fenced block labelled exactly
//! `codevalanche-report` holding one JSON object. The app reads the last
//! such block, checks its fields, and never believes it: the files that
//! changed come from git or the turn's own `files_written`, and any
//! difference from the agent's `changed_files` is recorded as a fact. A
//! missing or invalid block is not an error and blocks nothing.
//!
//! Nothing calls this yet: D1 wires it into the turn's end and into
//! `agent_first_prompt` in stage 3.

use serde_json::{json, Map, Value};

/// The fence's info string, exactly.
pub const LABEL: &str = "codevalanche-report";

/// `status` (D1.1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Done,
    Partial,
    Blocked,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Status::Done => "done",
            Status::Partial => "partial",
            Status::Blocked => "blocked",
        }
    }
}

/// The report's fields, all optional (D1.1). Unknown fields are dropped.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Report {
    pub status: Option<Status>,
    pub summary: Option<String>,
    /// `None` when the agent did not say; normalised paths otherwise.
    pub changed_files: Option<Vec<String>>,
    pub tests: Vec<Value>,
    pub background: Vec<Value>,
    pub remaining: Vec<String>,
    pub questions: Vec<String>,
    pub remember: Vec<String>,
    /// A number keeps its JSON text (`795`, `1.5`).
    pub result: Option<String>,
}

impl Report {
    /// What `report_json` stores: only the fields the agent gave.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        if let Some(status) = self.status {
            out.insert("status".into(), json!(status.as_str()));
        }
        if let Some(summary) = &self.summary {
            out.insert("summary".into(), json!(summary));
        }
        if let Some(files) = &self.changed_files {
            out.insert("changed_files".into(), json!(files));
        }
        for (key, list) in [("tests", &self.tests), ("background", &self.background)] {
            if !list.is_empty() {
                out.insert(key.into(), Value::Array(list.clone()));
            }
        }
        for (key, list) in [("remaining", &self.remaining), ("questions", &self.questions), ("remember", &self.remember)] {
            if !list.is_empty() {
                out.insert(key.into(), json!(list));
            }
        }
        if let Some(result) = &self.result {
            out.insert("result".into(), json!(result));
        }
        Value::Object(out)
    }
}

/// What the final answer holds (D1.2).
#[derive(Clone, Debug, PartialEq)]
pub enum Extracted {
    Missing,
    /// Not one valid JSON object, or a field of the wrong type (named in the reason).
    Invalid(String),
    Present(Report),
}

/// A path as git prints it: `/` separators, no leading `./`.
pub fn normalize_path(path: &str) -> String {
    let mut path = path.trim().replace('\\', "/");
    while let Some(rest) = path.strip_prefix("./") {
        path = rest.to_owned();
    }
    path
}

/// A CommonMark code fence opening: up to 3 spaces, then 3+ backticks or
/// tildes; returns (char, run length, info string).
fn fence(line: &str) -> Option<(char, usize, &str)> {
    let indent = line.len() - line.trim_start_matches(' ').len();
    if indent > 3 {
        return None;
    }
    let rest = &line[indent..];
    let ch = rest.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let run = rest.chars().take_while(|c| *c == ch).count();
    if run < 3 {
        return None;
    }
    let info = rest[run..].trim();
    // A backtick fence's info string has no backtick.
    if ch == '`' && info.contains('`') {
        return None;
    }
    Some((ch, run, info))
}

/// The body of the last fence opened with exactly three backticks and the
/// info string `codevalanche-report`. A block shown inside another fence is
/// text, not a fence. An unclosed block runs to the end of the answer.
fn last_block(answer: &str) -> Option<String> {
    let mut last = None;
    let mut open: Option<(char, usize, bool, Vec<&str>)> = None;
    for line in answer.lines() {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if let Some((ch, run, is_report, body)) = open.as_mut() {
            let closes = fence(line).is_some_and(|(c, n, info)| c == *ch && n >= *run && info.is_empty());
            if closes {
                if *is_report {
                    last = Some(body.join("\n"));
                }
                open = None;
            } else {
                body.push(line);
            }
            continue;
        }
        if let Some((ch, run, info)) = fence(line) {
            open = Some((ch, run, ch == '`' && run == 3 && info == LABEL, vec![]));
        }
    }
    if let Some((_, _, true, body)) = open {
        last = Some(body.join("\n"));
    }
    last
}

fn text_field(object: &Map<String, Value>, key: &str) -> Result<Option<String>, String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(format!("{key} must be text")),
    }
}

fn texts_field(object: &Map<String, Value>, key: &str) -> Result<Option<Vec<String>>, String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| item.as_str().map(str::to_owned).ok_or_else(|| format!("{key} must be a list of texts")))
            .collect::<Result<Vec<_>, _>>()
            .map(Some),
        // n11696: one text where a list is asked is that one item; an empty text is none.
        Some(Value::String(text)) if text.trim().is_empty() => Ok(Some(vec![])),
        Some(Value::String(text)) => Ok(Some(vec![text.clone()])),
        Some(_) => Err(format!("{key} must be a list of texts")),
    }
}

fn list_field(object: &Map<String, Value>, key: &str) -> Result<Vec<Value>, String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(vec![]),
        Some(Value::Array(items)) => Ok(items.clone()),
        Some(_) => Err(format!("{key} must be a list")),
    }
}

fn validate(object: &Map<String, Value>) -> Result<Report, String> {
    let status = match text_field(object, "status").map_err(|_| "status must be done, partial or blocked".to_owned())? {
        None => None,
        Some(s) => Some(match s.as_str() {
            "done" => Status::Done,
            "partial" => Status::Partial,
            "blocked" => Status::Blocked,
            _ => return Err("status must be done, partial or blocked".into()),
        }),
    };
    let result = match object.get("result") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        Some(_) => return Err("result must be text or a number".into()),
    };
    Ok(Report {
        status,
        summary: text_field(object, "summary")?,
        changed_files: texts_field(object, "changed_files")?.map(|files| files.iter().map(|f| normalize_path(f)).collect()),
        tests: list_field(object, "tests")?,
        background: list_field(object, "background")?,
        remaining: texts_field(object, "remaining")?.unwrap_or_default(),
        questions: texts_field(object, "questions")?.unwrap_or_default(),
        remember: texts_field(object, "remember")?.unwrap_or_default(),
        result,
    })
}

/// D1.1–D1.2: the report in an agent's final answer.
pub fn extract(answer: &str) -> Extracted {
    let Some(body) = last_block(answer) else { return Extracted::Missing };
    let value: Value = match serde_json::from_str(body.trim()) {
        Ok(value) => value,
        Err(e) => return Extracted::Invalid(format!("not valid JSON: {e}")),
    };
    let Value::Object(object) = value else { return Extracted::Invalid("not a JSON object".into()) };
    match validate(&object) {
        Ok(report) => Extracted::Present(report),
        Err(reason) => Extracted::Invalid(reason),
    }
}

/// What the turn's end stores: `report_json` (empty unless a valid report
/// is there) and the facts about the report.
#[derive(Clone, Debug, PartialEq)]
pub struct Facts {
    pub report_json: Option<Value>,
    /// `report`: `present` | `missing` | `invalid`; `report_error` with an
    /// invalid one; `report_mismatch` `{unreported, not_changed}` when the
    /// agent's `changed_files` differs from what was observed.
    pub facts: Value,
}

/// D1.2–D1.3. `observed_files`: the files that changed in the turn, from
/// git or `files_written` (K4.6), never from the report.
pub fn facts(answer: &str, observed_files: &[String]) -> Facts {
    match extract(answer) {
        Extracted::Missing => Facts { report_json: None, facts: json!({"report": "missing"}) },
        Extracted::Invalid(reason) => Facts { report_json: None, facts: json!({"report": "invalid", "report_error": reason}) },
        Extracted::Present(report) => {
            let mut facts = json!({"report": "present"});
            if let Some(claimed) = &report.changed_files {
                // Compare sorted, distinct paths in both directions. The
                // original report retains the agent's order and duplicates.
                use std::collections::BTreeSet;
                let normalized: Vec<_> = observed_files.iter().map(|f| normalize_path(f)).collect();
                let observed: BTreeSet<_> = normalized.iter().collect();
                let claimed: BTreeSet<_> = claimed.iter().collect();
                let unreported: Vec<_> = observed.difference(&claimed).copied().collect();
                let not_changed: Vec<_> = claimed.difference(&observed).copied().collect();
                if !unreported.is_empty() || !not_changed.is_empty() {
                    facts["report_mismatch"] = json!({"unreported": unreported, "not_changed": not_changed});
                }
            }
            Facts { report_json: Some(report.to_json()), facts }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn answer(block: &str) -> String {
        format!("I fixed the login.\n\n```codevalanche-report\n{block}\n```\n")
    }

    #[test]
    fn n10_d1_18_missing_report_block_is_not_error_parser() {
        let facts = facts("All done, the login works now.", &["src/login.rs".to_owned()]);
        assert_eq!(facts.report_json, None);
        assert_eq!(facts.facts["report"], "missing");
        assert!(facts.facts.get("report_mismatch").is_none(), "no claim, nothing to compare");
        // An invalid block is not an error either.
        let invalid = facts_of(&answer("{not json"));
        assert_eq!((invalid.report_json, invalid.facts["report"].as_str()), (None, Some("invalid")));
    }

    fn facts_of(text: &str) -> Facts {
        facts(text, &[])
    }

    /// n11696 (Maintainer's re-grade on 1.1.69.5): "V5 numărare nouă" answered
    /// 1965 and wrote `"remaining": ""`. The whole block was refused as
    /// "remaining must be a list of texts", so the recompute check said the
    /// result was missing. One text where a list is asked is that one item;
    /// an empty text is an empty list. The result is kept either way.
    #[test]
    fn n11696_a_text_where_a_list_is_asked_keeps_the_report_and_its_result() {
        // Byte for byte as missions_turns.answer holds it on the PC (16 Nov).
        let real = facts(include_str!("../tests/fixtures/n11696-v5-numarare-answer.txt"), &[]);
        assert_eq!(real.facts["report"], "present", "{:?}", real.facts);
        let report = real.report_json.unwrap();
        assert_eq!(report["result"], "1965");
        assert!(report.get("remaining").is_none(), "an empty text is nothing remaining");
        let one = facts_of(&answer(r#"{"result":"ok","remaining":"nimic","questions":"Which branch?","changed_files":"./src/a.rs"}"#));
        let report = one.report_json.unwrap();
        assert_eq!(report["remaining"], json!(["nimic"]));
        assert_eq!(report["questions"], json!(["Which branch?"]));
        assert_eq!(report["changed_files"], json!(["src/a.rs"]));
        // A number or an object where a list of texts is asked is still refused.
        assert_eq!(facts_of(&answer(r#"{"result":"1","remaining":3}"#)).facts["report"], "invalid");
    }

    #[test]
    fn n10_d1_19_report_mismatch_recorded_parser() {
        let text = answer(r#"{"status": "done", "changed_files": ["src/login.rs"]}"#);
        let observed = ["src/login.rs".to_owned(), "src/session.rs".to_owned()];
        let facts = facts(&text, &observed);
        assert_eq!(facts.facts["report"], "present");
        assert_eq!(facts.facts["report_mismatch"], json!({"unreported": ["src/session.rs"], "not_changed": []}));
        assert_eq!(facts.report_json.unwrap()["changed_files"], json!(["src/login.rs"]));
    }

    #[test]
    fn the_last_labelled_block_wins_and_other_blocks_do_not_count() {
        let text = "Plan:\n```codevalanche-report\n{\"status\": \"partial\"}\n```\nMore work.\n```json\n{\"status\": \"blocked\"}\n```\n```codevalanche-report\n{\"status\": \"done\", \"summary\": \"ok\"}\n```\nThanks.";
        let Extracted::Present(report) = extract(text) else { panic!("present") };
        assert_eq!(report.status, Some(Status::Done));
        assert_eq!(report.summary.as_deref(), Some("ok"));
    }

    #[test]
    fn a_block_shown_inside_another_fence_is_not_the_report() {
        let text = "Example for you:\n````markdown\n```codevalanche-report\n{\"status\": \"done\"}\n```\n````\nNo report from me.";
        assert_eq!(extract(text), Extracted::Missing);
    }

    #[test]
    fn only_the_exact_label_on_a_three_backtick_fence_counts() {
        for text in [
            "```json\n{\"status\": \"done\"}\n```",
            "```codevalanche-reports\n{\"status\": \"done\"}\n```",
            "```Codevalanche-Report\n{\"status\": \"done\"}\n```",
            "~~~codevalanche-report\n{\"status\": \"done\"}\n~~~",
            "````codevalanche-report\n{\"status\": \"done\"}\n````",
            "text ```codevalanche-report {\"status\": \"done\"} ```",
        ] {
            assert_eq!(extract(text), Extracted::Missing, "{text}");
        }
        let spaced = "```codevalanche-report   \r\n{\"status\": \"done\"}\r\n```  \r\n";
        assert!(matches!(extract(spaced), Extracted::Present(_)), "trailing spaces and CRLF are fine");
    }

    #[test]
    fn every_field_is_optional_and_unknown_fields_are_ignored() {
        let Extracted::Present(empty) = extract(&answer("{}")) else { panic!() };
        assert_eq!(empty, Report::default());
        let full = answer(r#"{"status": "blocked", "summary": "s", "changed_files": ["a.rs", "./b\\c.rs"], "tests": ["cargo test", {"cmd": "npm test", "ok": true}],
            "background": [{"pid": 4}], "remaining": ["r"], "questions": ["q?"], "remember": ["node 22"], "result": 795, "extra": {"x": 1}}"#);
        let Extracted::Present(report) = extract(&full) else { panic!() };
        assert_eq!(report.status, Some(Status::Blocked));
        assert_eq!(report.changed_files.as_deref().unwrap(), ["a.rs", "b/c.rs"], "paths normalised");
        assert_eq!(report.tests.len(), 2);
        assert_eq!(report.result.as_deref(), Some("795"), "a number keeps its JSON text");
        let json = report.to_json();
        assert!(json.get("extra").is_none());
        assert_eq!(json["status"], "blocked");
        assert_eq!(json["result"], "795");
    }

    #[test]
    fn a_field_of_the_wrong_type_makes_the_report_invalid_with_its_name() {
        for (block, field) in [
            (r#"{"status": "finished"}"#, "status"),
            (r#"{"summary": 3}"#, "summary"),
            (r#"{"changed_files": 3}"#, "changed_files"),
            (r#"{"changed_files": [1]}"#, "changed_files"),
            (r#"{"remember": [{"a": 1}]}"#, "remember"),
            (r#"{"tests": "all green"}"#, "tests"),
            (r#"{"result": ["795"]}"#, "result"),
        ] {
            match extract(&answer(block)) {
                Extracted::Invalid(reason) => assert!(reason.contains(field), "{block}: {reason}"),
                other => panic!("{block}: {other:?}"),
            }
        }
        for block in ["[1, 2]", "\"done\"", "", "{\"status\": \"done\"} trailing"] {
            assert!(matches!(extract(&answer(block)), Extracted::Invalid(_)), "{block:?}");
        }
        let facts = facts_of(&answer(r#"{"status": "finished"}"#));
        assert_eq!(facts.facts["report"], "invalid");
        assert!(facts.facts["report_error"].as_str().unwrap().contains("status"));
    }

    #[test]
    fn an_unclosed_report_block_runs_to_the_end_of_the_answer() {
        let text = "Done.\n```codevalanche-report\n{\"status\": \"done\"}\n";
        assert!(matches!(extract(text), Extracted::Present(_)));
    }

    #[test]
    fn the_app_believes_the_observed_files_not_the_report() {
        let text = answer(r#"{"changed_files": ["src/a.rs", "src/claimed.rs", "./src\\b.rs"]}"#);
        let mismatch = facts(&text, &["src/a.rs".into(), "src\\b.rs".into()]);
        assert_eq!(mismatch.facts["report_mismatch"], json!({"unreported": [], "not_changed": ["src/claimed.rs"]}));
        let agrees = facts(&answer(r#"{"changed_files": ["x.rs"]}"#), &["./x.rs".into()]);
        assert!(agrees.facts.get("report_mismatch").is_none(), "nothing to record when they agree");
        let silent = facts(&answer(r#"{"status": "done"}"#), &["x.rs".into()]);
        assert!(silent.facts.get("report_mismatch").is_none(), "no changed_files claim, nothing to compare");
    }
}

#[cfg(test)]
#[test]
fn report22_large_claim_keeps_sorted_distinct_mismatches() {
    let observed: Vec<_> = (0..4096).map(|i| format!("src/file-{i:04}.rs")).collect();
    let mut claimed: Vec<_> = observed.iter().rev().take(4094).cloned().collect();
    claimed.extend(["z.rs", "./a.rs", "a.rs"].map(str::to_owned));
    let answer = format!("```codevalanche-report\n{}\n```", json!({"changed_files":claimed}));
    let start = std::time::Instant::now();
    let result = facts(&answer, &observed);
    println!("4096 paths, reversed: {:?}", start.elapsed());
    assert_eq!(result.facts["report_mismatch"], json!({
        "unreported":["src/file-0000.rs", "src/file-0001.rs"], "not_changed":["a.rs","z.rs"]
    }));
}
