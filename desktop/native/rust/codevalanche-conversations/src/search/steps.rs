//! COR-S (5 Dec 2026): Ctrl+F finds a string that is only inside a folded
//! step (the command a turn ran and what it printed), and the hit names that
//! step, so the transcript can open exactly it.
//!
//! What is indexed is what a person can open in the turn: the run owner's own
//! fold of the run (the steps route's rows: each step's label and its kept
//! output lines), never the raw journal. It is bounded (`STEP_TEXT_CHARS` per
//! step, `RUN_TEXT_CHARS` per run), kept once per run (on the newest answer of
//! that run in the conversation) and read lazily: a search indexes the runs it
//! has not seen yet within a small time budget, so the index never holds the
//! message lease long and a write never waits on it. A message row that is
//! rewritten or removed drops its run's step rows (trigger), and the next
//! search reads the run again; a deleted chat leaves nothing (secure_delete).
use super::{normalize, sql};
use crate::messages::RuntimeMessageEvidence;
use crate::Result;
use rusqlite::{params, Connection};
use serde_json::Value;
use std::time::{Duration, Instant};

/// One step's searchable text: at most this many characters.
pub const STEP_TEXT_CHARS: usize = 16_000;
/// One run's searchable step text: at most this many characters.
pub const RUN_TEXT_CHARS: usize = 200_000;
/// A search page spends at most this long reading runs it has not indexed yet.
const INDEX_BUDGET: Duration = Duration::from_millis(400);
/// ... and reads at most this many runs.
const INDEX_RUNS_PER_SEARCH: usize = 48;

pub(super) const SCHEMA: &str = "CREATE TABLE steps (rowid INTEGER PRIMARY KEY, conversation TEXT NOT NULL, id TEXT NOT NULL,
      run TEXT NOT NULL, step TEXT NOT NULL, folded TEXT NOT NULL, text TEXT NOT NULL, UNIQUE(conversation,run,step));
    CREATE INDEX steps_message ON steps(conversation,id);
    CREATE VIRTUAL TABLE step_grams USING fts5(folded, tokenize='trigram case_sensitive 1');
    CREATE TABLE step_runs (conversation TEXT NOT NULL, run TEXT NOT NULL, settled INTEGER NOT NULL, PRIMARY KEY(conversation,run));
    CREATE TRIGGER steps_insert AFTER INSERT ON steps BEGIN INSERT INTO step_grams(rowid,folded) VALUES(new.rowid,new.folded); END;
    CREATE TRIGGER steps_delete AFTER DELETE ON steps BEGIN DELETE FROM step_grams WHERE rowid=old.rowid; END;
    CREATE TRIGGER messages_steps_delete AFTER DELETE ON messages WHEN old.run IS NOT NULL BEGIN
      DELETE FROM steps WHERE conversation=old.conversation AND run=old.run;
      DELETE FROM step_runs WHERE conversation=old.conversation AND run=old.run; END;";
pub(super) const REQUIRED: [&str; 7] = [
    "steps",
    "steps_message",
    "step_grams",
    "step_runs",
    "steps_insert",
    "steps_delete",
    "messages_steps_delete",
];

/// One step a person can open, and the text it shows when opened.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepText {
    pub id: String,
    pub text: String,
}
/// A run's steps as the run owner folds them; `settled` once the run ended.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RunStepTexts {
    pub steps: Vec<StepText>,
    pub settled: bool,
}

fn take_chars(value: &str, limit: usize) -> &str {
    match value.char_indices().nth(limit) {
        Some((end, _)) => &value[..end],
        None => value,
    }
}

/// The steps route's fold (`{steps:[{id,label,output:{lines},outputHidden}],settled}`)
/// as searchable text: the label (the command) and the kept output lines. A
/// hidden output is not searchable, as it is not readable.
pub fn step_texts_from_fold(fold: &Value) -> RunStepTexts {
    let mut steps = Vec::new();
    let mut total = 0usize;
    for step in fold["steps"].as_array().into_iter().flatten() {
        let Some(id) = step["id"].as_str().filter(|id| !id.is_empty()) else { continue };
        let mut parts = Vec::new();
        if let Some(label) = step["label"].as_str().filter(|label| !label.trim().is_empty()) {
            parts.push(label);
        }
        if step["outputHidden"] != true {
            parts.extend(step["output"]["lines"].as_array().into_iter().flatten().filter_map(Value::as_str));
        }
        let joined = parts.join("\n").replace('\0', "");
        let text = take_chars(&joined, STEP_TEXT_CHARS);
        if text.trim().is_empty() {
            continue;
        }
        let size = text.chars().count();
        if total + size > RUN_TEXT_CHARS {
            break;
        }
        total += size;
        steps.push(StepText { id: id.to_owned(), text: text.to_owned() });
    }
    RunStepTexts { steps, settled: fold["settled"] == true }
}

fn store(db: &Connection, cid: &str, message: &str, run: &str, texts: &RunStepTexts) -> Result<()> {
    db.execute_batch("SAVEPOINT step_index").map_err(sql)?;
    let written = (|| {
        db.execute("DELETE FROM steps WHERE conversation=? AND run=?", params![cid, run]).map_err(sql)?;
        for step in &texts.steps {
            let text = crate::copies::text(&step.text);
            db.execute(
                "INSERT OR IGNORE INTO steps(conversation,id,run,step,folded,text) VALUES(?,?,?,?,?,?)",
                params![cid, message, run, step.id, normalize(&text), text],
            )
            .map_err(sql)?;
        }
        db.execute(
            "INSERT OR REPLACE INTO step_runs(conversation,run,settled) VALUES(?,?,?)",
            params![cid, run, i64::from(texts.settled)],
        )
        .map_err(sql)?;
        Ok(())
    })();
    match written {
        Ok(()) => db.execute_batch("RELEASE step_index").map_err(sql),
        Err(e) => {
            let _ = db.execute_batch("ROLLBACK TO step_index; RELEASE step_index");
            Err(e)
        }
    }
}

/// Reads the runs whose steps are not indexed yet (newest first), within the budget.
pub(super) fn index_pending(db: &Connection, wid: &str, owner: &dyn RuntimeMessageEvidence) -> Result<usize> {
    index_pending_within(db, wid, owner, INDEX_BUDGET, INDEX_RUNS_PER_SEARCH)
}

pub(super) fn index_pending_within(
    db: &Connection,
    wid: &str,
    owner: &dyn RuntimeMessageEvidence,
    budget: Duration,
    runs: usize,
) -> Result<usize> {
    let started = Instant::now();
    let mut stmt = db
        .prepare(
            "SELECT m.conversation,m.run,m.id FROM messages m WHERE m.run IS NOT NULL AND NOT EXISTS
             (SELECT 1 FROM step_runs s WHERE s.conversation=m.conversation AND s.run=m.run AND s.settled=1)
             ORDER BY m.created DESC,m.id",
        )
        .map_err(sql)?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
        .map_err(sql)?;
    let mut pending = Vec::<(String, String, String)>::new();
    for row in rows {
        let row = row.map_err(sql)?;
        if pending.iter().any(|(c, r, _)| *c == row.0 && *r == row.1) {
            continue;
        }
        pending.push(row);
        if pending.len() >= runs {
            break;
        }
    }
    drop(stmt);
    let mut indexed = 0;
    for (cid, run, message) in pending {
        if indexed > 0 && started.elapsed() >= budget {
            break;
        }
        let texts = match owner.run_step_texts(wid, &cid, &run) {
            Ok(Some(texts)) => texts,
            // No such run for this conversation (or not this owner's): nothing to find, never asked again.
            Ok(None) => RunStepTexts { steps: Vec::new(), settled: true },
            // The run owner is not up yet: the next search asks again.
            Err(e) if e.status == 503 => break,
            Err(_) => RunStepTexts { steps: Vec::new(), settled: true },
        };
        store(db, &cid, &message, &run, &texts)?;
        indexed += 1;
    }
    Ok(indexed)
}

/// Fills `temp.step_matches` (message rowid -> its first matching step) for the
/// query's tokens; a step matches when ALL tokens are in that one step.
pub(super) fn find(db: &Connection, long: &[&String], short: &[&String]) -> Result<()> {
    db.execute_batch(
        "DROP TABLE IF EXISTS temp.step_matches;CREATE TEMP TABLE step_matches(id INTEGER PRIMARY KEY,step INTEGER NOT NULL)",
    )
    .map_err(sql)?;
    // The trigram index needs a 3-character token to narrow the steps; a
    // query of short words only is answered from the message bodies.
    if long.is_empty() {
        return Ok(());
    }
    let quote = |s: &str| format!("\"{}\"", s.replace('"', "\"\""));
    let mut filters = vec!["s.rowid IN (SELECT rowid FROM step_grams WHERE step_grams MATCH ?)".to_string()];
    let mut args: Vec<String> = vec![long.iter().map(|t| quote(t)).collect::<Vec<_>>().join(" AND ")];
    for token in short {
        filters.push("instr(s.folded,?)>0".into());
        args.push((*token).clone());
    }
    db.execute(
        &format!(
            "INSERT OR IGNORE INTO step_matches(id,step) SELECT m.rowid,s.rowid FROM steps s JOIN messages m
             ON m.conversation=s.conversation AND m.id=s.id WHERE {} ORDER BY s.rowid",
            filters.join(" AND ")
        ),
        rusqlite::params_from_iter(args),
    )
    .map_err(sql)?;
    // A message whose own words match is a message hit; its steps add nothing.
    db.execute_batch(
        "DELETE FROM step_matches WHERE id IN (SELECT id FROM matches);
         INSERT INTO matches(id) SELECT id FROM step_matches",
    )
    .map_err(sql)?;
    Ok(())
}
