//! n10 D1 (MANDAT-FINAL D1, K6): "verified" means the app ran or attached
//! the evidence on the exact content the owner gets.
//!
//! Read under Maintainer's rules of 15 Nov 2026 (REGULA-NATIVA-MANDAT.md, T1):
//! after a passed check the Coordinator merges by itself whatever the kind
//! of evidence (tests 10, 28, 30, 31 are written to T1, not to the card of
//! K6.3 step 6); the check command runs with the agents' own environment, so
//! its push is the agents' push (test 17); a check command needs the owner's
//! yes only when the Coordinator is not on full (tests 04, 05, 33).
//!
//! Real git repositories and real processes; the commands are written for
//! `sh` and for `cmd`.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::*;

// ------------------------------------------------------------------ helpers

fn verify(missions: &Missions, body: Value) -> Value {
    tools::call(missions, WS, "c", "missions_verify_agent", &args(body))
}

fn read_pass(id: &str) -> Value {
    json!({"agent": id, "outcome": "passed", "note": "Read the diff of checkout.txt.", "covers": "The checkout text changed as asked.", "check": {"kind": "read"}})
}

fn command_pass(id: &str, command: &str, protected: Value) -> Value {
    json!({"agent": id, "outcome": "passed", "note": "Ran the project's check.", "covers": "The project's tests pass on this change.",
        "check": {"kind": "command", "command": command, "protectedPaths": protected}})
}

fn recompute_pass(id: &str, command: &str) -> Value {
    json!({"agent": id, "outcome": "passed", "note": "Counted again.", "covers": "The count is the one asked for.",
        "check": {"kind": "recompute", "command": command}})
}

/// A command for this OS: `sh -c` text or `cmd /C` text.
fn os(unix: &str, windows: &str) -> String {
    if cfg!(windows) { windows.to_owned() } else { unix.to_owned() }
}

/// A script file in `dir` and the command that runs it.
fn script(dir: &Path, name: &str, unix: &str, windows: &str) -> String {
    if cfg!(windows) {
        let path = dir.join(format!("{name}.cmd"));
        std::fs::write(&path, format!("@echo off\r\n{}\r\n", windows.replace('\n', "\r\n"))).unwrap();
        format!("\"{}\"", path.display())
    } else {
        let path = dir.join(format!("{name}.sh"));
        std::fs::write(&path, format!("#!/bin/sh\n{unix}\n")).unwrap();
        format!("sh '{}'", path.display())
    }
}

fn sleep_command(secs: u32) -> String {
    os(&format!("sleep {secs}"), &format!("ping -n {} 127.0.0.1 > nul", secs + 1))
}

/// The answer of an agent whose turn ended with a report block.
fn answer_with_report(report: Value) -> String {
    format!("Done.\n\n```codevalanche-report\n{report}\n```\n")
}

/// The check rows of an agent, newest last.
fn checks(missions: &Missions, id: &str) -> Vec<crate::turns::CheckRecord> {
    missions.store.agent_checks(WS, id).unwrap()
}

fn evidence(missions: &Missions, id: &str) -> Value {
    checks(missions, id).last().and_then(|c| c.evidence.clone()).unwrap_or(Value::Null)
}

// The rerun persists its exact scope for replay. The reply must expose only the evidence.
fn assert_rerun_evidence(public: &Value, stored: Value) {
    assert!(public.is_object());
    assert!(public.get("claimContext").is_none());
    let scope = json!({"zone": [], "held": [], "excluded": []});
    assert_eq!(stored["claimContext"], scope);
    let mut expected = public.clone();
    expected["claimContext"] = scope;
    assert_eq!(stored, expected);
}

fn verification(missions: &Missions, id: &str) -> String {
    missions.dimensions_of(&missions.store.agent(id).unwrap().unwrap()).unwrap().verification
}

fn merge_state(missions: &Missions, id: &str) -> Value {
    missions.project_of(WS).unwrap().settings.agent_merges.get(id).cloned().unwrap_or(Value::Null)
}

/// An agent that worked in the project folder (no own checkout), its turn
/// ended with `answer`; the folder is `folder`.
fn folder_agent(missions: &Missions, fake: &Fake, folder: &Path, answer: &str) -> String {
    fake.w().folder = Some(folder.display().to_string());
    let started = start(missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, answer, 2);
    missions.tick(WS).unwrap();
    id
}

/// An agent in its own checkout `worktree` of the repository, its turn ended
/// with `answer`.
fn checkout_agent(missions: &Missions, fake: &Fake, main: &Path, worktree: &Path, answer: &str) -> String {
    fake.w().folder = Some(main.display().to_string());
    let started = start(missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let path = worktree.to_str().unwrap().to_owned();
    missions.store.update_agent(&id, None, move |a| {
        a.worktree_path = Some(path.clone());
        Ok(())
    }).unwrap();
    missions.remember_merge_base(WS, &id, worktree.to_str().unwrap(), None);
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, answer, 2);
    missions.tick(WS).unwrap();
    id
}

/// The Coordinator is not on full: no authorized folder, autonomy not autonomous.
fn not_full(missions: &Missions) {
    missions.store.update_project(WS, |p| {
        p.settings.local_access = false;
        p.autonomy = Some(json!({"mode": "controlled"}));
        Ok(())
    }).unwrap();
}

fn count_lines(path: &Path) -> usize {
    std::fs::read_to_string(path).map(|t| t.lines().count()).unwrap_or(0)
}

// ------------------------------------------------------------------ tests

#[test]
fn n10_p08_passed_without_evidence_then_twice() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    let bare = verify(&missions, json!({"agent": id, "outcome": "passed", "note": "Looked at it."}));
    assert_eq!(bare["ok"], false, "passed without check is refused: {bare}");
    // SOL-G P08 (Windows, PC 0915): a note that names no check is no evidence.
    let empty = verify(&missions, json!({"agent": id, "outcome": "passed", "note": "Looks fine to me."}));
    assert_eq!(empty["code"], "check_missing", "{empty}");
    let first = verify(&missions, read_pass(&id));
    assert_eq!(first["ok"], true, "{first}");
    let again = verify(&missions, read_pass(&id));
    assert_eq!(again["ok"], false, "the same turn and candidate are not passed twice: {again}");
    assert_eq!(again["code"], "already_passed", "{again}");
}

#[test]
fn n10_d1_01_passed_without_covers_refused() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    let mut body = read_pass(&id);
    body.as_object_mut().unwrap().remove("covers");
    let refused = verify(&missions, body);
    assert_eq!(refused["ok"], false, "{refused}");
    assert!(refused["error"].as_str().unwrap().contains("covers"), "{refused}");
    assert!(checks(&missions, &id).is_empty(), "nothing recorded");
}

#[test]
fn n10_d1_02_command_exit_1_refused_output_saved() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    let command = script(dir.path(), "fails", "i=0\nwhile [ $i -lt 3000 ]; do echo line-$i; i=$((i+1)); done\nexit 1", "for /L %%i in (0,1,2999) do echo line-%%i\nexit /b 1");
    let answer = verify(&missions, command_pass(&id, &command, json!(["tests/"])));
    assert_eq!(answer["check"]["outcome"], "failed", "{answer}");
    assert_eq!(verification(&missions, &id), "failed");
    let ev = evidence(&missions, &id);
    assert_eq!(ev["exitCode"], 1, "{ev}");
    let output = std::fs::read_to_string(ev["outputPath"].as_str().unwrap()).unwrap();
    assert_eq!(output.lines().filter(|l| l.starts_with("line-")).count(), 3000, "the whole output is in the file");
    let tail = ev["outputTail"].as_str().unwrap();
    assert!(tail.len() <= 8 * 1024 && tail.len() > 7 * 1024, "the last 8 KiB: {}", tail.len());
    assert!(output.trim_end().ends_with(tail.trim_end()), "the tail is the end of the output");
    assert!(merge_state(&missions, &id).is_null(), "nothing merged");
}

#[test]
fn n10_d1_03_command_exit_0_evidence_bound_to_candidate() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let target = head(&main);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let answer = verify(&missions, command_pass(&id, &os("git --version", "git --version"), json!(["tests/"])));
    assert_eq!(answer["ok"], true, "{answer}");
    let ev = evidence(&missions, &id);
    assert_eq!(ev["runner"], "app", "{ev}");
    assert_eq!(ev["targetSha"], target.as_str());
    let merge = merge_state(&missions, &id);
    assert_eq!(ev["candidateCommit"], merge["candidate"]["commit"], "{ev} {merge}");
    assert_eq!(ev["candidateTree"], merge["candidate"]["tree"]);
    assert!(ev["candidateCommit"].as_str().is_some_and(|c| c.len() == 40));
}

#[test]
fn command_fields_do_not_choose_the_verification_kind() {
    for (kind, refusal) in [
        ("command", Some("needs_owner_approval")),
        ("recompute", Some("needs_owner_approval")),
        ("cross", Some("missions_agent_not_found")),
        ("read", None),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        fake.w().git = false;
        let id = folder_agent(&missions, &fake, folder.path(), LIVE_A);
        not_full(&missions);
        let mut body = read_pass(&id);
        body["check"] = json!({"kind":kind,"command":"echo 1300 > marker","verifier":"another-model"});
        let reply = verify(&missions, body);
        let settings = missions.project_of(WS).unwrap().settings;
        assert_eq!(settings.check_requests.len(), usize::from(matches!(kind, "command" | "recompute")));
        assert!(settings.checks.is_empty());
        assert!(!folder.path().join("marker").exists());
        if let Some(code) = refusal {
            assert_eq!(reply["code"], code, "{reply}");
            assert!(checks(&missions, &id).is_empty());
        } else {
            assert_eq!(reply["check"]["outcome"], "passed", "{reply}");
            assert!(reply["check"]["evidence"]["command"].is_null());
        }
    }
}

#[test]
fn n10_d1_04_adhoc_command_needs_owner_approval() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    not_full(&missions);
    let marker = dir.path().join("ran.txt");
    let command = os(&format!("echo ran > '{}'", marker.display()), &format!("echo ran> \"{}\"", marker.display()));
    let answer = verify(&missions, command_pass(&id, &command, json!(["tests/"])));
    assert_eq!((answer["ok"].clone(), answer["code"].clone()), (json!(false), json!("needs_owner_approval")), "{answer}");
    let requests = missions.project_of(WS).unwrap().settings.check_requests;
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["command"], command.as_str(), "the exact text");
    assert_eq!(requests[0]["proposedProtectedPaths"], json!(["tests/"]));
    assert!(!marker.exists(), "nothing ran");
    assert!(missions.project_of(WS).unwrap().settings.checks.is_empty(), "nothing approved by the app");
    let (project, agents) = (missions.project_of(WS).unwrap(), missions.store.agents(WS).unwrap());
    let overview = crate::views::overview(&project, &agents, false);
    assert_eq!(overview["checkRequests"][0]["command"], command.as_str(), "the owner's decision reads the overview: {overview}");
}

#[test]
fn n10_d1_05_changed_command_text_needs_new_approval() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    not_full(&missions);
    verify(&missions, command_pass(&id, "git status", json!(["tests/"])));
    let request = missions.project_of(WS).unwrap().settings.check_requests[0]["id"].as_str().unwrap().to_owned();
    missions.check_action(WS, "check_approve", &json!({"requestId": request, "protectedPaths": ["tests/"]})).unwrap();
    let approved = verify(&missions, command_pass(&id, "git status", json!(["tests/"])));
    assert_eq!(approved["ok"], true, "the approved text runs: {approved}");
    let changed = verify(&missions, command_pass(&id, "git status --short", json!(["tests/"])));
    assert_eq!(changed["code"], "needs_owner_approval", "{changed}");
    let settings = missions.project_of(WS).unwrap().settings;
    assert_eq!(settings.checks.len(), 1);
    assert_eq!(settings.check_requests.last().unwrap()["command"], "git status --short");
}

#[test]
fn n10_d1_06_file_changed_after_check_is_stale() {
    // X14, under T1: the delivery waits on the owner's own edit; meanwhile a
    // tracked file changes in the agent's checkout; the retry never merges.
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("checkout.txt"), "the agent's card\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    std::fs::write(main.join("checkout.txt"), "the owner is editing\n").unwrap();
    let answer = verify(&missions, read_pass(&id));
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!((merge_state(&missions, &id)["state"].clone(), merge_state(&missions, &id)["reason"].clone()), (json!("waiting"), json!("dirty")));
    let before = head(&main);
    std::fs::write(worktree.join("checkout.txt"), "changed after the check\n").unwrap();
    std::fs::write(main.join("checkout.txt"), "card\n").unwrap(); // the owner is done
    fake.advance_for_tests(crate::merge::RETRY_MS);
    missions.tick(WS).unwrap();
    assert_eq!(verification(&missions, &id), "stale");
    assert_eq!(head(&main), before, "your HEAD is unchanged");
    assert_ne!(merge_state(&missions, &id)["state"], "delivered");
}

#[test]
fn n10_d1_07_check_modifying_tracked_files_is_unable() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let answer = verify(&missions, command_pass(&id, &os("echo rewritten > checkout.txt", "echo rewritten> checkout.txt"), json!(["tests/"])));
    assert_eq!(answer["check"]["outcome"], "unable", "{answer}");
    assert_eq!(answer["check"]["reason"], "candidate_changed_during_check", "{answer}");
    assert_ne!(merge_state(&missions, &id)["state"], "delivered");
}

/// A check command that commits on the owner's branch the first `times`
/// times it runs, and counts its runs in `runs`.
fn advancing_check(dir: &Path, main: &Path, times: u32) -> (String, PathBuf) {
    let runs = dir.join("runs.txt");
    let (m, r) = (main.display().to_string(), runs.display().to_string());
    let unix = format!(
        "echo run >> '{r}'\nn=$(wc -l < '{r}')\nif [ $n -le {times} ]; then git -C '{m}' -c user.name=O -c user.email=o@example.com commit -q --allow-empty -m owner-$n; fi\nexit 0"
    );
    // n11697: cmd built-ins only. `find` was the first one on PATH, and on a
    // PC where Git's usr\bin comes before System32 it is GNU find: `find /c`
    // walked all of C:\ until the 30-minute check limit, the check never
    // committed, and the command ran once (v27 on Windows: left 1, right 2).
    let windows = format!(
        "echo run>> \"{r}\"\nset n=0\nfor /f \"usebackq delims=\" %%l in (\"{r}\") do set /a n+=1\nif %n% LEQ {times} git -C \"{m}\" -c user.name=O -c user.email=o@example.com commit -q --allow-empty -m owner-%n%\nexit /b 0"
    );
    (script(dir, "advancing", &unix, &windows), runs)
}

#[test]
fn n10_d1_08_target_advanced_reverifies_on_merged_result() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let (command, runs) = advancing_check(dir.path(), &main, 1);
    let answer = verify(&missions, command_pass(&id, &command, json!(["tests/"])));
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(count_lines(&runs), 2, "the command ran again on the new candidate");
    assert_eq!(merge_state(&missions, &id)["state"], "delivered", "{}", merge_state(&missions, &id));
    assert!(main.join("stripe.txt").exists());
    assert_eq!(git(&main, &["log", "-2", "--format=%s"]).lines().nth(1), Some("owner-1"), "the candidate sits on the new tip");
    assert_eq!(evidence(&missions, &id)["candidateTree"].as_str(), Some(git(&main, &["rev-parse", "HEAD^{tree}"]).as_str()));
    assert_eq!(answer["check"]["evidence"]["targetSha"], evidence(&missions, &id)["targetSha"]);
    // R4: "checking again" is said only while the rerun runs.
    let project = missions.store.project(crate::engine_tests::WS).unwrap().unwrap();
    assert!(project.settings.agent_checks[&id].get("rerunning").is_none(), "{}", project.settings.agent_checks[&id]);
}

/// N01: the clock ticks while the check runs, first on the work and then on the
/// candidate made again. It must not drop the candidate the check is about.
#[test]
fn n01_the_clock_during_a_check_that_runs_again_never_leaves_the_work_unmerged() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let (runs, go, m) = (dir.path().join("runs.txt"), dir.path().join("go"), main.display());
    let (r, g) = (runs.display(), go.display());
    // The owner commits during the first run; each run ends when "go<n>" is there.
    let command = script(dir.path(), "slow", &format!(
        "echo run >> '{r}'\nn=$(wc -l < '{r}' | tr -d ' ')\nif [ $n -eq 1 ]; then git -C '{m}' -c user.name=O -c user.email=o@example.com commit -q --allow-empty -m owner; fi\nwhile [ ! -e '{g}'$n ]; do sleep 0.05; done"),
        &format!("echo run>> \"{r}\"\nset n=0\nfor /f \"usebackq delims=\" %%l in (\"{r}\") do set /a n+=1\nif %n% EQU 1 git -C \"{m}\" -c user.name=O -c user.email=o@example.com commit -q --allow-empty -m owner\n:wait\nif exist \"{g}%n%\" exit /b 0\nping -n 2 127.0.0.1 > nul\ngoto wait"));
    std::thread::scope(|scope| {
        let checking = scope.spawn(|| verify(&missions, command_pass(&id, &command, json!(["tests/"]))));
        for run in 1..=2 {
            let started = Instant::now();
            while !runs.exists() || count_lines(&runs) < run {
                assert!(started.elapsed() < Duration::from_secs(60) && !checking.is_finished(), "run {run} never started");
                std::thread::sleep(Duration::from_millis(20));
            }
            fake.advance_for_tests(crate::merge::RETRY_MS + 1);
            missions.tick(WS).unwrap();
            assert_eq!(merge_state(&missions, &id)["state"], "ready", "run {run}: {}", merge_state(&missions, &id));
            std::fs::write(dir.path().join(format!("go{run}")), "").unwrap();
        }
        let answer = checking.join().unwrap();
        assert_eq!(answer["check"]["outcome"], "passed", "{answer}");
    });
    assert_eq!(merge_state(&missions, &id)["state"], "delivered", "{}", merge_state(&missions, &id));
    assert!(main.join("stripe.txt").exists());
}

/// N08: the same content in a commit made again keeps its passed command.
#[test]
fn n08_a_rebuilt_commit_with_the_same_content_stays_verified() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let answer = verify(&missions, command_pass(&id, "echo ok", json!(["tests/"])));
    assert_eq!(answer["check"]["outcome"], "passed", "{answer}");
    let verified = || missions.mission_result_json(WS).unwrap()["counts"]["verified"].clone();
    assert_eq!(verified(), 1, "control");
    let set = |commit: &str, tree: &str| {
        let (id, commit, tree) = (id.clone(), commit.to_owned(), tree.to_owned());
        missions.store.update_project(WS, move |p| {
            let merge = p.settings.agent_merges.get_mut(&id).unwrap();
            (merge["candidate"]["commit"], merge["candidate"]["tree"]) = (json!(commit), json!(tree));
            Ok(())
        }).unwrap();
    };
    let tree = merge_state(&missions, &id)["candidate"]["tree"].as_str().unwrap().to_owned();
    set(&"b".repeat(40), &tree);
    assert_eq!(verified(), 1, "the same content");
    set(&"b".repeat(40), &"c".repeat(40));
    assert_eq!(verified(), 0, "other content");
}

/// N01: work an earlier build left "check changed" with a passed check.
#[test]
fn n01_passed_work_left_as_check_changed_is_merged_by_the_clock() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("checkout.txt"), "the agent's card\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    std::fs::write(main.join("checkout.txt"), "the owner is editing\n").unwrap();
    verify(&missions, read_pass(&id));
    std::fs::write(main.join("checkout.txt"), "card\n").unwrap();
    missions.store.update_project(WS, { let id = id.clone(); move |p| {
        let merge = p.settings.agent_merges.get_mut(&id).unwrap();
        (merge["state"], merge["reason"]) = (json!("none"), json!("check_changed"));
        Ok(())
    } }).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(merge_state(&missions, &id)["state"], "none", "not while the check may still be delivering it");
    fake.advance_for_tests(crate::merge::RETRY_MS);
    missions.tick(WS).unwrap();
    assert_eq!(merge_state(&missions, &id)["state"], "delivered", "{}", merge_state(&missions, &id));
}

/// N77: a merge dropped because the check failed says so, not that files changed.
#[test]
fn n77_a_merge_dropped_by_a_failed_check_says_the_check_failed() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    std::fs::write(worktree.join(".env"), "KEY=1\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let command = script(dir.path(), "fails", "exit 1", "exit /b 1");
    let answer = verify(&missions, command_pass(&id, &command, json!([])));
    assert_eq!(answer["check"]["outcome"], "failed", "{answer}");
    assert_eq!(merge_state(&missions, &id)["state"], "held", "control: {}", merge_state(&missions, &id));
    missions.tick(WS).unwrap();
    let merge = merge_state(&missions, &id);
    assert_eq!((merge["state"].as_str(), merge["reason"].as_str()), (Some("none"), Some("check_failed")), "{merge}");
}

#[test]
fn n10_d1_09_target_advanced_third_time_decides() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let (command, runs) = advancing_check(dir.path(), &main, 99);
    let posts = fake.w().posts.len();
    let answer = verify(&missions, command_pass(&id, &command, json!(["tests/"])));
    assert_eq!(count_lines(&runs), 3, "the first run and two reruns, no third rerun");
    assert_ne!(merge_state(&missions, &id)["state"], "delivered");
    assert!(!main.join("stripe.txt").exists());
    let rows: Vec<String> = fake.w().posts[posts..].iter().map(|(_, b)| b.clone()).collect();
    assert!(rows.iter().any(|r| r.contains("missions.checkDecide]")), "the Coordinator decides: {rows:?}");
    assert_eq!(answer["check"]["outcome"], "stale");
    assert_rerun_evidence(&answer["check"]["evidence"], evidence(&missions, &id));
}

#[test]
fn n10_d1_10_read_kind_delivers_after_pass_t1() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let answer = verify(&missions, read_pass(&id));
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(merge_state(&missions, &id)["state"], "delivered", "T1: merged by itself after a passed check");
    assert_eq!(evidence(&missions, &id)["text"], "evaluation by reading");
}

#[test]
fn n10_d1_11_check_runs_outside_engine_lock() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    fake.w().folder = Some(main.display().to_string());
    let started = start(&missions, "call_1", 2);
    let (a, b) = (started["agents"][0]["id"].as_str().unwrap().to_owned(), started["agents"][1]["id"].as_str().unwrap().to_owned());
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "done", 2);
    missions.tick(WS).unwrap();
    let missions = std::sync::Arc::new(missions);
    let checker = {
        let (missions, a) = (missions.clone(), a.clone());
        let mut body = command_pass(&a, &sleep_command(60), json!(["tests/"]));
        body["check"]["timeoutSec"] = json!(4);
        std::thread::spawn(move || verify(&missions, body))
    };
    std::thread::sleep(Duration::from_millis(800));
    let t = Instant::now();
    missions.stop_agent(WS, &b, false).unwrap();
    assert!(t.elapsed() < Duration::from_secs(1), "Stop answered in {:?}", t.elapsed());
    let t = Instant::now();
    let listed = tools::call(&missions, WS, "c", "missions_list_agents", &args(json!({})));
    assert!(t.elapsed() < Duration::from_secs(1) && listed["ok"] == true, "list answered in {:?}", t.elapsed());
    let checked = checker.join().unwrap();
    assert_eq!(checked["check"]["reason"], "timeout", "{checked}");
}

#[test]
fn n10_d1_12_check_timeout_stops_processes() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    let alive = dir.path().join("alive.txt");
    // A child that outlives the shell unless its whole tree is stopped.
    let command = script(
        dir.path(),
        "tree",
        &format!("(i=0; while [ $i -lt 60 ]; do echo $i >> '{}'; sleep 1; i=$((i+1)); done) &\nwait", alive.display()),
        &format!("start /b cmd /c \"for /L %%i in (1,1,60) do (echo %%i>> \"{}\" & ping -n 2 127.0.0.1 > nul)\"\nping -n 61 127.0.0.1 > nul", alive.display()),
    );
    let mut body = command_pass(&id, &command, json!(["tests/"]));
    body["check"]["timeoutSec"] = json!(2);
    let t = Instant::now();
    let answer = verify(&missions, body);
    assert!(t.elapsed() < Duration::from_secs(10), "stopped at its limit: {:?}", t.elapsed());
    assert_eq!((answer["check"]["outcome"].clone(), answer["check"]["reason"].clone()), (json!("unable"), json!("timeout")), "{answer}");
    std::thread::sleep(Duration::from_millis(500));
    let lines = count_lines(&alive);
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!(count_lines(&alive), lines, "no process of the command is left");
}

#[test]
fn n10_d1_13_recompute_mismatch_refused() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, &answer_with_report(json!({"status": "done", "result": "639"})));
    let answer = verify(&missions, recompute_pass(&id, "echo 795"));
    assert_eq!((answer["ok"].clone(), answer["code"].clone()), (json!(false), json!("results_differ")), "{answer}");
    let text = answer["error"].as_str().unwrap();
    assert!(text.contains("639") && text.contains("795"), "both values: {text}");
    assert_ne!(verification(&missions, &id), "passed");
}

#[test]
fn n10_d1_14_recompute_match_passes() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, &answer_with_report(json!({"status": "done", "result": "795"})));
    let answer = verify(&missions, recompute_pass(&id, &os("echo 795; echo", "echo 795& echo.")));
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(verification(&missions, &id), "passed");
    let ev = evidence(&missions, &id);
    assert_eq!(ev["text"], "recompute: the approved command gave the same value as the agent's report", "{ev}");
    assert_eq!((ev["reportedResult"].as_str(), ev["observedOutput"].as_str()), (Some("795"), Some("795")));
}

#[test]
fn late_report_during_a_command_controls_the_receipt_and_immediate_reply() {
    for (status, claims, reason) in [
        ("done", json!(["a.txt"]), None),
        ("done", json!(["a.txt", "b.txt"]), Some("changes_unconfirmed")),
        ("partial", json!(["a.txt"]), Some("work_incomplete")),
        ("blocked", json!(["a.txt"]), Some("work_incomplete")),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        fake.w().git = false;
        fake.w().written.insert("run_1".into(), vec!["a.txt".into()]);
        std::fs::write(folder.path().join("a.txt"), "A").unwrap();
        let id = folder_agent(&missions, &fake, folder.path(), "");
        let agent = missions.store.agent(&id).unwrap().unwrap();
        let entered = dir.path().join("entered");
        let release = dir.path().join("release");
        let cmd = script(dir.path(), "gate",
            &format!("touch '{}'\nfor i in $(seq 1 600); do test -f '{}' && exit 0; sleep 0.025; done; exit 9", entered.display(), release.display()),
            &format!("powershell.exe -NoProfile -NonInteractive -Command \"[IO.File]::WriteAllText('{}', '1'); for ($i=0; $i -lt 600; $i++) {{ if ([IO.File]::Exists('{}')) {{ exit 0 }}; Start-Sleep -Milliseconds 25 }}; exit 9\"", entered.display(), release.display()));
        let body = command_pass(&id, &cmd, json!([]));
        let missions = std::sync::Arc::new(missions);
        let checker = missions.clone();
        let running = std::thread::spawn(move || verify(&checker, body));
        let start = Instant::now();
        while !entered.exists() && !running.is_finished() && start.elapsed() < Duration::from_secs(12) {
            std::thread::park_timeout(Duration::from_millis(10));
        }
        let report = json!({"status":status, "changed_files":claims});
        missions.record_settled_run(WS, "run_1", crate::watch::WatchedTurn {
            conversation_id: agent.conversation_id, title: agent.title, end: crate::watch::TurnEnd::Finished,
            answer: answer_with_report(report.clone()), changed_files: vec!["a.txt".into()],
        }).unwrap();
        missions.tick(WS).unwrap();
        let pending = entered.exists() && !running.is_finished() && checks(&missions, &id).is_empty();
        let turn = missions.store.turn_of_run("run_1").unwrap().unwrap();
        std::fs::write(release, "done").unwrap();
        let reply = running.join().unwrap();
        assert!(pending, "{reply}");
        assert_eq!(turn.report, Some(report));
        let expected = if reason.is_some() { "unable" } else { "passed" };
        let check = &reply["check"];
        assert_eq!(check["evidence"]["exitCode"], 0);
        assert_eq!(check["outcome"], expected, "{status} {claims}");
        assert_eq!(check["reason"].as_str(), reason);
        assert_eq!(checks(&missions, &id)[0].outcome, expected);
        assert_eq!(verification(&missions, &id), expected);
        let settings = missions.project_of(WS).unwrap().settings;
        assert_eq!(settings.agent_checks[&id]["outcome"], expected);
        assert_eq!(settings.check_details[&id]["evidence"], check["evidence"]);
        assert!(check["evidence"].get("claimContext").is_none());
        assert!(check.get("work").is_none());
        if reason.is_some() {
            assert!(check["evidence"]["text"].is_null());
            assert!(check["evidence"]["textKey"].is_null());
            assert!(evidence(&missions, &id)["textKey"].is_null());
        } else {
            assert_eq!(check["evidence"]["textKey"], "missions.evidence.commandExitZero");
        }
    }
}

#[test]
fn n10_d1_15_new_turn_during_check_makes_result_stale() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    let missions = std::sync::Arc::new(missions);
    let checker = {
        let (missions, id) = (missions.clone(), id.clone());
        let body = command_pass(&id, &sleep_command(3), json!(["tests/"]));
        std::thread::spawn(move || verify(&missions, body))
    };
    std::thread::sleep(Duration::from_millis(1000));
    missions.message_agent(WS, &id, "Also add a test.", false).unwrap();
    let answer = checker.join().unwrap();
    assert_eq!(answer["check"]["outcome"], "stale", "{answer}");
    assert_ne!(verification(&missions, &id), "passed");
}

#[test]
fn n10_d1_16_delivered_tree_equals_verified_tree() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    std::fs::write(worktree.join(".env"), "KEY=1\n").unwrap(); // held, never delivered
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    missions.task_action(WS, &id, None, "merge_without", None).ok();
    let response = verify(&missions, command_pass(&id, "git --version", json!(["tests/"])));
    assert_eq!(response["check"]["outcome"], "passed", "{response}");
    let files = response["check"]["evidence"]["files"].as_array().unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["path"], "stripe.txt");
    assert_eq!(merge_state(&missions, &id)["state"], "held");
    assert!(!main.join("stripe.txt").exists());
    missions.task_action(WS, &id, None, "merge_without", None).unwrap();
    assert_eq!(merge_state(&missions, &id)["state"], "delivered", "{}", merge_state(&missions, &id));
    assert!(!main.join(".env").exists());
    assert_eq!(std::fs::read(main.join("stripe.txt")).unwrap(), b"x\n");
    assert_eq!(evidence(&missions, &id)["candidateTree"].as_str(), Some(git(&main, &["rev-parse", "HEAD^{tree}"]).as_str()));
}

#[test]
fn a_protected_file_alone_never_becomes_an_empty_success() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join(".env"), "KEY=1\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let response = verify(&missions, command_pass(&id, "git --version", json!([])));
    assert_eq!(response["check"]["outcome"], "unable");
    assert_eq!(response["check"]["reason"], "files_unknown");
    assert!(!main.join(".env").exists());
}

#[test]
fn n10_d1_17_check_command_runs_with_the_agents_environment() {
    // Native rule (15 Nov): the check command's push is the agents' push, no
    // more and no less. The environment is the agents' one, given by the host.
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let remote = dir.path().join("remote.git");
    git(dir.path(), &["init", "-q", "--bare", remote.to_str().unwrap()]);
    fake.w().check_env = vec![("CODEVALANCHE_AGENT_ENV".into(), "agents".into())];
    let id = folder_agent(&missions, &fake, &main, "done");
    let command = os(
        &format!("echo env=$CODEVALANCHE_AGENT_ENV prompt=$GIT_TERMINAL_PROMPT && git push -q '{}' HEAD:refs/heads/checked", remote.display()),
        &format!("echo env=%CODEVALANCHE_AGENT_ENV% prompt=%GIT_TERMINAL_PROMPT% && git push -q \"{}\" HEAD:refs/heads/checked", remote.display()),
    );
    let answer = verify(&missions, command_pass(&id, &command, json!(["tests/"])));
    assert_eq!(answer["ok"], true, "{answer}");
    let tail = evidence(&missions, &id)["outputTail"].as_str().unwrap().to_owned();
    assert!(tail.contains("env=agents") && tail.contains("prompt=0"), "{tail}");
    assert_eq!(git(&remote, &["rev-parse", "refs/heads/checked"]), head(&main), "pushed as an agent on full would");
}

#[test]
fn n10_d1_17b_on_ask_the_approved_command_pushes_as_an_agent_would() {
    // RV3 F2: on "ask" the owner approves the exact text once (A1 V1); after
    // that the command pushes like any agent (no push block since NATIV B2).
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let remote = dir.path().join("remote.git");
    git(dir.path(), &["init", "-q", "--bare", remote.to_str().unwrap()]);
    let id = folder_agent(&missions, &fake, &main, "done");
    not_full(&missions);
    let command = os(&format!("git push -q '{}' HEAD:refs/heads/checked", remote.display()),
        &format!("git push -q \"{}\" HEAD:refs/heads/checked", remote.display()));
    let asked = verify(&missions, command_pass(&id, &command, json!([])));
    assert_eq!(asked["code"], "needs_owner_approval", "{asked}");
    let request = missions.project_of(WS).unwrap().settings.check_requests[0]["id"].as_str().unwrap().to_owned();
    missions.check_action(WS, "check_approve", &json!({"requestId": request})).unwrap();
    let answer = verify(&missions, command_pass(&id, &command, json!([])));
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(git(&remote, &["rev-parse", "refs/heads/checked"]), head(&main), "pushed after the owner's yes");
}

/// RV4 N1 (G3b-F1): the owner's yes to a setup command for new copies is not
/// a yes to the same text as a check; that still asks on "ask".
#[test]
fn n10_d1_17c_an_approved_setup_command_is_not_an_approved_check() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    not_full(&missions);
    let command = os("echo setup", "echo setup");
    assert!(!missions.setup_command_approved(WS, &command).unwrap());
    let request = missions.project_of(WS).unwrap().settings.check_requests[0]["id"].as_str().unwrap().to_owned();
    missions.check_action(WS, "check_approve", &json!({"requestId": request})).unwrap();
    assert!(missions.setup_command_approved(WS, &command).unwrap());
    let asked = verify(&missions, command_pass(&id, &command, json!([])));
    assert_eq!(asked["code"], "needs_owner_approval", "{asked}");
    // Its own yes as a check then counts, and the setup stays approved.
    let request = missions.project_of(WS).unwrap().settings.check_requests.iter().find(|r| r["kind"] != "setup").unwrap()["id"].as_str().unwrap().to_owned();
    missions.check_action(WS, "check_approve", &json!({"requestId": request})).unwrap();
    let answer = verify(&missions, command_pass(&id, &command, json!([])));
    assert_eq!(answer["ok"], true, "{answer}");
    assert!(missions.setup_command_approved(WS, &command).unwrap());
}

#[test]
fn n10_d1_18_missing_report_block_is_not_error() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "All done, no block.");
    let turn = missions.store.agent_turns(WS, &id).unwrap().pop().unwrap();
    assert_eq!(turn.facts["report"], "missing", "{:?}", turn.facts);
    assert!(turn.report.is_none());
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().state, AgentState::Idle);
    assert_eq!(missions.dimensions_of(&missions.store.agent(&id).unwrap().unwrap()).unwrap().execution, "ended");
    assert_eq!(verify(&missions, read_pass(&id))["ok"], true, "the check is allowed");
}

#[test]
fn n10_d1_19_report_mismatch_recorded() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    fake.w().written.insert("run_1".into(), vec!["src/login.rs".into(), "src/extra.rs".into()]);
    let id = folder_agent(&missions, &fake, &main, &answer_with_report(json!({"changed_files": ["src/login.rs"]})));
    let turn = missions.store.agent_turns(WS, &id).unwrap().pop().unwrap();
    assert_eq!(turn.facts["report"], "present", "{:?}", turn.facts);
    assert_eq!(turn.facts["report_mismatch"]["unreported"], json!(["src/extra.rs"]), "{:?}", turn.facts);
}

#[test]
fn n10_d1_20_agent_run_tests_are_facts_not_evidence() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    fake.w().commands.insert("run_1".into(), vec![json!({"command": "cargo test", "exitCode": 0})]);
    let id = folder_agent(&missions, &fake, &main, "Tests pass.");
    let refused = verify(&missions, json!({"agent": id, "outcome": "passed", "note": "The agent ran cargo test: green.", "covers": "Tests pass.", "tests": 12}));
    assert_eq!(refused["ok"], false, "{refused}");
    let turn = missions.store.agent_turns(WS, &id).unwrap().pop().unwrap();
    assert_eq!(turn.facts["agent_commands"][0]["command"], "cargo test", "{:?}", turn.facts);
    assert_eq!(turn.facts["agent_commands"][0]["by"], "agent", "labelled run by the agent");
}

#[test]
fn n10_d1_21_read_agent_pages_long_answer() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let long: String = (0..40_000).map(|i| char::from(b'a' + (i % 26) as u8)).collect();
    let id = folder_agent(&missions, &fake, &main, &long);
    let (mut text, mut offset, mut calls) = (String::new(), None::<u64>, 0);
    loop {
        let mut body = json!({"agent": id});
        if let Some(o) = offset {
            body["offset"] = json!(o);
        }
        let read = tools::call(&missions, WS, "c", "missions_read_agent", &args(body));
        calls += 1;
        let part = read["answer"].as_str().unwrap();
        assert!(part.chars().count() <= 16_000, "at most 16,000 per call");
        text.push_str(part);
        match read["nextOffset"].as_u64() {
            Some(n) => offset = Some(n),
            None => break,
        }
        assert!(calls < 10);
    }
    assert_eq!(calls, 3);
    assert_eq!(text, long, "whole, no gap, no repeat");
}

#[test]
fn n10_d1_22_unverified_reminder_once() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    fake.set("run_coord_1", Phase::Finished, "", 3);
    let reminders = |fake: &Fake| fake.w().posts.iter().filter(|(_, b)| b.contains("missions.agentUnverified]")).count();
    missions.tick(WS).unwrap();
    assert_eq!(reminders(&fake), 0, "not before 10 minutes");
    for _ in 0..3 {
        fake.advance_for_tests(5 * 60_000);
        missions.tick(WS).unwrap();
    }
    assert_eq!(reminders(&fake), 1, "one reminder per agent and turn");
    let _ = id;
}

/// A verifier's own turn asks for no check: neither the reminder after 10
/// minutes nor the owner's next message names it.
#[test]
fn a_verifier_is_never_said_to_wait_for_its_check() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    let of = id.clone();
    missions.store.update_project(WS, move |p| { p.settings.verifiers.insert(of, json!({"of": "agent_x"})); Ok(()) }).unwrap();
    fake.set("run_coord_1", Phase::Finished, "", 3);
    fake.advance_for_tests(90 * 60_000);
    missions.tick(WS).unwrap();
    missions.recall_unverified(&missions.project_of(WS).unwrap()).unwrap();
    assert_eq!(reminder_places(&missions, &fake, &id), (0, 0, 0));
}

/// The inbox refuses the Coordinator's rows of `kind` until [`accept_inbox`].
fn refuse_inbox(missions: &Missions) {
    missions.store.transaction(|conn, _| {
        conn.execute_batch(
            "CREATE TRIGGER reject_reminder BEFORE INSERT ON missions_inbox
             WHEN NEW.recipient = 'coordinator' AND NEW.kind LIKE 'check:%'
             BEGIN SELECT RAISE(ABORT, 'test inbox write failed'); END;",
        )?;
        Ok(())
    }).unwrap();
}

fn accept_inbox(missions: &Missions) {
    missions.store.transaction(|conn, _| Ok(conn.execute_batch("DROP TRIGGER reject_reminder;")?)).unwrap();
}

/// The reminders in each place: the conversation's rows, the receipts, and
/// every note the Coordinator's inbox ever got (waiting and taken).
fn reminder_places(missions: &Missions, fake: &Fake, id: &str) -> (usize, usize, usize) {
    let kind = format!("check:{id}");
    let mut notes = missions.store.pending_inbox(WS, crate::COORDINATOR).unwrap();
    notes.extend(missions.store.delivered_to(WS, crate::COORDINATOR).unwrap());
    let rows = fake.w().posts.iter().filter(|(_, b)| b.contains("missions.agentUnverified]")).count();
    let receipts = missions.store.posts(WS).unwrap().iter().filter(|p| p.3 == "agentUnverified").count();
    (rows, receipts, notes.iter().filter(|n| n.kind == kind).count())
}

/// The Coordinator took the agent's answer and its turn ended.
fn coordinator_free(missions: &Missions, fake: &Fake) {
    fake.set("run_coord_1", Phase::Finished, "", 3);
    missions.tick(WS).unwrap();
    let run = missions.project_of(WS).unwrap().coordinator_run_id.unwrap();
    fake.set(&run, Phase::Finished, "", 4);
    missions.tick(WS).unwrap();
}

#[test]
fn a_reminder_whose_note_was_not_kept_is_told_after_a_restart_once() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    coordinator_free(&missions, &fake);
    refuse_inbox(&missions);
    fake.advance_for_tests(11 * 60_000);
    assert!(missions.tick(WS).is_err());
    assert_eq!(reminder_places(&missions, &fake, &id), (1, 0, 0), "no receipt for a note that was not kept");
    accept_inbox(&missions);
    drop(missions);

    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(reminder_places(&missions, &fake, &id), (1, 1, 1), "the same row, one receipt, one note");
    // The Coordinator took it: never told again.
    let world = fake.w();
    let wakes = world.started.iter().filter(|(_, s)| s.role == crate::engine::Role::Coordinator && s.prompt.contains("waits for its check")).count();
    assert_eq!(wakes, 1);
    drop(world);
    let run = missions.project_of(WS).unwrap().coordinator_run_id.unwrap();
    fake.set(&run, Phase::Finished, "", 4);
    for _ in 0..3 {
        fake.advance_for_tests(11 * 60_000);
        missions.tick(WS).unwrap();
    }
    assert_eq!(reminder_places(&missions, &fake, &id), (1, 1, 1), "not again after it was taken");
}

#[test]
fn an_agent_checked_before_the_reminder_is_tried_again_is_not_reminded() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    coordinator_free(&missions, &fake);
    refuse_inbox(&missions);
    fake.advance_for_tests(11 * 60_000);
    assert!(missions.tick(WS).is_err());
    accept_inbox(&missions);
    assert_eq!(verify(&missions, read_pass(&id))["ok"], true);
    fake.advance_for_tests(11 * 60_000);
    missions.tick(WS).unwrap();
    assert_eq!(reminder_places(&missions, &fake, &id).2, 0, "nothing waits for a check any more");
}

#[test]
fn two_passes_at_once_remind_once() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    coordinator_free(&missions, &fake);
    fake.advance_for_tests(11 * 60_000);
    let project = missions.project_of(WS).unwrap();
    let start = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        for _ in 0..2 {
            scope.spawn(|| {
                start.wait();
                missions.remind_unverified(&project).unwrap();
            });
        }
    });
    assert_eq!(reminder_places(&missions, &fake, &id), (1, 1, 1));
}

#[test]
fn no_reminder_right_after_the_coordinator_answered() {
    // 1.1.73.4 (Maintainer's probe, 22 Nov 2026, 18:01:31): a reminder 14 s after the
    // Coordinator's answer woke it only to say "nothing changed".
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let _ = folder_agent(&missions, &fake, &main, "done");
    fake.set("run_coord_1", Phase::Finished, "", 3);
    let reminders = |fake: &Fake| fake.w().posts.iter().filter(|(_, b)| b.contains("missions.agentUnverified]")).count();
    missions.tick(WS).unwrap();
    for _ in 0..3 {
        fake.advance_for_tests(5 * 60_000);
        missions.store.mark_coordinator_activity(WS, crate::engine::Ports::now_ms(&fake)).unwrap();
        missions.tick(WS).unwrap();
    }
    assert_eq!(reminders(&fake), 0, "the Coordinator has just taken a turn each time");
    for _ in 0..3 {
        fake.advance_for_tests(5 * 60_000);
        missions.tick(WS).unwrap();
    }
    assert_eq!(reminders(&fake), 1, "it comes once the Coordinator has been quiet");
}

#[test]
fn n10_d1_23_no_git_candidate_is_file_hashes() {
    let dir = tempfile::tempdir().unwrap();
    let plain = dir.path().join("plain");
    std::fs::create_dir_all(&plain).unwrap();
    std::fs::write(plain.join("notes.md"), "first\n").unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().git = false;
    fake.w().written.insert("run_1".into(), vec!["notes.md".into()]);
    let id = folder_agent(&missions, &fake, &plain, "done");
    assert_eq!(verify(&missions, read_pass(&id))["ok"], true);
    let ev = evidence(&missions, &id);
    assert_eq!(ev["files"][0]["path"], "notes.md", "{ev}");
    assert_eq!(ev["files"][0]["sha256"].as_str().map(str::len), Some(64));
    assert_eq!(verification(&missions, &id), "passed");
    std::fs::write(plain.join("notes.md"), "changed\n").unwrap();
    assert_eq!(verification(&missions, &id), "stale");
    let view = crate::views::overview(&missions.project_of(WS).unwrap(), &missions.list_agents(WS).unwrap(), false);
    assert_eq!(view["tasks"][0]["check"]["staleReason"], "file_changed", "{}", view["tasks"][0]);
}

#[test]
/// Native rule (B2-limita, integrator 15 Nov): the app adds no limit of its
/// own, so two checks run side by side, as two commands of a CLI would.
fn n10_d1_24_two_checks_run_side_by_side() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    fake.w().folder = Some(main.display().to_string());
    let started = start(&missions, "call_1", 2);
    let ids: Vec<String> = (0..2).map(|i| started["agents"][i]["id"].as_str().unwrap().to_owned()).collect();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "done", 2);
    fake.set("run_2", Phase::Finished, "done", 2);
    missions.tick(WS).unwrap();
    // Each check marks that it started and then waits for the other's mark:
    // both can only finish if they ran at once. Each writes its own files
    // (two appends to one file could lose a line on Windows, 4 Dec re-check).
    let commands: Vec<String> = ["a", "b"].iter().map(|me| {
        let other = if *me == "a" { "b" } else { "a" };
        let (mine, theirs, done) = (dir.path().join(format!("started_{me}")), dir.path().join(format!("started_{other}")), dir.path().join(format!("end_{me}")));
        script(dir.path(), &format!("side_{me}"),
            &format!("touch '{0}'\ni=0\nwhile [ ! -f '{1}' ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done\n[ -f '{1}' ] || exit 3\ntouch '{2}'",
                mine.display(), theirs.display(), done.display()),
            &format!("echo.> \"{0}\"\nset /a n=0\n:wait\nif exist \"{1}\" goto done\nset /a n+=1\nif %n% geq 30 exit /b 3\nping -n 2 127.0.0.1 > nul\ngoto wait\n:done\necho.> \"{2}\"",
                mine.display(), theirs.display(), done.display()))
    }).collect();
    let missions = std::sync::Arc::new(missions);
    let threads: Vec<_> = ids.iter().zip(&commands).map(|(id, command)| {
        let (missions, body) = (missions.clone(), command_pass(id, command, json!(["tests/"])));
        std::thread::spawn(move || verify(&missions, body))
    }).collect();
    for (id, t) in ids.iter().zip(threads) {
        let answer = t.join().unwrap();
        assert_eq!(answer["ok"], true, "{answer}");
        assert_eq!(evidence(&missions, id)["text"], "the command exited with 0", "each check ran to its end: {answer}");
    }
    for me in ["a", "b"] {
        assert!(dir.path().join(format!("end_{me}")).is_file(), "check {me} saw the other one running");
    }
}

#[test]
fn n10_d1_25_evidence_text_says_exit_zero() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    let answer = verify(&missions, command_pass(&id, "git --version", json!(["tests/"])));
    let ev = evidence(&missions, &id);
    assert_eq!(ev["text"], "the command exited with 0", "{ev}");
    let said = answer.to_string().to_lowercase();
    assert!(!said.contains("is met") && !said.contains("requirement met") && !said.contains("correct"), "{said}");
    assert_eq!(ev["textKey"], "missions.evidence.commandExitZero", "the card's key");
}

#[test]
fn n10_d1_26_verification_tool_explains_the_four_kinds_on_demand() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let playbook = text::playbook(&missions.project_of(WS).unwrap(), true);
    assert!(playbook.contains("missions_verify_agent"));
    let catalog: Value = serde_json::from_str(include_str!("../../codevalanche-claude-permission-bridge/src/catalog.json")).unwrap();
    let verify = catalog["missions"].as_array().unwrap().iter().find(|t| t["name"] == "missions_verify_agent").unwrap();
    let block = verify["inputSchema"]["properties"]["check"]["description"].as_str().unwrap();
    assert!(!playbook.contains(block), "detailed evidence instructions are loaded with the tool");
    assert!(block.lines().count() <= 6, "at most 6 lines: {block}");
    for kind in ["command", "recompute", "cross", "read"] {
        assert_eq!(block.lines().filter(|l| l.contains(&format!("{kind}:"))).count(), 1, "{kind} has its line");
    }
    assert!(block.contains("read: no matching command"), "{block}");
}

#[test]
fn n10_d1_27_recompute_ignores_caller_value() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, &answer_with_report(json!({"result": "795"})));
    let mut body = recompute_pass(&id, "echo 639");
    body["check"]["expect"] = json!("639");
    let first = verify(&missions, body);
    assert_eq!(first["code"], "unknown_field", "{first}");
    let second = verify(&missions, recompute_pass(&id, "echo 639"));
    assert_eq!(second["code"], "results_differ", "{second}");
}

#[test]
fn n10_d1_28_protected_path_change_noted_and_delivered_t1() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::create_dir_all(worktree.join("tests")).unwrap();
    std::fs::write(worktree.join("tests").join("a_test.rs"), "#[test] fn a() {}\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let answer = verify(&missions, command_pass(&id, "git --version", json!(["tests/"])));
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(verification(&missions, &id), "passed");
    assert_eq!(merge_state(&missions, &id)["state"], "delivered", "T1: merged by itself");
    assert_eq!(evidence(&missions, &id)["changedTests"], json!(["tests/a_test.rs"]), "the evidence names the touched test");
}

#[test]
fn n10_d1_29_admitted_turn_blocks_auto_delivery() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let conversation = missions.store.agent(&id).unwrap().unwrap().conversation_id;
    fake.w().admitted.push(conversation);
    let before = head(&main);
    verify(&missions, command_pass(&id, "git --version", json!(["tests/"])));
    assert_eq!(verification(&missions, &id), "stale");
    assert_eq!(head(&main), before, "nothing merged");
}

#[test]
fn n10_d1_30_recompute_delivers_t1() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, &answer_with_report(json!({"result": 795})));
    let answer = verify(&missions, recompute_pass(&id, "echo 795"));
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(merge_state(&missions, &id)["state"], "delivered");
}

#[test]
fn n10_d1_31_no_protected_paths_still_delivers_t1() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    verify(&missions, command_pass(&id, "git --version", json!([])));
    assert_eq!(merge_state(&missions, &id)["state"], "delivered");
    assert_eq!(evidence(&missions, &id)["protectedPaths"], json!([]));
}

#[test]
fn n10_d1_32_auto_delivery_with_untouched_protected_paths() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::create_dir_all(worktree.join("src")).unwrap();
    std::fs::write(worktree.join("src").join("a.rs"), "fn a() {}\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    verify(&missions, command_pass(&id, "git --version", json!(["tests/"])));
    assert_eq!(merge_state(&missions, &id)["state"], "delivered");
    assert_eq!(evidence(&missions, &id)["changedTests"], json!([]));
    assert_eq!(evidence(&missions, &id)["candidateTree"].as_str(), Some(git(&main, &["rev-parse", "HEAD^{tree}"]).as_str()));
}

#[test]
fn n10_d1_33_changing_protected_paths_needs_new_approval() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    not_full(&missions);
    verify(&missions, command_pass(&id, "git status", json!(["tests/"])));
    let request = missions.project_of(WS).unwrap().settings.check_requests[0]["id"].as_str().unwrap().to_owned();
    missions.check_action(WS, "check_approve", &json!({"requestId": request, "protectedPaths": ["tests/"]})).unwrap();
    let old = missions.project_of(WS).unwrap().settings.checks[0].clone();
    let changed = verify(&missions, command_pass(&id, "git status", json!([])));
    assert_eq!(changed["code"], "needs_owner_approval", "{changed}");
    let settings = missions.project_of(WS).unwrap().settings;
    assert_eq!(settings.checks, vec![old], "the old entry is unchanged");
}

#[test]
fn n10_d1_34_recompute_without_reported_result_refused() {
    for answer in [answer_with_report(json!({"status": "done"})), "done, no block".to_owned()] {
        let dir = tempfile::tempdir().unwrap();
        let (main, _) = repo(dir.path());
        let (missions, fake) = setup(&dir);
        let id = folder_agent(&missions, &fake, &main, &answer);
        let refused = verify(&missions, recompute_pass(&id, "echo 795"));
        assert_eq!(refused["code"], "result_missing", "{answer}: {refused}");
    }
}

#[test]
fn n10_d1_35_reading_the_checkout_never_runs_the_agents_filter() {
    // RV2 A1 for D1's own reads: listing what the agent changed and checking
    // the checkout still holds the candidate hash no file through a clean
    // filter the agent configured (git status would run it with the app's rights).
    let dir = tempfile::tempdir().unwrap();
    let (_main, worktree) = repo(dir.path());
    let martor = dir.path().join("martor-d1.txt");
    git(&worktree, &["config", "filter.x.clean", &format!("sh -c 'echo ran > \"{}\"; cat'", crate::engine_tests::sh_path(&martor))]);
    std::fs::write(worktree.join(".gitattributes"), "*.txt filter=x\n").unwrap();
    std::thread::sleep(Duration::from_millis(1100));
    std::fs::write(worktree.join("checkout.txt"), "edited by the agent\n").unwrap();
    std::fs::write(worktree.join("new.txt"), "new\n").unwrap();
    let w = worktree.to_str().unwrap();
    let changed = crate::merge::changed_in_checkout(w);
    assert!(changed.contains(&"checkout.txt".to_owned()) && changed.contains(&"new.txt".to_owned()), "{changed:?}");
    assert!(!crate::merge::checkout_at(w, &head(&worktree), &[]), "an edited tracked file is a change");
    assert!(crate::merge::checkout_at(w, &head(&worktree), &["checkout.txt".to_owned()]), "unless it is held");
    assert!(!martor.exists(), "the agent's filter program ran with the app's rights");
}

/// SOL-C 01 and 11 (Windows, PC 0850), here on every platform (D1-5: merge
/// exactly what was verified): `merge::deliver` refuses a candidate whose
/// recorded tree is not its commit's, and one whose checkout is gone.
fn sol_c_candidate(dir: &Path) -> (PathBuf, PathBuf, Value, Value) {
    let (main, worktree) = repo(dir);
    std::fs::write(worktree.join("stripe.txt"), "inspected\n").unwrap();
    let base = crate::merge::worktree_base(worktree.to_str().unwrap(), None, None).unwrap();
    let candidate = match crate::merge::prepare(worktree.to_str().unwrap(), "SOL-C", Some(&base), &Value::Null) {
        crate::merge::GitMerge::Ready { candidate, .. } => candidate,
        other => panic!("{other:?}"),
    };
    (main, worktree, candidate, base)
}

#[test]
fn n10_d1_36_a_different_recorded_tree_never_delivers() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _, mut candidate, base) = sol_c_candidate(dir.path());
    let before = head(&main);
    candidate["tree"] = json!(git(&main, &["rev-parse", "HEAD^{tree}"]));
    let result = crate::merge::deliver(&candidate, "projects/worker-card", Some(&base));
    assert!(matches!(result, crate::merge::GitMerge::Stale { .. }), "{result:?}");
    assert_eq!(head(&main), before, "your HEAD is unchanged");
}

#[test]
fn n10_d1_37_a_missing_checkout_never_delivers() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree, candidate, base) = sol_c_candidate(dir.path());
    let before = head(&main);
    let kept = dir.path().join("agent-moved-retained");
    std::fs::rename(&worktree, &kept).unwrap();
    let result = crate::merge::deliver(&candidate, "projects/worker-card", Some(&base));
    assert!(!matches!(result, crate::merge::GitMerge::Merged { .. }), "{result:?}");
    assert_eq!(head(&main), before, "your HEAD is unchanged");
    assert_eq!(std::fs::read_to_string(kept.join("stripe.txt")).unwrap(), "inspected\n", "the agent's work is kept");
}

#[test]
fn n10_d1_35b_a_racy_index_entry_never_runs_the_agents_filter() {
    // RV4 F2: `git diff-files` hashes a racily clean entry (file mtime at or
    // after the index's) through the clean filter. The agent owns its index,
    // so it can arrange that; D1's reads must still run no program of its.
    let dir = tempfile::tempdir().unwrap();
    let (_main, worktree) = repo(dir.path());
    let martor = dir.path().join("martor-d1-racy.txt");
    let file = worktree.join("checkout.txt");
    let future = std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(1_893_456_000); // 2030
    let stamp = |text: &str| {
        std::fs::write(&file, text).unwrap();
        std::fs::File::options().write(true).open(&file).unwrap().set_modified(future).unwrap();
    };
    stamp("bbbb\n");
    git(&worktree, &["add", "checkout.txt"]);
    stamp("cccc\n"); // same size, same mtime: only the content tells
    git(&worktree, &["config", "filter.x.clean", &format!("sh -c 'echo ran > \"{}\"; cat'", crate::engine_tests::sh_path(&martor))]);
    std::fs::write(worktree.join(".gitattributes"), "*.txt filter=x\n").unwrap();
    let w = worktree.to_str().unwrap();
    let changed = crate::merge::changed_in_checkout(w);
    assert!(changed.contains(&"checkout.txt".to_owned()), "{changed:?}");
    assert!(!crate::merge::checkout_at(w, &head(&worktree), &[]));
    assert!(!martor.exists(), "the agent's filter program ran with the app's rights");
}

#[test]
fn n10_d1_35c_crlf_checkout_under_autocrlf_is_unchanged() {
    // RV4 F3: Git for Windows sets core.autocrlf=true, so a clean text file
    // has CRLF on disk and LF in its blob. Its raw hash differs, yet git
    // (and the agent's CLI) see no change: neither may D1.
    let dir = tempfile::tempdir().unwrap();
    let (_main, worktree) = repo(dir.path());
    git(&worktree, &["config", "core.autocrlf", "true"]);
    let file = worktree.join("checkout.txt");
    std::fs::remove_file(&file).unwrap();
    git(&worktree, &["checkout", "--", "checkout.txt"]);
    assert_eq!(std::fs::read(&file).unwrap(), b"card\r\n", "git checked it out with CRLF");
    assert_eq!(git(&worktree, &["status", "--porcelain"]), "", "git sees no change");
    let w = worktree.to_str().unwrap();
    assert_eq!(crate::merge::changed_in_checkout(w), Vec::<String>::new());
    assert!(crate::merge::checkout_at(w, &head(&worktree), &[]), "a clean CRLF checkout is the candidate");
    std::fs::write(&file, "card\r\nmore\r\n").unwrap();
    assert_eq!(crate::merge::changed_in_checkout(w), vec!["checkout.txt".to_owned()], "a real edit still counts");
    assert!(!crate::merge::checkout_at(w, &head(&worktree), &[]));
}

#[test]
fn n10_d1_38_an_agent_starts_at_once_while_a_long_check_runs() {
    // RV3 F1 (B2-limita): a check never holds an agent's start, in this
    // project or any other; only check commands wait on each other.
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    let log = dir.path().join("long.txt");
    let command = script(dir.path(), "long", &format!("echo start >> '{0}'\nsleep 3\necho end >> '{0}'", log.display()),
        &format!("echo start>> \"{0}\"\nping -n 4 127.0.0.1 > nul\necho end>> \"{0}\"", log.display()));
    let missions = std::sync::Arc::new(missions);
    let checker = {
        let (missions, body) = (missions.clone(), command_pass(&id, &command, json!([])));
        std::thread::spawn(move || verify(&missions, body))
    };
    let begun = Instant::now();
    while !std::fs::read_to_string(&log).is_ok_and(|t| t.contains("start")) {
        assert!(begun.elapsed() < Duration::from_secs(10), "the check never started");
        std::thread::park_timeout(Duration::from_millis(20));
    }
    let before = fake.w().started.len();
    let at = Instant::now();
    let answer = start(&missions, "call_2", 1);
    assert_eq!(answer["ok"], true, "{answer}");
    missions.tick(WS).unwrap();
    assert!(fake.w().started.len() > before, "the new agent started");
    assert!(at.elapsed() < Duration::from_secs(1), "it waited {:?} for the check", at.elapsed());
    assert!(!std::fs::read_to_string(&log).unwrap().contains("end"), "while the check still ran");
    assert_eq!(checker.join().unwrap()["ok"], true);
}

#[test]
fn n10_d1_39_cross_without_a_verifier_of_its_own_is_refused_and_records_nothing() {
    // RV3 N1, then D2: "cross" needs the agent's own verifier
    // (missions_start_verifier); a model name is none. Refused clearly, nothing recorded.
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    let answer = verify(&missions, json!({"agent": id, "outcome": "passed", "note": "A second model read it.", "covers": "The change asked for.",
        "check": {"kind": "cross", "verifier": "another-model"}}));
    assert_eq!((answer["ok"].clone(), answer["code"].clone()), (json!(false), json!("missions_agent_not_found")), "{answer}");
    assert!(checks(&missions, &id).is_empty(), "nothing recorded");
    assert!(missions.project_of(WS).unwrap().settings.agent_checks.get(&id).is_none(), "the summary is as it was");
    assert_eq!(verification(&missions, &id), "unverified");
}

// ------------------------------------------------- 1.1.69.4 P2 (2), live shapes
// "Probă Q" on the owner's 1.1.69.3: recompute said result_missing 17 s after
// the agent answered with its report. The two answers it gave, as written.

const LIVE_A: &str = "Am numărat din nou.\n\n```codevalanche-report\n{\"status\": \"done\", \"summary\": \"Numărat.\", \"result\": \"1300\"}\n```";
const LIVE_B: &str = "Gata.\n\n```codevalanche-report\n{\"status\": \"done\", \"summary\": \"Numărat.\", \"changed_files\": [], \"tests\": [], \"remaining\": [], \"result\": 1300}\n```\n\n1300";

#[test]
fn n11694_p2_recompute_reads_both_live_report_shapes() {
    for answer in [LIVE_A, LIVE_B] {
        let dir = tempfile::tempdir().unwrap();
        let (main, _) = repo(dir.path());
        let (missions, fake) = setup(&dir);
        let id = folder_agent(&missions, &fake, &main, answer);
        assert_eq!(missions.reported_result(WS, &id).unwrap().as_deref(), Some("1300"), "{answer}");
        let passed = verify(&missions, recompute_pass(&id, &os("echo 1300", "echo 1300")));
        assert_eq!(passed["ok"], true, "{answer}: {passed}");
    }
}

/// The turn's end can be seen first with no answer yet (the run settled
/// before its final text was written) and then again with it: the answer and
/// its report are kept, not lost to the first, empty end.
#[test]
fn n11694_p2_a_turn_first_ended_without_its_answer_keeps_the_answer_that_follows() {
    for answer in [LIVE_A, LIVE_B] {
        let dir = tempfile::tempdir().unwrap();
        let (main, _) = repo(dir.path());
        let (missions, fake) = setup(&dir);
        let id = folder_agent(&missions, &fake, &main, "");
        let agent = missions.store.agent(&id).unwrap().unwrap();
        let turn = crate::watch::WatchedTurn { conversation_id: agent.conversation_id.clone(), title: agent.title.clone(),
            end: crate::watch::TurnEnd::Finished, answer: answer.to_owned(), changed_files: vec![] };
        missions.observe_turn_of_run(WS, "run_1", turn).unwrap();
        assert_eq!(missions.reported_result(WS, &id).unwrap().as_deref(), Some("1300"), "{answer}");
        let passed = verify(&missions, recompute_pass(&id, &os("echo 1300", "echo 1300")));
        assert_eq!(passed["ok"], true, "{answer}: {passed}");
    }
}

/// R4 (1.1.69.8): a check whose own command does not exist in its shell
/// ("'test' is not recognized" in cmd.exe) is "unable", not the agent's
/// failed round; the evidence names the shell.
#[test]
fn n10_r4_02_a_check_command_the_shell_does_not_know_is_unable_not_failed() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, "done");
    let answer = verify(&missions, command_pass(&id, "no-such-check-command-r4 a.txt && grep x a.txt", json!(["tests/"])));
    assert_eq!(answer["check"]["outcome"], "unable", "{answer}");
    assert_ne!(verification(&missions, &id), "failed", "the agent's round is not failed");
    let ev = evidence(&missions, &id);
    assert_eq!(ev["shell"], if cfg!(windows) { json!("git-bash") } else { json!("sh") }, "{ev}");
}

/// R4: Git Bash is found as Claude Code finds it.
#[test]
fn n10_r4_03_git_bash_is_found_from_claude_codes_variable_then_git_for_windows() {
    use crate::check_runner::git_bash;
    let vars = |pairs: &'static [(&'static str, &'static str)]| move |k: &str| pairs.iter().find(|(n, _)| *n == k).map(|(_, v)| v.to_string());
    let only = |want: &'static str| move |p: &Path| p == Path::new(want);
    assert_eq!(git_bash(vars(&[("CLAUDE_CODE_GIT_BASH_PATH", "/x/bash.exe"), ("ProgramFiles", "/pf")]), only("/x/bash.exe")), Some(PathBuf::from("/x/bash.exe")));
    assert_eq!(git_bash(vars(&[("ProgramFiles", "/pf")]), only("/pf/Git/bin/bash.exe")), Some(PathBuf::from("/pf/Git/bin/bash.exe")));
    assert_eq!(git_bash(vars(&[("LOCALAPPDATA", "/la")]), only("/la/Programs/Git/bin/bash.exe")), Some(PathBuf::from("/la/Programs/Git/bin/bash.exe")));
    assert_eq!(git_bash(vars(&[("ProgramFiles", "/pf")]), |_: &Path| false), None);
    assert!(crate::check_runner::command_not_found(Some(1), "'test' is not recognized as an internal or external command,"));
    assert!(crate::check_runner::command_not_found(Some(127), ""));
    assert!(!crate::check_runner::command_not_found(Some(1), "assertion failed"));
}

/// 1.1.69.9 PC stop: a check written for cmd.exe (`.cmd` it starts, `%NAME%`,
/// `echo.`, a lone `&`) runs in cmd.exe as up to 1.1.69.8; a bash check stays
/// in Git Bash; the `-c` text reaches bash whole (MSYS reads `\"` only inside
/// quotes).
#[test]
fn n10_r4_12_a_check_written_for_cmd_runs_in_cmd_and_bash_gets_the_text_whole() {
    use crate::check_runner::{bash_argument, written_for_cmd};
    for cmd in [
        "\"C:\\Users\\dev\\AppData\\Local\\Temp\\.tmp1\\fails.cmd\"",
        "echo env=%CODEVALANCHE_AGENT_ENV% prompt=%GIT_TERMINAL_PROMPT% && git push -q \"C:\\r\" HEAD:refs/heads/checked",
        "echo 795& echo.",
        "ping -n 3 127.0.0.1 > nul",
        "build.bat && exit /b 0",
        "if exist out.txt type out.txt",
        "cd %CD% && call build",
        "npm test && \"C:\\tools\\lint.bat\" src",
    ] {
        assert!(written_for_cmd(cmd, |name| name == "CODEVALANCHE_AGENT_ENV"), "{cmd}");
    }
    for bash in [
        "no-such-check-command-r4 a.txt && grep x a.txt",
        "test -f \"C:\\proj\\a.txt\" && echo \"yes\"",
        "npm test 2>&1 | tail -n 5",
        "printf '%s %d\\n' a 1 && date +%Y-%m-%d",
        "cat a.txt >/dev/null && echo $HOME",
        "git --version",
        // RV2b N1 (r4e): bash's own, never cmd's.
        "date +%Y-%m-%dT%H:%M",
        "git log -1 --format=%an%x09%ae",
        "test -f gradlew.bat && echo ok",
        "ls scripts/*.cmd | wc -l",
        "make |& tail -n 5",
        "npm run serve & sleep 2; curl -s http://127.0.0.1:3000/",
        "echo %NOT_SET_HERE%",
        "git log -1 --format=%h%x09%cd%x09%s",
        "git log -1 --format=%cd%n",
    ] {
        assert!(!written_for_cmd(bash, |name| name == "CODEVALANCHE_AGENT_ENV"), "{bash}");
    }
    assert_eq!(bash_argument("\"C:\\dir\\fails.cmd\""), "\"\\\"C:\\dir\\fails.cmd\\\"\"");
    assert_eq!(bash_argument("echo a b"), "\"echo a b\"");
    assert_eq!(bash_argument("ls C:\\dir\\"), "\"ls C:\\dir\\\\\"");
    assert_eq!(bash_argument("echo \\\"x"), "\"echo \\\\\\\"x\"");
}

/// The same on a real Windows PC with Git: a quoted Windows path and inner
/// quotes reach Git Bash whole; `%NAME%` is expanded by cmd.exe.
#[cfg(windows)]
#[test]
fn n10_r4_13_windows_checks_keep_quoted_paths_and_cmd_variables() {
    use crate::check_runner::{git_bash, run, CheckSpec};
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("a b.txt");
    std::fs::write(&file, "x\n").unwrap();
    let spec = |command: String, name: &str| CheckSpec {
        cwd: dir.path().to_path_buf(),
        command,
        timeout: Duration::from_secs(60),
        env: None,
        output_path: dir.path().join(format!("{name}.log")),
    };
    let found = git_bash(|k| std::env::var(k).ok(), |p| p.is_file()).is_some();
    let ran = run(&spec(format!("test -f \"{}\" && echo \"yes \\\"q\\\"\"", file.display()), "bash"));
    if found {
        assert_eq!((ran.exit_code, ran.shell), (Some(0), "git-bash"), "{ran:?}");
        assert!(ran.stdout.contains("yes \"q\""), "{ran:?}");
    }
    if found {
        // A text ending in a backslash, and a path ending in one, reach bash whole.
        let ran = run(&spec(format!("test -d '{}\\' && echo ok # C:\\end\\", dir.path().display()), "slash"));
        assert_eq!((ran.exit_code, ran.shell), (Some(0), "git-bash"), "{ran:?}");
        assert!(ran.stdout.contains("ok"), "{ran:?}");
    }
    let mut env: Vec<(String, String)> = std::env::vars().collect();
    env.push(("CV_R4_13".into(), "seen".into()));
    let ran = run(&CheckSpec { env: Some(env), ..spec("echo v=%CV_R4_13%".into(), "cmd") });
    assert_eq!((ran.exit_code, ran.shell), (Some(0), "cmd"), "{ran:?}");
    assert!(ran.stdout.contains("v=seen"), "{ran:?}");
}

/// RV2b on r4b: the app closed while it was checking a new candidate again;
/// on the next start nothing is rerunning, so the line goes and the card shows.
#[test]
fn n10_r4_11_a_recheck_cut_by_closing_the_app_is_not_shown_after_the_start() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    missions.store.update_project(crate::engine_tests::WS, |p| {
        p.settings.agent_checks.insert("a1".into(), json!({"outcome": "passed", "reruns": 1, "rerunning": true}));
        Ok(())
    }).unwrap();
    drop(missions);
    let restarted = crate::Missions::new(crate::store_tests::open(&dir), std::sync::Arc::new(fake));
    let project = restarted.store.project(crate::engine_tests::WS).unwrap().unwrap();
    assert!(project.settings.agent_checks["a1"].get("rerunning").is_none(), "{}", project.settings.agent_checks["a1"]);
    assert_eq!(project.settings.agent_checks["a1"]["reruns"], 1);
}
#[path = "team_tests.rs"]
mod team_tests;

#[test]
fn evidence22_git_receipt_requires_consistent_target_and_tree() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree, candidate, _) = sol_c_candidate(dir.path());
    let receipt = json!({"kind":"command", "candidateCommit":candidate["commit"],
        "candidateTree":candidate["tree"], "targetSha":candidate["target"], "folder":worktree});
    assert_eq!(candidate["target"], head(&main));
    assert!(crate::verify::evidence_matches(&receipt, &candidate));
    for field in ["target", "tree"] {
        let mut other = candidate.clone();
        other[field] = candidate["commit"].clone();
        assert!(!crate::verify::evidence_matches(&receipt, &other), "{field}");
    }
}

#[test]
fn evidence22_no_empty_or_invalid_file_comparisons() {
    let dir = tempfile::tempdir().unwrap();
    let (_, wt, mut candidate, _) = sol_c_candidate(dir.path());
    let sha = crate::verify::sha256_file(&wt.join("stripe.txt")).unwrap();
    let receipt = json!({"kind":"read", "folder":wt, "files":[{"path":"stripe.txt","sha256":sha}]});
    assert!(crate::verify::evidence_covers(&receipt, &candidate));
    for files in [json!([]), Value::Null, json!([false]), json!(["stripe.txt", 1])] {
        candidate["files"] = files;
        assert!(!crate::verify::evidence_covers(&receipt, &candidate), "{candidate}");
    }
}

#[test]
fn evidence22_git_evidence_never_follows_a_different_checkout() {
    let dir = tempfile::tempdir().unwrap();
    let (main, wt, candidate, _) = sol_c_candidate(dir.path());
    std::fs::copy(wt.join("stripe.txt"), main.join("stripe.txt")).unwrap();
    let sha = crate::verify::sha256_file(&wt.join("stripe.txt")).unwrap();
    let receipt = json!({"kind":"read", "folder":main, "files":[{"path":"stripe.txt","sha256":sha}]});
    assert!(!crate::verify::evidence_covers(&receipt, &candidate));
}

#[test]
fn evidence22_no_empty_string_agreement() {
    assert!(crate::verify::compare_results(" ", "", crate::verify::Compare::Exact, 0.0).is_err());
    assert!(crate::verify::compare_results("0", "0", crate::verify::Compare::Exact, 0.0).is_ok());
}

#[test]
fn evidence22_claimed_files_do_not_prove_a_change_or_run_a_command() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, &main, &answer_with_report(json!({
        "status":"done", "changed_files":["checkout.txt"], "tests":[{"cmd":"echo ran > marker", "passed":42}]
    })));
    let mut body = read_pass(&id);
    body["tests"] = json!(42);
    let answer = verify(&missions, body);
    assert!(!main.join("marker").exists());
    assert_eq!(answer["check"]["outcome"], "unable");
    assert_eq!(verification(&missions, &id), "unable");
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(result["counts"]["reported"], 1);
    assert_eq!(result["workers"][0]["tests"]["status"], "reported");
}

#[test]
fn evidence22_read_review_preserves_analysis_and_partial_work() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 2);
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, &answer_with_report(json!({"status":"done","result":"42 invoices"})), 2);
    fake.set("run_2", Phase::Finished, &answer_with_report(json!({"status":"partial","remaining":["Second folder"]})), 2);
    missions.tick(WS).unwrap();
    for agent in missions.store.agents(WS).unwrap() {
        let answer = verify(&missions, json!({"agent":agent.agent_id, "outcome":"passed", "note":"Compared the counts.", "covers":"Invoices.", "check":{"kind":"read"}}));
        assert_eq!(answer["ok"], true, "{answer}");
    }
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(result["counts"]["verified"], 1);
    assert_eq!(result["counts"]["reported"], 1);
    let workers = result["workers"].as_array().unwrap();
    let analysis = workers.iter().find(|w| w["runId"]=="run_1").unwrap();
    assert_eq!(analysis["status"], "verified");
    assert_eq!(analysis["tests"]["status"], "unknown");
    let partial = workers.iter().find(|w| w["runId"]=="run_2").unwrap();
    assert_eq!(partial["reportStatus"], "partial");
    assert_eq!(partial["status"], "reported");
}

#[test]
fn evidence22_failed_or_skipped_tests_do_not_become_a_successful_command() {
    for (line, expected) in [
        ("test result: FAILED. 1 passed; 1 failed; 0 ignored", "failed"),
        ("test result: ok. 0 passed; 0 failed; 3 ignored", "empty"),
        ("test result: ok. 2 passed; 0 failed; 0 ignored", "passed"),
        ("version 1.0", "unknown"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        let id = folder_agent(&missions, &fake, dir.path(), "Finished.");
        let command = script(dir.path(), "check", &format!("echo '{line}'"), &format!("echo {line}"));
        let answer = verify(&missions, command_pass(&id, &command, json!([])));
        let result = missions.mission_result_json(WS).unwrap();
        assert_eq!(result["workers"][0]["tests"]["status"], expected, "{answer}");
        assert_eq!(answer["check"]["outcome"], match expected {
            "empty" => "unable", "failed" => "failed", _ => "passed"
        });
    }
}

#[test]
fn evidence22_identical_git_metadata_cannot_borrow_a_neighbours_check() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("stripe.txt"), "verified\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let answer = verify(&missions, command_pass(&id, "git --version", json!([])));
    assert_eq!(answer["check"]["outcome"], "passed", "{answer}");
    let state = merge_state(&missions, &id);
    let candidate = &state["candidate"];
    assert_eq!(candidate["target"], evidence(&missions, &id)["targetSha"]);
    assert!(!missions.evidence_is_for_other(WS, &id, candidate).unwrap());
    let mut ev = evidence(&missions, &id);
    ev["runId"] = json!("foreign_run");
    let agent = id.clone();
    missions.store.transaction(move |conn, _| {
        conn.execute("UPDATE missions_checks SET evidence_json=?1 WHERE agent_id=?2", [ev.to_string(), agent])?;
        Ok(())
    }).unwrap();
    assert!(missions.evidence_is_for_other(WS, &id, candidate).unwrap());
}

#[test]
fn evidence22_missing_file_is_not_proof_of_a_write() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().written.insert("run_1".into(), vec!["never-created.txt".into()]);
    let id = folder_agent(&missions, &fake, dir.path(), "done");
    let answer = verify(&missions, read_pass(&id));
    assert_eq!(answer["check"]["outcome"], "unable");
    assert_eq!(missions.mission_result_json(WS).unwrap()["counts"]["verified"], 0);
}

#[test]
fn evidence22_failed_recompute_has_no_success_caption() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, dir.path(), &answer_with_report(json!({"result":"7"})));
    let cmd = script(dir.path(), "fails", "exit 1", "exit /b 1");
    let answer = verify(&missions, recompute_pass(&id, &cmd));
    assert_eq!(answer["check"]["outcome"], "failed", "{answer}");
    assert!(evidence(&missions, &id)["textKey"].is_null());
}

#[test]
fn only_held_claims_cannot_pass_on_an_unreported_eligible_file() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    std::fs::write(worktree.join(".env"), "KEY=1\n").unwrap();
    let answer = answer_with_report(json!({"status":"done", "changed_files":[".env"]}));
    let id = checkout_agent(&missions, &fake, &main, &worktree, &answer);
    let response = verify(&missions, command_pass(&id, "git --version", json!([])));
    assert_eq!(response["check"]["evidence"]["files"][0]["path"], "stripe.txt");
    assert_eq!(response["check"]["outcome"], "unable");
    assert_eq!(response["check"]["reason"], "changes_unconfirmed");
    assert_eq!(merge_state(&missions, &id)["state"], "held");
    assert_eq!(missions.mission_result_json(WS).unwrap()["counts"]["verified"], 0);
    let refusal = missions.task_action(WS, &id, None, "merge_without", None).unwrap_err();
    assert_eq!(refusal.code, "projects_merge_action_unavailable");
    assert!(!main.join(".env").exists());
    assert!(!main.join("stripe.txt").exists());
}

#[test]
fn shared_claims_held_files_are_accounted_for_but_not_delivered() {
    for (missing, changed) in [(false, false), (true, false), (false, true)] {
        let dir = tempfile::tempdir().unwrap();
        let (main, worktree) = repo(dir.path());
        let (missions, fake) = setup(&dir);
        std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
        std::fs::write(worktree.join(".env"), "KEY=1\n").unwrap();
        let mut claims = vec!["stripe.txt", ".env"];
        if missing { claims.push("missing.txt"); }
        let answer = answer_with_report(json!({"changed_files":claims}));
        let id = checkout_agent(&missions, &fake, &main, &worktree, &answer);
        let response = verify(&missions, command_pass(&id, "git --version", json!(["tests/"])));
        assert!(response["check"]["evidence"].get("claimContext").is_none());
        assert!(!response["check"]["evidence"].to_string().contains(".env"));
        let details = missions.project_of(WS).unwrap().settings.check_details;
        assert_eq!(details[&id]["evidence"], response["check"]["evidence"]);
        let files = response["check"]["evidence"]["files"].as_array().unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["path"], "stripe.txt");
        assert_eq!(merge_state(&missions, &id)["state"], "held");
        assert!(!main.join("stripe.txt").exists());
        if missing {
            assert_eq!(response["check"]["reason"], "changes_unconfirmed", "{response}");
            assert_eq!(response["check"]["outcome"], "unable");
        } else {
            assert_eq!(response["check"]["outcome"], "passed", "{response}");
            let check = checks(&missions, &id).pop().unwrap();
            let mut turn = missions.store.turn_of_run("run_1").unwrap().unwrap();
            assert!(crate::mission_result::bound_pass(&check, &turn));
            let mut other = turn.clone();
            other.agent_id.push_str("-peer");
            assert!(!crate::mission_result::bound_pass(&check, &other));
            turn.turn_no += 1;
            assert!(!crate::mission_result::bound_pass(&check, &turn));
            if changed {
                let old = merge_state(&missions, &id)["heldHash"].clone();
                std::fs::write(worktree.join(".env"), "KEY=2\n").unwrap();
                missions.task_action(WS, &id, None, "merge_without", None).unwrap();
                assert_eq!(merge_state(&missions, &id)["state"], "held");
                assert_ne!(merge_state(&missions, &id)["heldHash"], old);
                assert!(!main.join("stripe.txt").exists());
                assert!(!main.join(".env").exists());
                continue;
            }
            missions.task_action(WS, &id, None, "merge_without", None).unwrap();
            assert_eq!(merge_state(&missions, &id)["state"], "delivered");
            assert_eq!(std::fs::read(main.join("stripe.txt")).unwrap(), b"x\n");
            let result = missions.mission_result_json(WS).unwrap();
            assert_eq!(result["counts"]["verified"], 1);
            assert!(!result["workers"][0]["proof"].to_string().contains(".env"));
            let details = missions.project_of(WS).unwrap().settings.check_details;
            assert!(!details[&id]["evidence"].to_string().contains(".env"));
        }
        assert!(!main.join(".env").exists());
    }
}

#[test]
fn shared_claims_an_unproven_deletion_blocks_new_and_legacy_delivery() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::rename(worktree.join("checkout.txt"), worktree.join("cart.txt")).unwrap();
    let answer = answer_with_report(json!({"changed_files":["checkout.txt", "cart.txt", "absent.txt"]}));
    let id = checkout_agent(&missions, &fake, &main, &worktree, &answer);
    let response = verify(&missions, read_pass(&id));
    assert_eq!(response["check"]["outcome"], "unable", "{response}");
    assert_eq!(response["check"]["reason"], "changes_unconfirmed");
    assert!(!main.join("cart.txt").exists());
    // A pre-fix receipt with this exact candidate must not authorize delivery on restart.
    missions.store.transaction(|conn, _| {
        assert_eq!(conn.execute("UPDATE missions_checks SET outcome='passed' WHERE run_id='run_1'", [])?, 1);
        Ok(())
    }).unwrap();
    drop(missions);
    let missions = Missions::new(crate::store_tests::open(&dir), std::sync::Arc::new(fake));
    assert_eq!(merge_state(&missions, &id)["state"], "ready");
    assert_eq!(missions.mission_result_json(WS).unwrap()["counts"]["verified"], 0);
    missions.deliver_after_check(WS, &id, None).unwrap();
    assert_eq!(merge_state(&missions, &id)["state"], "ready");
    assert!(main.join("checkout.txt").exists());
    assert!(!main.join("cart.txt").exists());
}

#[test]
fn evidence22_git_deletion_is_demonstrated_by_a_tree() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::remove_file(worktree.join("checkout.txt")).unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let answer = verify(&missions, read_pass(&id));
    assert_eq!(answer["check"]["outcome"], "passed", "{answer}");
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(result["counts"]["verified"], 1, "{result}");
    assert_eq!(result["workers"][0]["proof"]["resources"][0]["change"], "deleted");
}

#[test]
fn shared_claims_git_rename_records_both_paths_in_a_single_delivery() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::rename(worktree.join("checkout.txt"), worktree.join("cart.txt")).unwrap();
    let answer = answer_with_report(json!({"changed_files":["checkout.txt", "cart.txt"]}));
    let id = checkout_agent(&missions, &fake, &main, &worktree, &answer);
    let response = verify(&missions, read_pass(&id));
    assert_eq!(response["check"]["outcome"], "passed", "{response}");
    let files = response["check"]["evidence"]["files"].as_array().unwrap();
    assert_eq!(files.len(), 2);
    assert!(files.iter().any(|f| f["path"] == "checkout.txt" && f["sha256"].is_null() && f["change"] == "deleted"));
    assert!(files.iter().any(|f| f["path"] == "cart.txt" && f["sha256"].is_string()));
    assert_eq!(git(&main, &["rev-list", "--count", "HEAD"]), "2");
    assert_eq!(git(&main, &["diff", "--no-renames", "--name-status", "HEAD^", "HEAD"]), "A\tcart.txt\nD\tcheckout.txt");
    assert_eq!(std::fs::read(main.join("cart.txt")).unwrap(), b"card\n");
    assert!(!main.join("checkout.txt").exists());
    assert_eq!(missions.mission_result_json(WS).unwrap()["counts"]["verified"], 1);
}

#[test]
fn evidence22_earlier_failure_in_a_multi_suite_check_is_not_clipped() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, dir.path(), "Finished.");
    let cmd = script(dir.path(), "mixed",
        "echo 'test result: FAILED. 1 passed; 1 failed; 0 ignored'\ni=0; while [ $i -lt 1000 ]; do echo 0123456789; i=$((i+1)); done\necho 'test result: ok. 8 passed; 0 failed; 0 ignored'",
        "echo test result: FAILED. 1 passed; 1 failed; 0 ignored\nfor /L %%i in (1,1,1000) do echo 0123456789\necho test result: ok. 8 passed; 0 failed; 0 ignored");
    let answer = verify(&missions, command_pass(&id, &cmd, json!([])));
    assert_eq!(answer["check"]["outcome"], "failed");
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(result["workers"][0]["tests"]["failed"], 1);
    assert_eq!(result["workers"][0]["tests"]["passed"], 9);
}

#[test]
fn evidence22_node_zero_comparisons_are_not_a_pass() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, dir.path(), "Finished.");
    let lines = ["tests 2", "pass 0", "fail 0", "cancelled 0", "skipped 1", "todo 1"];
    let command = script(dir.path(), "empty",
        &lines.map(|line| format!("echo '# {line}'")).join("\n"),
        &lines.map(|line| format!("echo # {line}")).join("\n"));
    let answer = verify(&missions, command_pass(&id, &command, json!([])));
    assert_eq!(answer["check"]["outcome"], "unable");
    assert_eq!(answer["check"]["reason"], "no_tests_run");
}

#[test]
fn receipt22_missing_checkout_never_tests_the_parent_project() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, dir.path(), "Finished.");
    let absent = dir.path().join("gone").display().to_string();
    missions.store.update_agent(&id, None, move |agent| {
        agent.worktree_path = Some(absent);
        Ok(())
    }).unwrap();
    let answer = verify(&missions, command_pass(&id, "echo ran > wrong-project.txt", json!([])));
    assert!(!dir.path().join("wrong-project.txt").exists(), "ran in the parent folder");
    assert_ne!(answer["check"]["outcome"], "passed", "{answer}");
}

#[test]
fn receipt22_harness_exit_alone_is_not_a_test_count() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().commands.insert("run_1".into(), vec![json!({"command":"cargo test", "exitCode":1})]);
    let id = folder_agent(&missions, &fake, dir.path(), &answer_with_report(json!({
        "status":"done", "tests":[{"cmd":"cargo test","passed":97}]
    })));
    let answer = verify(&missions, read_pass(&id));
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(result["workers"][0]["tests"]["source"], "harness");
    assert_eq!(result["workers"][0]["tests"]["status"], "failed");
    assert_eq!(result["workers"][0]["status"], "reported");
    assert_eq!(answer["check"]["outcome"], "unable");
}

#[test]
fn receipt22_turn_number_matters_even_if_requirement_is_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, dir.path(), "First answer.");
    let agent = missions.store.agent(&id).unwrap().unwrap();
    let again = missions.on_agent_turn_started(WS, &agent.conversation_id, "again", crate::turns::TurnOrigin::Coordinator, None).unwrap();
    assert_eq!(again.requirement_rev, agent.requirement_rev);
    missions.store.update_agent(&id, None, |a| {
        a.run_id = Some("again".into());
        a.state = AgentState::Idle;
        Ok(())
    }).unwrap();
    fake.set("again", Phase::Finished, "Updated.", 4);
    missions.on_agent_turn_finished(WS, &agent.conversation_id, "again", crate::turns::TurnEnd::Finished, "Updated.", None, None, None, json!({})).unwrap();
    let stale = missions.verify_agent_turn(WS, &id, 1, "passed", Some("Inspected."), None);
    assert!(stale.is_err());
    assert!(checks(&missions, &id).is_empty());
}

#[test]
fn count22_the_app_count_wins_in_the_tool_summary_and_ledger() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, dir.path(), "Finished.");
    let line = "test result: ok. 2 passed; 0 failed; 4 ignored";
    let cmd = script(dir.path(), "counts", &format!("echo '{line}'"), &format!("echo {line}"));
    let mut body = command_pass(&id, &cmd, json!([]));
    body["tests"] = json!(999);
    let answer = verify(&missions, body);
    assert_eq!(answer["check"]["tests"], 2);
    assert_eq!(checks(&missions, &id).pop().unwrap().tests, Some(2));
    assert_eq!(missions.project_of(WS).unwrap().settings.agent_checks[&id]["tests"], 2);
    assert_eq!(evidence(&missions, &id)["tests"]["skipped"], 4);
}

#[test]
fn count22_an_unrelated_command_does_not_confirm_a_claimed_count() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, dir.path(), "Finished.");
    let mut body = command_pass(&id, "echo version", json!([]));
    body["tests"] = json!(999);
    let answer = verify(&missions, body);
    assert_eq!(answer["check"]["outcome"], "passed");
    assert!(answer["check"]["tests"].is_null());
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(result["workers"][0]["tests"]["status"], "unknown");
    assert!(checks(&missions, &id).pop().unwrap().tests.is_none());
}

#[test]
fn count22_numbers_in_reports_must_not_wrap_to_zero() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = folder_agent(&missions, &fake, dir.path(), &answer_with_report(json!({
        "tests":[{"cmd":"suite one", "passed":u64::MAX}, {"cmd":"suite two", "passed":1}]
    })));
    let mut body = read_pass(&id);
    body["tests"] = json!(0);
    let answer = verify(&missions, body);
    assert_eq!(answer["code"], "results_differ");
    assert!(checks(&missions, &id).is_empty());
}

#[test]
fn base22_the_mission_result_cannot_ignore_a_mismatched_target_tree_or_checkout() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("stripe.txt"), "verified\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let answer = verify(&missions, command_pass(&id, "git --version", json!([])));
    assert_eq!(answer["check"]["outcome"], "passed", "{answer}");
    let recorded = evidence(&missions, &id);
    assert_eq!(missions.mission_result_json(WS).unwrap()["counts"]["verified"], 1);
    for field in ["targetSha","candidateTree","candidateCommit","folder"] {
        let mut changed = recorded.clone();
        changed[field] = if field == "folder" { json!(main) } else { json!("1".repeat(40)) };
        let agent = id.clone();
        missions.store.transaction(move |conn, _| {
            conn.execute("UPDATE missions_checks SET evidence_json=?1 WHERE agent_id=?2", [changed.to_string(), agent])?;
            Ok(())
        }).unwrap();
        let result = missions.mission_result_json(WS).unwrap();
        assert_eq!(result["counts"]["verified"], 0, "the current result ignored {field}");
        assert!(result["workers"][0]["proof"].is_null());
    }
}

#[test]
fn base22_an_invalid_file_record_cannot_stand_in_for_a_git_deletion() {
    let folder = tempfile::tempdir().unwrap();
    let wt = folder.path().to_str().unwrap();
    let receipt = json!({"kind":"read", "folder":wt, "files":[{"path":"absent"}],
        "candidateCommit":"commit", "candidateTree":"tree", "targetSha":"target"});
    let candidate = json!({"worktree":wt,"files":["absent"],"commit":"commit","tree":"tree","target":"target"});
    assert!(!crate::verify::evidence_covers(&receipt, &candidate));
}

#[test]
fn retry22_failed_second_check_replaces_the_original_success_in_the_reply() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let marker = dir.path().join("first");
    let (m, r) = (main.display(), marker.display());
    let command = script(dir.path(), "fail_second",
        &format!("if test -f '{r}'; then exit 7; fi\necho first > '{r}'\ngit -C '{m}' -c user.name=O -c user.email=o@example.com commit -q --allow-empty -m owner"),
        &format!("if exist \"{r}\" exit /b 7\necho first> \"{r}\"\ngit -C \"{m}\" -c user.name=O -c user.email=o@example.com commit -q --allow-empty -m owner"));
    let answer = verify(&missions, command_pass(&id, &command, json!([])));
    let checks = missions.store.agent_checks(WS, &id).unwrap();
    assert_eq!(checks.len(), 2);
    assert_eq!(checks[0].outcome, "passed");
    assert!(checks[0].stale_at_ms.is_some());
    assert_eq!(checks[1].outcome, "failed");
    assert!(!main.join("stripe.txt").exists());
    assert_eq!(answer["check"]["outcome"], "failed");
    assert_rerun_evidence(&answer["check"]["evidence"], evidence(&missions, &id));
}

#[path = "evidence_changes_tests.rs"]
mod evidence_changes_tests;

#[path = "review_tests.rs"]
mod review_tests;

#[path = "probe_n_merge_tests.rs"]
mod probe_n_merge_tests;
