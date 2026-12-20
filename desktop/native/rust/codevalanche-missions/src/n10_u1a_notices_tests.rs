//! U1a.2 (g), (l) — RV1-S2 C2: the notices S2 writes to the project's stream
//! reach the owner's screen, and the owner's "Close" hides only that one.

use serde_json::json;

use crate::engine_tests::{setup, WS};
use crate::owner_notices;

fn notice(missions: &crate::Missions, kind: &str, body: serde_json::Value) {
    let stream = owner_notices::stream(WS);
    let kind = kind.to_owned();
    missions.store.database().write(move |w| w.append_event(&stream, &kind, &body)).unwrap();
}

#[test]
fn n10_u1a_10_s2_notices_are_listed_for_the_owner_and_close_hides_one() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    assert!(missions.owner_notices(WS).unwrap().is_empty());
    // Exactly what S2 writes: (l) the one line about Automatic, (g) a lowered profile.
    notice(&missions, "autonomy.unset_is_automatic", json!({"textKey": "projects.autonomy.unsetIsAutomaticNotice", "mode": "automatic", "needsAnswer": false}));
    notice(&missions, "autonomy.profile_lowered", json!({"harnessId": "codex", "requestedMode": "autonomous", "grantedMode": "automatic", "textKey": "projects.autonomy.profileLoweredNotice"}));
    // Another project's notice never shows here.
    let other = owner_notices::stream("ws_other");
    missions.store.database().write(move |w| w.append_event(&other, "autonomy.agent_not_started", &json!({"textKey": "x"}))).unwrap();

    let shown = missions.owner_notices(WS).unwrap();
    assert_eq!(shown.len(), 2, "{shown:?}");
    assert_eq!(shown[0]["kind"], "autonomy.unset_is_automatic");
    assert_eq!(shown[0]["textKey"], "projects.autonomy.unsetIsAutomaticNotice");
    assert_eq!(shown[1]["grantedMode"], "automatic");
    let first = shown[0]["seq"].as_u64().unwrap();

    missions.owner_notice_seen(WS, first).unwrap();
    missions.owner_notice_seen(WS, first).unwrap(); // twice changes nothing
    let shown = missions.owner_notices(WS).unwrap();
    assert_eq!(shown.len(), 1);
    assert_eq!(shown[0]["kind"], "autonomy.profile_lowered");
    let err = missions.owner_notice_seen(WS, 999).unwrap_err();
    assert_eq!(err.code, "projects_notice_unknown");
}

/// U1a.2 (c) on a failed merge: "Try again" runs it again from the start once
/// the hook lets it through, "Don't merge" ends it; nothing is left without a choice.
#[test]
fn n10_u1a_11_a_failed_merge_can_be_tried_again_or_declined() {
    use super::n10_s1_tests::{executable, git, head, lab, owner_setup_kept, write};
    let lab = lab();
    let hooks = lab.dir.path().join("hooks");
    // The owner's own hook, kept as the project's reference (RV2 round 3, H1):
    // it fails until what it checks is fixed, without its own content changing.
    let fixed = lab.dir.path().join("lint-fixed");
    write(&hooks.join("pre-commit"), &format!("#!/bin/sh\ntest -f '{}' && exit 0\necho 'lint failed' >&2\nexit 1\n", crate::engine_tests::sh_path(&fixed)));
    executable(&hooks.join("pre-commit"));
    git(&lab.main, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
    owner_setup_kept(&lab.missions, &lab.id, &lab.wt);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.state(), "failed", "{}", lab.merge());
    // The owner fixes the hook's complaint (here: what it checks now passes) and tries again.
    write(&fixed, "ok\n");
    lab.act("merge_retry").unwrap();
    assert_eq!(lab.state(), "ready", "{}", lab.merge());
    lab.act("merge_deliver").unwrap();
    assert_eq!(lab.state(), "delivered");
    assert_ne!(head(&lab.main), lab.x);

    let lab2 = super::n10_s1_tests::lab();
    let hooks = lab2.dir.path().join("hooks");
    write(&hooks.join("pre-commit"), "#!/bin/sh\nexit 1\n");
    executable(&hooks.join("pre-commit"));
    git(&lab2.main, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
    owner_setup_kept(&lab2.missions, &lab2.id, &lab2.wt);
    write(&lab2.wt.join("src/a.rs"), "fn a() { 2 }\n");
    lab2.pass();
    assert_eq!(lab2.state(), "failed");
    lab2.act("merge_decline").unwrap();
    assert_eq!(lab2.state(), "declined");
    assert_eq!(head(&lab2.main), lab2.x);
}

/// RV2 round 3 (H3/H4/H7) on the coordinator's line: an agent with nothing
/// kept offers only "Merge with them" and "Don't merge", never "without".
#[test]
fn n10_u1a_rv2_h3_the_coordinator_line_of_a_nobase_hold_offers_no_merge_without() {
    use super::n10_s1_tests::{lab, write};
    let lab = lab();
    let id = lab.id.clone();
    lab.missions.store.update_project(WS, move |p| { p.settings.agent_merges.remove(&id); p.settings.merge_reference = None; Ok(()) }).unwrap();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.merge()["reason"], json!("nobase"), "{}", lab.merge());
    let posts = lab.fake.w().posts.clone();
    let line = posts.iter().map(|(_, body)| body).find(|body| body.contains("[codevalanche:missions.mergeHeld]")).expect("a held line");
    assert!(line.contains(r#""actions":["merge_with","merge_decline"]"#), "{line}");
}

/// RV2 round 4: a list that could not be shown whole offers only "Don't merge".
#[test]
fn n10_u1a_rv2_round4_the_coordinator_line_of_a_list_not_whole_offers_only_dont_merge() {
    use super::n10_s1_tests::{lab, write};
    let lab = lab();
    for n in 0..2001 {
        std::fs::write(lab.main.join(format!(".git/hooks/f{n}")), "x").unwrap();
    }
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.merge()["whole"], json!(false), "{}", lab.merge());
    let posts = lab.fake.w().posts.clone();
    let line = posts.iter().map(|(_, body)| body).find(|body| body.contains("[codevalanche:missions.mergeHeld]")).expect("a held line");
    assert!(line.contains(r#""actions":["merge_decline"]"#), "{line}");
}

/// RV2 round 6 (V1): a hook outside the agent's copy may be the owner's own;
/// the coordinator's line never offers to leave it out.
#[test]
fn n10_u1a_rv2_v1_the_coordinator_line_offers_no_merge_without_on_the_projects_own_hooks() {
    use super::n10_s1_tests::{executable, lab, write};
    let lab = lab();
    let mine = lab.main.join(".git/hooks/pre-push");
    write(&mine, "#!/bin/sh\nexit 0\n");
    executable(&mine);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.state(), "held", "{}", lab.merge());
    let posts = lab.fake.w().posts.clone();
    let line = posts.iter().map(|(_, body)| body).find(|body| body.contains("[codevalanche:missions.mergeHeld]")).expect("a held line");
    assert!(line.contains(r#""actions":["merge_with","merge_decline"]"#), "{line}");
}
