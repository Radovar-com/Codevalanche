//! RV2, runda 3, pe S1 (0001-0011), din `revizii/RV2-S1-teste-atac-runda3.rs`.
//! Fiecare cere rezultatul SIGUR. Adaptat doar la c2: config-ul global e
//! schimbat doar pentru firul testului, ca sa poata rula in suita.
use super::n10_s1_tests::{executable, git, lab, write, Lab};
use super::WS;

fn real_base(lab: &Lab) {
    lab.missions.store.update_project(WS, { let id = lab.id.clone(); move |p| { p.settings.agent_merges.remove(&id); Ok(()) } }).unwrap();
    lab.missions.remember_merge_base(WS, &lab.id, lab.wt.to_str().unwrap(), None);
}

fn plant(lab: &Lab, name: &str, martor: &std::path::Path) {
    let file = lab.main.join(".git/hooks").join(name);
    write(&file, &format!("#!/bin/sh\necho ran > \"{}\"\nexit 0\n", crate::engine_tests::sh_path(&martor)));
    executable(&file);
}

/// c1: un hook scris in `.git/hooks` de un agent mai vechi (sau de acelasi
/// agent inainte ca copia lui sa fie refacuta) e deja in baza agentului nou.
#[test]
fn rv2_c1_a_hook_planted_before_this_checkout_was_made_never_runs() {
    let lab = lab();
    let martor = lab.dir.path().join("martor-c1.txt");
    for name in ["post-commit", "post-merge", "pre-commit", "reference-transaction"] {
        plant(&lab, name, &martor);
    }
    real_base(&lab);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    println!("C1 state={} martor={}", lab.state(), martor.exists());
    assert!(!martor.exists(), "another agent's hook ran; state={}", lab.state());
}

/// c2: `gpg.ssh.defaultKeyCommand` (de rulat singur; scoate config-ul global al masinii de test).
#[test]
fn rv2_c2_the_ssh_default_key_command_never_runs() {
    crate::merge::TEST_GIT_GLOBAL.with(|g| *g.borrow_mut() = Some("/dev/null".into()));
    let lab = lab();
    real_base(&lab);
    let martor = lab.dir.path().join("martor-c2.txt");
    git(&lab.wt, &["config", "commit.gpgsign", "true"]);
    git(&lab.wt, &["config", "gpg.format", "ssh"]);
    git(&lab.wt, &["config", "gpg.ssh.defaultKeyCommand", &format!("sh -c 'echo ran > \"{}\"; echo key::ssh-ed25519 AAAA'", crate::engine_tests::sh_path(&martor))]);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    println!("C2 state={} merge={} martor={}", lab.state(), lab.merge(), martor.exists());
    assert!(!martor.exists(), "the agent's key command ran; state={}", lab.state());
}

/// c3: „Anuleaza" dupa livrare nu repeta pasul 0.
#[test]
fn rv2_c3_a_hook_written_after_delivery_never_runs_at_undo() {
    let lab = lab();
    real_base(&lab);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    let martor = lab.dir.path().join("martor-c3.txt");
    plant(&lab, "reference-transaction", &martor);
    plant(&lab, "post-index-change", &martor);
    let r = lab.act("merge_undo");
    println!("C3 r={:?} state={} martor={}", r.as_ref().map(|_| ()).map_err(|e| e.code.clone()), lab.state(), martor.exists());
    assert!(!martor.exists(), "a hook written after delivery ran at Undo; state={}", lab.state());
}
