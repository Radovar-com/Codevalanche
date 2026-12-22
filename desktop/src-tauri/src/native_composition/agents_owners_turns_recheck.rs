//! When the app repeats a turn's tests by itself (1.1.89.3), and what it keeps.
//! Only for a turn that just ended and in which the agent ran tests: opening
//! an old conversation never starts anything. One check at a time, its answer
//! kept 30 days, as long as the turn's own snapshot.
use codevalanche_fs_journal::{atomic, turn::{TurnRecord, TurnStore}};
use codevalanche_missions::recheck::{recheck as run, RecheckVerdict};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

const FRESH_MS: i64 = 10 * 60_000;
const KEPT: Duration = Duration::from_secs(30 * 24 * 60 * 60);
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());

/// The agent ran a test command in this turn and it ended well, so running
/// the turn's own tests again is nothing the person has not already allowed.
fn ran_tests(steps: &Value) -> bool {
    steps["steps"].as_array().into_iter().flatten().any(|step| {
        step["kind"] == "command" && step["status"] == "done"
            && step["exitCode"].as_i64().is_none_or(|code| code == 0)
            && step["label"].as_str().is_some_and(|label| label
                .split(|c: char| !c.is_ascii_alphanumeric())
                .any(|word| matches!(word, "test" | "tests" | "vitest" | "pytest")))
    })
}

fn read(path: &Path) -> Option<Option<(bool, Vec<String>)>> {
    let saved: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    let tests: Vec<String> = serde_json::from_value(saved["tests"].clone()).ok()?;
    Some((!tests.is_empty()).then_some((saved["fixed"] == true, tests)))
}

fn sweep(dir: &Path, keep: Duration) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let old = entry.metadata().and_then(|m| m.modified()).ok()
            .and_then(|at| at.elapsed().ok()).is_some_and(|age| age > keep);
        if old {
            let path = entry.path();
            let _ = if path.is_dir() { std::fs::remove_dir_all(path) } else { std::fs::remove_file(path) };
        }
    }
}

pub(super) fn recheck(profile: &Path, workspace: &Value, store: &TurnStore, record: &TurnRecord, folder: &Path,
    now_ms: i64, steps: impl FnOnce() -> Option<Value>) -> Option<(bool, Vec<String>)> {
    let home = profile.join("turn-rechecks");
    let key = format!("{:x}", Sha256::digest(json!([workspace, record.id]).to_string().as_bytes()));
    let saved = home.join("answers").join(format!("{key}.json"));
    if let Some(answer) = read(&saved) {
        return answer;
    }
    if now_ms - record.updated_at_ms > FRESH_MS || !ran_tests(&steps()?) {
        return None;
    }
    let _turn = ONE_AT_A_TIME.lock().unwrap_or_else(|held| held.into_inner());
    if let Some(answer) = read(&saved) {
        return answer; // another window asked for the same turn
    }
    let copies = home.join("copies");
    // What a closed app left behind.
    sweep(&copies, Duration::from_secs(60 * 60));
    sweep(&home.join("answers"), KEPT);
    let env = super::super::missions::check_environment_from(std::env::vars().collect());
    let found = run(store, record, folder, &copies, env).map(|r| (r.verdict == RecheckVerdict::Fixed, r.tests));
    let (fixed, tests) = found.clone().unwrap_or_default();
    if std::fs::create_dir_all(home.join("answers")).is_ok() {
        let _ = atomic::replace_private_file(&saved, json!({"fixed":fixed,"tests":tests}).to_string().as_bytes());
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_finished_turn_is_checked_once_and_an_old_one_never() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir(&root).unwrap();
        let store = TurnStore::open(&root, &dir.path().join("state")).unwrap();
        std::fs::write(root.join("send.mjs"), "export const send = n => n\n").unwrap();
        let now = super::super::now_ms();
        store.begin("turn", now).unwrap();
        std::fs::write(root.join("send.mjs"), "export const send = n => 1\n").unwrap();
        std::fs::write(root.join("send.test.mjs"), "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {send} from './send.mjs'\ntest('sends once', () => assert.equal(send(2), 1))\n").unwrap();
        let record = store.finish("turn", now).unwrap();
        let steps = |label: &str| Some(json!({"steps":[{"kind":"command","status":"done","label":label}]}));
        let ask = |profile: &str, at: i64, label: &str| recheck(&dir.path().join(profile), &json!("w"), &store, &record, &root, at, || steps(label));
        assert_eq!(ask("a", now + FRESH_MS + 1, "node --test"), None, "an old turn");
        assert_eq!(ask("a", now, "git status"), None, "the agent ran no tests");
        let found = Some((true, vec!["sends once".to_owned()]));
        assert_eq!(ask("a", now, "node --test send.test.mjs"), found);
        assert_eq!(ask("c", now, "npx vitest run"), found);
        assert_eq!(ask("d", now, "pytest -q"), found);
        // Later, and without the steps: the kept answer, no new run.
        std::fs::remove_file(root.join("send.mjs")).unwrap();
        assert_eq!(ask("a", now + FRESH_MS + 1, ""), found);
        assert_eq!(ask("b", now + FRESH_MS + 1, "node --test"), None);
    }
}
