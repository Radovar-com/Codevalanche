//! Defects the probes found in the running app, zone 1 (check, merge, end).
//! Each test asks for the behaviour the owner was promised; it fails today.
//! Real git repositories and real check commands, the engine's own poll.

use super::*;

/// An agent on Sonnet in its own copy of the project, its turn just started.
/// `n` agents are started in one call, as the Coordinator does.
fn started_together(dir: &tempfile::TempDir, n: usize) -> (Arc<Missions>, Fake, PathBuf, Vec<(String, PathBuf)>) {
    let (missions, fake) = setup(dir);
    crate::engine_tests::n10_d2_tests::with_models(&fake);
    let (main, _) = repo(dir.path());
    {
        let mut world = fake.w();
        world.real_repo = Some(main.clone());
        world.repo_root = Some(main.clone());
        world.folder = Some(main.display().to_string());
    }
    let agents: Vec<Value> = (0..n)
        .map(|i| json!({"title": format!("Part {i}"), "instructions": format!("Write part {i}."), "model": "claude:claude-sonnet-5-5"}))
        .collect();
    let answer = tools::call(&missions, WS, "c_start", "missions_start_agents", &args(json!({"agents": agents})));
    assert_eq!(answer["ok"], true, "{answer}");
    fake.set("run_coord_1", Phase::Finished, "", 1);
    let team = answer["agents"].as_array().unwrap().iter().map(|a| {
        let id = a["id"].as_str().unwrap().to_owned();
        let copy = missions.store.agent(&id).unwrap().unwrap().worktree_path.unwrap();
        (id, PathBuf::from(copy))
    }).collect();
    (Arc::new(missions), fake, main, team)
}

/// The agent's turn ends with `answer`; the poll reads it.
fn ends(missions: &Missions, fake: &Fake, id: &str, answer: &str) {
    let run = missions.store.agent(id).unwrap().unwrap().run_id.unwrap();
    let at = fake.w().now + 1;
    fake.w().now = at;
    fake.set(&run, Phase::Finished, answer, at as u64);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agent(id).unwrap().unwrap().state, AgentState::Idle);
}

/// The first message of the newest run in the agent's conversation.
fn prompt_of(missions: &Missions, fake: &Fake, id: &str) -> String {
    let conversation = missions.store.agent(id).unwrap().unwrap().conversation_id;
    fake.w().started.iter().rev().find(|(_, s)| s.conversation_id == conversation).map(|(_, s)| s.prompt.clone()).unwrap()
}

fn wait_for(path: &Path) {
    let end = Instant::now() + Duration::from_secs(20);
    while !path.exists() {
        assert!(Instant::now() < end, "{} never came", path.display());
        std::thread::park_timeout(Duration::from_millis(10));
    }
}

/// A check that passes. Its run number `held` says so in `running` and waits
/// for `go`, so the test can do something while the check runs.
fn check_held_on_run(dir: &Path, held: usize) -> (String, PathBuf, PathBuf) {
    let (runs, running, go) = (dir.join("check-runs"), dir.join("check-running"), dir.join("check-go"));
    let (r, s, g) = (runs.display(), running.display(), go.display());
    let command = script(dir, "held-check",
        &format!("echo run >> '{r}'\nif [ $(wc -l < '{r}') -eq {held} ]; then\n  : > '{s}'\n  while [ ! -f '{g}' ]; do sleep 0.05; done\nfi\nexit 0"),
        &format!("echo run>> \"{r}\"\nset n=0\nfor /f \"usebackq delims=\" %%l in (\"{r}\") do set /a n+=1\nif not %n%==={held} exit /b 0\necho x> \"{s}\"\n:wait\nif exist \"{g}\" exit /b 0\nping -n 1 127.0.0.1 >nul\ngoto wait").replace("===", "=="));
    (command, running, go)
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

/// A held file that is no secret, so the check may read it.
const BUILD: &str = "dist/out.js";

/// The owner answers a held list; the app checks the new candidate again and,
/// in the running app, its poll passes meanwhile.
fn answered_held_list(held: &str, action: &'static str, poll_during_the_check: bool) -> (Value, String, bool) {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, main, team) = started_together(&dir, 1);
    let (id, copy) = team[0].clone();
    std::fs::write(copy.join("stripe.txt"), "x\n").unwrap();
    write(&copy.join(held), "KEY=1\n");
    ends(&missions, &fake, &id, "done");
    let (command, running, go) = check_held_on_run(dir.path(), 2);
    let answer = verify(&missions, command_pass(&id, &command, json!([])));
    assert_eq!(answer["check"]["outcome"], "passed", "{answer}");
    assert_eq!(merge_state(&missions, &id)["state"], "held", "{}", merge_state(&missions, &id));
    let owner = {
        let (missions, id) = (missions.clone(), id.clone());
        let shown = merge_state(&missions, &id)["heldHash"].as_str().map(str::to_owned);
        std::thread::spawn(move || missions.task_action(WS, &id, None, action, shown.as_deref()).map(|_| ()))
    };
    wait_for(&running);
    if poll_during_the_check {
        missions.tick(WS).unwrap();
    }
    std::fs::write(&go, "").unwrap();
    owner.join().unwrap().unwrap();
    // Whatever is left to do is left to the poll.
    for _ in 0..3 {
        fake.advance_for_tests(crate::merge::RETRY_MS);
        missions.tick(WS).unwrap();
    }
    let last = checks(&missions, &id).pop().unwrap();
    let check = format!("{} ({:?}, stale: {:?})", last.outcome, missions.project_of(WS).unwrap().settings.agent_checks[&id]["reason"], last.stale_reason);
    (merge_state(&missions, &id), check, main.join("stripe.txt").exists())
}

#[test]
fn probe_n01_the_owners_answer_on_held_files_merges_although_the_poll_passes_meanwhile() {
    let lost: Vec<String> = ["merge_with", "merge_without"].into_iter().filter_map(|action| {
        let (merge, check, delivered) = answered_held_list(BUILD, action, true);
        (merge["state"] != "delivered" || !delivered).then(|| format!("{action}: check {check}, merge {} / {}", merge["state"], merge["reason"]))
    }).collect();
    assert!(lost.is_empty(), "the owner answered, the check passed, nothing is merged: {lost:?}");
}

#[test]
fn probe_n01_control_the_same_answer_merges_when_no_poll_passes() {
    for (held, action) in [(BUILD, "merge_with"), (BUILD, "merge_without"), (".env", "merge_without")] {
        let (merge, check, delivered) = answered_held_list(held, action, false);
        assert_eq!((merge["state"].as_str(), delivered), (Some("delivered"), true), "{held} {action}: the check says {check}: {merge}");
    }
}

/// A second cause, without any poll: the check never reads a protected name,
/// so a `.env` the owner accepted makes every check of the new version unable.
#[test]
fn probe_n01_an_env_file_the_owner_accepted_does_not_block_the_merge() {
    let (merge, check, delivered) = answered_held_list(".env", "merge_with", false);
    assert_eq!((merge["state"].as_str(), delivered), (Some("delivered"), true), "the check says {check}: {merge}");
}

/// The card itself says that a held file is not the one its check left, so a
/// page opened again after the change says it too; the same content again does not.
#[test]
fn a_held_file_changed_after_its_check_is_said_by_the_engine() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, _main, team) = started_together(&dir, 1);
    let (id, copy) = team[0].clone();
    std::fs::write(copy.join("stripe.txt"), "x\n").unwrap();
    write(&copy.join(BUILD), "KEY=seen\n");
    ends(&missions, &fake, &id, "done");
    verify(&missions, command_pass(&id, "git --version", json!([])));
    let card = |now: Option<&str>| {
        if let Some(now) = now {
            std::fs::write(copy.join(BUILD), now).unwrap();
        }
        fake.advance_for_tests(crate::merge::RETRY_MS);
        missions.tick(WS).unwrap();
        let project = missions.project_of(WS).unwrap();
        views::overview(&project, &missions.store.agents(WS).unwrap(), false)["tasks"][0]["merge"].clone()
    };
    assert_eq!((card(None)["state"].clone(), card(None)["heldChanged"].clone()), (json!("held"), Value::Null));
    let changed = card(Some("KEY=other\n"));
    assert_eq!((changed["state"].clone(), changed["heldChanged"].clone()), (json!("held"), json!(true)), "{changed}");
    assert_eq!(card(None)["heldChanged"], json!(true), "it stays said");
    assert!(changed.get("heldAtCheck").is_none(), "the app's own");
    assert_eq!(card(Some("KEY=seen\n"))["heldChanged"], Value::Null);
}

/// The held list is shown, the held file becomes `now`, the poll reads it again, and
/// the owner presses "Merge with them" on what is still on the screen. The
/// click carries what the screen showed: the task's revision and the list's
/// fingerprint, in the place where "Apply" on a team result carries its own.
fn accepted_after(now: &str) -> (Option<String>, Value) {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, main, team) = started_together(&dir, 1);
    let (id, copy) = team[0].clone();
    std::fs::write(copy.join("stripe.txt"), "x\n").unwrap();
    write(&copy.join(BUILD), "KEY=seen\n");
    ends(&missions, &fake, &id, "done");
    let answer = verify(&missions, command_pass(&id, "git --version", json!([])));
    assert_eq!(answer["check"]["outcome"], "passed", "{answer}");
    let project = missions.project_of(WS).unwrap();
    let screen = views::overview(&project, &missions.store.agents(WS).unwrap(), false)["tasks"][0].clone();
    let shown = screen["merge"]["heldHash"].as_str().unwrap().to_owned();
    let revision = missions.store.agent(&id).unwrap().unwrap().revision;

    std::fs::write(copy.join(BUILD), now).unwrap();
    fake.advance_for_tests(crate::merge::RETRY_MS);
    missions.tick(WS).unwrap();
    assert_eq!(merge_state(&missions, &id)["heldHash"] == shown.as_str(), now == "KEY=seen\n", "the poll read the file again");

    let _ = missions.task_action(WS, &id, Some(revision), "merge_with", Some(&shown));
    (std::fs::read_to_string(main.join(BUILD)).ok(), merge_state(&missions, &id))
}

#[test]
fn probe_n02_merge_with_them_counts_only_for_the_content_the_owner_saw() {
    let (delivered, merge) = accepted_after("KEY=never shown\n");
    assert_eq!(delivered, None, "the project got content the owner was never asked about: {merge}");
    let said: Vec<&Value> = merge["choices"].as_object().into_iter().flat_map(|c| c.values()).collect();
    assert!(!said.contains(&&json!("with")), "the yes was written for the new content: {merge}");
}

#[test]
fn probe_n02_control_the_content_the_owner_saw_is_merged() {
    let (delivered, merge) = accepted_after("KEY=seen\n");
    assert_eq!(delivered.as_deref(), Some("KEY=seen\n"), "{merge}");
}

#[test]
fn probe_n04_a_conflict_the_agent_resolved_is_not_asked_again() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, main, team) = started_together(&dir, 2);
    for (i, (id, copy)) in team.iter().enumerate() {
        std::fs::write(copy.join("checkout.txt"), format!("part {i}\n")).unwrap();
        ends(&missions, &fake, id, "done");
    }
    for (id, _) in &team {
        let answer = verify(&missions, command_pass(id, "git --version", json!([])));
        assert_eq!(answer["check"]["outcome"], "passed", "{answer}");
    }
    let (id, copy) = &team[1];
    let conflict = merge_state(&missions, id);
    assert_eq!((conflict["reason"].as_str(), &conflict["files"]), (Some("conflict"), &json!(["checkout.txt"])), "{conflict}");

    // The owner lets the Coordinator; the agent does exactly what it is told.
    missions.task_action(WS, id, None, "merge_coordinator", None).unwrap();
    missions.tick(WS).unwrap();
    let other = conflict["target"].as_str().unwrap();
    assert!(prompt_of(&missions, &fake, id).contains(other), "it is told what to merge");
    let merged = Command::new("git").current_dir(copy).args(["merge", "--no-edit", "-q", other]).output().unwrap();
    assert!(!merged.status.success(), "the same conflict, now in its own copy");
    std::fs::write(copy.join("checkout.txt"), "part 0\npart 1\n").unwrap();
    git(copy, &["add", "checkout.txt"]);
    git(copy, &["commit", "-q", "-m", "Keep both parts"]);
    ends(&missions, &fake, id, "Both parts are kept.");

    let answer = verify(&missions, command_pass(id, "git --version", json!([])));
    assert_eq!(answer["ok"], true, "{answer}");
    let now = merge_state(&missions, id);
    assert_ne!(now["reason"], "conflict", "the resolved conflict came back, against {} again: {now}", now["target"]);
    let (ready, result) = team.iter().map(|(id, _)| (id, merge_state(&missions, id))).find(|(_, m)| m["state"] == "ready")
        .expect("the combined result waits for the owner");
    missions.task_action(WS, ready, None, "merge_deliver", result["teamRevision"].as_str()).unwrap();
    assert_eq!(std::fs::read_to_string(main.join("checkout.txt")).unwrap(), "part 0\npart 1\n");
}

/// Asks another model to review the first of `n` agents started in one call.
fn review_of_one_of(n: usize) -> (Value, Option<String>) {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, _, team) = started_together(&dir, n);
    for (i, (id, copy)) in team.iter().enumerate() {
        std::fs::write(copy.join(format!("part{i}.txt")), format!("part {i}\n")).unwrap();
        ends(&missions, &fake, id, "done");
    }
    let answer = tools::call(&missions, WS, "c_review", "missions_start_verifier",
        &args(json!({"agent": team[0].0, "model": "gpt-6-luna", "review": true})));
    let prompt = answer["agent"]["id"].as_str().map(|id| prompt_of(&missions, &fake, id));
    (answer, prompt)
}

#[test]
fn probe_n05_an_agent_started_together_with_another_can_be_reviewed() {
    let (answer, prompt) = review_of_one_of(2);
    assert_eq!(answer["ok"], true, "it did change a file, and no file waits for the owner: {answer}");
    let prompt = prompt.unwrap();
    assert!(prompt.contains("- part0.txt") && !prompt.contains("- part1.txt"), "its own part, not the other's: {prompt}");
}

#[test]
fn probe_n05_control_an_agent_started_alone_can_be_reviewed() {
    let (answer, prompt) = review_of_one_of(1);
    assert_eq!(answer["ok"], true, "{answer}");
    assert!(prompt.unwrap().contains("- part0.txt"));
}

#[test]
fn probe_n06_a_blind_verifier_is_not_given_the_authors_answer() {
    const RESULT: &str = "THE-AUTHOR-COUNTED-795";
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    crate::engine_tests::n10_d2_tests::with_models(&fake);
    let start = |call: &str, title: &str| {
        let answer = tools::call(&missions, WS, call, "missions_start_agents", &args(json!({"agents": [
            {"title": title, "instructions": "Count the files in data/.", "model": "claude:claude-sonnet-5-5"}]})));
        assert_eq!(answer["ok"], true, "{answer}");
        answer["agents"][0]["id"].as_str().unwrap().to_owned()
    };
    let author = start("c_author", "Count the files");
    fake.set("run_coord_1", Phase::Finished, "", 1);
    ends(&missions, &fake, &author, &answer_with_report(json!({"status": "done", "summary": RESULT, "result": "795"})));
    // The host reads back what the engine wrote in the project's log.
    let log: Vec<String> = fake.w().memory.iter().filter(|(file, _)| file == "agents-log.md").map(|(_, line)| line.clone()).collect();
    assert!(log.iter().any(|line| line.contains(RESULT)), "the engine logs the author's words: {log:?}");
    fake.w().memory_files.insert("agents-log.md".into(), log.join("\n"));

    let verifier = tools::call(&missions, WS, "c_verifier", "missions_start_verifier", &args(json!({"agent": author, "model": "gpt-6-luna"})));
    assert_eq!(verifier["ok"], true, "{verifier}");
    let blind = prompt_of(&missions, &fake, verifier["agent"]["id"].as_str().unwrap());
    // Control: any other agent still reads the project's recent work.
    let other = start("c_other", "Write the page");
    assert!(prompt_of(&missions, &fake, &other).contains(RESULT), "an ordinary agent keeps the log");
    assert!(!blind.contains(RESULT), "the verifier must solve the task alone, and its first message holds the author's result: {blind}");
}

/// Work whose check failed three times: both corrections are used and the
/// owner is asked. The command passes only once `fixed` exists.
fn corrections_used_up(dir: &tempfile::TempDir) -> (Arc<Missions>, String, PathBuf, PathBuf) {
    let (missions, fake, main, team) = started_together(dir, 1);
    let (id, copy) = team[0].clone();
    std::fs::write(copy.join("checkout.txt"), "still wrong\n").unwrap();
    ends(&missions, &fake, &id, "done");
    let fixed = dir.path().join("fixed");
    let command = script(dir.path(), "real-check", &format!("test -f '{}'", fixed.display()), &format!("if not exist \"{}\" exit /b 1", fixed.display()));
    for round in 1..=3 {
        let seen = verify(&missions, command_pass(&id, &command, json!([])));
        assert_eq!(seen["check"]["outcome"], "failed", "round {round}: {seen}");
        let back = verify(&missions, json!({"agent": id, "outcome": "failed", "note": "The page is still wrong."}));
        assert_eq!(back["check"]["correctionsEnded"].is_string(), round == 3, "round {round}: {back}");
        if round < 3 {
            missions.tick(WS).unwrap();
            ends(&missions, &fake, &id, "Tried again.");
        }
    }
    missions.tick(WS).unwrap();
    assert_eq!(owner_is_asked(&missions, &id), Some("accept_or_send_back"));
    (missions, id, main, fixed)
}

fn owner_is_asked(missions: &Missions, id: &str) -> Option<&'static str> {
    views::owner_status(&missions.project_of(WS).unwrap(), &missions.store.agent(id).unwrap().unwrap()).1
}

#[test]
fn probe_n07_after_the_last_correction_an_easier_check_does_not_take_the_owners_decision() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, id, main, _) = corrections_used_up(&dir);
    let easier = verify(&missions, command_pass(&id, "git --version", json!([])));
    assert_eq!(std::fs::read_to_string(main.join("checkout.txt")).unwrap(), "card\n", "the failed work was merged after another command: {easier}");
    assert_ne!(verification(&missions, &id), "passed", "{easier}");
    assert_eq!(owner_is_asked(&missions, &id), Some("accept_or_send_back"), "the decision was the owner's: {easier}");
}

#[test]
fn probe_n07_control_the_owner_repeats_the_check_that_failed_and_it_counts() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, id, main, fixed) = corrections_used_up(&dir);
    std::fs::write(fixed, "").unwrap();
    missions.repeat_check(WS, &id).unwrap().expect("a run began").join().unwrap();
    assert_eq!(verification(&missions, &id), "passed");
    assert_eq!(std::fs::read_to_string(main.join("checkout.txt")).unwrap(), "still wrong\n", "that very check passed now");
}

/// One agent, one passed command check, merged; the poll may pass while the
/// check runs. The merge state, and how the result names the work.
fn result_after_merge(poll_during_the_check: bool) -> (Value, Value) {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, main, team) = started_together(&dir, 1);
    let (id, copy) = team[0].clone();
    std::fs::write(copy.join("stripe.txt"), "x\n").unwrap();
    ends(&missions, &fake, &id, "done");
    let (command, running, go) = check_held_on_run(dir.path(), 1);
    let checker = {
        let (missions, id) = (missions.clone(), id.clone());
        std::thread::spawn(move || verify(&missions, command_pass(&id, &command, json!([]))))
    };
    wait_for(&running);
    if poll_during_the_check {
        // A commit made in the same second as the first is the same commit.
        let second = || std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
        let first = second();
        while second() == first {
            std::thread::park_timeout(Duration::from_millis(20));
        }
        missions.tick(WS).unwrap();
    }
    std::fs::write(&go, "").unwrap();
    let answer = checker.join().unwrap();
    assert_eq!(answer["check"]["outcome"], "passed", "{answer}");
    let merge = merge_state(&missions, &id);
    assert_eq!(merge["state"], "delivered", "{merge}");
    assert_eq!(verification(&missions, &id), "passed");
    let checked = evidence(&missions, &id);
    assert_eq!(checked["candidateTree"].as_str(), Some(git(&main, &["rev-parse", "HEAD^{tree}"]).as_str()), "the project holds exactly what was checked");
    (merge, missions.mission_result_json(WS).unwrap())
}

#[test]
fn probe_n08_checked_and_merged_work_is_reported_as_verified() {
    let (merge, result) = result_after_merge(true);
    assert_eq!((result["counts"]["verified"].as_u64(), result["counts"]["reported"].as_u64()), (Some(1), Some(0)),
        "merged as {}, with the very files the check ran on: {}", merge["commit"], result["counts"]);
}

#[test]
fn probe_n08_control_the_same_work_is_verified_when_no_poll_passes() {
    let (_, result) = result_after_merge(false);
    assert_eq!(result["counts"]["verified"], 1, "{}", result["counts"]);
}

/// P17: the card holds one file; another file of the agent's work changes
/// after the owner saw it, with no turn of the agent (a process left running,
/// or a hand from outside). `poll`: the app read the files again before the click.
fn agreed_after(change: impl Fn(&Path), poll: bool, action: &str) -> (Value, PathBuf, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, main, team) = started_together(&dir, 1);
    let (id, copy) = team[0].clone();
    std::fs::write(copy.join("stripe.txt"), "seen\n").unwrap();
    write(&copy.join(BUILD), "KEY=seen\n");
    ends(&missions, &fake, &id, "done");
    let answer = verify(&missions, command_pass(&id, "git --version", json!([])));
    assert_eq!(answer["check"]["outcome"], "passed", "{answer}");
    let shown = merge_state(&missions, &id)["heldHash"].as_str().unwrap().to_owned();
    change(&copy);
    if poll {
        fake.advance_for_tests(crate::merge::RETRY_MS);
        missions.tick(WS).unwrap();
    }
    let answered = missions.task_action(WS, &id, None, action, Some(&shown));
    let merge = merge_state(&missions, &id);
    if merge["state"] == "held" {
        assert_eq!(answered.unwrap_err().code, "projects_merge_changed", "never told as done");
        // The new card, seen again, is still a way out.
        let again = merge["heldHash"].as_str().unwrap().to_owned();
        assert_ne!(again, shown);
        assert!(!main.join("stripe.txt").exists(), "nothing went in before the second look");
        missions.task_action(WS, &id, None, action, Some(&again)).unwrap();
        assert_eq!(merge_state(&missions, &id)["state"], "delivered", "{}", merge_state(&missions, &id));
    }
    (merge, main, dir)
}

#[test]
fn probe_p17_a_yes_on_a_held_card_never_covers_a_file_changed_after_it() {
    for action in ["merge_with", "merge_without"] {
        for poll in [false, true] {
            let (merge, main, _dir) = agreed_after(|copy| std::fs::write(copy.join("stripe.txt"), "never shown\n").unwrap(), poll, action);
            assert_eq!(merge["state"], "held", "{action} {poll}: {merge}");
            assert_eq!(std::fs::read_to_string(main.join("stripe.txt")).unwrap(), "never shown\n");
            let (merge, main, _dir) = agreed_after(|copy| write(&copy.join("late/new.txt"), "never shown\n"), poll, action);
            assert_eq!(merge["state"], "held", "{action} {poll}: {merge}");
            assert!(main.join("late/new.txt").exists(), "in only after the second yes");
            let (merge, main, _dir) = agreed_after(|copy| std::fs::remove_file(copy.join("stripe.txt")).and_then(|()| std::fs::write(copy.join("other.txt"), "x\n")).unwrap(), poll, action);
            assert_eq!(merge["state"], "held", "{action} {poll}: {merge}");
            assert!(!main.join("stripe.txt").exists());
        }
    }
}

#[test]
fn probe_p17_control_the_same_work_is_merged_at_the_first_yes() {
    for poll in [false, true] {
        for (action, held_in) in [("merge_with", true), ("merge_without", false)] {
            // Written again with the same content changes nothing.
            let (merge, main, _dir) = agreed_after(|copy| std::fs::write(copy.join("stripe.txt"), "seen\n").unwrap(), poll, action);
            assert_eq!(merge["state"], "delivered", "{action} {poll}: {merge}");
            assert_eq!(std::fs::read_to_string(main.join("stripe.txt")).unwrap(), "seen\n");
            assert_eq!(main.join(BUILD).exists(), held_in);
        }
    }
}
