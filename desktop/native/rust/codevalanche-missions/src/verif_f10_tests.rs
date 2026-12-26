//! Independent check of F10. Each test asserts what the mandate asks for.
use std::path::{Path, PathBuf};
use serde_json::{json, Value};
use crate::engine::*;
use crate::engine_tests::{args, setup, start, Fake, WS};
use crate::turns::TurnOrigin;
use crate::*;

fn call(m: &Missions, run: Option<&str>, id: &str, tool: &str, body: Value) -> Value {
    tools::call_in_run(m, WS, run, id, tool, &args(body))
}
fn verify(m: &Missions, body: Value) -> Value { call(m, None, "c", "missions_verify_agent", body) }
fn read_pass(id: &str) -> Value {
    json!({"agent": id, "outcome": "passed", "note": "Read it.", "covers": "It is as asked.", "check": {"kind": "read"}})
}
fn command_pass(id: &str, command: &str) -> Value {
    json!({"agent": id, "outcome": "passed", "note": "Ran the tests.", "covers": "The tests pass.", "check": {"kind": "command", "command": command}})
}
fn script(dir: &Path, name: &str, text: &str) -> String {
    let path = dir.join(format!("{name}.sh"));
    std::fs::write(&path, format!("#!/bin/sh\n{text}\n")).unwrap();
    format!("sh '{}'", path.display())
}
fn ends(m: &Missions, fake: &Fake, id: &str, answer: &str) {
    let run = m.store.agent(id).unwrap().unwrap().run_id.unwrap();
    let at = fake.w().now + 1;
    fake.w().now = at;
    fake.set(&run, Phase::Finished, answer, at as u64);
    m.tick(WS).unwrap();
    assert_eq!(m.store.agent(id).unwrap().unwrap().state, AgentState::Idle);
}
fn owner_turn(m: &Missions, run: &str, words: &str) {
    m.on_coordinator_turn(CoordinatorTurn { workspace_id: WS.into(), tenant_id: "t".into(), owner_id: "o".into(),
        coordinator_conversation_id: "cwc_coord".into(), run_id: run.into(), model_id: None, words: words.into(), by_missions: false }).unwrap();
}
/// One agent in the project folder, started in the owner's first turn, done.
fn done_agent(dir: &Path, m: &Missions, fake: &Fake) -> String {
    crate::engine_tests::n10_d2_tests::with_models(fake);
    fake.w().folder = Some(dir.display().to_string());
    let s = call(m, Some("run_coord_1"), "c_start", "missions_start_agents", json!({"agents": [
        {"title": "Report screen", "instructions": "Change the report.", "model": "claude:claude-sonnet-5-5"}]}));
    assert_eq!(s["ok"], true, "{s}");
    let id = s["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Finished, "", 1);
    ends(m, fake, &id, "Did it.");
    id
}
fn git(dir: &Path, a: &[&str]) {
    let out = std::process::Command::new("git").current_dir(dir).args(a).output().unwrap();
    assert!(out.status.success(), "{a:?} {}", String::from_utf8_lossy(&out.stderr));
}
/// The same, in its own copy, with a changed file.
fn copy_agent(dir: &Path, m: &Missions, fake: &Fake) -> (String, PathBuf) {
    let main = dir.join("shop");
    std::fs::create_dir_all(&main).unwrap();
    git(&main, &["init", "-q", "-b", "main"]);
    git(&main, &["config", "user.name", "Owner"]);
    git(&main, &["config", "user.email", "o@example.com"]);
    std::fs::write(main.join("a.txt"), "old\n").unwrap();
    git(&main, &["add", "-A"]);
    git(&main, &["commit", "-q", "-m", "start"]);
    let wt = dir.join("wt");
    git(&main, &["worktree", "add", "-q", "-b", "projects/w", wt.to_str().unwrap()]);
    std::fs::write(wt.join("a.txt"), "new\n").unwrap();
    crate::engine_tests::n10_d2_tests::with_models(fake);
    fake.w().folder = Some(main.display().to_string());
    let s = start(m, "c_start", 1);
    let id = s["agents"][0]["id"].as_str().unwrap().to_owned();
    let path = wt.to_str().unwrap().to_owned();
    m.store.update_agent(&id, None, move |a| { a.worktree_path = Some(path.clone()); Ok(()) }).unwrap();
    m.remember_merge_base(WS, &id, wt.to_str().unwrap(), None);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    ends(m, fake, &id, "Did it.");
    (id, main)
}

mod submodule_work {
    use super::*;

    fn init(repo: &Path) {
        std::fs::create_dir_all(repo).unwrap();
        git(repo, &["init", "-q", "-b", "main"]);
        git(repo, &["config", "user.name", "Owner"]);
        git(repo, &["config", "user.email", "owner@example.test"]);
        git(repo, &["config", "core.autocrlf", "false"]);
        git(repo, &["config", "commit.gpgsign", "false"]);
    }

    fn object(repo: &Path, spec: &str) -> String {
        let out = std::process::Command::new("git").current_dir(repo)
            .args(["rev-parse", "--verify", spec]).output().unwrap();
        assert!(out.status.success());
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    }

    // Reproduce exactly the same commit locally, without a remote or a transport.
    fn revision(repo: &Path, text: &str) -> String {
        std::fs::write(repo.join("lib.txt"), text).unwrap();
        git(repo, &["add", "lib.txt"]);
        let out = std::process::Command::new("git").current_dir(repo)
            .env("GIT_AUTHOR_DATE", "2020-01-01T00:00:00Z")
            .env("GIT_COMMITTER_DATE", "2020-01-01T00:00:00Z")
            .args(["commit", "-q", "-m", "Library revision"]).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        object(repo, "HEAD")
    }

    fn prepare(dir: &Path, m: &Missions, fake: &Fake) -> (String, PathBuf, PathBuf) {
        let main = dir.join("shop");
        let wt = dir.join("wt");
        init(&main);
        init(&main.join("lib"));
        let old = revision(&main.join("lib"), "old\n");
        std::fs::write(main.join("a.txt"), "old\n").unwrap();
        std::fs::write(main.join(".gitmodules"), "[submodule \"lib\"]\n\tpath = lib\n\turl = ../lib\n").unwrap();
        git(&main, &["config", "submodule.lib.active", "true"]);
        git(&main, &["add", ".gitmodules", "a.txt", "lib"]);
        git(&main, &["commit", "-q", "-m", "Pin library"]);
        assert_eq!(object(&main, "HEAD:lib"), old);
        git(&main, &["worktree", "add", "-q", "-b", "projects/w", wt.to_str().unwrap()]);
        init(&wt.join("lib"));
        assert_eq!(revision(&wt.join("lib"), "old\n"), old);
        crate::engine_tests::n10_d2_tests::with_models(fake);
        fake.w().folder = Some(main.display().to_string());
        let started = start(m, "c_start", 1);
        let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
        let path = wt.to_str().unwrap().to_owned();
        m.store.update_agent(&id, None, move |a| { a.worktree_path = Some(path.clone()); Ok(()) }).unwrap();
        m.remember_merge_base(WS, &id, wt.to_str().unwrap(), None);
        fake.set("run_coord_1", Phase::Finished, "", 1);
        (id, main, wt)
    }

    fn needs_owner(m: &Missions, fake: &Fake, id: &str, main: &Path, reason: &str) {
        let before = object(main, "HEAD");
        ends(m, fake, id, "Updated the library.");
        let result = verify(m, read_pass(id));
        m.tick(WS).unwrap();
        assert_eq!(result["check"]["outcome"], "unable", "{result}");
        assert_eq!(result["check"]["reason"], reason, "{result}");
        let project = m.project_of(WS).unwrap();
        let view = views::overview(&project, &m.store.agents(WS).unwrap(), false);
        let card = view["tasks"].as_array().unwrap().iter().find(|t| t["assignmentId"] == id).unwrap();
        assert_eq!(card["ownerStatus"]["ownerNeed"], "accept_or_send_back", "{card}");
        assert_eq!(card["check"]["note"], result["check"]["note"]);
        let note = card["check"]["note"].as_str().unwrap();
        assert!(note.contains("submodule") && note.contains("lib"), "{note}");
        assert_eq!(object(main, "HEAD"), before);
        assert_eq!(std::fs::read(main.join("a.txt")).unwrap(), b"old\n");
        assert_eq!(std::fs::read(main.join("lib/lib.txt")).unwrap(), b"old\n");
    }

    #[test]
    fn staged_library_bytes_survive_an_unchanged_working_file() {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        let (id, main, wt) = prepare(dir.path(), &m, &fake);
        let lib = wt.join("lib");
        std::fs::write(lib.join("lib.txt"), "staged\n").unwrap();
        git(&lib, &["add", "lib.txt"]);
        let staged = object(&lib, ":lib.txt");
        assert_ne!(staged, object(&lib, "HEAD:lib.txt"));
        std::fs::write(lib.join("lib.txt"), "old\n").unwrap();
        needs_owner(&m, &fake, &id, &main, "submodule_work");
        assert_eq!(object(&lib, ":lib.txt"), staged);
        assert_eq!(std::fs::read(lib.join("lib.txt")).unwrap(), b"old\n");
    }

    #[test]
    fn a_gitlink_alone_is_checked_and_later_edits_invalidate_the_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        let (id, main, wt) = prepare(dir.path(), &m, &fake);
        let old = object(&main, "HEAD:lib");
        let new = revision(&wt.join("lib"), "next\n");
        assert_eq!(revision(&main.join("lib"), "next\n"), new);
        git(&main.join("lib"), &["checkout", "-q", "--detach", &old]);
        git(&wt, &["add", "lib"]);
        git(&wt, &["commit", "-q", "-m", "Update only the library"]);
        assert_eq!(object(&wt, "HEAD:lib"), new);
        ends(&m, &fake, &id, "Updated the library.");
        let result = verify(&m, read_pass(&id));
        assert_eq!(result["check"]["outcome"], "passed", "{result}");
        assert_eq!(result["check"]["merge"]["state"], "delivered", "{result}");
        let evidence = &result["check"]["evidence"];
        let files = evidence["files"].as_array().unwrap();
        assert_eq!(files.len(), 1, "{evidence}");
        assert_eq!(files[0]["path"], "lib");
        assert_eq!(object(&main, "HEAD:lib"), new);
        assert_eq!(object(&main.join("lib"), "HEAD"), old);
        assert_eq!(std::fs::read(main.join("a.txt")).unwrap(), b"old\n");
        assert!(!crate::verify::own_checkout_changed(evidence, &[]));
        std::fs::write(wt.join("lib/lib.txt"), "later edit\n").unwrap();
        assert!(crate::verify::own_checkout_changed(evidence, &[]));
        assert_eq!(object(&main, "HEAD:lib"), new);
    }

    #[test]
    fn dirty_submodule_keeps_the_work_for_the_owner() {
        for name in ["lib.txt", "new.txt"] {
            let dir = tempfile::tempdir().unwrap();
            let (m, fake) = setup(&dir);
            let (id, main, wt) = prepare(dir.path(), &m, &fake);
            let changed = wt.join("lib").join(name);
            std::fs::write(&changed, "pending\n").unwrap();
            if name == "new.txt" {
                std::fs::write(wt.join("a.txt"), "other work\n").unwrap();
            }
            needs_owner(&m, &fake, &id, &main, "submodule_work");
            assert_eq!(std::fs::read(changed).unwrap(), b"pending\n");
        }
    }

    #[test]
    fn a_local_only_submodule_commit_needs_the_owner() {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        let (id, main, wt) = prepare(dir.path(), &m, &fake);
        let new = revision(&wt.join("lib"), "new\n");
        std::fs::write(wt.join("a.txt"), "new\n").unwrap();
        needs_owner(&m, &fake, &id, &main, "submodule_unavailable");
        assert_eq!(object(&wt.join("lib"), "HEAD"), new);
        assert_eq!(std::fs::read(wt.join("a.txt")).unwrap(), b"new\n");
    }

    #[test]
    fn an_available_submodule_commit_has_evidence() {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        let (id, main, wt) = prepare(dir.path(), &m, &fake);
        let old = object(&main, "HEAD:lib");
        let new = revision(&wt.join("lib"), "new\n");
        assert_eq!(revision(&main.join("lib"), "new\n"), new);
        git(&main.join("lib"), &["checkout", "-q", "--detach", &old]);
        std::fs::write(wt.join("a.txt"), "new\n").unwrap();
        ends(&m, &fake, &id, "Updated both.");
        let result = verify(&m, read_pass(&id));
        assert_eq!(result["check"]["outcome"], "passed", "{result}");
        assert_eq!(result["check"]["merge"]["state"], "delivered", "{result}");
        let evidence = &result["check"]["evidence"];
        let link = evidence["files"].as_array().unwrap().iter().find(|f| f["path"] == "lib").unwrap();
        use sha2::Digest;
        assert_eq!(link["sha256"], format!("{:x}", sha2::Sha256::digest(new.as_bytes())));
        assert_eq!(object(&main, "HEAD:lib"), new);
        assert_eq!(std::fs::read(main.join("a.txt")).unwrap(), b"new\n");
        assert_eq!(object(&main.join("lib"), "HEAD"), old, "do not switch the owner's nested checkout");
        assert!(!crate::verify::own_checkout_changed(evidence, &[]));
    }
}

fn accept_from_card(m: &Missions, id: &str) {
    let agent = m.store.agent(id).unwrap().unwrap();
    assert_eq!(views::owner_status(&m.project_of(WS).unwrap(), &agent).1, Some("accept_or_send_back"));
    m.task_action_intent(WS, id, Some(agent.revision), "accept_as_is", None, Some("accept")).unwrap();
    m.tick(WS).unwrap();
}

fn finish_request(m: &Missions, key: &str) -> Value {
    let result = call(m, Some("run_coord_1"), key, "missions_finish", json!({}));
    assert_eq!(result["ok"], true, "{result}");
    result
}

#[test]
fn owner_acceptance_keeps_rejected_changes_in_the_copy_until_checked() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let (id, main) = copy_agent(d.path(), &m, &fake);
    let reject = || verify(&m, json!({"agent": id, "outcome": "failed", "note": "The total is wrong."}));
    for _ in 0..2 {
        assert_eq!(reject()["check"]["outcome"], "failed");
        ends(&m, &fake, &id, "Tried again.");
    }
    assert!(reject()["check"]["correctionsEnded"].is_string());
    assert_eq!(verify(&m, read_pass(&id))["code"], "failed_on_this_version");
    accept_from_card(&m, &id);
    let project = m.project_of(WS).unwrap();
    let overview = views::overview(&project, &m.store.agents(WS).unwrap(), false);
    let card = &overview["tasks"][0];
    assert_eq!(card["closedBy"], "owner");
    assert_eq!(card["activeAssignment"], false);
    assert_eq!(card["acceptedFiles"][0]["path"], "a.txt");
    let file = main.join("a.txt");
    let copy = Path::new(card["worktreePath"].as_str().unwrap()).join("a.txt");
    assert_eq!(std::fs::read_to_string(&copy).unwrap(), "new\n");
    let rev = card["assignmentRevision"].as_u64().unwrap();
    let refused = m.task_action(WS, &id, Some(rev), "merge_deliver", None).unwrap_err();
    assert_eq!(refused.code, "projects_merge_action_unavailable");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "old\n");
    let pending = finish_request(&m, "pending");

    m.set_launch_on_poll(true);
    let reopened = m.task_action_intent(WS, &id, Some(rev), "reopen", None, Some("resume")).unwrap();
    assert_eq!(reopened.state, AgentState::Queued);
    m.tick(WS).unwrap();
    assert_eq!(m.store.agent(&id).unwrap().unwrap().state, AgentState::Working);
    std::fs::write(&copy, "corrected\n").unwrap();
    ends(&m, &fake, &id, "Corrected the total.");
    let checked = verify(&m, read_pass(&id));
    assert_eq!(checked["check"]["outcome"], "passed", "{checked}");
    assert_eq!(checked["check"]["merge"]["state"], "delivered", "{checked}");
    assert_eq!(std::fs::read_to_string(&file).unwrap().replace("\r\n", "\n"), "corrected\n");
    assert_eq!(finish_request(&m, "done")["requestComplete"], true);
    assert_eq!(pending["requestComplete"], false, "{pending}");
    assert_eq!(pending["state"], "ended_to_verify");
    assert_eq!(pending["agents"]["accepted_in_copy"][0], card["title"]);
    assert!(pending["note"].as_str().unwrap().contains("not in the project"));
}

#[test]
fn owner_acceptance_of_uncheckable_work_distinguishes_the_project_from_a_copy() {
    for separate in [false, true] {
        let d = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&d);
        let (id, folder) = if separate { copy_agent(d.path(), &m, &fake) } else {
            std::fs::write(d.path().join("a.txt"), "new\n").unwrap();
            (done_agent(d.path(), &m, &fake), d.path().to_owned())
        };
        let reply = verify(&m, json!({"agent": id, "outcome": "unable", "note": "No check available."}));
        assert_eq!(reply["check"]["outcome"], "unable", "{reply}");
        accept_from_card(&m, &id);
        let result = finish_request(&m, "status");
        assert_eq!(std::fs::read_to_string(folder.join("a.txt")).unwrap(), if separate { "old\n" } else { "new\n" });
        assert_eq!(result["requestComplete"], !separate, "{result}");
        assert!(result["agents"][if separate { "accepted_in_copy" } else { "accepted" }].is_array(), "{result}");
    }
}

#[test]
fn owner_acceptance_distinguishes_staged_work_from_an_unchanged_copy() {
    for staged in [false, true] {
        let d = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&d);
        let (id, main) = copy_agent(d.path(), &m, &fake);
        let wt = d.path().join("wt");
        if staged { git(&wt, &["add", "a.txt"]); } else { std::fs::write(wt.join("a.txt"), "old\n").unwrap(); }
        let reply = verify(&m, json!({"agent": id, "outcome": "unable", "note": "No check available."}));
        assert_eq!(reply["check"]["outcome"], "unable", "{reply}");
        accept_from_card(&m, &id);
        assert_eq!(std::fs::read_to_string(main.join("a.txt")).unwrap(), "old\n");
        let result = finish_request(&m, "status");
        assert_eq!(result["requestComplete"], !staged, "{result}");
    }
}

#[test]
fn owner_acceptance_leaves_the_later_merge_decision_to_the_owner() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let (id, main) = copy_agent(d.path(), &m, &fake);
    let reply = verify(&m, json!({"agent": id, "outcome": "unable", "note": "No check available."}));
    assert_eq!(reply["check"]["outcome"], "unable", "{reply}");
    accept_from_card(&m, &id);
    let mut check = read_pass(&id);
    check["merge"] = json!("ask_owner");
    let passed = verify(&m, check);
    assert_eq!(passed["check"]["outcome"], "passed", "{passed}");
    assert_eq!(passed["check"]["merge"]["state"], "ready", "{passed}");
    assert_eq!(finish_request(&m, "waiting")["requestComplete"], false);
    let file = main.join("a.txt");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "old\n");
    let agent = || m.store.agent(&id).unwrap().unwrap();
    m.merge_owner(WS, &agent(), "merge_decline", None).unwrap();
    m.tick(WS).unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "old\n");
    let declined = finish_request(&m, "declined");
    m.merge_owner(WS, &agent(), "merge_again", None).unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap().replace("\r\n", "\n"), "new\n");
    assert_eq!(finish_request(&m, "merged")["requestComplete"], true);
    assert_eq!(declined["requestComplete"], false, "{declined}");
}

#[test]
fn a01_pytest_all_skipped_is_not_verified() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let id = done_agent(d.path(), &m, &fake);
    let c = script(d.path(), "py", "echo 'collected 3 items'\necho 'test_report.py sss   [100%]'\necho '============ 3 skipped in 0.01s ============'\nexit 0");
    let a = verify(&m, command_pass(&id, &c));
    assert_ne!(a["check"]["outcome"], "passed", "every test was skipped: {}", a["check"]);
}
#[test]
fn a02_vitest_all_skipped_is_not_verified() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let id = done_agent(d.path(), &m, &fake);
    let c = script(d.path(), "vi", "echo ' Test Files  1 skipped (1)'\necho '      Tests  5 skipped (5)'\nexit 0");
    let a = verify(&m, command_pass(&id, &c));
    assert_ne!(a["check"]["outcome"], "passed", "every test was skipped: {}", a["check"]);
}
#[test]
fn a03_some_skipped_tests_are_said_at_the_end() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let id = done_agent(d.path(), &m, &fake);
    let c = script(d.path(), "tap", "printf '# tests 3\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 2\\n# todo 0\\n'\nexit 0");
    let a = verify(&m, command_pass(&id, &c));
    assert_eq!(a["check"]["evidence"]["tests"]["skipped"], 2, "{a}");
    let f = call(&m, Some("run_coord_1"), "f", "missions_finish", json!({}));
    assert!(f["requestComplete"] != true || f.to_string().contains("skipped"), "two skipped tests and the request is simply complete: {f}");
}
#[test]
fn b01_messages_after_failed_app_checks_are_counted_as_corrections() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let id = done_agent(d.path(), &m, &fake);
    let c = script(d.path(), "bad", "exit 3");
    let mut sent = 0;
    for n in 0..5 {
        let a = verify(&m, command_pass(&id, &c));
        assert_eq!(a["check"]["outcome"], "failed", "{a}");
        let r = call(&m, Some("run_coord_1"), &format!("m{n}"), "missions_message_agent", json!({"agent": id, "message": format!("The tests fail, fix them ({n})."), "mode": "queue"}));
        if r["ok"] != true { println!("refused at {n}: {r}"); break; }
        sent += 1;
        m.tick(WS).unwrap();
        ends(&m, &fake, &id, &format!("Tried {n}."));
    }
    assert!(sent <= 2, "sent back {sent} times by itself, the limit is 2");
}
#[test]
fn b02_an_unrelated_question_of_the_owner_does_not_renew_the_corrections() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let id = done_agent(d.path(), &m, &fake);
    for _ in 0..2 {
        let a = verify(&m, json!({"agent": id, "outcome": "failed", "note": "The total is wrong."}));
        assert!(a["check"]["correctionsEnded"].is_null(), "{a}");
        ends(&m, &fake, &id, "Tried.");
    }
    owner_turn(&m, "run_coord_2", "What time is it?");
    let r = call(&m, Some("run_coord_2"), "m", "missions_message_agent", json!({"agent": id, "message": "Say in one line where you are."}));
    assert_eq!(r["ok"], true, "{r}");
    m.tick(WS).unwrap();
    ends(&m, &fake, &id, "Same as before.");
    let a = verify(&m, json!({"agent": id, "outcome": "failed", "note": "The total is wrong."}));
    assert!(a["check"]["correctionsEnded"].is_string(), "a third correction of the same defect: {a}");
}
#[test]
fn c01_a_request_with_only_a_verifier_is_not_complete_by_itself() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let id = done_agent(d.path(), &m, &fake);
    owner_turn(&m, "run_coord_2", "Have another agent check it.");
    let v = call(&m, Some("run_coord_2"), "v", "missions_start_verifier", json!({"agent": id, "model": "gpt-6-luna", "review": true}));
    assert_eq!(v["ok"], true, "{v}");
    m.tick(WS).unwrap();
    ends(&m, &fake, v["agent"]["id"].as_str().unwrap(), "```codevalanche-report\n{\"status\":\"done\",\"summary\":\"s\",\"result\":\"rejected\",\"remaining\":[\"The total is wrong.\"]}\n```");
    let f = call(&m, Some("run_coord_2"), "f", "missions_finish", json!({}));
    assert_ne!(f["requestComplete"], true, "the review said no and nothing is verified: {f}");
}
#[test]
fn c02_work_of_another_request_does_not_hold_one_that_started_no_agent() {
    let d = tempfile::tempdir().unwrap();
    let (m, _fake) = setup(&d);
    let s = call(&m, Some("run_coord_1"), "s", "missions_start_agents", json!({"agents": [{"title": "Long import", "instructions": "Import."}]}));
    assert_eq!(s["ok"], true);
    owner_turn(&m, "run_coord_2", "What is 2+2?");
    let f = call(&m, Some("run_coord_2"), "f", "missions_finish", json!({}));
    assert_eq!(f["ok"], true, "{f}");
}
#[test]
fn c03_unknown_background_work_is_said_at_the_end() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let id = done_agent(d.path(), &m, &fake);
    fake.w().active_tasks = None;
    assert_eq!(verify(&m, read_pass(&id))["check"]["outcome"], "passed");
    assert!(!m.agent_dimensions(WS, &id).unwrap().background_observable);
    let f = call(&m, Some("run_coord_1"), "f", "missions_finish", json!({}));
    assert!(f["requestComplete"] != true || f.to_string().contains("background"), "background is unknown, the answer is a plain complete: {f}");
}
#[test]
fn c04_an_unknown_open_turn_holds_the_end() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let id = done_agent(d.path(), &m, &fake);
    assert_eq!(verify(&m, read_pass(&id))["check"]["outcome"], "passed");
    let a = m.store.agent(&id).unwrap().unwrap();
    m.on_agent_turn_started(WS, &a.conversation_id, "ghost", TurnOrigin::Owner, None).unwrap();
    let run = a.run_id.clone();
    m.store.update_agent(&id, None, move |x| { x.run_id = run.clone(); x.state = AgentState::Idle; Ok(()) }).unwrap();
    assert_eq!(m.agent_dimensions(WS, &id).unwrap().execution, "unknown");
    let f = call(&m, Some("run_coord_1"), "f", "missions_finish", json!({}));
    assert_ne!(f["requestComplete"], true, "the state of its last turn is unknown: {f}");
}
#[test]
fn d01_after_a_correction_the_old_failure_is_not_the_new_versions_verdict() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let id = done_agent(d.path(), &m, &fake);
    verify(&m, json!({"agent": id, "outcome": "failed", "note": "The total is wrong."}));
    ends(&m, &fake, &id, "Fixed.");
    let f = call(&m, Some("run_coord_1"), "f", "missions_finish", json!({}));
    assert!(f["agents"]["to_verify"].is_array(), "nobody checked the new version yet: {f}");
}
#[test]
fn d02_a_failed_test_is_not_replaced_by_reading_the_same_version() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let (id, main) = copy_agent(d.path(), &m, &fake);
    let c = script(d.path(), "bad", "exit 3");
    assert_eq!(verify(&m, command_pass(&id, &c))["check"]["outcome"], "failed");
    let a = verify(&m, read_pass(&id));
    let merged = std::fs::read_to_string(main.join("a.txt")).unwrap();
    assert!(a["check"]["outcome"] != "passed" && merged == "old\n", "the test failed on this very version; reading it gave outcome={} and the project file is now {merged:?}", a["check"]["outcome"]);
}
#[test]
fn d03_a_rejected_review_is_not_replaced_by_reading_the_same_version() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let (id, main) = copy_agent(d.path(), &m, &fake);
    let v = call(&m, None, "v", "missions_start_verifier", json!({"agent": id, "model": "gpt-6-luna", "review": true}));
    assert_eq!(v["ok"], true, "{v}");
    let r = v["agent"]["id"].as_str().unwrap().to_owned();
    ends(&m, &fake, &r, "```codevalanche-report\n{\"status\":\"done\",\"summary\":\"s\",\"result\":\"rejected\",\"remaining\":[\"The total is wrong.\"]}\n```");
    let mut body = read_pass(&id);
    body["check"] = json!({"kind": "review", "verifier": r});
    assert_eq!(verify(&m, body)["check"]["outcome"], "failed");
    let a = verify(&m, read_pass(&id));
    let merged = std::fs::read_to_string(main.join("a.txt")).unwrap();
    assert!(a["check"]["outcome"] != "passed" && merged == "old\n", "rejected by the reviewer; reading it gave outcome={} and the project file is now {merged:?}", a["check"]["outcome"]);
}
#[test]
fn e01_no_independent_check_is_no_complete_end() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let id = done_agent(d.path(), &m, &fake);
    let v = call(&m, Some("run_coord_1"), "v", "missions_start_verifier", json!({"agent": id, "model": "claude:claude-sonnet-5-5", "review": true}));
    assert_eq!(v["code"], "same_model", "{v}");
    assert_eq!(verify(&m, read_pass(&id))["check"]["outcome"], "passed");
    let f = call(&m, Some("run_coord_1"), "f", "missions_finish", json!({}));
    assert!(f["requestComplete"] != true || f.to_string().contains("independent"), "the separate check could not be made, yet: {f}");
}
#[test]
fn e02_a_verifier_model_that_is_not_there_is_shown_as_unavailable() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let id = done_agent(d.path(), &m, &fake);
    let v = call(&m, Some("run_coord_1"), "v", "missions_start_verifier", json!({"agent": id, "model": "gpt-6-gone", "review": true}));
    assert_eq!(v["ok"], false, "{v}");
    let mut view = json!({"tasks": [{"assignmentId": id}]});
    m.explain_starts_and_stops(WS, &mut view).unwrap();
    assert_eq!(view["tasks"][0]["noVerifier"], true, "refused with {}: {}", v["code"], v["error"]);
}

/// "Are we done?" asked in a turn that starts no agent, after a check failed.
#[test]
fn a_question_never_hides_failed_work_of_the_project() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let id = done_agent(d.path(), &m, &fake);
    let c = script(d.path(), "bad", "exit 3");
    assert_eq!(verify(&m, command_pass(&id, &c))["check"]["outcome"], "failed");
    owner_turn(&m, "run_coord_2", "Are we done?");
    let f = call(&m, Some("run_coord_2"), "f", "missions_finish", json!({}));
    assert!(f.to_string().contains("Report screen") || f.to_string().contains("not verified"), "the failed work is not said at all: {f}");
}

/// The owner asks about work that still runs, in a new turn.
#[test]
fn a_question_names_running_work() {
    let d = tempfile::tempdir().unwrap();
    let (m, _fake) = setup(&d);
    call(&m, Some("run_coord_1"), "s", "missions_start_agents", json!({"agents": [{"title": "Long import", "instructions": "Import."}]}));
    let own = call(&m, Some("run_coord_1"), "f1", "missions_finish", json!({}));
    assert_eq!(own["ok"], false, "its own request is held: {own}");
    owner_turn(&m, "run_coord_2", "Is it finished?");
    let f = call(&m, Some("run_coord_2"), "f", "missions_finish", json!({}));
    assert!(f.to_string().contains("Long import"), "{f}");
}

/// The Coordinator's first command was the wrong one (exit 1); the right one passes.
#[test]
fn the_right_command_after_a_mistyped_one_counts() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let id = done_agent(d.path(), &m, &fake);
    let wrong = script(d.path(), "wrong", "echo 'npm error Missing script: \"tets\"'\nexit 1");
    assert_eq!(verify(&m, command_pass(&id, &wrong))["check"]["outcome"], "unable");
    let read = verify(&m, read_pass(&id));
    assert_eq!(read["code"], "check_said_nothing", "reading is weaker than the command that never ran: {read}");
    let right = script(d.path(), "right", "echo 'Tests:       5 passed, 5 total'\nexit 0");
    let a = verify(&m, command_pass(&id, &right));
    assert_eq!(a["check"]["outcome"], "passed", "{a}");
}

/// N07: the corrections ended on the Coordinator's own verdict. An easier
/// command or a reading does not take the decision away from the owner.
#[test]
fn n07_after_the_last_correction_only_a_new_review_or_the_owner_passes_it() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    let (id, _) = copy_agent(d.path(), &m, &fake);
    for _ in 0..2 {
        verify(&m, json!({"agent": id, "outcome": "failed", "note": "The total is wrong."}));
        ends(&m, &fake, &id, "Tried.");
    }
    let last = verify(&m, json!({"agent": id, "outcome": "failed", "note": "The total is wrong."}));
    assert!(last["check"]["correctionsEnded"].is_string(), "control: {last}");
    let need = || crate::views::owner_status(&m.project_of(WS).unwrap(), &m.store.agent(&id).unwrap().unwrap()).1;
    assert_eq!(need(), Some("accept_or_send_back"));
    let easy = script(d.path(), "easy", "exit 0");
    for pass in [command_pass(&id, &easy), read_pass(&id)] {
        let a = verify(&m, pass);
        assert_eq!(a["code"], "failed_on_this_version", "{a}");
        assert_eq!(need(), Some("accept_or_send_back"));
    }
    assert_eq!(std::fs::read_to_string(d.path().join("shop/a.txt")).unwrap(), "old\n");
}

mod pending_decision {
    use super::*;

    fn task(m: &Missions, id: &str) -> Value {
        let project = m.project_of(WS).unwrap();
        let view = views::overview(&project, &m.store.agents(WS).unwrap(), false);
        view["tasks"].as_array().unwrap().iter().find(|t| t["assignmentId"] == id).unwrap().clone()
    }

    fn assert_pending(m: &Missions, id: &str) {
        let card = task(m, id);
        assert_eq!(card["ownerStatus"]["group"], "needs_owner", "{card}");
        assert_eq!(card["ownerStatus"]["ownerNeed"], "accept_or_send_back", "{card}");
        assert_eq!(card["check"]["correctionsEnded"], true, "{card}");
        assert_eq!(card["check"]["outcome"], "failed", "{card}");
        assert_eq!(m.agent_dimensions(WS, id).unwrap().verification, "failed");
    }

    fn rejected(dir: &Path, m: &Missions, fake: &Fake) -> (String, PathBuf) {
        let (id, main) = copy_agent(dir, m, fake);
        for attempt in 1..=3 {
            let result = verify(m, json!({"agent": id, "outcome": "failed", "note": "The total is wrong."}));
            assert_eq!(result["ok"], true, "{result}");
            assert_eq!(result["check"]["correctionsEnded"].is_string(), attempt == 3, "{result}");
            if attempt < 3 {
                ends(m, fake, &id, "Tried again.");
            }
        }
        assert_pending(m, &id);
        assert_eq!(verify(m, read_pass(&id))["code"], "failed_on_this_version");
        assert_eq!(std::fs::read(main.join("a.txt")).unwrap(), b"old\n");
        assert_eq!(std::fs::read(dir.join("wt/a.txt")).unwrap(), b"new\n");
        (id, main)
    }

    #[test]
    fn closing_agents_preserves_an_uncheckable_copy_until_the_owner_acts() {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        let (id, main) = copy_agent(dir.path(), &m, &fake);
        let reply = verify(&m, json!({"agent": &id, "outcome": "unable", "note": "No check available."}));
        assert_eq!(reply["check"]["outcome"], "unable", "{reply}");
        let before = task(&m, &id);
        assert_eq!(before["ownerStatus"]["ownerNeed"], "accept_or_send_back", "{before}");
        let revision = m.store.agent(&id).unwrap().unwrap().revision;
        let result = call(&m, None, "close_unchecked", "missions_close_agents",
            json!({"agents": [&id], "stop_running": true}));
        assert_eq!(result["closed"], json!([]), "{result}");
        assert_eq!(result["notClosed"].as_array().unwrap().len(), 1);
        assert_eq!(m.store.agent(&id).unwrap().unwrap().revision, revision);
        m.tick(WS).unwrap();
        let after = task(&m, &id);
        assert_eq!(after["ownerStatus"]["ownerNeed"], "accept_or_send_back", "{after}");
        assert_eq!(after["check"], before["check"]);
        assert_eq!(std::fs::read(main.join("a.txt")).unwrap(), b"old\n");
        assert_eq!(std::fs::read(dir.path().join("wt/a.txt")).unwrap(), b"new\n");
        accept_from_card(&m, &id);
        assert_eq!(finish_request(&m, "still_in_copy")["requestComplete"], false);
        assert_eq!(std::fs::read(main.join("a.txt")).unwrap(), b"old\n");
    }

    #[test]
    fn closing_agents_preserves_an_owner_decision() {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        let (id, main) = rejected(dir.path(), &m, &fake);
        for force in [false, true] {
            let result = call(&m, None, if force { "force" } else { "close" }, "missions_close_agents",
                json!({"agents": [&id], "stop_running": force}));
            assert_eq!(result["closed"], json!([]), "{result}");
            assert!(result["notClosed"][0]["reason"].as_str().unwrap().contains("owner"));
            m.tick(WS).unwrap();
            assert_pending(&m, &id);
            assert_eq!(std::fs::read(main.join("a.txt")).unwrap(), b"old\n");
            assert_eq!(std::fs::read(dir.path().join("wt/a.txt")).unwrap(), b"new\n");
        }
        let (closed, skipped) = m.close_agents_by_owner(WS, std::slice::from_ref(&id)).unwrap();
        assert!(skipped.is_empty());
        assert_eq!(closed[0].state, AgentState::Done);
    }

    fn check_delivery(m: &Missions, id: &str, main: &Path) {
        let before = task(m, id);
        let result = verify(m, read_pass(id));
        m.tick(WS).unwrap();
        assert_eq!(std::fs::read(main.join("a.txt")).unwrap(), b"old\n", "{result}");
        assert_eq!(result["code"], "failed_on_this_version", "{result}");
        assert_eq!(before["ownerStatus"]["ownerNeed"], "accept_or_send_back", "{before}");
        assert_ne!(task(m, id)["merge"]["state"], "delivered");
        assert_pending(m, id);
    }

    fn direct(m: &Missions, id: &str, run: &str, question: &str, edit: impl FnOnce()) {
        let conversation = m.store.agent(id).unwrap().unwrap().conversation_id;
        m.on_agent_turn_started(WS, &conversation, run, TurnOrigin::Owner, None).unwrap();
        m.on_owner_message(WS, &conversation, run, question).unwrap();
        edit();
        m.observe_turn_of_run(WS, run, crate::watch::WatchedTurn {
            conversation_id: conversation, title: "Report".into(), answer: "Here is the total.".into(),
            end: crate::watch::TurnEnd::Finished, changed_files: vec![],
        }).unwrap();
    }

    #[test]
    fn asking_the_agent_about_the_total_does_not_accept_its_work() {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        let (id, main) = rejected(dir.path(), &m, &fake);
        direct(&m, &id, "question", "How did you calculate the total?", || {});
        check_delivery(&m, &id, &main);
    }

    #[test]
    fn a_background_turn_keeps_the_decision_with_the_owner() {
        let dir = tempfile::tempdir().unwrap();
        let (mut m, fake) = setup(&dir);
        let (id, main) = rejected(dir.path(), &m, &fake);
        let conversation = m.store.agent(&id).unwrap().unwrap().conversation_id;
        for run in ["background", "resumed"] {
            if run == "resumed" {
                drop(m);
                m = Missions::new(crate::store_tests::open(&dir), std::sync::Arc::new(fake.clone()));
                assert!(m.may_resume_after_restart(WS, &conversation).unwrap());
            }
            fake.set(run, Phase::Running, "", 1);
            m.on_agent_turn_started(WS, &conversation, run, TurnOrigin::Harness, None).unwrap();
            assert_eq!(m.store.agent(&id).unwrap().unwrap().run_id.as_deref(), Some(run));
            ends(&m, &fake, &id, "No changes.");
            check_delivery(&m, &id, &main);
        }
    }

    #[test]
    fn a_late_wake_keeps_the_owners_acceptance() {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        let (id, main) = rejected(dir.path(), &m, &fake);
        let seen = m.store.agent(&id).unwrap().unwrap();
        let accepted = m.task_action(WS, &id, Some(seen.revision), "accept_as_is", None).unwrap();
        assert_eq!(task(&m, &id)["ownerStatus"]["closedBy"], "owner");
        fake.set("late", Phase::Running, "", 1);
        m.on_agent_turn_started(WS, &seen.conversation_id, "late", TurnOrigin::Harness, None).unwrap();
        fake.set("late", Phase::Finished, "No changes.", 2);
        m.tick(WS).unwrap();
        assert_eq!(task(&m, &id)["ownerStatus"]["closedBy"], "owner");
        assert_eq!(m.store.agent(&id).unwrap().unwrap().run_id, accepted.run_id);
        assert_eq!(std::fs::read(main.join("a.txt")).unwrap(), b"old\n");
    }

    #[test]
    fn staging_one_rejected_file_is_not_a_correction() {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        let (id, main) = copy_agent(dir.path(), &m, &fake);
        let wt = dir.path().join("wt");
        std::fs::write(wt.join("summary.txt"), "total\n").unwrap();
        for attempt in 1..=3 {
            let result = verify(&m, json!({"agent": id, "outcome": "failed", "note": "The total is wrong."}));
            assert_eq!(result["ok"], true, "{result}");
            if attempt < 3 {
                ends(&m, &fake, &id, "Tried again.");
            }
        }
        assert_pending(&m, &id);
        assert_eq!(verify(&m, read_pass(&id))["code"], "failed_on_this_version");
        direct(&m, &id, "review_total", "Explain the total.", || git(&wt, &["add", "a.txt"]));
        assert_eq!(std::fs::read(wt.join("a.txt")).unwrap(), b"new\n");
        assert_eq!(std::fs::read(wt.join("summary.txt")).unwrap(), b"total\n");
        check_delivery(&m, &id, &main);
        assert!(!main.join("summary.txt").exists());
    }

    #[test]
    fn a_corrected_version_can_be_checked_and_delivered() {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        let (id, main) = rejected(dir.path(), &m, &fake);
        direct(&m, &id, "repair", "Correct the total.", || {
            std::fs::write(dir.path().join("wt/a.txt"), "fixed\n").unwrap();
        });
        assert_eq!(task(&m, &id)["ownerStatus"]["group"], "to_check");
        let result = verify(&m, read_pass(&id));
        assert_eq!(result["check"]["outcome"], "passed", "{result}");
        assert_eq!(std::fs::read_to_string(main.join("a.txt")).unwrap().trim_end(), "fixed");
    }
}

/// N06: a verifier gives its own answer, so it is not told the one it checks.
#[test]
fn n06_a_verifier_never_gets_the_log_with_the_authors_result() {
    let d = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&d);
    fake.w().memory_files.insert("agents-log.md".into(), "- 2026-12-23 Report screen: the total is 4711.\n".into());
    let id = done_agent(d.path(), &m, &fake);
    let started = call(&m, None, "v", "missions_start_verifier", json!({"agent": id, "model": "gpt-6-luna"}));
    assert_eq!(started["ok"], true, "{started}");
    let prompt = fake.w().started.last().unwrap().1.prompt.clone();
    assert!(!prompt.contains("4711"), "{prompt}");
    let other = call(&m, None, "s2", "missions_start_agents", json!({"agents": [{"title": "Next", "instructions": "Go on."}]}));
    assert_eq!(other["ok"], true, "{other}");
    assert!(fake.w().started.last().unwrap().1.prompt.contains("4711"), "control: any other agent is told of recent work");
}
