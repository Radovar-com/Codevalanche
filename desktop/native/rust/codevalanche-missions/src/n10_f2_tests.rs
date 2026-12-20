//! n10 F2 (MANDAT-FINAL F2.1-F2.7): what an agent knows when it starts and
//! what the coordinator knows of the app. Every test reads the prompts the
//! engine really sends, so they run the same on the base (red) and here.

use super::*;

fn header_of(prompt: &str) -> &str {
    prompt.split("\n\nYour permission mode").next().unwrap_or(prompt)
}

/// Each agent's first prompt, by title, after one poll.
fn first_prompts(missions: &Missions, fake: &Fake) -> HashMap<String, String> {
    missions.tick(WS).unwrap();
    let agents = missions.store.agents(WS).unwrap();
    let w = fake.w();
    agents
        .iter()
        .filter_map(|a| {
            let start = w.started.iter().find(|(_, s)| s.role == Role::Agent && s.conversation_id == a.conversation_id)?;
            Some((a.title.clone(), start.1.prompt.clone()))
        })
        .collect()
}

fn start_titled(missions: &Missions, call: &str, agents: Value) -> Value {
    tools::call(missions, WS, call, "missions_start_agents", &args(json!({"agents": agents})))
}

/// B2-limita2 (decision 3A): there is no agent limit any more, so every agent
/// of the call already runs at once; nothing to set.
fn set_parallel(_missions: &Missions, _n: usize) {}

fn playbook_now(missions: &Missions) -> String {
    text::playbook(&missions.store.project(WS).unwrap().unwrap(), true)
}

#[test]
fn n10_f2_01_header_fixed_part_max_2000_chars() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().place = Some(("A very long project name ".repeat(20), format!("C:\\Users\\owner\\{}", "nested-folder\\".repeat(40))));
    fake.w().base = Some(("feature/".repeat(30), "0123456789ab".into()));
    // The most agents one call starts (no agent limit since B2-limita2), so
    // the last one started sees the most peers.
    let n = crate::engine::AGENTS_PER_CALL;
    set_parallel(&missions, n);
    let agents: Vec<Value> = (0..n).map(|i| json!({"title": format!("A long title for the agent number {i} that is close to the 120-character limit of a title, written out in full words"), "instructions": format!("Do part {i}.")})).collect();
    let started = start_titled(&missions, "c1", json!(agents));
    assert_eq!(started["ok"], true, "{started}");
    let prompts = first_prompts(&missions, &fake);
    assert_eq!(prompts.len(), n, "every agent started");
    for prompt in prompts.values() {
        assert!(prompt.starts_with("[Codevalanche helper agent]"), "the fixed part comes first: {prompt}");
        assert!(header_of(prompt).chars().count() <= 2_000, "{} chars", header_of(prompt).chars().count());
    }
}

#[test]
fn n10_f2_02_header_has_base_branch_and_commit() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().base = Some(("main".into(), "4f2a9c1e7b30".into()));
    start_titled(&missions, "c1", json!([{"title": "Fix it", "instructions": "Fix it.", "isolation": "worktree"}]));
    let prompt = first_prompts(&missions, &fake).remove("Fix it").unwrap();
    let header = header_of(&prompt);
    assert!(header.contains("branch main") && header.contains("4f2a9c1e7b30"), "{header}");
    assert!(header.contains("separate copy"), "{header}");
}

#[test]
fn n10_f2_03_header_lists_at_most_5_peers() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let n = crate::engine::AGENTS_PER_CALL;
    set_parallel(&missions, n);
    let agents: Vec<Value> = (0..n).map(|i| json!({"title": format!("Peer {i}"), "instructions": format!("Do part {i}.")})).collect();
    start_titled(&missions, "c1", json!(agents));
    let prompts = first_prompts(&missions, &fake);
    // The agent started last sees the n - 1 others working: 5 named, the rest counted.
    let more = format!("and {} more", n - 1 - 5);
    let last = prompts.values().map(|p| header_of(p).to_owned()).find(|h| h.contains(&more)).expect("one agent sees all its peers");
    let line = last.lines().find(|l| l.starts_with("Working now besides you:")).unwrap();
    assert_eq!(line.matches("\"Peer ").count(), 5, "{line}");
    let first = prompts.values().map(|p| header_of(p).to_owned()).filter(|h| h.contains("No other agent works on this project now.")).count();
    assert_eq!(first, 1, "the first agent works alone");
}

#[test]
fn n10_f2_04_header_says_squash_and_push_follows_the_mode() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    let prompt = first_prompts(&missions, &fake).remove("Task 0").unwrap();
    assert!(prompt.contains("at delivery the app may squash your commits into one"), "{prompt}");
    // Q2, decided by Maintainer 15 Nov 08:10: no approval promised, the mode governs.
    assert!(prompt.contains("Push and publish follow your permission mode"), "{prompt}");
    assert!(!prompt.contains("written yes"), "{prompt}");
}

#[test]
fn n10_f2_05_header_states_expected_and_report_block() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    // One runs, the second waits for it (`after`; there is no agent limit
    // since B2-limita2): its header is not written yet.
    start_titled(&missions, "c1", json!([{"title": "Task 0", "instructions": "Do part 0."}, {"title": "Task 1", "instructions": "Do part 1.", "after": ["Task 0"]}]));
    let waiting = missions.store.agents(WS).unwrap().into_iter().find(|a| a.title == "Task 1").unwrap();
    let agent = missions.store.update_agent(&waiting.agent_id, None, |a| {
        a.expected = Some("the login page accepts e-mail addresses with a plus sign".into());
        Ok(())
    }).unwrap();
    let project = missions.store.project(WS).unwrap().unwrap();
    let prompt = missions.agent_prompt(&project, &agent).unwrap();
    let header = header_of(&prompt);
    assert!(header.contains("Done means: the login page accepts e-mail addresses with a plus sign."), "{header}");
    assert!(header.contains("codevalanche-report"), "{header}");
    // Without an expected result, the title stands for it.
    let other_dir = tempfile::tempdir().unwrap();
    let (other, fake) = setup(&other_dir);
    start(&other, "c1", 1);
    let header = first_prompts(&other, &fake).remove("Task 0").map(|p| header_of(&p).to_owned()).unwrap();
    assert!(header.contains("Done means: Task 0."), "{header}");
}

#[test]
fn n10_f2_06_direct_folder_wording() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    let header = first_prompts(&missions, &fake).remove("Task 0").map(|p| header_of(&p).to_owned()).unwrap();
    assert!(header.contains("You work directly in the project folder."), "{header}");
    assert!(!header.contains("separate copy"));
}

#[test]
fn n10_f2_07_language_sentence_no_detection() {
    // Two projects, one agent each, so nothing differs but the task.
    let first_of = |title: &str, task: &str| {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        start_titled(&missions, "c1", json!([{"title": title, "instructions": task}]));
        first_prompts(&missions, &fake).remove(title).unwrap()
    };
    let ro = first_of("Romanian", "Repară butonul de export pe Safari.");
    let en = first_of("English", "Fix the export button on Safari.");
    assert!(ro.contains(text::LANGUAGE_SENTENCE), "{ro}");
    // SOL-24n 0024: the sentence names the words that set the language, and only those.
    assert!(text::LANGUAGE_SENTENCE.contains("task's instructions") && text::LANGUAGE_SENTENCE.contains("titles, file names and code do not set it"));
    // The same prompt but for the task (and the title in "done means"): no language is detected.
    let strip = |p: &str, task: &str, title: &str| p.replace(task, "<task>").replace(title, "<title>");
    assert_eq!(strip(&ro, "Repară butonul de export pe Safari.", "Romanian"), strip(&en, "Fix the export button on Safari.", "English"));
}

#[test]
fn n10_f2_08_playbook_within_budget() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let project = missions.store.project(WS).unwrap().unwrap();
    // Count the standing instructions actually sent, including the watch rules.
    let playbook = missions.playbook(&project, true);
    let overhead = playbook.len() - project.settings.goal.len();
    // 4 000: the short text plus the rules it must keep (n10_f2_09), and since
    // 1.1.73.6 the owner's clock, ending the turn after a start and recording
    // the Coordinator's own check (retest 23 Nov 2026). 4 300 since Sol's test
    // of 24 Nov 2026 (item 5): the Coordinator hands every change to an agent.
    assert!(overhead <= 4_300, "{overhead} bytes beyond the owner's goal");
}

/// 17 Nov 2026: the shortened playbook had lost these. The app's merge never
/// pushes, a finished agent is checked, the app wakes the Coordinator (no
/// polling), results are never invented, active work is stopped only by the owner.
#[test]
fn n10_f2_09_short_playbook_keeps_its_rules() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let project = missions.store.project(WS).unwrap().unwrap();
    // The long playbook, kept behind its switch; the short text has its own check of these rules.
    let playbook = missions.playbook_as(&project, true, false);
    assert!(playbook.contains("The app never pushes. Do not merge or push on its behalf."));
    assert!(playbook.contains(text::PERMISSION_RULES));
    for rule in ["check its work", "never pushes", "do not poll", "never invent results", "Ask the owner before stopping active work"] {
        assert!(playbook.contains(rule), "{rule}: {playbook}");
    }
}

#[test]
fn n10_f2_09_playbook_names_existing_abilities() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let playbook = playbook_now(&missions);
    for ability in ["Undo", "automations", "DECISIONS", "missions_verify_agent", "missions_remember"] {
        assert!(playbook.contains(ability), "{ability}");
    }
    assert!(playbook.contains("What the app already does"), "the abilities are named as the app's own");
}

#[test]
fn n10_f2_10_model_sheet_from_matrix() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let model = |id: &str, harness: &str, source: &str| {
        json!({"id": format!("p:{id}"), "label": id, "providerStatus": "ready", "modelSource": {"kind": source},
            "modelChoice": {"connectionId": "conn", "driverId": "d", "modelId": id, "harnessId": harness},
            "harnessAvailability": [{"harnessId": harness, "executable": true}], "reasoningEfforts": []})
    };
    let feed = json!({"models": [model("claude-x", "claude-code", "subscription"), model("codex-x", "codex", "subscription"),
            model("gemini-x", "gemini-cli", "gemini-cli"), model("local-x", "opencode", "local")],
        "connections": [{"connectionId": "conn", "driverId": "d", "status": {"kind": "runnable"}}]});
    let modes = |_: &str| vec!["controlled", "automatic", "autonomous"];
    fake.w().models = crate::resources::inventory(&json!({"tenantId": "t", "principalId": "o", "projectId": WS}), &feed, "controlled", &modes).1;
    let listed = tools::call(&missions, WS, "c1", "missions_list_models", &args(json!({})));
    let rows = listed["models"].as_array().unwrap_or_else(|| panic!("{listed}"));
    let row = |id: &str| rows.iter().find(|r| r["model"] == format!("p:{id}")).unwrap_or_else(|| panic!("{id}: {listed}")).clone();
    assert_eq!((row("claude-x")["takesCorrections"].clone(), row("claude-x")["reportsBackgroundTasks"].clone()), (json!("yes"), json!("yes")));
    assert_eq!((row("codex-x")["takesCorrections"].clone(), row("codex-x")["reportsBackgroundTasks"].clone()), (json!("yes"), json!("no")));
    assert_eq!(row("gemini-x")["takesCorrections"], "no");
    assert_eq!(row("local-x")["takesCorrections"], "unknown", "nothing measured is said as unknown, never guessed");
    assert_eq!(row("local-x")["runsOn"], "device");
    assert_eq!(row("codex-x")["runsOn"], "cloud");
    for r in rows {
        assert!(r.get("recommended").is_none() && r.get("recommendation").is_none(), "the app never recommends a model");
    }
}

#[test]
fn n10_f2_11_playbook_has_continue_and_small_task_rules() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let playbook = playbook_now(&missions);
    assert!(playbook.contains("Continue the existing agent") && playbook.contains("start a new agent when the expected result is different"), "{playbook}");
    // Sol 24 Nov 2026, item 5: the Coordinator hands work to agents and sums
    // up, like a Claude project's coordinator; it never makes a change itself.
    assert!(!playbook.contains("make it yourself"), "{playbook}");
    assert!(playbook.contains("even in one file, goes to an agent"), "{playbook}");
    assert!(playbook.contains("You have no tool that edits files or runs commands"), "{playbook}");
    assert!(playbook.contains("When no agent can start, tell the owner what to connect"), "{playbook}");
    assert!(playbook.contains("after a restart, message the agent instead of finishing its work"), "{playbook}");
    assert!(!playbook.contains("one or two sentences"), "F2.5: the old rule is gone");
    assert!(playbook.contains("as long as the owner asks when they ask for explanations"));
    assert!(!text::WAKE_TRAILER.contains("one or two sentences"));
}

/// Native rule (Maintainer, 15 Nov 2026; integrator): no text an agent or the
/// coordinator receives asks for the owner's own written yes for a push or
/// a publish, and none tells them never to push.
#[test]
fn n10_f2_contract_no_text_asks_for_a_written_yes_to_push_or_publish() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    let mut texts: Vec<(String, String)> = first_prompts(&missions, &fake).into_iter().map(|(t, p)| (format!("agent {t}"), p)).collect();
    texts.push(("playbook".into(), playbook_now(&missions)));
    texts.push(("wake trailer".into(), text::WAKE_TRAILER.into()));
    texts.push(("watch trailer".into(), crate::watch::WATCH_TRAILER.into()));
    texts.push(("restart".into(), text::RESTART_PROMPT.into()));
    texts.push(("catalog".into(), include_str!("../../codevalanche-claude-permission-bridge/src/catalog.json").into()));
    for (name, text) in texts {
        let lower = text.to_lowercase();
        for forbidden in ["written yes", "never merge or push", "push needs", "push requires", "publishing, sending anything outside the app) need"] {
            assert!(!lower.contains(forbidden), "{name} still says \"{forbidden}\"");
        }
    }
}
