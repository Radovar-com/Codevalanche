//! 1.1.82, point 4 (8 Dec 2026): the Coordinator's short text, on trial
//! beside the playbook. It describes the place in four paragraphs and gives
//! no orders; what the playbook's rules protected is still said, as facts.

use serde_json::json;

use crate::engine_tests::{setup, WS};
use crate::resources::Entry;
use crate::short_text as text;

fn words(text: &str) -> usize {
    text.split_whitespace().count()
}

fn entry(model: &str, location: &str) -> Entry {
    Entry {
        candidate_ref: format!("ref-{model}"),
        model_id: model.into(),
        model_choice: json!({"modelId": model, "harnessId": "fixture"}),
        allowed: true,
        efforts: vec![],
        default_effort: None,
        fast: None,
        summary: json!({"model": {"label": model}, "billing": {"kind": "local"}, "inferenceLocation": location}),
    }
}

#[test]
fn the_short_text_is_four_paragraphs_of_facts_and_about_half_the_playbook() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let project = missions.store.project(WS).unwrap().unwrap();
    assert_eq!(text::SHORT_CORE.lines().count(), 4, "who it is, its tools, what a wake shows, how work ends");
    assert!(words(text::SHORT_CORE) <= 260, "{} words", words(text::SHORT_CORE));
    let (old, new) = (missions.playbook_as(&project, true, false), missions.playbook_as(&project, true, true));
    assert!(words(&new) * 100 <= words(&old) * 65, "{} words against {}", words(&new), words(&old));
    let fixed = [text::SHORT_CORE, text::SHORT_OWNER_WRITING, text::SHORT_PERMISSIONS, text::SHORT_ON_DEVICE].join("\n").to_lowercase();
    for order in ["never", "do not", "don't", "must", "always", "forbidden"] {
        assert!(!fixed.contains(order), "the short text gives an order: \"{order}\"");
    }
    assert!(new.starts_with("[Codevalanche project coordinator]\n") && new.contains("Build the shop."));
    assert!(new.contains("docs/project-memory/") && new.contains("Owner's clock: UTC"));
}

/// The five rules a shortened playbook once lost (`n10_f2_09`, 17 Nov 2026),
/// and the two probes behind the playbook's oldest lines.
#[test]
fn the_short_text_still_says_what_the_playbooks_rules_protected() {
    let core = text::SHORT_CORE;
    for (rule, fact) in [
        ("a finished agent is checked", "once you check it and record the check with missions_verify_agent"),
        ("the app's merge never pushes", "merges it locally and pushes nothing"),
        ("the app wakes the Coordinator, no polling", "a turn that started agents can end; waiting inside it holds the owner's chat"),
        ("results are never invented", "what you tell the owner about a result is what you read in it"),
        ("active work is stopped only by the owner", "stopping work in flight"),
        ("the owner's choice is a card with a recommendation", "missions_ask_owner asks them, with your recommendation"),
        ("every change goes to an agent", "so every change goes through an agent"),
        ("helpers only through Missions (probe S5, 1.1.46)", "A helper started any other way is invisible to the app and the owner"),
    ] {
        assert!(core.contains(fact), "{rule}: {core}");
    }
    assert!(text::SHORT_OWNER_WRITING.contains("in the language of the owner's latest message"));
    assert!(!["English", "Romanian", "Portuguese"].iter().any(|language| text::SHORT_OWNER_WRITING.contains(language)));
}

/// 1.1.82.1 (Anthropic, "Unhobbling agent harnesses", 8 Dec 2026): the lines
/// that close every wake are facts too, with no order words or boosters; the
/// summary's shape and the watch's boundary are still there.
#[test]
fn the_wake_trailers_give_facts_not_orders() {
    for (name, trailer) in [("wake", crate::text::WAKE_TRAILER), ("watch", crate::watch::WATCH_TRAILER)] {
        let lower = trailer.to_lowercase();
        for order in ["never", "do not", "don't", "must", "always", "important", "critical"] {
            assert!(!lower.contains(order), "the {name} trailer gives an order: \"{order}\": {trailer}");
        }
        assert!(trailer.starts_with("This message is from the app, not the owner."), "{trailer}");
    }
    let wake = crate::text::WAKE_TRAILER;
    assert!(wake.contains("does not see the agents' reports") && wake.contains("a status line, then bold groups"), "{wake}");
    let watch = crate::watch::WATCH_TRAILER;
    assert!(watch.contains("is for when the owner asks") && watch.contains("starting agents"), "{watch}");
}

#[test]
fn only_a_coordinator_on_a_model_of_this_computer_gets_the_working_order() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let project = missions.store.project(WS).unwrap().unwrap();
    let model = project.model_id.clone().unwrap();
    fake.w().models = vec![entry(&model, "cloud"), entry("other/local", "device")];
    let cloud = missions.playbook_as(&project, true, true);
    assert!(!cloud.contains(text::SHORT_ON_DEVICE), "{cloud}");
    fake.w().models = vec![entry(&model, "device")];
    let local = missions.playbook_as(&project, true, true);
    assert!(local.ends_with(text::SHORT_ON_DEVICE), "{local}");
    assert_eq!(local.strip_suffix(text::SHORT_ON_DEVICE).unwrap().trim_end(), cloud, "one core for every model, plus the add-on");
    // The playbook itself is as before, whatever the model.
    assert!(!missions.playbook_as(&project, true, false).contains(text::SHORT_ON_DEVICE));
}

#[test]
fn without_a_switch_the_coordinator_gets_the_short_text() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let project = missions.store.project(WS).unwrap().unwrap();
    assert!(std::env::var(crate::watch::COORDINATOR_TEXT_ENV).is_err(), "the test run does not set the switch");
    let sent = missions.playbook(&project, true);
    assert_eq!(sent, missions.playbook_as(&project, true, true));
    assert!(sent.contains(text::SHORT_CORE) && !sent.contains("You coordinate like a Claude project's coordinator"), "{sent}");
    // The playbook is still whole behind the switch, for one release.
    let full = missions.playbook_as(&project, true, false);
    assert!(full.contains("You coordinate like a Claude project's coordinator") && full.ends_with(crate::watch::WATCH_RULES));
}
