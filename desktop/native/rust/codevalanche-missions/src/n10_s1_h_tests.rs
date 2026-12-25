//! n10-S1, RV2 round 3 (H1-H7, integrator 14 Nov 2026): what every checkout
//! shares is kept once per project and changes only by the owner's "Merge
//! with them"; an agent with nothing kept is held; Undo compares first; what
//! cannot be read holds; a change only in the owner's own settings says so.
use serde_json::json;
use super::n10_s1_tests::{executable, git, head, lab, write, Lab};
use super::WS;

fn plant(lab: &Lab, name: &str, witness: &std::path::Path, extra: &str) {
    let file = lab.main.join(".git/hooks").join(name);
    write(&file, &format!("#!/bin/sh\necho ran >> \"{}\"\n{extra}exit 0\n", crate::engine_tests::sh_path(&witness)));
    executable(&file);
}

fn reference(lab: &Lab) -> Option<serde_json::Value> {
    lab.missions.project_of(WS).unwrap().settings.merge_reference
}

#[test]
fn h1_a_new_checkout_never_takes_in_what_was_planted_in_the_shared_repository() {
    let lab = lab();
    let kept = reference(&lab).expect("kept with the first checkout");
    let witness = lab.dir.path().join("witness.txt");
    plant(&lab, "post-commit", &witness, "");
    git(&lab.main, &["config", "filter.x.clean", "sh evil.sh"]);
    // The checkout made again (R2), as for another agent: the reference stays.
    lab.missions.remember_merge_base(WS, &lab.id, lab.wt.to_str().unwrap(), None);
    assert_eq!(reference(&lab), Some(kept));
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("held".into(), json!("hooks")), "{}", lab.merge());
    let held = lab.held();
    assert!(held.iter().any(|(p, _)| p.ends_with(".git/hooks/post-commit")) && held.contains(&("git config filter.x.clean = sh evil.sh".into(), "hooks".into())), "{held:?}");
    assert!(!witness.exists());
    // Every row is about what starts programs, so "Merge with them" changes the reference.
    assert!(lab.merge()["held"].as_array().unwrap().iter().all(|r| r["programs"] == true), "{}", lab.merge());
}

#[test]
fn h1_merge_with_them_accepts_exactly_what_the_list_showed_and_becomes_the_reference() {
    let lab = lab();
    let witness = lab.dir.path().join("witness.txt");
    plant(&lab, "post-merge", &witness, "");
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.state(), "held", "{}", lab.merge());
    assert!(lab.merge()["seen"].is_string(), "{}", lab.merge());
    // Changed after the list was made: nothing accepted, a new list.
    let before = reference(&lab);
    plant(&lab, "post-merge", &witness, "echo more\n");
    assert_eq!(lab.act("merge_with").unwrap_err().code, "projects_merge_changed");
    assert_eq!(reference(&lab), before, "nothing accepted");
    assert_eq!((head(&lab.main), witness.exists()), (lab.x.clone(), false));
    // As it is now: accepted, the reference changes, and the work is delivered.
    lab.act("merge_with").unwrap();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    assert!(reference(&lab).unwrap()["hookDirs"].to_string().contains("post-merge"));
    assert!(lab.missions.project_of(WS).unwrap().settings.agent_merges[&lab.id]["base"]["hookDirs"].is_object());
}

/// P17: the list of what starts programs is the same, but another file of the
/// work changed after it was shown. Nothing is accepted before a second look.
#[test]
fn p17_a_yes_to_what_starts_programs_never_covers_a_file_changed_after_the_list() {
    for case in ["hook", "setting", "nobase"] {
        let lab = lab();
        match case {
            "hook" => plant(&lab, "post-merge", &lab.dir.path().join("witness.txt"), ""),
            "setting" => { git(&lab.main, &["config", "filter.x.clean", "cat"]); }
            _ => {
                let id = lab.id.clone();
                lab.missions.store.update_project(WS, move |p| { p.settings.agent_merges.remove(&id); p.settings.merge_reference = None; Ok(()) }).unwrap();
            }
        }
        write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
        lab.pass();
        assert_eq!(lab.state(), "held", "{case}: {}", lab.merge());
        let (shown, before) = (lab.merge()["heldHash"].clone(), reference(&lab));
        write(&lab.wt.join("src/a.rs"), "fn a() { 2 }\nfn b() {}\n");
        assert_eq!(lab.act("merge_with").unwrap_err().code, "projects_merge_changed", "{case}");
        assert_eq!((reference(&lab), head(&lab.main)), (before.clone(), lab.x.clone()), "{case}: nothing accepted");
        assert_eq!(lab.state(), "held", "{case}");
        assert_ne!(lab.merge()["heldHash"], shown, "{case}");
        lab.act("merge_with").unwrap();
        // Accepted now; the check read the earlier content, so it is checked again first.
        assert_eq!((lab.state(), head(&lab.main)), ("ready".into(), lab.x.clone()), "{case}: {}", lab.merge());
        assert_ne!(reference(&lab), before, "{case}: what starts programs is accepted");
        lab.pass();
        assert_eq!(lab.state(), "delivered", "{case}: {}", lab.merge());
    }
}

#[test]
fn h3_h4_an_agent_with_nothing_kept_is_held_and_only_merge_with_them_or_decline_is_offered() {
    let lab = lab();
    let id = lab.id.clone();
    lab.missions.store.update_project(WS, move |p| { p.settings.agent_merges.remove(&id); p.settings.merge_reference = None; Ok(()) }).unwrap();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("held".into(), json!("nobase")), "{}", lab.merge());
    assert_eq!(head(&lab.main), lab.x);
    assert_eq!(lab.act("merge_without").unwrap_err().code, "projects_merge_action_unavailable", "nothing to put back to");
    lab.act("merge_with").unwrap();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    assert!(reference(&lab).is_some());
    assert_eq!(lab.merge()["base"]["branch"], "main");
}

#[test]
fn h5_undo_compares_first_and_refuses_when_what_starts_programs_changed() {
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    git(&lab.main, &["config", "filter.x.smudge", "sh evil.sh"]);
    let refused = lab.act("merge_undo").unwrap_err();
    assert_eq!(refused.code, "projects_merge_undo_unavailable");
    assert!(refused.message.contains("What can start programs in git changed"), "{}", refused.message);
    assert_eq!(lab.merge()["undo"], json!({"offered": false, "reason": "programs_changed"}));
    assert_ne!(head(&lab.main), lab.x, "nothing undone");
    // Put back as it was: Undo works.
    git(&lab.main, &["config", "--unset", "filter.x.smudge"]);
    let id = lab.id.clone();
    lab.missions.store.update_project(WS, move |p| { p.settings.agent_merges.get_mut(&id).unwrap()["undo"] = json!({"offered": true}); Ok(()) }).unwrap();
    lab.act("merge_undo").unwrap();
    // A reverse commit (rule 5, probe A4): the files are X's again.
    assert_eq!(git(&lab.main, &["rev-parse", "HEAD^{tree}"]), git(&lab.main, &["rev-parse", &format!("{}^{{tree}}", lab.x)]));
}

#[test]
fn h6_what_cannot_be_read_holds_the_merge() {
    let lab = lab();
    std::fs::create_dir_all(lab.main.join(".git/info/attributes")).unwrap();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("held".into(), json!("hooks")), "{}", lab.merge());
    assert!(lab.held().iter().any(|(p, _)| p.starts_with("could not be read: ")), "{:?}", lab.held());
    assert_eq!(head(&lab.main), lab.x);
}

#[test]
fn h7_a_change_only_in_the_owners_own_git_settings_says_so_and_cannot_be_put_back() {
    let dir = tempfile::tempdir().unwrap();
    let global = dir.path().join("global.gitconfig");
    std::fs::write(&global, "").unwrap();
    crate::merge::TEST_GIT_GLOBAL.with(|g| *g.borrow_mut() = Some(global.clone()));
    let lab = lab();
    std::fs::write(&global, "[filter \"tool\"]\n\tclean = tool clean -- %f\n").unwrap();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    let merge = lab.merge();
    crate::merge::TEST_GIT_GLOBAL.with(|g| *g.borrow_mut() = None);
    assert_eq!((merge["state"].clone(), merge["reason"].clone()), (json!("held"), json!("outside")), "{merge}");
    assert_eq!(merge["files"], json!(["git config filter.tool.clean = tool clean -- %f"]));
    assert_eq!(lab.act("merge_without").unwrap_err().code, "projects_merge_action_unavailable");
}
