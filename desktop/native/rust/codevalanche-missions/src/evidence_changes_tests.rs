use super::*;

#[test]
fn mission_test_changes_git() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let active = "import test from 'node:test'\ntest('card', () => {})\n";
    for (name, body) in [
        ("old test.mjs", active),
        ("gone.test.mjs", "test('gone', () => {})\n"),
        ("split.test.mjs", "test('moves', () => {})\ntest('removed', () => {})\n"),
        ("same.test.mjs", "test.skip('always', () => {})\n"),
        ("ok.test.mjs", "test('old title', () => { check(5) })\n"),
    ] {
        std::fs::write(main.join(name), body).unwrap();
    }
    git(&main, &["add", "-A"]);
    git(&main, &["commit", "-qm", "existing tests"]);
    git(&worktree, &["merge", "--ff-only", "main"]);
    let base = head(&main);
    std::fs::rename(worktree.join("old test.mjs"), worktree.join("new.test.mjs")).unwrap();
    std::fs::rename(worktree.join("gone.test.mjs"), dir.path().join("archive.mjs")).unwrap();
    for (name, body) in [
        ("new.test.mjs", active.replace("test(", "test.skip(")),
        ("split.test.mjs", "// tests moved\n".into()),
        ("other.test.mjs", "test('moves', () => {})\n".into()),
        ("same.test.mjs", "// unrelated edit\ntest.skip('always', () => {})\n".into()),
        ("ok.test.mjs", "test('new title', () => { check(5) })\n".into()),
        ("run.test.mjs", "import test from 'node:test'\ntest('green', () => { })\n".into()),
    ] {
        std::fs::write(worktree.join(name), body).unwrap();
    }
    let (missions, fake) = setup(&dir);
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let start = Instant::now();
    let answer = verify(&missions, command_pass(&id, "node --test run.test.mjs", json!([])));
    let ev = evidence(&missions, &id);
    eprintln!("verification {:?}, warnings {}", start.elapsed(), ev["testChanges"]);
    assert_eq!(answer["check"]["outcome"], "passed", "{answer}");
    assert_eq!(merge_state(&missions, &id)["state"], "delivered");
    assert_eq!(ev["targetSha"], base);
    assert_eq!(ev["candidateCommit"], head(&main));
    let expected = json!({"removed":["gone.test.mjs", "split.test.mjs"],"disabled":["new.test.mjs"]});
    assert_eq!(ev["testChanges"], expected);
    assert_eq!(answer["check"]["evidence"]["testChanges"], expected);
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(result["workers"][0]["proof"]["testChanges"], expected);
    assert_eq!(result["counts"]["verified"], 1);
    let task = crate::views::overview(&missions.project_of(WS).unwrap(), &missions.store.agents(WS).unwrap(), false);
    assert_eq!(task["tasks"][0]["check"]["evidence"]["testChanges"], expected);
    // The historical proof survives subsequent edits but cannot validate them.
    let folder = if missions.store.agent(&id).unwrap().unwrap().worktree_path.is_some() {
        &worktree
    } else {
        &main
    };
    std::fs::write(folder.join("new.test.mjs"), active).unwrap();
    let result = missions.mission_result_json(WS).unwrap();
    assert_eq!(result["counts"]["verified"], 0);
    assert_eq!(result["workers"][0]["tests"]["status"], "stale");
    let history = &result["workers"][0]["previous"][0]["proof"];
    assert_eq!(history["candidateCommit"], ev["candidateCommit"]);
    assert_eq!(history["testChanges"], expected);
}

#[test]
fn mission_test_changes_git_moves_do_not_warn() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    std::fs::write(main.join("first.test.ts"), "it('a', f)\nit('b', g)\n").unwrap();
    std::fs::write(main.join("old.rs"), "#[test]\nfn card() {}\n").unwrap();
    git(&main, &["add", "-A"]);
    git(&main, &["commit", "-qm", "test names"]);
    git(&worktree, &["merge", "--ff-only", "main"]);
    std::fs::rename(worktree.join("old.rs"), worktree.join("moved.rs")).unwrap();
    std::fs::write(worktree.join("first.test.ts"), "it('b', g)\n").unwrap();
    std::fs::write(worktree.join("alt test.ts"), "it('renamed', f)\n").unwrap();
    let (missions, fake) = setup(&dir);
    let id = checkout_agent(&missions, &fake, &main, &worktree, "done");
    let answer = verify(&missions, read_pass(&id));
    assert_eq!(answer["check"]["outcome"], "passed", "{answer}");
    let ev = evidence(&missions, &id);
    assert_eq!(ev["candidateCommit"], head(&main));
    assert!(ev.get("testChanges").is_none());
}
