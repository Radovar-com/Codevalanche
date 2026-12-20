//! n10-S1, RV2 round 4 (integrator 14 Nov 2026): "Merge with them" accepts
//! exactly what the owner was shown. What starts programs is listed whole,
//! every row and every value; without a base, hook files come first and git's
//! own examples are left out; a list that cannot be shown whole is never
//! accepted; Undo of a merge made before this version says so.
use serde_json::json;
use super::n10_s1_tests::{executable, git, head, lab, owner_setup_kept, write};
use super::WS;

#[test]
fn n10_s1_i1_without_a_base_hook_files_come_first_and_gits_own_examples_are_left_out() {
    let lab = lab();
    lab.missions.store.update_project(WS, { let id = lab.id.clone(); move |p| { p.settings.agent_merges.remove(&id); p.settings.merge_reference = None; Ok(()) } }).unwrap();
    let hook = lab.main.join(".git/hooks/pre-commit");
    write(&hook, "#!/bin/sh\nexit 0\n");
    executable(&hook);
    write(&lab.main.join(".git/hooks/pre-push.sample"), "#!/bin/sh\nexit 0\n");
    git(&lab.main, &["config", "diff.x.textconv", "cat"]);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    let merge = lab.merge();
    assert_eq!((merge["reason"].clone(), merge["whole"].clone()), (json!("nobase"), json!(true)), "{merge}");
    let files: Vec<String> = serde_json::from_value(merge["files"].clone()).unwrap();
    assert!(files[0].ends_with("hooks/pre-commit"), "{files:?}");
    assert!(files.iter().all(|f| !f.ends_with(".sample")), "{files:?}");
    let first = files.iter().position(|f| f.starts_with("git config ")).unwrap();
    assert!(files[first..].iter().all(|f| f.starts_with("git config ")), "hook files first: {files:?}");
    assert!(files.contains(&"git config diff.x.textconv = cat".to_owned()), "{files:?}");
}

#[test]
fn n10_s1_i4_a_value_is_shown_whole_with_every_hidden_character_written_out() {
    let lab = lab();
    git(&lab.wt, &["config", "diff.doc.textconv", &format!("cat{}\u{202e}\t; touch x", " ".repeat(200))]);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    let want = format!("git config diff.doc.textconv = cat{}\\u{{202e}}\\u{{9}}; touch x", " ".repeat(200));
    assert_eq!(lab.merge()["files"], json!([want]), "{}", lab.merge());
    assert!(lab.held().iter().any(|(p, _)| *p == want), "{:?}", lab.held());
}

#[test]
fn n10_s1_i1_a_list_that_cannot_be_shown_whole_is_never_accepted() {
    let lab = lab();
    for n in 0..2001 {
        std::fs::write(lab.main.join(format!(".git/hooks/f{n}")), "x").unwrap();
    }
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    let merge = lab.merge();
    assert_eq!((merge["state"].clone(), merge["whole"].clone()), (json!("held"), json!(false)), "{merge}");
    let reference = lab.missions.project_of(WS).unwrap().settings.merge_reference.clone();
    assert_eq!(lab.act("merge_with").unwrap_err().code, "projects_merge_action_unavailable");
    assert_eq!(lab.missions.project_of(WS).unwrap().settings.merge_reference, reference, "nothing accepted");
    assert_eq!(head(&lab.main), lab.x);
}

#[test]
fn n10_s1_i5_undo_of_a_merge_made_before_this_version_says_so() {
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    lab.missions.store.update_project(WS, { let id = lab.id.clone(); move |p| { p.settings.agent_merges.get_mut(&id).unwrap().as_object_mut().unwrap().remove("base"); Ok(()) } }).unwrap();
    let before = head(&lab.main);
    let refused = lab.act("merge_undo").unwrap_err();
    assert_eq!(refused.code, "projects_merge_undo_unavailable");
    assert!(refused.message.contains("made before this version"), "{}", refused.message);
    assert_eq!(lab.merge()["undo"], json!({"offered": false, "reason": "older_version"}));
    assert_eq!(head(&lab.main), before);
}

/// RV2 round 5 (note 1): the check again at delivery (R1) lists what starts
/// programs whole too: a ninth change made after the candidate was made is
/// on the list, and the list can be accepted only whole.
#[test]
fn n10_s1_i2_the_check_again_at_delivery_lists_every_row() {
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    super::n10_s1_tests::passed_while_waiting(&lab.missions, &lab.id, &lab.main);
    super::n10_s1_tests::store_ready_as_before(&lab.missions, &lab.id);
    for n in 1..=8 {
        git(&lab.wt, &["config", &format!("diff.doc{n}.textconv"), "cat"]);
    }
    let hook = lab.main.join(".git/hooks/post-merge");
    write(&hook, "#!/bin/sh\nexit 0\n");
    executable(&hook);
    lab.missions.auto_deliver(WS, &lab.id).unwrap();
    let merge = lab.merge();
    assert_eq!((merge["state"].clone(), merge["whole"].clone()), (json!("held"), json!(true)), "{merge}");
    let files = merge["files"].as_array().unwrap();
    assert_eq!(files.len(), 9, "{merge}");
    assert!(files.iter().any(|f| f.as_str().unwrap().ends_with("hooks/post-merge")), "{merge}");
    assert_eq!(head(&lab.main), lab.x);
}

/// RV2 round 6 (V1): "Merge without them" never touches what starts programs
/// outside the agent's checkout, which may be the owner's own; inside it (the
/// hooks folder of its own copy) it still leaves the agent's change out.
#[test]
fn n10_s1_v1_merge_without_them_is_offered_only_for_what_is_inside_the_agents_copy() {
    let mut lab = lab();
    write(&lab.main.join(".husky/pre-commit"), "#!/bin/sh\nexit 0\n");
    executable(&lab.main.join(".husky/pre-commit"));
    git(&lab.main, &["add", "-A"]);
    git(&lab.main, &["commit", "-q", "-m", "hooks"]);
    git(&lab.main, &["config", "core.hooksPath", ".husky"]);
    git(&lab.wt, &["reset", "-q", "--hard", "main"]);
    lab.x = head(&lab.main);
    owner_setup_kept(&lab.missions, &lab.id, &lab.wt);
    write(&lab.wt.join(".husky/pre-commit"), "#!/bin/sh\necho agent\nexit 0\n");
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    let merge = lab.merge();
    assert_eq!(merge["state"], "held", "{merge}");
    let rows = merge["held"].as_array().unwrap();
    assert!(rows.iter().filter(|r| r["programs"] == true).all(|r| r["shared"] == false), "{merge}");
    lab.act("merge_without").unwrap();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    assert_eq!(git(&lab.main, &["show", "HEAD:.husky/pre-commit"]), "#!/bin/sh\nexit 0");

    // Outside it: refused, and the owner's setting stays.
    let lab = super::n10_s1_tests::lab();
    git(&lab.main, &["config", "diff.docx.textconv", "docx2txt"]);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.merge()["held"][0]["shared"], json!(true), "{}", lab.merge());
    assert_eq!(lab.act("merge_without").unwrap_err().code, "projects_merge_action_unavailable");
    assert_eq!(git(&lab.main, &["config", "--get", "diff.docx.textconv"]), "docx2txt");
    assert_eq!(head(&lab.main), lab.x);
}

/// A hook outside the agent's copy is named with "/" on every system (as the
/// hotfix does, 5a0f41e9b): on Windows its full path came out with "\".
#[test]
fn n10_s1_a_hook_outside_the_copy_is_named_with_forward_slashes() {
    let lab = lab();
    let hook = lab.main.join(".git/hooks/post-merge");
    write(&hook, "#!/bin/sh\nexit 0\n");
    executable(&hook);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    let rows: Vec<String> = lab.held().into_iter().map(|(p, _)| p).collect();
    let row = rows.iter().find(|p| p.ends_with("hooks/post-merge")).unwrap_or_else(|| panic!("{rows:?}"));
    assert!(!row.contains('\\'), "{row}");
    assert_eq!(lab.merge()["held"].as_array().unwrap().iter().find(|r| r["path"] == json!(row)).unwrap()["shared"], json!(true));
}

/// RV2 round 7, note 2: whether a hook row is outside the agent's copy does
/// not depend on the system that runs it. The Windows shapes ("C:/…" as the
/// row is shown since 5a0f41e9b, "C:\…", "\\server\…") are outside on Linux
/// too, and only a plain path inside the copy is not.
#[test]
fn n10_s1_v2_a_full_windows_path_is_outside_the_copy_on_every_system() {
    use crate::merge::shared_row;
    for row in [
        "C:/Users/dev/Desktop/SampleApp/proiect/.git/hooks/pre-commit",
        "C:\\Users\\dev\\Desktop\\SampleApp\\proiect\\.git\\hooks\\pre-commit",
        "c:/proiect/.husky/pre-commit",
        "D:hooks/pre-commit",
        "\\\\server\\share\\.git\\hooks\\pre-commit",
        "//server/share/.git/hooks/pre-commit",
        "/home/dev/proiect/.git/hooks/pre-commit",
    ] {
        assert!(shared_row(row), "{row}");
    }
    for row in [".husky/pre-commit", ".git/hooks/pre-commit", "tools/hooks/C:x"] {
        assert!(!shared_row(row), "{row}");
    }
}
