use super::*;

struct Team {
    _dir: tempfile::TempDir,
    main: PathBuf,
    before: String,
    m: Missions,
    fake: Fake,
    ids: Vec<String>,
    copies: Vec<PathBuf>,
}

impl Team {
    fn new(n: usize) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let (main, _) = repo(dir.path());
        let before = head(&main);
        let (m, fake) = setup(&dir);
        fake.w().real_repo = Some(main.clone());
        fake.w().repo_root = Some(main.clone());
        fake.w().folder = Some(main.display().to_string());
        fake.set("run_coord_1", Phase::Running, "", 1);
        let started = start(&m, "shop", n);
        assert_eq!(started["ok"], true, "{started}");
        let ids: Vec<_> = started["agents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a["id"].as_str().unwrap().to_owned())
            .collect();
        let copies: Vec<_> = ids
            .iter()
            .map(|id| {
                let agent = m.store.agent(id).unwrap().unwrap();
                assert_eq!(agent.state, AgentState::Working);
                PathBuf::from(agent.worktree_path.unwrap())
            })
            .collect();
        assert_eq!(
            copies
                .iter()
                .collect::<std::collections::BTreeSet<_>>()
                .len(),
            n
        );
        Self {
            _dir: dir,
            main,
            before,
            m,
            fake,
            ids,
            copies,
        }
    }

    fn finish(&self, conflict: bool) {
        std::thread::scope(|s| {
            for (i, path) in self.copies.iter().enumerate() {
                s.spawn(move || {
                    let file = if conflict {
                        "checkout.txt".to_owned()
                    } else {
                        format!("part{i}.txt")
                    };
                    std::fs::write(path.join(file), format!("part {i}\n")).unwrap();
                });
            }
        });
        for i in 1..=self.ids.len() {
            self.fake
                .set(&format!("run_{i}"), Phase::Finished, "done", 2);
        }
        self.m.tick(WS).unwrap();
    }

    fn check(&self, command: &str) -> Value {
        let mut answer = Value::Null;
        for id in &self.ids {
            answer = verify(&self.m, command_pass(id, command, json!([])));
            assert_eq!(answer["ok"], true, "{answer}");
        }
        answer
    }

    fn decision(&self) -> (String, Value) {
        let p = self.m.project_of(WS).unwrap();
        let tasks = views::overview_with_starts(
            &p,
            &self.m.store.agents(WS).unwrap(),
            false,
            &Default::default(),
        );
        let ready: Vec<_> = tasks["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|t| t["merge"]["state"] == "ready")
            .collect();
        assert_eq!(ready.len(), 1, "{:?}", p.settings.agent_merges);
        let id = self
            .ids
            .iter()
            .find(|id| merge_state(&self.m, id)["state"] == "ready")
            .unwrap();
        (id.clone(), ready[0]["merge"].clone())
    }
}

#[test]
fn team_verified_once_before_owner_applies_three_parallel_changes() {
    let t = Team::new(3);
    t.finish(false);
    std::fs::write(t.main.join("checkout.txt"), "owner draft").unwrap();
    let answer = t.check("echo ok");
    assert_eq!(head(&t.main), t.before, "{answer}");
    let (id, result) = t.decision();
    assert_eq!(result["files"].as_array().unwrap().len(), 3);
    assert_eq!(result["teamSize"], 3);
    let revision = result["teamRevision"].as_str().unwrap();
    let state = merge_state(&t.m, &id);
    let check = &state["teamCheck"];
    let checkout = Path::new(state["teamCandidate"]["worktree"].as_str().unwrap());
    assert_ne!(state["candidate"]["worktree"], state["teamCandidate"]["worktree"]);
    assert_eq!(check["candidateCommit"], revision);
    let files = check["files"].as_array().unwrap();
    assert_eq!(files.len(), 3);
    for (i, file) in files.iter().enumerate() {
        let path = format!("part{i}.txt");
        assert_eq!(file["path"], path);
        let hash = crate::verify::sha256_file(&checkout.join(&path)).unwrap();
        assert_eq!(file["sha256"], hash);
    }
    assert!(t
        .m
        .task_action(WS, &id, None, "merge_deliver", Some("stale"))
        .is_err());
    t.m.task_action(WS, &id, None, "merge_deliver", Some(revision))
        .unwrap();
    assert_eq!(head(&t.main), revision);
    let applied = merge_state(&t.m, &id);
    let integration = applied["candidate"]["worktree"].as_str().unwrap();
    assert_eq!(t.fake.w().removed_worktrees, [integration.to_owned()]);
    assert!(!t.copies.iter().any(|w| w == Path::new(integration)));
    assert!(t.copies.iter().all(|w| w.is_dir()));
    for i in 0..3 {
        assert!(t.main.join(format!("part{i}.txt")).exists());
    }
    assert_eq!(
        std::fs::read_to_string(t.main.join("checkout.txt")).unwrap(),
        "owner draft"
    );
}

#[test]
fn team_decline_is_durable_and_blocks_individual_delivery() {
    let t = Team::new(2);
    t.finish(false);
    t.check("echo ok");
    let (id, result) = t.decision();
    let rev = result["teamRevision"].as_str();
    t.m.task_action(WS, &id, None, "merge_decline", rev)
        .unwrap();
    for agent in &t.ids {
        assert!(t
            .m
            .task_action(WS, agent, None, "merge_deliver", rev)
            .is_err());
        t.m.merge_after_check(WS, agent).unwrap();
        assert_eq!(merge_state(&t.m, agent)["state"], "declined");
    }
    t.m.tick(WS).unwrap();
    assert_eq!(head(&t.main), t.before);
    assert!(t.copies.iter().all(|w| w.is_dir()));
}

#[test]
fn team_test_that_only_fails_in_combination_blocks_apply() {
    let t = Team::new(2);
    t.finish(false);
    let command = script(
        t._dir.path(),
        "union",
        "if test -f part0.txt && test -f part1.txt; then exit 7; fi\nexit 0",
        "if exist part0.txt if exist part1.txt exit /b 7\nexit /b 0",
    );
    let answer = t.check(&command);
    assert_eq!(head(&t.main), t.before, "{answer}");
    assert_eq!(
        answer["check"]["merge"]["teamCheck"]["exitCode"], 7,
        "{answer}"
    );
    for id in &t.ids {
        assert!(t
            .m
            .task_action(WS, id, None, "merge_deliver", None)
            .is_err());
    }
}

#[test]
fn team_collision_after_review_does_not_retry_itself() {
    let t = Team::new(2);
    t.finish(false);
    t.check("echo ok");
    let (id, result) = t.decision();
    let path = t.main.join("part1.txt");
    std::fs::write(&path, "owner").unwrap();
    assert!(t
        .m
        .task_action(
            WS,
            &id,
            None,
            "merge_deliver",
            result["teamRevision"].as_str()
        )
        .is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "owner");
    std::fs::rename(&path, t.main.join("draft.txt")).unwrap();
    t.fake.w().now += RETRY_MS + 1;
    t.m.tick(WS).unwrap();
    assert_eq!(head(&t.main), t.before);
}

#[test]
fn team_conflict_preserves_both_copies_and_routes_only_on_owner_choice() {
    let t = Team::new(2);
    t.finish(true);
    t.check("echo ok");
    assert_eq!(head(&t.main), t.before);
    let id = &t.ids[1];
    let conflict = merge_state(&t.m, id);
    assert_eq!(conflict["reason"], "conflict", "{conflict}");
    assert_eq!(t.fake.w().started.len(), 2);
    t.m.task_action(WS, id, None, "merge_coordinator", None)
        .unwrap();
    assert!(t
        .fake
        .w()
        .started
        .last()
        .unwrap()
        .1
        .prompt
        .contains("checkout.txt"));
    assert_eq!(t.fake.w().started.len(), 3);
    for (i, path) in t.copies.iter().enumerate() {
        assert_eq!(
            std::fs::read_to_string(path.join("checkout.txt")).unwrap(),
            format!("part {i}\n")
        );
    }
}

#[test]
fn team_stop_confirmed_only_for_current_run_and_only_clean_copies_released() {
    let t = Team::new(2);
    t.m.on_confirmed_agent_stop(WS, "cwc_coord", "older", "")
        .unwrap();
    assert!(t.fake.w().cancels.is_empty());
    let saved = t.copies[0].join("private.txt");
    std::fs::write(&saved, "work in progress").unwrap();
    t.fake
        .w()
        .changed_worktrees
        .push(t.copies[0].display().to_string());
    t.fake.set("run_coord_1", Phase::Cancelled, "", 3);
    t.m.on_confirmed_agent_stop(WS, "cwc_coord", "run_coord_1", "")
        .unwrap();
    t.m.on_confirmed_agent_stop(WS, "cwc_coord", "run_coord_1", "")
        .unwrap();
    let mut cancelled = t.fake.w().cancels.clone();
    cancelled.sort();
    assert_eq!(cancelled, ["run_1", "run_2"]);
    assert_eq!(
        t.fake.w().removed_worktrees,
        [t.copies[1].display().to_string()]
    );
    assert_eq!(std::fs::read_to_string(saved).unwrap(), "work in progress");
    assert_eq!(head(&t.main), t.before);
    assert!(t
        .m
        .store
        .agent(&t.ids[0])
        .unwrap()
        .unwrap()
        .worktree_path
        .is_some());
}

#[test]
fn team_stop_does_not_release_a_still_running_agent() {
    let t = Team::new(2);
    t.fake.w().slow_cancel = true;
    t.fake.set("run_coord_1", Phase::Cancelled, "", 3);
    t.m.on_confirmed_agent_stop(WS, "cwc_coord", "run_coord_1", "")
        .unwrap();
    assert!(t.fake.w().removed_worktrees.is_empty());
    assert!(t.m.store.agents(WS).unwrap().iter().all(|a| a.stopping()));
    for run in ["run_1", "run_2"] {
        t.fake.set(run, Phase::Cancelled, "", 4);
    }
    t.m.tick(WS).unwrap();
    assert_eq!(t.fake.w().removed_worktrees.len(), 2);
}

#[test]
fn team_concurrent_checks_emit_one_review_and_exclude_late_changes() {
    let t = Team::new(2);
    t.finish(false);
    std::thread::scope(|s| {
        for id in &t.ids {
            let m = &t.m;
            s.spawn(move || {
                let v = verify(m, command_pass(id, "echo ok", json!([])));
                assert_eq!(v["ok"], true, "{v}");
            });
        }
    });
    let (id, result) = t.decision();
    let revision = result["teamRevision"].as_str();
    assert_eq!(
        t.fake
            .w()
            .posts
            .iter()
            .filter(|(_, body)| body.contains("missions.mergeReady"))
            .count(),
        1
    );
    let sibling = &t.ids[1];
    let other = t.m.store.agent(sibling).unwrap().unwrap();
    t.fake.w().admitted.push(other.conversation_id);
    assert!(t
        .m
        .task_action(WS, &id, None, "merge_deliver", revision)
        .is_err());
    t.fake.w().admitted.clear();
    let path = t.copies[1].join("later.txt");
    std::fs::write(&path, "late change").unwrap();
    assert!(t
        .m
        .task_action(WS, &id, None, "merge_deliver", revision)
        .is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "late change");
    assert_eq!(head(&t.main), t.before);
    t.m.task_action(WS, &id, None, "merge_decline", revision)
        .unwrap();
    assert_eq!(head(&t.main), t.before);
}

#[test]
fn team_owner_commit_between_review_and_apply_stays_authoritative() {
    let t = Team::new(2);
    t.finish(false);
    t.check("echo ok");
    let (id, result) = t.decision();
    std::fs::write(t.main.join("checkout.txt"), "owner").unwrap();
    git(&t.main, &["commit", "-qam", "owner change"]);
    let owner = head(&t.main);
    assert!(t
        .m
        .task_action(
            WS,
            &id,
            None,
            "merge_deliver",
            result["teamRevision"].as_str()
        )
        .is_err());
    assert_eq!(head(&t.main), owner);
    assert!(!t.main.join("part0.txt").exists());
    assert_eq!(t.decision().1["teamRevision"], result["teamRevision"]);
}

#[test]
fn team_no_command_requires_evidence_and_never_uses_an_unrelated_command() {
    let t = Team::new(2);
    t.finish(false);
    let mut last = Value::Null;
    for id in &t.ids {
        last = verify(&t.m, read_pass(id));
    }
    assert_eq!(
        last["check"]["merge"]["state"], "team_needs_command",
        "{last}"
    );
    assert_eq!(head(&t.main), t.before);
    let result = verify(&t.m, command_pass(&t.ids[1], "echo ok", json!([])));
    assert_eq!(result["check"]["merge"]["state"], "ready", "{result}");
    assert_eq!(head(&t.main), t.before);
}

#[test]
fn team_safety_stop_preserves_ignored_files_even_if_host_calls_the_copy_clean() {
    let t = Team::new(2);
    std::fs::write(t.main.join(".git/info/exclude"), "local-only.tmp\n").unwrap();
    let local = t.copies[0].join("local-only.tmp");
    std::fs::write(&local, "do not lose this").unwrap();
    assert!(git(&t.copies[0], &["status", "--porcelain"]).is_empty());
    t.fake.set("run_coord_1", Phase::Cancelled, "", 3);
    t.m.on_confirmed_agent_stop(WS, "cwc_coord", "run_coord_1", "")
        .unwrap();
    assert_eq!(
        t.fake.w().removed_worktrees,
        [t.copies[1].display().to_string()]
    );
    assert_eq!(std::fs::read_to_string(local).unwrap(), "do not lose this");
}

#[test]
fn team_safety_dependencies_see_the_delivery_of_every_part() {
    for (state, expected) in [
        ("part", "waiting"),
        ("team_failed", "failed"),
        ("included", "delivered"),
    ] {
        assert_eq!(
            crate::dimensions::delivery_of(Some(&json!({"state": state}))).0,
            expected
        );
    }
}

#[test]
fn team_refresh_sibling_replaces_review_and_rejects_both_obsolete_buttons() {
    let t = Team::new(2);
    t.finish(false);
    t.check("echo ok");
    let (id, before) = t.decision();
    let old = before["teamRevision"].as_str();
    std::fs::write(t.copies[1].join("late.txt"), "after review").unwrap();
    t.m.mark_stale(WS, &t.ids[1], "files_changed").unwrap();
    let checked = verify(&t.m, command_pass(&t.ids[1], "echo ok", json!([])));
    assert_eq!(checked["ok"], true, "{checked}");
    let (_, after) = t.decision();
    assert_ne!(before["teamRevision"], after["teamRevision"]);
    assert_eq!(after["files"].as_array().unwrap().len(), 3);
    for action in ["merge_deliver", "merge_decline"] {
        assert!(t.m.task_action(WS, &id, None, action, old).is_err());
    }
    assert_eq!(head(&t.main), t.before);
    t.m.task_action(
        WS,
        &id,
        None,
        "merge_deliver",
        after["teamRevision"].as_str(),
    )
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(t.main.join("late.txt")).unwrap(),
        "after review"
    );
}

#[test]
fn team_refresh_stop_during_combination_discards_late_review_only() {
    let t = Team::new(2);
    t.finish(false);
    let first = verify(&t.m, command_pass(&t.ids[0], "echo ok", json!([])));
    assert_eq!(first["ok"], true);
    std::thread::scope(|s| {
        let (entered, checkout) = std::sync::mpsc::channel();
        let (resume, stopped) = std::sync::mpsc::channel();
        let deadline = Instant::now() + Duration::from_secs(90);
        t.fake.w().on_team_checkout = Some(Box::new(move || {
            entered.send(()).unwrap();
            stopped.recv_timeout(deadline.saturating_duration_since(Instant::now())).unwrap();
        }));
        let handle = s.spawn(|| verify(&t.m, command_pass(&t.ids[1], "echo ok", json!([]))));
        checkout.recv_timeout(deadline.saturating_duration_since(Instant::now())).unwrap();
        assert!(!handle.is_finished());
        t.fake.set("run_coord_1", Phase::Cancelled, "", 3);
        t.m.on_confirmed_agent_stop(WS, "cwc_coord", "run_coord_1", "")
            .unwrap();
        assert_eq!(t.m.store.watch_value(WS, "team-stop").unwrap().as_deref(), Some("run_coord_1"));
        resume.send(()).unwrap();
        let _ = handle.join().unwrap();
    });
    assert!(t
        .ids
        .iter()
        .all(|id| merge_state(&t.m, id)["state"] != "ready"));
    assert_eq!(head(&t.main), t.before);
    assert!(t.fake.w().removed_worktrees.is_empty());
    assert!(t.copies.iter().all(|w| w.is_dir()));
}

#[test]
fn team_cleanup_requires_exact_delivery_and_keeps_ignored_files() {
    use crate::merge::applied_team_checkout;
    let t = Team::new(2);
    let mut p = t.m.project_of(WS).unwrap();
    let key = "cwc_team_123456789012345678901234";
    let path = t.copies[0].to_str().unwrap();
    let id = t.ids[0].clone();
    p.settings.agent_merges.insert(
        id.clone(),
        json!({
            "team":t.ids,"state":"ready","teamCopyKey":key,"commit":t.before,
            "candidate":{"worktree":path,"commit":t.before}
        }),
    );
    assert_eq!(applied_team_checkout(&p, path), None);
    p.settings.agent_merges.get_mut(&id).unwrap()["state"] = json!("delivered");
    assert_eq!(applied_team_checkout(&p, path), Some(key));
    assert_eq!(
        applied_team_checkout(&p, t.copies[1].to_str().unwrap()),
        None
    );
    p.settings.agent_merges.get_mut(&id).unwrap()["commit"] = json!("different");
    assert_eq!(applied_team_checkout(&p, path), None);
    p.settings.agent_merges.get_mut(&id).unwrap()["commit"] = json!(t.before);
    std::fs::write(t.main.join(".git/info/exclude"), "owner.tmp\n").unwrap();
    std::fs::write(t.copies[0].join("owner.tmp"), "owner draft").unwrap();
    assert_eq!(applied_team_checkout(&p, path), None);
}

#[test]
fn team_late_discard_does_not_decline_a_new_conflict() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    let started = start(&m, "shop", 2);
    let first = started["agents"][0]["id"].as_str().unwrap();
    let second = started["agents"][1]["id"].as_str().unwrap();
    let ids = vec![first.to_owned(), second.to_owned()];
    m.store
        .update_project(WS, move |p| {
            for id in &ids {
                p.settings.agent_merges.insert(
                    id.clone(),
                    json!({
                        "team":ids, "state":"waiting", "reason":"conflict"
                    }),
                );
            }
            Ok(())
        })
        .unwrap();
    assert!(m
        .task_action(WS, first, None, "merge_decline", Some("obsolete"))
        .is_err());
    assert_eq!(merge_state(&m, second)["state"], "waiting");
    m.task_action(WS, first, None, "merge_cancel", None)
        .unwrap();
    assert_eq!(merge_state(&m, second)["state"], "declined");
}

impl Team {
    /// What agent `i` does in a new turn, then its check with `echo ok`.
    fn works_again(&self, i: usize, work: impl FnOnce(&Path)) -> Value {
        work(&self.copies[i]);
        let run = self.m.store.agent(&self.ids[i]).unwrap().unwrap().run_id.unwrap();
        self.fake.w().now += 1;
        let at = self.fake.w().now as u64;
        self.fake.set(&run, Phase::Finished, "done", at);
        self.m.tick(WS).unwrap();
        let answer = verify(&self.m, command_pass(&self.ids[i], "echo ok", json!([])));
        assert_eq!(answer["ok"], true, "{answer}");
        answer
    }
    fn deliver(&self) {
        let (id, result) = self.decision();
        self.m.task_action(WS, &id, None, "merge_deliver", result["version"].as_str()).unwrap();
    }
    fn shown(&self, i: usize) -> Value {
        let p = self.m.project_of(WS).unwrap();
        let view = views::overview(&p, &self.m.store.agents(WS).unwrap(), false);
        view["tasks"].as_array().unwrap().iter().find(|t| t["assignmentId"] == self.ids[i].as_str()).unwrap()["merge"].clone()
    }
}

/// N04: "Let the coordinator" on a team's conflict ends it: the agent merges the
/// other's work into its own, and what it carries is not merged twice.
#[test]
fn n04_a_conflict_the_coordinator_resolved_becomes_one_review() {
    let t = Team::new(2);
    t.finish(true);
    t.check("echo ok");
    let tip = merge_state(&t.m, &t.ids[1])["conflictTip"].as_str().unwrap().to_owned();
    t.m.task_action(WS, &t.ids[1], None, "merge_coordinator", None).unwrap();
    let answer = t.works_again(1, |copy| {
        let out = std::process::Command::new("git").current_dir(copy).args(["merge", "-q", &tip]).output().unwrap();
        assert!(!out.status.success(), "control: they conflict");
        std::fs::write(copy.join("checkout.txt"), "part 0 and part 1\n").unwrap();
        git(copy, &["add", "-A"]);
        git(copy, &["commit", "-q", "-m", "both"]);
    });
    assert_eq!(answer["check"]["merge"]["state"], "ready", "{answer}");
    assert_eq!(head(&t.main), t.before, "it still waits for the owner");
    t.deliver();
    assert_eq!(std::fs::read_to_string(t.main.join("checkout.txt")).unwrap(), "part 0 and part 1\n");
}

#[test]
fn n04_the_owner_keeps_one_of_two_variants_of_the_same_thing() {
    for (action, kept, out) in [("merge_this", 1, 0), ("merge_other", 0, 1)] {
        let t = Team::new(2);
        t.finish(true);
        t.check("echo ok");
        let card = t.shown(1);
        assert_eq!(card["conflictWith"], json!([{"assignmentId": t.ids[0], "title": "Task 0"}]), "{card}");
        assert!(!card.to_string().contains("conflictTip"), "{card}");
        let line = t.fake.w().posts.iter().rev().find(|(_, b)| b.contains("missions.mergeConflict")).unwrap().1.clone();
        assert!(line.contains("Task 0") && line.contains("merge_this"), "the line names the other agent: {line}");
        assert!(t.m.task_action(WS, &t.ids[1], None, action, Some("another")).is_err(), "a card of another conflict");
        t.m.task_action(WS, &t.ids[1], None, action, card["version"].as_str()).unwrap();
        assert_eq!(head(&t.main), t.before);
        assert_eq!(merge_state(&t.m, &t.ids[out])["state"], "declined");
        assert_eq!(merge_state(&t.m, &t.ids[kept])["state"], "ready");
        t.deliver();
        assert_eq!(std::fs::read_to_string(t.main.join("checkout.txt")).unwrap(), format!("part {kept}\n"));
        assert_eq!(std::fs::read_to_string(t.copies[out].join("checkout.txt")).unwrap(), format!("part {out}\n"), "what was left out stays");
    }
}

#[test]
fn n04_the_rest_of_the_team_goes_on_without_the_variant_left_out() {
    let t = Team::new(3);
    for (copy, (file, text)) in t.copies.iter().zip([("checkout.txt", "a\n"), ("checkout.txt", "b\n"), ("other.txt", "c\n")]) {
        std::fs::write(copy.join(file), text).unwrap();
    }
    for i in 1..=3 {
        t.fake.set(&format!("run_{i}"), Phase::Finished, "done", 2);
    }
    t.m.tick(WS).unwrap();
    t.check("echo ok");
    t.m.task_action(WS, &t.ids[1], None, "merge_this", None).unwrap();
    assert_eq!(t.decision().1["teamSize"], 2);
    t.deliver();
    assert_eq!(std::fs::read_to_string(t.main.join("checkout.txt")).unwrap(), "b\n");
    assert!(t.main.join("other.txt").exists());
}

/// N05: another model may review one part of a team's work.
#[test]
fn n05_a_part_of_a_team_can_be_reviewed() {
    let t = Team::new(2);
    crate::engine_tests::n10_d2_tests::with_models(&t.fake);
    t.finish(false);
    let review = |call: &str| {
        let started = tools::call(&t.m, WS, call, "missions_start_verifier", &args(json!({"agent": t.ids[0], "model": "gpt-6-luna", "review": true})));
        assert_eq!(started["ok"], true, "{started}");
        started["agent"]["id"].as_str().unwrap().to_owned()
    };
    // Before any check, and again of the part already made.
    review("r1");
    t.check("echo ok");
    let part = merge_state(&t.m, &t.ids[0])["candidate"].clone();
    let second = review("r2");
    let material = t.m.project_of(WS).unwrap().settings.verifiers[&second]["material"].clone();
    assert_eq!((&material["commit"], &material["tree"]), (&part["commit"], &part["tree"]), "the version made, not another one");
    assert_eq!(merge_state(&t.m, &t.ids[0])["candidate"], part);
}

/// "Don't merge" on a held card of a team's part. The screen now sends the version
/// that card showed with every choice (N02), and this one took none.
#[test]
fn dont_merge_on_a_held_part_of_a_team_takes_the_version_the_card_showed() {
    let t = Team::new(2);
    std::fs::write(t.copies[1].join(".env"), "A=1\n").unwrap();
    t.finish(false);
    for id in &t.ids {
        verify(&t.m, command_pass(id, "echo ok", json!([])));
    }
    let card = t.shown(1);
    assert_eq!(card["state"], "held", "control: {card}");
    let version = card["version"].as_str();
    assert!(version.is_some(), "{card}");
    assert!(t.m.task_action(WS, &t.ids[1], None, "merge_decline", Some("another")).is_err(), "a card of another version");
    t.m.task_action(WS, &t.ids[1], None, "merge_decline", version).unwrap();
    assert_eq!(merge_state(&t.m, &t.ids[1])["state"], "declined");
}
