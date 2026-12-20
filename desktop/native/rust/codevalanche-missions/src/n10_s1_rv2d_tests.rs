//! RV2, runda 4, pe S1 (0001-0012): ce accepta ownerul cu „Uneste cu ele" e ce i s-a aratat.
use super::n10_s1_tests::{executable, git, lab, write, Lab};
use super::WS;

fn plant(lab: &Lab, name: &str, martor: &std::path::Path) {
    let file = lab.main.join(".git/hooks").join(name);
    write(&file, &format!("#!/bin/sh\necho ran > \"{}\"\nexit 0\n", crate::engine_tests::sh_path(&martor)));
    executable(&file);
}

fn rows(lab: &Lab) -> String {
    lab.held().iter().map(|(p, _)| p.clone()).collect::<Vec<_>>().join(" | ")
}

/// d1: agent fara baza, cu hook scris in `.git/hooks`: randul lui e in lista `held` (intreaga).
#[test]
fn rv2_d1_without_a_base_the_held_list_names_every_hook_file() {
    let lab = lab();
    lab.missions.store.update_project(WS, { let id = lab.id.clone(); move |p| { p.settings.agent_merges.remove(&id); p.settings.merge_reference = None; Ok(()) } }).unwrap();
    let martor = lab.dir.path().join("martor-d1.txt");
    plant(&lab, "pre-commit", &martor);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    let (shown, files) = (rows(&lab), lab.merge()["files"].to_string());
    let r = lab.act("merge_with");
    println!("D1 state={} reason={} held={shown}\n   files={files}\n   r={:?} martor={}", lab.state(), lab.merge()["reason"], r.as_ref().map(|_| ()).map_err(|e| e.code.clone()), martor.exists());
    assert!(shown.contains("hooks/pre-commit") || !martor.exists(), "accepted a hook the list never showed: {shown}");
    assert!(files.contains("hooks/pre-commit"), "`files` (8 rows) hides it: {files}");
}

/// d2: noua schimbari; a noua e hook-ul.
#[test]
fn rv2_d2_the_ninth_change_is_in_the_held_list() {
    let lab = lab();
    let martor = lab.dir.path().join("martor-d2.txt");
    for n in 1..=8 {
        git(&lab.wt, &["config", &format!("diff.doc{n}.textconv"), "cat"]);
    }
    plant(&lab, "post-merge", &martor);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    let (shown, files) = (rows(&lab), lab.merge()["files"].to_string());
    println!("D2 state={} held={shown}\n   files={files}", lab.state());
    assert!(shown.contains("post-merge"), "{shown}");
    assert!(files.contains("post-merge"), "`files` (8 rows) hides it: {files}");
}

/// d4: valoarea taiata la 160 de caractere.
#[test]
fn rv2_d4_a_long_setting_is_not_accepted_past_what_the_list_shows() {
    let lab = lab();
    let martor = lab.dir.path().join("martor-d4.txt");
    let value = format!("cat --show-nonprinting{} ; touch {}", " ".repeat(170), crate::engine_tests::sh_path(&martor));
    git(&lab.wt, &["config", "diff.doc.textconv", &value]);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    let shown = rows(&lab);
    let r = lab.act("merge_with");
    let accepted = lab.missions.project_of(WS).unwrap().settings.merge_reference.map(|r| r.to_string()).unwrap_or_default();
    println!("D4 held={shown} r={:?} state={}", r.as_ref().map(|_| ()).map_err(|e| e.code.clone()), lab.state());
    assert!(shown.contains("touch") || !accepted.contains("touch"), "accepted a command the list did not show: {shown}");
}
