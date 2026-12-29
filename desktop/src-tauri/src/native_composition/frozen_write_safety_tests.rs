//! Replays tests/fixtures/fn3-agent-runtime/write-safety-node.json: what the app tells after a turn about
//! the files it touched. Each turn is done again in a real Git folder.
use super::*;

fn recorded(turn: &str) -> String {
    let fixture: Value = serde_json::from_str(include_str!("../../../../tests/fixtures/fn3-agent-runtime/write-safety-node.json")).unwrap();
    fixture[turn].as_str().unwrap().to_owned()
}
/// The turn through the calls a run makes: before its first write, and when it ends.
fn told(run: &str, workspace: &Path, turn: impl FnOnce()) -> String {
    capture_for_run(run, workspace);
    wait_before_first_write(run, || false);
    turn();
    finish_for_run(run).to_string()
}

#[test]
fn every_frozen_turn_is_told_the_same() {
    let outside = tempfile::tempdir().unwrap();
    assert_eq!(told("frozen_outside", outside.path(), || {}), recorded("outside"));

    let (_quiet, root) = repo();
    write(&root, "a.txt", "one");
    sh_git(&root, &["add", "."]);
    sh_git(&root, &["commit", "-qm", "init"]);
    assert_eq!(told("frozen_quiet", &root, || {}), recorded("quiet"));

    let (_every, root) = repo();
    write(&root, ".gitignore", "dist/\n*.log\n");
    write(&root, "tracked.txt", "tracked bytes");
    write(&root, "gone_tracked.txt", "x");
    write(&root, "dirty.txt", "dirty base");
    sh_git(&root, &["add", "."]);
    sh_git(&root, &["commit", "-qm", "init"]);
    for (file, text) in [("dirty.txt", "dirty before the turn"), ("page.html", "untracked page"), ("rewrite.html", "same"), ("remove.html", "doomed"), ("run.log", "log"), ("dist/bundle.js", "x")] {
        write(&root, file, text);
    }
    let turn = || {
        for (file, text) in [("new.txt", "created"), ("tracked.txt", ""), ("dirty.txt", ""), ("page.html", ""), ("rewrite.html", "SAME")] {
            write(&root, file, text);
        }
        touch_later(&root.join("rewrite.html"));
        for file in ["remove.html", "gone_tracked.txt"] {
            std::fs::remove_file(root.join(file)).unwrap();
        }
    };
    assert_eq!(told("frozen_every_fact", &root, turn), recorded("everyFact"));
    assert_eq!(std::fs::read_to_string(root.join("tracked.txt")).unwrap(), recorded("everyFactRestored"));

    let (_commit, root) = repo();
    write(&root, "a.txt", "a");
    write(&root, "staged.html", "page");
    let turn = || {
        sh_git(&root, &["add", "a.txt", "staged.html"]);
        std::fs::remove_file(root.join("staged.html")).unwrap();
        sh_git(&root, &["commit", "-qm", "turn", "--", "a.txt"]);
    };
    assert_eq!(told("frozen_commit", &root, turn), recorded("commitDuringTurn"));

    let (_nested, root) = repo();
    write(&root, "README.md", "r");
    sh_git(&root, &["add", "."]);
    sh_git(&root, &["commit", "-qm", "init"]);
    let workspace = root.join("apps/tetris");
    write(&workspace, "index.html", "<html>");
    let turn = || {
        write(&workspace, "game.js", "go");
        write(&root, "sibling.txt", "not ours");
    };
    assert_eq!(told("frozen_nested", &workspace, turn), recorded("nested"));

    let (_ignored, root) = repo();
    write(&root, ".gitignore", "apps/\n");
    write(&root, "apps/site/index.html", "x");
    assert_eq!(told("frozen_ignored", &root.join("apps/site"), || {}), recorded("ignoredWorkspace"));
}
