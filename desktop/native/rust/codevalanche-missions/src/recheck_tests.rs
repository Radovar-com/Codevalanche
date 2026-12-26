use super::*;
use std::fs;

const HEAD: &str = "import test from 'node:test'\nimport assert from 'node:assert/strict'\n";
const OLD: &str = "export const send = n => n\n";
const NEW: &str = "export const send = n => 1\n";
const CHECK: &str = "import {send} from './send.mjs'\ntest('a double click sends once', () => assert.equal(send(2), 1))\n";

/// Every file under `dir` with its bytes, to prove the project was not touched.
fn listing(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut out = BTreeMap::new();
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() { out.extend(listing(&path)); } else { let bytes = fs::read(&path).unwrap(); out.insert(path, bytes); }
    }
    out
}

fn check(before: &[(&str, &str)], after: &[(&str, &str)], packages: &[(&str, &str)]) -> Option<Recheck> {
    check_with(before, after, |root| write(root, packages))
}

fn write(root: &Path, files: &[(&str, &str)]) {
    for (path, text) in files {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
}

fn check_with(before: &[(&str, &str)], after: &[(&str, &str)], install: impl FnOnce(&Path)) -> Option<Recheck> {
    // The agent ran the turn's tests with the tool they are written for.
    let command = match after.iter().find(|(path, _)| is_test_file(path)).map(|(path, text)| Runner::of(path, text)) {
        Some(Some(Runner::Vitest)) => "npx vitest run",
        Some(Some(Runner::Pytest)) => "pytest tests/test_send.py",
        _ => "node --test",
    };
    check_ran(before, after, install, command, |_| ())
}

/// `later` is what happened in the project after the agent's `command`.
fn check_ran(before: &[(&str, &str)], after: &[(&str, &str)], install: impl FnOnce(&Path), command: &str, later: impl FnOnce(&Path)) -> Option<Recheck> {
    let dir = tempfile::tempdir().unwrap();
    let (root, state, home) = (dir.path().join("project"), dir.path().join("state"), dir.path().join("home"));
    fs::create_dir_all(&root).unwrap();
    write(&root, &[(".gitignore", "node_modules/\n.venv/\n")]);
    write(&root, before);
    install(&root);
    let store = TurnStore::open(&root, &state).unwrap();
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
    store.begin("turn", now).unwrap();
    write(&root, after);
    let at = chrono::Utc::now().to_rfc3339();
    let ran = scope::commands(&serde_json::json!({"steps":[{"id":"codex:1","kind":"command","status":"done","exitCode":0,"startedAt":at,"label":command}]}));
    // What `later` writes must carry a file time after the command's.
    let after_command = chrono::Utc::now().timestamp_millis();
    let clock = dir.path().join("clock");
    while {
        // A rewrite of an empty file with nothing does not move its time on Windows.
        fs::write(&clock, "x").unwrap();
        let written = fs::metadata(&clock).unwrap().modified().unwrap();
        written.duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64 <= after_command
    } {}
    later(&root);
    let record = store.finish("turn", now + 1).unwrap();
    let project = listing(&root);
    let result = recheck(&store, &record, &root, &home, std::env::vars().collect(), &ran);
    assert!(listing(&root) == project, "the project folder is never written");
    assert_eq!(fs::read_dir(&home).map(|d| d.count()).unwrap_or(0), 0, "the copies are removed");
    result
}

fn found(verdict: RecheckVerdict, name: &str) -> Option<Recheck> {
    Some(Recheck { verdict, tests: vec![name.into()] })
}

#[test]
fn a_repair_is_shown_only_when_its_test_fails_on_the_old_code() {
    let suite = format!("{HEAD}{CHECK}");
    let before = [("send.mjs", OLD)];
    assert_eq!(check(&before, &[("send.mjs", NEW), ("send.test.mjs", &suite)], &[]),
        found(RecheckVerdict::Fixed, "a double click sends once"));
    // The same test over a change that repaired nothing the test looks at.
    let weak = suite.replace("send(2)", "send(1)");
    assert_eq!(check(&before, &[("send.mjs", NEW), ("send.test.mjs", &weak)], &[]),
        found(RecheckVerdict::PassesOnBoth, "a double click sends once"));
}

#[test]
fn nothing_is_claimed_when_the_runs_do_not_show_the_problem() {
    let suite = format!("{HEAD}{CHECK}");
    let before = [("send.mjs", OLD)];
    // Not repaired: the test still fails on the new code.
    assert_eq!(check(&before, &[("send.mjs", "export const send = n => n + 0\n"), ("send.test.mjs", &suite)], &[]), None);
    // The old code has no such export: an import error, not the problem.
    let missing = suite.replace("send", "sendOnce").replace("./sendOnce.mjs", "./send.mjs");
    assert_eq!(check(&before, &[("send.mjs", "export const sendOnce = n => 1\n"), ("send.test.mjs", &missing)], &[]), None);
    // A crash on the old code is not a failed assertion.
    let crash = suite.replace("assert.equal(send(2), 1)", "send.once()");
    assert_eq!(check(&before, &[("send.mjs", "export const send = n => 1\nsend.once = () => 1\n"), ("send.test.mjs", &crash)], &[]), None);
    // Only tests changed, or only code changed.
    assert_eq!(check(&[("send.mjs", NEW)], &[("send.test.mjs", &suite)], &[]), None);
    assert_eq!(check(&[("send.mjs", OLD), ("send.test.mjs", &suite)], &[("send.mjs", NEW)], &[]), None);
}

#[test]
fn a_test_writes_only_in_the_copies_even_through_its_packages() {
    let suite = format!("{HEAD}{CHECK}import {{writeFileSync}} from 'node:fs'\nimport {{file}} from 'pkg'\nwriteFileSync(file, 'changed')\nwriteFileSync('send.mjs', 'changed')\n");
    let packages = [
        ("node_modules/pkg/package.json", "{\"name\":\"pkg\",\"type\":\"module\",\"exports\":\"./index.js\"}"),
        ("node_modules/pkg/index.js", "import {fileURLToPath} from 'node:url'\nexport const file = fileURLToPath(new URL('data.txt', import.meta.url))\n"),
        ("node_modules/pkg/data.txt", "original"),
    ];
    assert_eq!(check(&[("send.mjs", OLD)], &[("send.mjs", NEW), ("send.test.mjs", &suite)], &packages),
        found(RecheckVerdict::Fixed, "a double click sends once"));
}

#[test]
fn suites_skipped_and_repeated_names_are_never_taken_for_a_test() {
    let tap = "TAP version 13\n# Subtest: form\n    # Subtest: sends once\n    not ok 1 - sends once\n      ---\n      type: 'test'\n      code: 'ERR_ASSERTION'\n      ...\n    1..1\nnot ok 1 - form\n  ---\n  type: 'suite'\n  code: 'ERR_TEST_FAILURE'\n  ...\n1..1\n";
    assert_eq!(rows(tap), Some(vec![("sends once".into(), Row::Asserted)]));
    assert_eq!(rows("ok 1 - same\nok 2 - same\n"), None);
    assert_eq!(rows("ok 1 - later # SKIP\n"), Some(vec![]));
}

#[test]
fn a_vitest_report_tells_a_failed_assertion_from_a_file_that_never_loaded() {
    // Shortened from reports Vitest 4.1.6 wrote.
    let report = r#"{"testResults":[{"assertionResults":[
        {"title":"a double click # sends once","status":"failed","failureMessages":["AssertionError: expected 2 to be 1 // Object.is equality\n    at send.test.js:3:75"]},
        {"title":"ok one","status":"passed","failureMessages":[]},
        {"title":"later","status":"skipped","failureMessages":[]},
        {"title":"t","status":"todo","failureMessages":[]},
        {"title":"crash","status":"failed","failureMessages":["TypeError: send.once is not a function\n    at send.test.js:3:164"]}
    ],"status":"failed","message":""}]}"#;
    assert_eq!(vitest_rows(report), Some(vec![
        ("a double click # sends once".into(), Row::Asserted), ("ok one".into(), Row::Passed), ("crash".into(), Row::Broke)]));
    let unloaded = r#"{"testResults":[{"assertionResults":[],"status":"failed","message":"Cannot find module './missing.js'"}]}"#;
    assert_eq!(vitest_rows(unloaded), None);
}

#[test]
#[ignore = "needs CODEVALANCHE_TEST_VITEST_PACKAGES, a flat node_modules with Vitest"]
fn a_repair_tested_with_vitest_is_repeated_on_the_old_code() {
    let packages = PathBuf::from(std::env::var_os("CODEVALANCHE_TEST_VITEST_PACKAGES").unwrap());
    let check = |after: &str, suite: &str| check_with(&[("send.mjs", OLD)], &[("send.mjs", after), ("send.test.mjs", suite)],
        |root| copy_packages(&packages, &root.join("node_modules")).unwrap());
    let suite = "import {expect, it} from 'vitest'\nimport {send} from './send.mjs'\nit('a double click sends once', () => expect(send(2)).toBe(1))\n";
    assert_eq!(check(NEW, suite), found(RecheckVerdict::Fixed, "a double click sends once"));
    let weak = suite.replace("send(2)", "send(1)");
    assert_eq!(check(NEW, &weak), found(RecheckVerdict::PassesOnBoth, "a double click sends once"));
    let crash = suite.replace("expect(send(2)).toBe(1)", "send.once()");
    assert_eq!(check("export const send = n => 1\nsend.once = () => 1\n", &crash), None);
}

#[test]
#[ignore = "needs CODEVALANCHE_TEST_PYTEST_VENV, a virtual environment with pytest"]
fn a_repair_tested_with_pytest_is_repeated_on_the_old_code() {
    let venv = PathBuf::from(std::env::var_os("CODEVALANCHE_TEST_PYTEST_VENV").unwrap());
    let check_in = |folder: &str, before: &str, after: &str, suite: &str, extra: &[(&str, &str)]| {
        let code = format!("{folder}send.py");
        check_with(&[(&code, before)], &[(&code, after), ("tests/test_send.py", suite)], |root| {
            copy_packages(&venv, &root.join(".venv")).unwrap();
            let project = root.display().to_string();
            let extra: Vec<_> = extra.iter().map(|(path, text)| (*path, text.replace("ROOT", &project))).collect();
            write(root, &extra.iter().map(|(path, text)| (*path, text.as_str())).collect::<Vec<_>>());
        })
    };
    let (old, new) = ("def send(n):\n    return n\n", "def send(n):\n    return 1\n");
    let suite = "from send import send\n\ndef test_a_double_click_sends_once():\n    assert send(2) == 1\n";
    let fixed = found(RecheckVerdict::Fixed, "test_a_double_click_sends_once");
    assert_eq!(check_in("", old, new, suite, &[]), fixed);
    assert_eq!(check_in("src/", old, new, suite, &[]), fixed);
    assert_eq!(check_in("", old, new, &suite.replace("send(2)", "send(1)"), &[]),
        found(RecheckVerdict::PassesOnBoth, "test_a_double_click_sends_once"));
    // A crash on the old code is not a failed assertion.
    let crash = suite.replace("assert send(2) == 1", "send(2, 3)");
    assert_eq!(check_in("", old, "def send(n, m=0):\n    return 1\n", &crash, &[]), None);
    // The test reaches the person's own folder, not the copy: nothing is said.
    let path = [("conftest.py", "import sys\nsys.path.insert(0, r'ROOT/lib')\n")];
    assert_eq!(check_in("lib/", old, new, suite, &path), None);
}

#[test]
fn a_changed_case_of_an_old_pytest_test_is_not_a_new_test() {
    let plan = Plan { runner: Runner::Pytest, files: vec![], old_tests: "def test_send(n):".into() };
    assert!(plan.had("test_send[2]") && !plan.had("test_send_twice[2]"));
}

/// Audit of 22 Dec 2026: any command with the word "test" let the app run every
/// test file the turn had changed.
#[test]
fn a_test_the_agent_did_not_run_is_never_started() {
    let suite = format!("{HEAD}{CHECK}");
    let marker = tempfile::tempdir().unwrap();
    let sign = marker.path().join("started");
    let other = format!("{HEAD}import {{writeFileSync}} from 'node:fs'\nwriteFileSync({}, '')\ntest('deploys', () => assert.ok(true))\n", serde_json::json!(sign));
    let after = [("send.mjs", NEW), ("send.test.mjs", suite.as_str()), ("deploy.test.mjs", other.as_str())];
    let check = |command: &str, later: &dyn Fn(&Path)| check_ran(&[("send.mjs", OLD)], &after, |_| (), command, later);
    let fixed = found(RecheckVerdict::Fixed, "a double click sends once");
    assert_eq!(check("node --test send.test.mjs", &|_| ()), fixed, "the file it ran is repeated");
    assert!(!sign.exists(), "the other one never starts");
    assert_eq!(check("npx vitest run", &|_| ()), None, "another tool");
    assert_eq!(check("git commit -m test", &|_| ()), None);
    // Rewritten after the agent's run: what it ran is not what would start now.
    assert_eq!(check("node --test send.test.mjs", &|root| write(root, &[("send.test.mjs", &other)])), None);
    assert!(!sign.exists());
    // The whole suite was run: both files are repeated.
    assert_eq!(check("node --test", &|_| ()), fixed);
    assert!(sign.exists());
}
