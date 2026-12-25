//! F10, 23 Dec 2026: another agent reads the finished version
//! (`verify/review.rs`), and failed work goes back by itself twice at most.
//! Real git repositories.

use super::*;
use crate::turns::TurnOrigin;

/// An agent on Sonnet that changed checkout.txt in its own copy and is done.
fn changed(dir: &tempfile::TempDir) -> (Missions, Fake, String, PathBuf, PathBuf) {
    let (missions, fake) = setup(dir);
    crate::engine_tests::n10_d2_tests::with_models(&fake);
    let (main, worktree) = repo(dir.path());
    fake.w().folder = Some(main.display().to_string());
    std::fs::write(worktree.join("checkout.txt"), "card\npaypal\n").unwrap();
    let started = tools::call(&missions, WS, "c_start", "missions_start_agents", &args(json!({"agents": [
        {"title": "Add PayPal", "instructions": "Add PayPal to checkout.txt and keep the card.", "model": "claude:claude-sonnet-5-5"}
    ]})));
    assert_eq!(started["ok"], true, "{started}");
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let path = worktree.to_str().unwrap().to_owned();
    missions.store.update_agent(&id, None, move |a| {
        a.worktree_path = Some(path.clone());
        Ok(())
    }).unwrap();
    missions.remember_merge_base(WS, &id, worktree.to_str().unwrap(), None);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    ends(&missions, &fake, &id, "Added it.");
    (missions, fake, id, main, worktree)
}

fn ends(missions: &Missions, fake: &Fake, id: &str, answer: &str) {
    let run = missions.store.agent(id).unwrap().unwrap().run_id.unwrap();
    let at = fake.w().now + 1;
    fake.w().now = at;
    fake.set(&run, Phase::Finished, answer, at as u64);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agent(id).unwrap().unwrap().state, AgentState::Idle);
}

fn start_review(missions: &Missions, call: &str, of: &str) -> Value {
    tools::call(missions, WS, call, "missions_start_verifier", &args(json!({"agent": of, "model": "gpt-6-luna", "review": true})))
}

/// The review of `of`, answered with `result` and `problems`.
fn reviewed(missions: &Missions, fake: &Fake, of: &str, result: &str, problems: &[&str]) -> String {
    let answer = start_review(missions, "c_review", of);
    assert_eq!((answer["ok"].as_bool(), answer["agent"]["review"].as_bool()), (Some(true), Some(true)), "{answer}");
    let reviewer = answer["agent"]["id"].as_str().unwrap().to_owned();
    ends(missions, fake, &reviewer, &answer_with_report(json!({"status": "done", "summary": "Read the change; did not open the site.", "result": result, "remaining": problems})));
    reviewer
}

fn review_pass(missions: &Missions, id: &str, reviewer: &str) -> Value {
    verify(missions, json!({"agent": id, "outcome": "passed", "note": "Reviewed by another agent.", "covers": "PayPal is offered beside the card.",
        "check": {"kind": "review", "verifier": reviewer}}))
}

fn fail(missions: &Missions, id: &str) -> Value {
    verify(missions, json!({"agent": id, "outcome": "failed", "note": "PayPal is missing."}))
}

/// The last words sent to an agent.
fn last_prompt(missions: &Missions, fake: &Fake, id: &str) -> String {
    let conversation = missions.store.agent(id).unwrap().unwrap().conversation_id;
    fake.w().started.iter().rev().find(|(_, s)| s.conversation_id == conversation).map(|(_, s)| s.prompt.clone()).unwrap()
}

#[test]
fn the_reviewer_gets_the_finished_version_and_all_its_problems_go_back() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, main, worktree) = changed(&dir);
    let reviewer = reviewed(&missions, &fake, &id, "rejected", &["The total is not recomputed.", "The card row moved."]);

    let commit = git(&worktree, &["rev-parse", "HEAD"]);
    assert_eq!(fake.w().worktree_starts.last().unwrap().1, commit, "its copy is the version itself, not the project before the work");
    let prompt = last_prompt(&missions, &fake, &reviewer);
    for part in ["Add PayPal to checkout.txt and keep the card.", commit.as_str(), "git diff", "- checkout.txt", "accepted or rejected"] {
        assert!(prompt.contains(part), "{part}: {prompt}");
    }
    assert!(!prompt.contains("Added it."), "the author's own words are not given as proof: {prompt}");
    assert!(merge_state(&missions, &id)["state"].is_null(), "no merge waits for the owner because of a review");
    let as_blind = verify(&missions, json!({"agent": id, "outcome": "passed", "note": "Same.", "covers": "Same.", "check": {"kind": "cross", "verifier": reviewer}}));
    assert_eq!(as_blind["code"], "not_its_verifier", "it saw the work, so it is no second solution: {as_blind}");

    let answer = review_pass(&missions, &id, &reviewer);
    assert_eq!((answer["ok"].as_bool(), answer["check"]["outcome"].as_str(), answer["check"]["reason"].as_str()), (Some(true), Some("failed"), Some("review_rejected")), "{answer}");
    let proof = evidence(&missions, &id);
    assert_eq!(proof["problems"], json!(["The total is not recomputed.", "The card row moved."]), "all of them");
    assert_eq!((proof["reviewedCommit"].as_str(), proof["verifier"].as_str(), proof["criterion"].is_string()), (Some(commit.as_str()), Some(reviewer.as_str()), true));
    assert_eq!(std::fs::read_to_string(main.join("checkout.txt")).unwrap(), "card\n", "nothing was delivered");

    assert_eq!(fail(&missions, &id)["ok"], true);
    let back = last_prompt(&missions, &fake, &id);
    let checked = proof["candidateCommit"].as_str().unwrap();
    let tree = |of: &str| git(&worktree, &["rev-parse", &format!("{of}^{{tree}}")]);
    assert_eq!(tree(checked), tree(&commit), "the checked version is the reviewed one, file for file");
    for part in ["PayPal is offered beside the card.", checked, "The total is not recomputed.", "The card row moved."] {
        assert!(back.contains(part), "{part}: {back}");
    }
}

#[test]
fn an_accepted_review_delivers_that_version_and_never_a_later_one() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, main, _) = changed(&dir);
    let reviewer = reviewed(&missions, &fake, &id, "Accepted", &[]);
    let answer = review_pass(&missions, &id, &reviewer);
    assert_eq!(answer["check"]["outcome"], "passed", "{answer}");
    assert_eq!(verification(&missions, &id), "passed");
    let kept: String = missions.store.read(|c| c.query_row("SELECT kind FROM missions_checks", [], |r| r.get(0))).unwrap();
    assert_eq!((kept.as_str(), checks(&missions, &id)[0].kind.as_deref()), ("cross", Some("review")), "kept in a word every 1.1 file takes, read back as what it is");
    assert_eq!(merge_state(&missions, &id)["state"], "delivered", "{answer}");
    assert_eq!(std::fs::read_to_string(main.join("checkout.txt")).unwrap(), "card\npaypal\n");

    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, main, worktree) = changed(&dir);
    let reviewer = reviewed(&missions, &fake, &id, "accepted", &[]);
    std::fs::write(worktree.join("checkout.txt"), "paypal\n").unwrap();
    let answer = review_pass(&missions, &id, &reviewer);
    assert_eq!((answer["ok"].as_bool(), answer["code"].as_str()), (Some(false), Some("review_outdated")), "{answer}");
    assert!(checks(&missions, &id).is_empty(), "nothing recorded");
    assert_eq!(std::fs::read_to_string(main.join("checkout.txt")).unwrap(), "card\n");
}

#[test]
fn an_unclear_verdict_is_none_and_an_acceptance_with_problems_fails() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, ..) = changed(&dir);
    let reviewer = reviewed(&missions, &fake, &id, "looks good", &[]);
    let answer = review_pass(&missions, &id, &reviewer);
    assert_eq!(answer["code"], "result_missing", "{answer}");
    assert!(checks(&missions, &id).is_empty());

    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, ..) = changed(&dir);
    let reviewer = reviewed(&missions, &fake, &id, "accepted", &["The card row moved."]);
    let answer = review_pass(&missions, &id, &reviewer);
    assert_eq!(answer["check"]["outcome"], "failed", "{answer}");
}

#[test]
fn an_answer_with_no_files_is_reviewed_as_the_answer() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    crate::engine_tests::n10_d2_tests::with_models(&fake);
    let id = folder_agent(&missions, &fake, dir.path(), "The three risks are A, B and C.");
    let answer = start_review(&missions, "c_review", &id);
    assert_eq!(answer["ok"], true, "{answer}");
    let prompt = last_prompt(&missions, &fake, answer["agent"]["id"].as_str().unwrap());
    assert!(prompt.contains("The three risks are A, B and C."), "{prompt}");
    assert!(!prompt.contains("git diff"), "{prompt}");
}

#[test]
fn failed_work_goes_back_twice_then_the_owner_decides_and_a_new_agent_does_not_begin_again() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, ..) = changed(&dir);
    for round in [2, 3] {
        let answer = fail(&missions, &id);
        assert_eq!((answer["ok"].as_bool(), answer["check"]["round"].as_u64()), (Some(true), Some(round)), "{answer}");
        assert!(answer["check"]["correctionsEnded"].is_null());
        ends(&missions, &fake, &id, "Tried again.");
    }
    let turns = missions.store.agent_turns(WS, &id).unwrap().len();
    let answer = fail(&missions, &id);
    assert_eq!((answer["check"]["round"].as_u64(), answer["note"].as_str()), (Some(3), Some(text::CORRECTIONS_ENDED)), "{answer}");
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agent_turns(WS, &id).unwrap().len(), turns, "no third correction");
    let status = |id: &str| {
        let (project, agent) = (missions.store.project(WS).unwrap().unwrap(), missions.store.agent(id).unwrap().unwrap());
        views::owner_status(&project, &agent)
    };
    assert_eq!(status(&id), ("needs_owner", Some("accept_or_send_back")));

    // Another agent takes the work over: the count goes on.
    missions.take_over(WS, &id, None, None, None).unwrap();
    for _ in 0..3 {
        missions.tick(WS).unwrap();
    }
    let new = missions.store.agents(WS).unwrap().into_iter().find(|a| a.agent_id != id).unwrap().agent_id;
    assert_eq!(missions.taken_from(WS, &new).unwrap().as_deref(), Some(id.as_str()));
    ends(&missions, &fake, &new, "Did it another way.");
    assert!(fail(&missions, &new)["check"]["correctionsEnded"].is_string());
    assert_eq!(status(&new), ("needs_owner", Some("accept_or_send_back")));

    // The owner's own words to it begin a new count.
    let agent = missions.store.agent(&new).unwrap().unwrap();
    missions.on_agent_turn_started(WS, &agent.conversation_id, "owner-run", TurnOrigin::Owner, None).unwrap();
    assert!(missions.take_correction(WS, &missions.store.agent(&new).unwrap().unwrap()).unwrap());
}

#[test]
fn the_owner_sees_that_no_separate_check_can_be_made_until_one_starts() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake, id, ..) = changed(&dir);
    let shown = || {
        let mut view = json!({"tasks": [{"assignmentId": id}]});
        missions.explain_starts_and_stops(WS, &mut view).unwrap();
        view["tasks"][0]["noVerifier"].clone()
    };
    assert_eq!(shown(), Value::Null);
    let refused = tools::call(&missions, WS, "c_same", "missions_start_verifier", &args(json!({"agent": id, "model": "claude:claude-sonnet-5-5", "review": true})));
    assert_eq!(refused["code"], "same_model", "{refused}");
    assert_eq!(shown(), true);
    assert_eq!(start_review(&missions, "c_review", &id)["ok"], true);
    assert_eq!(shown(), Value::Null);
}

#[test]
fn the_owner_repeats_the_approved_check_and_what_failed_goes_with_the_work() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, ..) = changed(&dir);
    let missions = Arc::new(missions);
    // Fails the first time it runs, passes from the second on.
    let seen = dir.path().join("seen.txt");
    let command = script(dir.path(), "flaky",
        &format!("if [ -f '{0}' ]; then exit 0; fi\ntouch '{0}'\nexit 3", seen.display()),
        &format!("if exist \"{0}\" exit /b 0\necho x> \"{0}\"\nexit /b 3", seen.display()));
    assert_eq!(missions.repeat_check(WS, &id).unwrap_err().code, "missions_check_not_repeatable", "nothing to repeat yet");
    let answer = verify(&missions, command_pass(&id, &command, json!([])));
    assert_eq!(answer["check"]["outcome"], "failed", "{answer}");
    let task = || {
        let project = missions.store.project(WS).unwrap().unwrap();
        views::overview(&project, &missions.store.agents(WS).unwrap(), false)["tasks"][0].clone()
    };
    assert_eq!(task()["check"]["canRepeat"], true);

    // Sent back by the owner: the agent reads the command and its exit code.
    let revision = missions.store.agent(&id).unwrap().unwrap().revision;
    assert_eq!(fail(&missions, &id)["ok"], true);
    assert_eq!(task()["check"]["evidence"]["exitCode"], 3, "the coordinator's words do not hide what the app saw");
    ends(&missions, &fake, &id, "Tried again.");
    for _ in 0..2 {
        fail(&missions, &id);
        if missions.store.agent(&id).unwrap().unwrap().state != AgentState::Idle {
            ends(&missions, &fake, &id, "Tried again.");
        }
    }
    let now = missions.store.agent(&id).unwrap().unwrap();
    assert!(now.revision > revision);
    missions.task_action(WS, &id, Some(now.revision), "reopen", None).unwrap();
    missions.tick(WS).unwrap();
    assert!(last_prompt(&missions, &fake, &id).contains("What failed: PayPal is missing."), "{}", last_prompt(&missions, &fake, &id));
    ends(&missions, &fake, &id, "Now it is there.");

    // A claim without a change cannot let the coordinator run the command.
    std::fs::remove_file(&seen).unwrap();
    let rejected = verify(&missions, command_pass(&id, &command, json!([])));
    assert_eq!(rejected["code"], "failed_on_this_version", "{rejected}");
    assert!(!seen.exists());
    assert_eq!(task()["check"]["correctionsEnded"], true);
    let unchanged = missions.store.agent(&id).unwrap().unwrap();
    let payment = Path::new(unchanged.worktree_path.as_deref().unwrap()).join("checkout.txt");
    assert_eq!(std::fs::read_to_string(&payment).unwrap(), "card\npaypal\n");

    // The owner sends it back again. Change the work before checking and repeating.
    missions.task_action(WS, &id, Some(unchanged.revision), "reopen", Some("Correct the payment option.")).unwrap();
    missions.tick(WS).unwrap();
    std::fs::write(&payment, "card\nPayPal\n").unwrap();
    ends(&missions, &fake, &id, "Corrected the payment option.");
    assert_eq!(std::fs::read_to_string(&payment).unwrap(), "card\nPayPal\n");
    assert_eq!(verify(&missions, command_pass(&id, &command, json!([])))["check"]["outcome"], "failed");
    assert!(seen.is_file());
    assert_eq!(task()["check"]["canRepeat"], true);
    missions.repeat_check(WS, &id).unwrap().expect("a run began").join().unwrap();
    assert_eq!(verification(&missions, &id), "passed", "{:?}", checks(&missions, &id).last());
    assert!(task()["check"]["canRepeat"].is_null(), "a passed check is not offered again");
}

#[test]
fn a_check_cut_by_closing_the_app_can_be_made_again_and_the_owners_decision_stays() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    missions.store.update_project(WS, |p| {
        p.settings.agent_checks.insert("a1".into(), json!({"outcome": "checking", "round": 1}));
        p.settings.agent_checks.insert("a2".into(), json!({"outcome": "checking", "round": 3, "correctionsEnded": "run_9"}));
        Ok(())
    }).unwrap();
    drop(missions);
    let restarted = Missions::new(crate::store_tests::open(&dir), Arc::new(fake));
    let settings = restarted.store.project(WS).unwrap().unwrap().settings;
    assert!(!settings.agent_checks.contains_key("a1"));
    assert_eq!((settings.agent_checks["a2"]["outcome"].as_str(), settings.agent_checks["a2"]["correctionsEnded"].as_str()), (Some("failed"), Some("run_9")));
}

#[test]
fn another_question_of_the_owner_gives_no_new_corrections_and_the_coordinator_cannot_go_around_them() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, ..) = changed(&dir);
    missions.store.set_request_of(WS, &id, Some("run_coord_1")).unwrap();
    for _ in 0..2 {
        assert!(fail(&missions, &id)["check"]["correctionsEnded"].is_null());
        ends(&missions, &fake, &id, "Tried again.");
    }
    missions.on_coordinator_turn(crate::CoordinatorTurn {
        workspace_id: WS.into(), tenant_id: "t".into(), owner_id: "o".into(), coordinator_conversation_id: "cwc_coord".into(),
        run_id: "run_coord_2".into(), model_id: None, words: "What time is it?".into(), by_missions: false,
    }).unwrap();
    assert!(fail(&missions, &id)["check"]["correctionsEnded"].is_string(), "a question about something else is no new count");

    let turns = || missions.store.agent_turns(WS, &id).unwrap().len();
    let before = turns();
    for (call, tool, body) in [
        ("m1", "missions_message_agent", json!({"agent": id, "message": "Try once more."})),
        ("m2", "missions_reopen_agent", json!({"agent": id, "note": "Try once more."})),
    ] {
        let answer = tools::call_in_run(&missions, WS, Some("run_coord_2"), call, tool, &args(body));
        assert_eq!(answer["code"], "corrections_ended", "{answer}");
    }
    missions.tick(WS).unwrap();
    assert_eq!(turns(), before, "nothing was sent");
    fake.w().owner = Some(crate::engine::OwnerMessage { text: "Send it back once more.".into(), at_ms: None, replies_since: 0 });
    let quoted = tools::call_in_run(&missions, WS, Some("run_coord_2"), "quote", "missions_message_agent",
        &args(json!({"agent": id, "message": "The owner wants one more try.", "attach_owner_message": true})));
    assert_eq!(quoted["code"], "corrections_ended", "{quoted}");
    missions.tick(WS).unwrap();
    assert_eq!(turns(), before, "a quote alone cannot send the work back");

    // The owner sends this task back from its current card. A later follow-up can still include context.
    let current = missions.store.agent(&id).unwrap().unwrap();
    missions.task_action(WS, &id, Some(current.revision), "reopen", Some("Check the payment option.")).unwrap();
    missions.tick(WS).unwrap();
    assert!(last_prompt(&missions, &fake, &id).contains("Check the payment option."));
    // The correction changes the copy. A turn alone still leaves the decision pending.
    let checkout = current.worktree_path.as_deref().unwrap();
    let payment = Path::new(checkout).join("checkout.txt");
    assert_eq!(std::fs::read_to_string(&payment).unwrap(), "card\npaypal\n");
    std::fs::write(&payment, "card\nPayPal\n").unwrap();
    ends(&missions, &fake, &id, "Checked the option.");
    assert_eq!(std::fs::read_to_string(&payment).unwrap(), "card\nPayPal\n");
    assert_eq!(turns(), before + 1);
    let sent = tools::call_in_run(&missions, WS, Some("run_coord_2"), "m3", "missions_message_agent",
        &args(json!({"agent": id, "message": "The owner wants one more try.", "attach_owner_message": true})));
    assert_eq!(sent["ok"], true, "{sent}");
}

#[test]
fn the_reviewer_reads_the_requirements_whole_and_has_the_version_itself_or_does_not_start() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, ..) = changed(&dir);
    missions.store.update_agent(&id, None, |a| {
        a.instructions = "The total must be 795.".into();
        a.last_answer = Some(answer_with_report(json!({"status": "done", "summary": "Added.", "result": "795", "remaining": []})));
        Ok(())
    }).unwrap();
    // The app cannot tell which repository the version is in: no reviewer is sent to look elsewhere.
    fake.w().git = false;
    let refused = start_review(&missions, "c_none", &id);
    assert_eq!(refused["code"], "review_no_copy", "{refused}");
    fake.w().git = true;
    let answer = start_review(&missions, "c_review", &id);
    assert_eq!(answer["ok"], true, "{answer}");
    let prompt = last_prompt(&missions, &fake, answer["agent"]["id"].as_str().unwrap());
    assert!(prompt.contains("The total must be 795."), "{prompt}");
}

#[test]
fn quoted_request_keeps_the_failed_work_out_of_the_project() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, main, _) = changed(&dir);
    let initial = missions.project_of(WS).unwrap().settings.goal.clone();
    let at = fake.w().now;
    fake.w().owner = Some(crate::engine::OwnerMessage { text: initial, at_ms: Some(at), replies_since: 1 });
    for _ in 0..2 {
        assert_eq!(fail(&missions, &id)["ok"], true);
        ends(&missions, &fake, &id, "Tried again.");
    }
    assert!(fail(&missions, &id)["check"]["correctionsEnded"].is_string());
    let status = || views::owner_status(&missions.project_of(WS).unwrap(), &missions.store.agent(&id).unwrap().unwrap());
    assert_eq!(status(), ("needs_owner", Some("accept_or_send_back")));
    assert_eq!(verify(&missions, read_pass(&id))["code"], "failed_on_this_version");
    let turns = || missions.store.agent_turns(WS, &id).unwrap().len();
    let before = turns();
    let sent = tools::call(&missions, WS, "follow", "missions_message_agent",
        &args(json!({"agent": id, "message": "Check the payment option again.", "attach_owner_message": true})));
    missions.tick(WS).unwrap();
    if missions.store.agent(&id).unwrap().unwrap().state != AgentState::Idle {
        ends(&missions, &fake, &id, "Nothing changed.");
    }
    let read = verify(&missions, read_pass(&id));
    missions.tick(WS).unwrap();
    assert_eq!(std::fs::read_to_string(main.join("checkout.txt")).unwrap(), "card\n", "{sent} {read}");
    assert_eq!(turns(), before, "{sent}");
    assert_eq!(status(), ("needs_owner", Some("accept_or_send_back")));
    assert_eq!(sent["code"], "corrections_ended", "{sent}");
    assert_eq!(read["code"], "failed_on_this_version", "{read}");
    assert_ne!(verification(&missions, &id), "passed");
}

#[test]
fn quoted_question_counts_as_a_coordinator_follow_up_after_a_failed_check() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, ..) = changed(&dir);
    for _ in 0..2 {
        assert_eq!(fail(&missions, &id)["ok"], true);
        ends(&missions, &fake, &id, "Tried again.");
    }
    let command = script(dir.path(), "reject", "exit 3", "exit /b 3");
    let seen = verify(&missions, command_pass(&id, &command, json!([])));
    assert_eq!(seen["check"]["outcome"], "failed", "{seen}");
    assert!(seen["check"]["correctionsEnded"].is_null(), "{seen}");
    fake.w().now += 1;
    let now = fake.w().now;
    let question = "What time is it?";
    missions.on_coordinator_turn(crate::CoordinatorTurn {
        workspace_id: WS.into(), tenant_id: "t".into(), owner_id: "o".into(), coordinator_conversation_id: "cwc_coord".into(),
        run_id: "run_coord_2".into(), model_id: None, words: question.into(), by_missions: false,
    }).unwrap();
    fake.w().owner = Some(crate::engine::OwnerMessage { text: question.into(), at_ms: Some(now), replies_since: 0 });
    let before = missions.store.agent_turns(WS, &id).unwrap().len();
    let sent = tools::call_in_run(&missions, WS, Some("run_coord_2"), "retry", "missions_message_agent",
        &args(json!({"agent": id, "message": "Fix the payment option.", "mode": "queue", "attach_owner_message": true})));
    missions.tick(WS).unwrap();
    let agent = missions.store.agent(&id).unwrap().unwrap();
    assert_eq!(views::owner_status(&missions.project_of(WS).unwrap(), &agent),
        ("needs_owner", Some("accept_or_send_back")), "{sent}");
    assert_eq!(missions.store.agent_turns(WS, &id).unwrap().len(), before);
    assert_eq!(sent["code"], "corrections_ended", "{sent}");
}

#[test]
fn the_same_check_asked_twice_at_once_runs_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake, id, ..) = changed(&dir);
    let missions = Arc::new(missions);
    let command = script(dir.path(), "fails", "sleep 1\nexit 3", "ping -n 2 127.0.0.1 >nul\nexit /b 3");
    assert_eq!(verify(&missions, command_pass(&id, &command, json!([])))["check"]["outcome"], "failed");
    let first = missions.repeat_check(WS, &id).unwrap().expect("a run began");
    assert!(missions.repeat_check(WS, &id).unwrap().is_none(), "the second press");
    first.join().unwrap();
    missions.repeat_check(WS, &id).unwrap().expect("it can be asked for again").join().unwrap();
}
