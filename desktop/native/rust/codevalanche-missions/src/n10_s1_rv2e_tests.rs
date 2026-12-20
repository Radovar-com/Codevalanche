//! RV2, pe S1 0001-0014 + U1a 0001-0011: ce face „Uneste fara ele" pe randurile despre programe.
use super::n10_s1_tests::{executable, git, lab, write};

/// e1: ownerul isi scrie singur un hook nou in `.git/hooks` cat lucreaza
/// agentul. Cardul spune „de un agent sau de tine", iar butonul principal e
/// „Uneste fara ele". Hook-ul ownerului trebuie sa ramana la locul lui.
#[test]
fn rv2_e1_merge_without_them_leaves_the_owners_own_new_hook_in_place() {
    let lab = lab();
    let mine = lab.main.join(".git/hooks/pre-push");
    write(&mine, "#!/bin/sh\n# the owner's own check before a push\nexit 0\n");
    executable(&mine);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    println!("E1 state={} reason={} held={:?} whole={}", lab.state(), lab.merge()["reason"], lab.held(), lab.merge()["whole"]);
    assert_eq!(lab.state(), "held");
    let r = lab.act("merge_without");
    println!("E1 r={:?} state={} hook_there={}", r.as_ref().map(|_| ()).map_err(|e| e.code), lab.state(), mine.exists());
    assert!(mine.exists(), "\"Merge without them\" took the owner's own hook out of .git/hooks (state {})", lab.state());
}

/// e2: la fel pentru o setare a ownerului din config-ul proiectului.
#[test]
fn rv2_e2_merge_without_them_leaves_the_owners_own_setting_in_place() {
    let lab = lab();
    git(&lab.main, &["config", "diff.docx.textconv", "docx2txt"]);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.state(), "held");
    let r = lab.act("merge_without");
    let now = std::process::Command::new("git").current_dir(&lab.main).args(["config", "--get", "diff.docx.textconv"]).output().unwrap();
    let value = String::from_utf8_lossy(&now.stdout).trim().to_owned();
    println!("E2 r={:?} state={} value={value:?}", r.as_ref().map(|_| ()).map_err(|e| e.code), lab.state());
    assert_eq!(value, "docx2txt", "\"Merge without them\" removed the owner's own git setting (state {})", lab.state());
}
