//! CONTRACT-rust (n10-NATIV, Maintainer, 15 Nov 2026): Maintainer's rules where the
//! Coordinator's engine decides, one test per rule, named after it. Beside
//! `codevalanche-agent-runtime` (full access, push, cards, effort to the
//! CLI), `codevalanche-agent-process` (Stop), src-tauri (full access in a
//! project with an authorized folder) and CONTRACT-ui.
//!
//! `cargo test -p codevalanche-missions --lib n10_maintainer_rules`.
//!
//! A test here may be red only for a rule whose package is not in p2 yet;
//! its doc and its message name that package.

use super::*;
use crate::turns::TurnOrigin;

fn verification(lab: &super::n10_s1_tests::Lab) -> String {
    lab.missions.agent_dimensions(WS, &lab.id).unwrap().verification
}

fn run_of(lab: &super::n10_s1_tests::Lab) -> Option<String> {
    lab.missions.store.agent(&lab.id).unwrap().unwrap().run_id
}

/// Rule: a message does not void a check; only changed files do (Maintainer,
/// 15 Nov 2026, 07:28Z). An agent in its own git checkout passed; then the
/// Coordinator writes to it, and the owner writes to it, and each turn ends
/// with no file changed: the check is still `passed`. A file it changes in
/// a later turn does make the check stale (the guard is not just "never").
/// RED until B1-A1-revert v2 is in p2 (the integrator brings both together).
#[test]
fn n10_maintainer_rules_a_message_does_not_void_a_check() {
    let lab = super::n10_s1_tests::lab();
    // The agent keeps its own copy (it holds work the owner has not merged
    // yet), so the copy whose files are compared is the same before and after.
    lab.fake.w().changed_worktrees.push(lab.wt.to_str().unwrap().to_owned());
    let passed = lab.pass();
    assert_eq!(passed["ok"], true, "{passed}");
    assert_eq!(verification(&lab), "passed", "precondition");
    // The Coordinator's message: a new turn of the agent, to its end.
    let sent = tools::call(&lab.missions, WS, "m1", "missions_message_agent", &args(json!({"agent": lab.id, "message": "Also tell me how many tests ran."})));
    assert_eq!(sent["ok"], true, "{sent}");
    lab.missions.tick(WS).unwrap();
    let run = run_of(&lab).expect("the message started a turn");
    assert_ne!(run, "run_1", "a new turn");
    lab.fake.set(&run, Phase::Finished, "42 tests ran.", 3);
    lab.missions.tick(WS).unwrap();
    assert_eq!(verification(&lab), "passed",
        "regula lui Maintainer: mesajul Coordonatorului nu anulează verificarea (nicio schimbare de fișiere); vine cu B1-A1-revert v2");
    // The owner's own message in the agent's conversation, to its end.
    let conversation = lab.missions.store.agent(&lab.id).unwrap().unwrap().conversation_id;
    lab.missions.on_agent_turn_started(WS, &conversation, "owner-run", TurnOrigin::Owner, None).unwrap();
    lab.missions.on_agent_turn_finished(WS, &conversation, "owner-run", crate::turns::TurnEnd::Finished, "Thanks.", None, None, None, json!({})).unwrap();
    lab.missions.tick(WS).unwrap();
    assert_eq!(verification(&lab), "passed",
        "regula lui Maintainer: mesajul proprietarului nu anulează verificarea (nicio schimbare de fișiere); vine cu B1-A1-revert v2");
    // Changed files do: the next turn edits one.
    let sent = tools::call(&lab.missions, WS, "m2", "missions_message_agent", &args(json!({"agent": lab.id, "message": "Fix the typo."})));
    assert_eq!(sent["ok"], true, "{sent}");
    lab.missions.tick(WS).unwrap();
    let run = run_of(&lab).expect("a turn");
    std::fs::write(lab.wt.join("src/a.rs"), "fn a() { 3 }\n").unwrap();
    lab.fake.set(&run, Phase::Finished, "Fixed.", 4);
    lab.missions.tick(WS).unwrap();
    assert_eq!(verification(&lab), "stale", "a changed file makes the check stale");
}

fn start(missions: &Missions, call: &str, agents: Value) -> Value {
    tools::call(missions, WS, call, "missions_start_agents", &args(json!({ "agents": agents })))
}

fn working(missions: &Missions) -> usize {
    missions.store.agents(WS).unwrap().iter().filter(|a| a.state == AgentState::Working).count()
}

/// Rule: no agent cap (Maintainer's decision 3A, 15 Nov 2026; B2-limita2). Every
/// agent the Coordinator starts works at once: no limit per project, none
/// across the PC (`n10_nativ_five_agents_start_at_once_on_the_pc`), and
/// none is refused or queued for a count. A call takes at most 8 agents; the
/// Coordinator makes another call for more, and those start too.
#[test]
fn n10_maintainer_rules_no_agent_cap() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let many = |tag: &str| Value::Array((0..8).map(|i| json!({"title": format!("{tag} {i}"), "instructions": format!("Part {i}.")})).collect());
    for (call, tag) in [("call_cap_1", "First"), ("call_cap_2", "More")] {
        let answer = start(&missions, call, many(tag));
        assert_eq!(answer["ok"], true, "{answer}");
    }
    missions.tick(WS).unwrap();
    let agents = missions.store.agents(WS).unwrap();
    assert_eq!(agents.len(), 16, "every agent asked for exists");
    let held: Vec<(String, AgentState)> = agents.iter().filter(|a| a.state != AgentState::Working).map(|a| (a.title.clone(), a.state)).collect();
    assert!(held.is_empty(), "regula lui Maintainer (3A): toți cei 16 lucrează deodată; ținuți: {held:?}");
    assert_eq!(working(&missions), 16);
}

/// Rule: never force or lower an agent's reasoning effort. The effort the
/// Coordinator names is the one its runs use; none named is the model's own
/// default, never one the app picks. (To the CLI: the runtime's
/// `n10_maintainer_rules_no_effort_override`.)
#[test]
fn n10_maintainer_rules_no_effort_override_in_missions() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = super::agent_models::with_models(&dir);
    for (call, model, effort) in [("e1", "luna", Some("high")), ("e2", "luna", Some("low")), ("e3", "sonnet", Some("high")), ("e4", "luna", None)] {
        let mut agent = json!({"title": format!("Effort {call}"), "instructions": "Work.", "model": model});
        if let Some(effort) = effort {
            agent["effort"] = json!(effort);
        }
        let answer = start(&missions, call, json!([agent]));
        assert_eq!(answer["ok"], true, "{answer}");
        let id = answer["agents"][0]["id"].as_str().unwrap().to_owned();
        let project = missions.store.project(WS).unwrap().unwrap();
        let target = &project.settings.agent_targets[&id];
        assert_eq!(target.get("reasoningEffort").and_then(Value::as_str), effort, "{model} {effort:?}: {target}");
    }
}

/// Rule: the model the owner picked is the one that runs; the app never
/// swaps it (the composer selector itself: CONTRACT-ui). An agent with no
/// model of its own runs the one the owner chose for all agents; one the
/// Coordinator named runs that one.
#[test]
fn n10_maintainer_rules_model_selector_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = super::agent_models::with_models(&dir);
    let owners = json!({"selectedModelId": "claude:claude-haiku-5-5", "modelChoice": {"connectionId": "conn_claude", "driverId": "anthropic-cli", "modelId": "claude-haiku-5-5", "harnessId": "claude-code"}});
    let chosen = owners.clone();
    missions.store.update_project(WS, move |p| {
        p.settings.agent_default_target = Some(chosen.clone());
        Ok(())
    }).unwrap();
    let answer = start(&missions, "m1", json!([{"title": "Plain", "instructions": "Work."}, {"title": "Named", "instructions": "Work.", "model": "codex:gpt-6-luna"}]));
    assert_eq!(answer["ok"], true, "{answer}");
    let project = missions.store.project(WS).unwrap().unwrap();
    let conversation = |title: &str| missions.store.agents(WS).unwrap().into_iter().find(|a| a.title == title).unwrap().conversation_id;
    assert_eq!(missions.agent_target(&project, &conversation("Plain")), Some(owners), "the owner's choice for all agents");
    let named = missions.agent_target(&project, &conversation("Named")).unwrap();
    assert_eq!(named["selectedModelId"], "codex:gpt-6-luna", "{named}");
    assert_eq!(named["modelChoice"]["modelId"], "gpt-6-luna", "{named}");
}

/// Rule: never show money. What the Coordinator reads about models and its
/// own tools' texts (and can repeat to the owner) name no price, cost,
/// amount or way of paying ("pay per use"), only tokens and the plan.
#[test]
fn n10_maintainer_rules_no_money() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = super::agent_models::with_models(&dir);
    let listed = tools::call(&missions, WS, "money", "missions_list_models", &args(json!({})));
    assert_eq!(listed["ok"], true, "{listed}");
    fn money_words(s: &str) -> bool {
        let lower = s.to_lowercase();
        s.chars().any(|c| matches!(c, '$' | '€' | '£' | '¥'))
            || ["usd", "eur ", "pay per use", "pay-per-use", "price", "cost", "dollar", "cents", "billed", "credit", "cheap", "free of charge"].iter().any(|w| lower.contains(w))
    }
    fn walk(value: &Value, path: &str, found: &mut Vec<String>) {
        let money_key = |k: &str| {
            let k = k.to_ascii_lowercase();
            ["price", "cost", "usd", "eur", "amount", "dollar", "cents", "currency"].iter().any(|w| k.contains(w))
        };
        match value {
            Value::Object(map) => {
                for (k, v) in map {
                    if money_key(k) {
                        found.push(format!("{path}.{k}"));
                    }
                    walk(v, &format!("{path}.{k}"), found);
                }
            }
            Value::Array(items) => items.iter().enumerate().for_each(|(i, v)| walk(v, &format!("{path}[{i}]"), found)),
            // A tool's input pattern is a regular expression: its `$` ends the text, it is no currency.
            Value::String(s) if !path.ends_with(".pattern") && money_words(s) => found.push(format!("{path} = {s}")),
            _ => {}
        }
    }
    let mut found = vec![];
    walk(&listed, "", &mut found);
    // Also the Coordinator's own tool texts (catalog) and every model row's name, as it would say them.
    let catalog: Value = serde_json::from_str(include_str!("../../codevalanche-claude-permission-bridge/src/catalog.json")).unwrap();
    walk(&catalog["missions"], "catalog", &mut found);
    // A name two ways of paying share says which account each uses (Maintainer, 14 Nov 2026), in words with no money.
    walk(&json!(crate::models::listed(&super::agent_models::crowded_entries(0))), "shared names", &mut found);
    let project = missions.store.project(WS).unwrap().unwrap();
    for with_tools in [true, false] {
        walk(&json!(crate::text::playbook(&project, with_tools)), "playbook", &mut found);
    }
    assert!(found.is_empty(), "money in what the Coordinator reads: {found:?}");
}
