//! A helper agent on a model of its own: the coordinator names it, the app
//! finds it among what it can run, and every run of that agent uses it.

use super::*;
use crate::models::{listed, pick};
use crate::resources::{inventory, Entry};

fn modes(harness: &str) -> Vec<&'static str> {
    match harness {
        "claude-code" | "codex" => vec!["controlled", "automatic", "autonomous"],
        _ => vec![],
    }
}

/// What the reference system offered on 9 Nov 2026, in small: two Claude models,
/// the cheap GPT one, and a model whose tool is not installed.
fn entries() -> Vec<Entry> {
    let model = |id: &str, label: &str, connection: &str, driver: &str, name: &str, harness: &str, executable: bool, efforts: Value| {
        json!({"id": id, "label": label, "providerStatus": "ready", "modelSource": {"kind": "subscription"},
            "modelChoice": {"connectionId": connection, "driverId": driver, "modelId": name, "harnessId": harness},
            "harnessAvailability": [{"harnessId": harness, "executable": executable, "reason": if executable { Value::Null } else { json!("absent") }}],
            "reasoningEfforts": efforts})
    };
    let feed = json!({
        "models": [
            model("claude:claude-sonnet-5-5", "Sonnet 5.5", "conn_claude", "anthropic-cli", "claude-sonnet-5-5", "claude-code", true, json!(["low", "high"])),
            model("claude:claude-haiku-5-5", "Haiku 5.5", "conn_claude", "anthropic-cli", "claude-haiku-5-5", "claude-code", true, json!([])),
            model("codex:gpt-6-luna", "GPT-6 Luna", "conn_codex", "codex", "gpt-6-luna", "codex", true, json!(["low", "medium", "high"])),
            model("claude:claude-old", "Old Claude", "conn_claude", "anthropic-cli", "claude-old", "claude-code", false, json!([])),
        ],
        "connections": [
            {"connectionId": "conn_claude", "driverId": "anthropic-cli", "status": {"kind": "runnable"}},
            {"connectionId": "conn_codex", "driverId": "codex", "status": {"kind": "runnable"}}
        ]
    });
    inventory(&json!({"tenantId": "t", "principalId": "o", "projectId": WS}), &feed, "controlled", &modes).1
}

#[test]
fn the_coordinator_names_a_model_by_id_name_label_or_one_word() {
    let entries = entries();
    for wanted in ["codex:gpt-6-luna", "gpt-6-luna", "GPT-6 Luna", "luna", " Luna "] {
        let target = pick(&entries, wanted, None, None).unwrap_or_else(|e| panic!("{wanted}: {}", e.message));
        assert_eq!(target.model_id, "codex:gpt-6-luna", "{wanted}");
        assert_eq!(target.model_choice["harnessId"], "codex");
        assert_eq!(target.reasoning_effort, None, "the model's own default");
    }
    assert_eq!(pick(&entries, "haiku", None, None).unwrap().model_id, "claude:claude-haiku-5-5");
}

#[test]
fn a_word_that_fits_no_model_or_several_is_refused_with_the_choices() {
    let entries = entries();
    let several = pick(&entries, "claude", None, None).unwrap_err().message;
    assert!(several.contains("fits more than one model") && several.contains("claude:claude-haiku-5-5") && several.contains("claude:claude-sonnet-5-5"), "{several}");
    let none = pick(&entries, "gemini", None, None).unwrap_err().message;
    assert!(none.contains("No model the app can run now is called \"gemini\"") && none.contains("codex:gpt-6-luna"), "{none}");
    let absent = pick(&entries, "Old Claude", None, None).unwrap_err().message;
    assert!(absent.contains("cannot run agents right now: its tool or account is not ready."), "{absent}");
    assert!(!absent.contains("claude:claude-old,"), "a model that cannot run is not offered: {absent}");
    assert!(pick(&entries, "  ", None, None).is_err());
}

#[test]
fn an_effort_must_be_one_the_model_offers() {
    let entries = entries();
    assert_eq!(pick(&entries, "luna", Some("low"), None).unwrap().reasoning_effort.as_deref(), Some("low"));
    let unknown = pick(&entries, "luna", Some("max"), None).unwrap_err().message;
    assert!(unknown.contains("does not offer the effort \"max\"") && unknown.contains("low, medium, high"), "{unknown}");
    let none = pick(&entries, "haiku", Some("low"), None).unwrap_err().message;
    assert!(none.contains("has no effort setting"), "{none}");
}

#[test]
fn the_list_holds_only_what_can_run_by_name() {
    let rows = listed(&entries());
    let names: Vec<&str> = rows.iter().map(|r| r["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["GPT-6 Luna", "Haiku 5.5", "Sonnet 5.5"]);
    assert_eq!(rows[0], json!({"model": "codex:gpt-6-luna", "name": "GPT-6 Luna", "tool": "codex", "efforts": ["low", "medium", "high"],
        "billing": "subscription", "runsOn": "cloud", "takesCorrections": "yes", "reportsBackgroundTasks": "no"}));
}

pub(super) fn crowded_entries(count: usize) -> Vec<Entry> {
    let mut all = entries();
    let sonnet = all.iter().find(|entry| entry.model_id == "claude:claude-sonnet-5-5").unwrap().clone();
    for index in 0..count {
        let mut entry = sonnet.clone();
        entry.model_id = format!("anthropic:catalog-{index:03}");
        entry.model_choice["modelId"] = json!(format!("catalog-{index:03}"));
        entry.summary["model"]["label"] = json!(format!("A catalog model {index:03}"));
        entry.summary["billing"]["kind"] = json!("metered");
        entry.candidate_ref = format!("catalog-{index:03}");
        all.push(entry);
    }
    let mut metered_sonnet = sonnet.clone();
    metered_sonnet.model_id = "anthropic:claude-sonnet-5-5".into();
    metered_sonnet.summary["billing"]["kind"] = json!("metered");
    metered_sonnet.candidate_ref = "metered-sonnet".into();
    all.push(metered_sonnet);
    let mut same_model_other_account = sonnet;
    same_model_other_account.candidate_ref = "sonnet-other-account".into();
    same_model_other_account.model_choice["connectionId"] = json!("conn_claude_other");
    all.push(same_model_other_account);
    // Re-enter through the real inventory: these are feed-valid runnable
    // choices, rather than tests manually granting an Entry's allowed bit.
    let models: Vec<Value> = all.iter().map(|entry| json!({"id":entry.model_id,"label":entry.summary["model"]["label"],
        "providerStatus":"ready","modelSource":{"kind":if entry.summary["billing"]["kind"] == "metered" { "api-key" } else { "subscription" }},
        "modelChoice":entry.model_choice,"reasoningEfforts":entry.efforts,
        "harnessAvailability":[{"harnessId":entry.model_choice["harnessId"],"executable":entry.allowed}]})).collect();
    let mut connections: Vec<Value> = vec![];
    for entry in &all {
        let connection = json!({"connectionId":entry.model_choice["connectionId"],"driverId":entry.model_choice["driverId"],"status":{"kind":"runnable"}});
        if !connections.contains(&connection) { connections.push(connection) }
    }
    inventory(&json!({"tenantId":"t","principalId":"o","projectId":WS}), &json!({"models":models,"connections":connections}), "controlled", &modes).1
}

#[test]
fn a_catalog_larger_than_twenty_four_keeps_both_subscription_and_metered_sonnet() {
    let all = crowded_entries(30);
    let rows = listed(&all);
    assert_eq!(rows.len(), 34, "all unique runnable model/tool pairs, without the old alphabetical cut at 24");
    assert!(rows.iter().any(|row| row["model"] == "claude:claude-sonnet-5-5" && row["billing"] == "subscription"));
    assert!(rows.iter().any(|row| row["model"] == "anthropic:claude-sonnet-5-5" && row["billing"] == "metered"));
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = with_models(&dir);
    fake.w().models = all;
    let result = tools::call(&missions, WS, "catalog", "missions_list_models", &args(json!({})));
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["models"].as_array().unwrap().len(), 34);
    assert_eq!(result["total"], 34);
    assert_eq!(result["nextCursor"], Value::Null);
}

#[test]
fn large_model_lists_page_every_runnable_choice_and_refuse_a_cursor_after_the_catalog_changes() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = with_models(&dir);
    fake.w().models = crowded_entries(140);
    let mut result = tools::call(&missions, WS, "catalog", "missions_list_models", &args(json!({})));
    let first_cursor = result["nextCursor"].as_str().expect("a bounded page exposes its continuation").to_owned();
    let mut collected = vec![];
    for _ in 0..4 {
        assert_eq!(result["ok"], true, "{result}");
        let page = result["models"].as_array().unwrap();
        assert!(page.len() <= 64, "tool output stays bounded");
        assert_eq!(result["total"], 144);
        collected.extend(page.iter().cloned());
        let Some(cursor) = result["nextCursor"].as_str() else { break };
        result = tools::call(&missions, WS, "next-catalog", "missions_list_models", &args(json!({"cursor": cursor})));
    }
    // n10 I4: the rows the tool pages carry their measured history too.
    assert_eq!(collected, missions.models(WS).unwrap(), "following all cursors yields every runnable choice once, including Sonnet after many earlier rows");
    fake.w().models = crowded_entries(141);
    let stale = tools::call(&missions, WS, "stale-catalog", "missions_list_models", &args(json!({"cursor": first_cursor})));
    assert_eq!(stale["ok"], false, "a changing catalog must not silently skip rows: {stale}");
    assert!(stale["error"].as_str().unwrap().contains("Read the list again"));
    for bad in [json!({"cursor": 4}), json!({"cursor": "made-up-cursor"})] {
        assert_eq!(tools::call(&missions, WS, "bad-catalog", "missions_list_models", &args(bad))["ok"], false);
    }
}

pub(super) fn with_models(dir: &tempfile::TempDir) -> (Missions, Fake) {
    let (missions, fake) = setup(dir);
    fake.w().models = entries();
    (missions, fake)
}

/// Owner, 9 Nov 2026, 16:18 UTC: "delegate an agent on Luna" started a Sonnet
/// agent named "Luna".
#[test]
fn an_agent_started_with_a_model_keeps_it_and_the_others_keep_the_coordinators() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = with_models(&dir);
    let agents = json!([
        {"title": "Read the project", "instructions": "Read and explain.", "model": "luna", "effort": "low"},
        {"title": "Fix the bug", "instructions": "Fix it."}
    ]);
    let started = tools::call(&missions, WS, "call_1", "missions_start_agents", &args(json!({"agents": agents})));
    assert_eq!(started["ok"], true, "{started}");
    assert_eq!(started["agents"][0]["model"], "codex:gpt-6-luna");
    assert!(started["agents"][1].get("model").is_none(), "no model of its own: the coordinator's");

    let project = missions.store.project(WS).unwrap().unwrap();
    let rows = missions.store.agents(WS).unwrap();
    let reader = rows.iter().find(|a| a.title == "Read the project").unwrap();
    let fixer = rows.iter().find(|a| a.title == "Fix the bug").unwrap();
    let target = missions.agent_target(&project, &reader.conversation_id).expect("the reader's model");
    assert_eq!(target["selectedModelId"], "codex:gpt-6-luna");
    assert_eq!(target["modelChoice"]["harnessId"], "codex");
    assert_eq!(target["reasoningEffort"], "low");
    assert_eq!(missions.agent_target(&project, &fixer.conversation_id), None);
    assert_eq!(missions.agent_target(&project, "cwc_coord"), None, "the coordinator is no agent");

    // The provider replays the call with another model: the first choice stays.
    let replay = json!([{"title": "Read the project", "instructions": "Read and explain.", "model": "haiku"}, {"title": "Fix the bug", "instructions": "Fix it."}]);
    let again = tools::call(&missions, WS, "call_1", "missions_start_agents", &args(json!({"agents": replay})));
    assert_eq!(again["agents"][0]["model"], "codex:gpt-6-luna");
    assert_eq!(missions.store.agents(WS).unwrap().len(), 2);
}

#[test]
fn a_model_the_app_cannot_run_starts_nothing_and_says_which_it_can() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = with_models(&dir);
    let unknown = tools::call(&missions, WS, "c1", "missions_start_agents", &args(json!({"agents": [{"title": "A", "instructions": "x", "model": "gemini"}]})));
    assert_eq!(unknown["ok"], false);
    assert!(unknown["error"].as_str().unwrap().contains("codex:gpt-6-luna"), "{unknown}");
    let effort_alone = tools::call(&missions, WS, "c2", "missions_start_agents", &args(json!({"agents": [{"title": "A", "instructions": "x", "effort": "low"}]})));
    assert!(effort_alone["error"].as_str().unwrap().contains("effort goes with model"), "{effort_alone}");
    let not_text = tools::call(&missions, WS, "c3", "missions_start_agents", &args(json!({"agents": [{"title": "A", "instructions": "x", "model": 5}]})));
    assert_eq!(not_text["error"], "model must be text.");
    assert!(missions.store.agents(WS).unwrap().is_empty());
    assert_eq!(fake.started_len(), 0);

    // A start that is refused after the model was found keeps no choice behind.
    let too_long = tools::call(&missions, WS, "c4", "missions_start_agents", &args(json!({"agents": [{"title": "x".repeat(121), "instructions": "x", "model": "luna"}]})));
    assert_eq!(too_long["ok"], false);
    assert!(missions.store.project(WS).unwrap().unwrap().settings.agent_targets.is_empty());
}

#[test]
fn the_coordinator_can_list_the_models_and_the_playbook_says_how_to_choose() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = with_models(&dir);
    let listed = tools::call(&missions, WS, "c", "missions_list_models", &args(json!({})));
    assert_eq!(listed["ok"], true, "{listed}");
    assert_eq!(listed["models"].as_array().unwrap().len(), 3);
    assert_eq!(listed["models"][0]["model"], "codex:gpt-6-luna");
    assert!(tools::is_tool("missions_list_models"));
    let playbook = text::playbook(&missions.store.project(WS).unwrap().unwrap(), true);
    assert!(playbook.contains("missions_list_models") && playbook.contains("lighter, faster model"));
    assert!(playbook.contains("when the owner names a model for an agent, use that one"));
}

#[test]
fn settings_written_by_an_older_build_read_with_no_agent_models_and_new_ones_stay_hidden_when_empty() {
    let old: Settings = serde_json::from_value(json!({"goal": "Build", "maxParallel": 2})).unwrap();
    assert!(old.agent_targets.is_empty());
    assert!(serde_json::to_value(&old).unwrap().get("agentTargets").is_none(), "an older build reads the same settings back");
    let mut chosen = old.clone();
    chosen.agent_targets.insert("agent_1".into(), json!({"selectedModelId": "codex:gpt-6-luna"}));
    let back: Settings = serde_json::from_value(serde_json::to_value(&chosen).unwrap()).unwrap();
    assert_eq!(back, chosen);
}

#[test]
fn a_known_model_that_cannot_run_says_why_and_that_none_can() {
    let mut loading = entries();
    for entry in &mut loading {
        entry.allowed = false;
        entry.summary["workerDispatch"]["reason"] = json!("catalog_not_observed");
    }
    let refused = pick(&loading, "luna", None, None).unwrap_err().message;
    assert!(refused.contains("\"luna\" cannot run agents right now: its tool's model list is still loading"), "{refused}");
    assert!(refused.ends_with("The ones that can: none right now."), "{refused}");
}

/// Owner, 10 Nov 2026: Project settings › Coordinator chooses the model and
/// effort of the agents the coordinator starts. An agent the coordinator gave
/// a model of its own keeps it; the others run on the owner's choice; clearing
/// it puts them back on the coordinator's.
#[test]
fn the_owners_agent_model_from_project_settings_runs_every_agent_without_its_own() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = with_models(&dir);
    let agents = json!([
        {"title": "Read the project", "instructions": "Read and explain.", "model": "luna"},
        {"title": "Fix the bug", "instructions": "Fix it."}
    ]);
    assert_eq!(tools::call(&missions, WS, "call_1", "missions_start_agents", &args(json!({"agents": agents})))["ok"], true);
    let before = missions.store.project(WS).unwrap().unwrap();
    assert_eq!(views::settings_json(&before)["agentModel"], Value::Null);

    let chosen = missions.set_settings(WS, before.settings_revision, &json!({"agentModel": {"model": "sonnet", "effort": "high"}})).unwrap();
    assert_eq!(views::settings_json(&chosen)["agentModel"], json!({"modelId": "claude:claude-sonnet-5-5", "effort": "high"}));
    let rows = missions.store.agents(WS).unwrap();
    let reader = rows.iter().find(|a| a.title == "Read the project").unwrap();
    let fixer = rows.iter().find(|a| a.title == "Fix the bug").unwrap();
    assert_eq!(missions.agent_target(&chosen, &reader.conversation_id).unwrap()["selectedModelId"], "codex:gpt-6-luna", "its own model stays");
    let target = missions.agent_target(&chosen, &fixer.conversation_id).expect("the owner's model");
    assert_eq!((target["selectedModelId"].as_str(), target["reasoningEffort"].as_str()), (Some("claude:claude-sonnet-5-5"), Some("high")));

    // A model the app cannot run is refused and nothing changes.
    let refused = missions.set_settings(WS, chosen.settings_revision, &json!({"agentModel": {"model": "gemini"}}));
    assert!(refused.is_err());
    for bad in [json!({"agentModel": {"model": ""}}), json!({"agentModel": {"model": "luna", "color": 1}}), json!({"agentModel": "luna"})] {
        assert!(missions.set_settings(WS, chosen.settings_revision, &bad).is_err(), "{bad}");
    }
    let kept = missions.store.project(WS).unwrap().unwrap();
    assert_eq!(kept.settings_revision, chosen.settings_revision);

    // null: back on the coordinator's model.
    let cleared = missions.set_settings(WS, kept.settings_revision, &json!({"agentModel": null})).unwrap();
    assert_eq!(views::settings_json(&cleared)["agentModel"], Value::Null);
    assert_eq!(missions.agent_target(&cleared, &fixer.conversation_id), None);

    // A damaged saved value names no model: the agent runs as Project settings shows, on the coordinator's.
    for damaged in [json!({"modelChoice": {"harnessId": "codex"}}), json!({"selectedModelId": 7}), json!({"selectedModelId": " "}), json!("luna")] {
        let mut project = cleared.clone();
        project.settings.agent_default_target = Some(damaged.clone());
        assert_eq!(views::settings_json(&project)["agentModel"], Value::Null, "{damaged}");
        assert_eq!(missions.agent_target(&project, &fixer.conversation_id), None, "{damaged}");
    }
    // One whose effort alone is damaged keeps its model.
    let mut project = chosen.clone();
    project.settings.agent_default_target.as_mut().unwrap()["reasoningEffort"] = json!(3);
    assert_eq!(views::settings_json(&project)["agentModel"], json!({"modelId": "claude:claude-sonnet-5-5", "effort": null}));
    let target = missions.agent_target(&project, &fixer.conversation_id).unwrap();
    assert_eq!((&target["selectedModelId"], target.get("reasoningEffort")), (&json!("claude:claude-sonnet-5-5"), None));

    // Older stored settings without it still read.
    let old: Settings = serde_json::from_value(json!({"goal": "Build"})).unwrap();
    assert!(old.agent_default_target.is_none());
}

/// Maintainer, 14 Nov 2026: the list told the coordinator to ask for the next page,
/// but the tool's schema took no argument, so its CLI could never send cursor.
#[test]
fn the_tool_schema_takes_the_cursor_the_list_asks_for() {
    let catalog: serde_json::Value = serde_json::from_str(include_str!("../../codevalanche-claude-permission-bridge/src/catalog.json")).unwrap();
    let tool = catalog["missions"].as_array().unwrap().iter().find(|t| t["name"] == "missions_list_models").unwrap();
    assert_eq!(tool["inputSchema"]["properties"]["cursor"]["type"], "string", "{tool}");
    assert!(tool["inputSchema"]["required"].as_array().is_none_or(|r| !r.contains(&serde_json::json!("cursor"))), "the first page needs no cursor");
}

// Maintainer, 14 Nov 2026: one name for two ways of paying, and one model twice under an alias.
#[test]
fn a_shared_name_says_how_each_is_paid_for_and_an_alias_comes_once() {
    let all = crowded_entries(0);
    let rows = listed(&all);
    let sonnets: Vec<&str> = rows.iter().filter(|r| r["name"].as_str().unwrap().starts_with("Sonnet 5.5")).map(|r| r["name"].as_str().unwrap()).collect();
    assert_eq!(sonnets, ["Sonnet 5.5 (API key)", "Sonnet 5.5 (subscription)"], "{rows:?}");
    assert!(rows.iter().any(|r| r["name"] == "GPT-6 Luna"), "a name used once stays as it is");

    let mut alias = all.iter().find(|e| e.model_id == "claude:claude-sonnet-5-5").unwrap().clone();
    alias.model_id = "claude:sonnet".into();
    alias.model_choice["modelId"] = json!("sonnet");
    alias.candidate_ref = "sonnet-alias".into();
    let mut with_alias = all.clone();
    with_alias.push(alias);
    let rows = listed(&with_alias);
    let subscription_sonnets = rows.iter().filter(|r| r["name"] == "Sonnet 5.5 (subscription)").count();
    assert_eq!(subscription_sonnets, 1, "one model under two ids is listed once: {rows:?}");
    assert!(pick(&with_alias, "claude:sonnet", None, None).is_ok(), "the alias still starts an agent when named");
}

fn listed_ids(entries: &[Entry]) -> Vec<String> {
    listed(entries).iter().map(|row| row["model"].as_str().unwrap().to_owned()).collect()
}

/// The ids an error names, in the order it names them.
fn named_in(message: &str, ids: &[String]) -> Vec<String> {
    let mut at: Vec<(usize, String)> = ids.iter().filter_map(|id| message.find(&format!("{id},")).or_else(|| message.find(&format!("{id}."))).map(|i| (i, id.clone()))).collect();
    at.sort();
    at.into_iter().map(|(_, id)| id).collect()
}

/// n10 F1.2 (SOL-G P18): the models an error offers come from the same
/// function as `missions_list_models`: the same ids, in the same order, each
/// once, however many there are (it named the first 24 by id before).
#[test]
fn n10_f1_02_errors_offer_the_same_list_as_list_models() {
    let all = crowded_entries(100);
    let ids = listed_ids(&all);
    assert!(ids.len() > 64, "more than one page");
    for wanted in ["gemini", "  "] {
        let error = pick(&all, wanted, None, None).unwrap_err().message;
        assert_eq!(named_in(&error, &ids), ids, "{wanted}: {error}");
        for id in &ids {
            assert_eq!(error.matches(&format!("{id},")).count() + error.matches(&format!("{id}.")).count(), 1, "{id} once: {error}");
        }
    }
    let mut old = all.iter().find(|e| e.model_id == "claude:claude-haiku-5-5").unwrap().clone();
    old.model_id = "claude:claude-retired".into();
    old.summary["model"]["label"] = json!("Retired Claude");
    old.allowed = false;
    let mut with_old = all.clone();
    with_old.push(old);
    let error = pick(&with_old, "Retired Claude", None, None).unwrap_err().message;
    assert!(error.contains("cannot run agents right now"), "{error}");
    assert_eq!(named_in(&error, &ids), ids, "{error}");
    // Several fit: the ones that fit, in the list's order.
    let error = pick(&all, "catalog", None, None).unwrap_err().message;
    let fits: Vec<String> = ids.iter().filter(|id| id.contains("catalog")).cloned().collect();
    assert_eq!(named_in(&error, &ids), fits, "{error}");
}

/// n10 F1.4: one model id reached through two tools is one row, the one an
/// agent named by that id starts on.
#[test]
fn n10_f1_04_no_duplicate_model_ids() {
    let mut all = entries();
    let mut twice = all.iter().find(|e| e.model_id == "codex:gpt-6-luna").unwrap().clone();
    twice.model_choice["harnessId"] = json!("aaa-other-tool");
    twice.candidate_ref = "luna-other-tool".into();
    all.push(twice);
    let rows = listed(&all);
    let luna: Vec<&Value> = rows.iter().filter(|r| r["model"] == "codex:gpt-6-luna").collect();
    assert_eq!(luna.len(), 1, "{rows:?}");
    let target = pick(&all, "codex:gpt-6-luna", None, None).unwrap();
    assert_eq!(luna[0]["tool"], target.model_choice["harnessId"], "the row's tool is the one it starts on");
    let error = pick(&all, "gemini", None, None).unwrap_err().message;
    assert_eq!(error.matches("codex:gpt-6-luna").count(), 1, "{error}");
}

/// n10 F1.1: one agent with a model the app cannot run does not stop the
/// others: each agent gets its own result (`started` or `error`), only the
/// started ones are agents, and each keeps the id of its place in the call,
/// so a replay of the same call makes the same agents.
#[test]
fn n10_f1_03_one_bad_model_does_not_reject_group() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = with_models(&dir);
    let agents = json!([
        {"title": "Read", "instructions": "Read it.", "model": "luna"},
        {"title": "Draw", "instructions": "Draw it.", "model": "gemini"},
        {"title": "Fix", "instructions": "Fix it."}
    ]);
    let answer = tools::call(&missions, WS, "call_1", "missions_start_agents", &args(json!({"agents": agents})));
    assert_eq!(answer["ok"], true, "{answer}");
    let results = answer["results"].as_array().expect("one result per agent");
    let statuses: Vec<(&str, &str)> = results.iter().map(|r| (r["title"].as_str().unwrap(), r["status"].as_str().unwrap())).collect();
    assert_eq!(statuses, [("Read", "started"), ("Draw", "error"), ("Fix", "started")], "{answer}");
    let error = results[1]["error"].as_str().unwrap();
    assert!(error.contains("gemini") && error.contains("codex:gpt-6-luna"), "the reason and the models it can use: {error}");
    assert!(results[1].get("id").is_none(), "{answer}");
    let titles: Vec<&str> = answer["agents"].as_array().unwrap().iter().map(|a| a["title"].as_str().unwrap()).collect();
    assert_eq!(titles, ["Read", "Fix"], "an agent that did not start is no agent: {answer}");
    assert_eq!(results[0]["id"], answer["agents"][0]["id"]);
    assert_eq!(answer["agents"][1]["id"], crate::models::agent_id_of(WS, "call_1", 2), "Fix keeps its place in the call");
    assert_eq!(missions.store.agents(WS).unwrap().len(), 2);
    assert!(answer["note"].as_str().unwrap().contains("Draw"), "{answer}");
    let again = tools::call(&missions, WS, "call_1", "missions_start_agents", &args(json!({"agents": agents})));
    assert_eq!(again["agents"], answer["agents"], "a replay makes the same agents: {again}");
    assert_eq!(missions.store.agents(WS).unwrap().len(), 2);
    let fixed = tools::call(&missions, WS, "call_2", "missions_start_agents", &args(json!({"agents": [{"title": "Draw", "instructions": "Draw it.", "model": "haiku"}]})));
    assert_eq!(fixed["ok"], true, "{fixed}");
    assert_eq!(fixed["results"][0]["status"], "started");
    assert_eq!(missions.store.agents(WS).unwrap().len(), 3);
    let starts = fake.started_len();
    let none = tools::call(&missions, WS, "call_3", "missions_start_agents",
        &args(json!({"agents": [{"title": "X", "instructions": "x", "model": "gemini"}, {"title": "Y", "instructions": "y", "model": "nothing-like-it"}]})));
    assert_eq!(none["ok"], false, "{none}");
    assert_eq!(none["results"].as_array().unwrap().iter().filter(|r| r["status"] == "error").count(), 2, "{none}");
    assert_eq!(missions.store.agents(WS).unwrap().len(), 3);
    assert_eq!(fake.started_len(), starts);
}

/// n10 F1.1 + I1 (integrator, 15 Nov 2026): B waits for A of the same call
/// and A's model cannot run. B does not start silently without A: it gets
/// its own error, and so does an agent that waits for B. An agent waiting
/// for one that started keeps its `after`, by its place in the call.
#[test]
fn n10_f1_i1_b_after_a_and_a_refused() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = with_models(&dir);
    let agents = json!([
        {"title": "Read", "instructions": "Read it.", "model": "luna"},
        {"title": "Draw", "instructions": "Draw it.", "model": "gemini"},
        {"title": "Paint", "instructions": "Paint it.", "after": ["Draw"]},
        {"title": "Fix", "instructions": "Fix it.", "after": ["Read"]},
        {"title": "Sum", "instructions": "Sum it up.", "after": ["Paint"]}
    ]);
    let answer = tools::call(&missions, WS, "call_1", "missions_start_agents", &args(json!({"agents": agents})));
    assert_eq!(answer["ok"], true, "{answer}");
    let statuses: Vec<(&str, &str)> = answer["results"].as_array().unwrap().iter().map(|r| (r["title"].as_str().unwrap(), r["status"].as_str().unwrap())).collect();
    assert_eq!(statuses, [("Read", "started"), ("Draw", "error"), ("Paint", "error"), ("Fix", "queued"), ("Sum", "error")], "{answer}");
    assert_eq!(fake.agent_starts_since(0), 1, "only Read is running");
    let note = answer["note"].as_str().unwrap();
    assert!(["Draw", "Paint", "Sum"].iter().all(|title| note.contains(title)), "{note}");
    assert_eq!(answer["agents"][1]["state"], "queued");
    assert_eq!(answer["agents"][1]["waitingReason"], "waiting_dependency");
    assert_eq!(answer["results"][3]["id"], answer["agents"][1]["id"]);
    let fix_agent = missions.store.agent(answer["results"][3]["id"].as_str().unwrap()).unwrap().unwrap();
    assert!(fix_agent.run_id.is_none(), "Fix has no run until Read completes");
    let paint = answer["results"][2]["error"].as_str().unwrap();
    assert!(paint.contains("Draw") && paint.contains("did not start"), "{paint}");
    assert!(answer["results"][4]["error"].as_str().unwrap().contains("Paint"), "{answer}");
    let ids: Vec<String> = missions.store.agents(WS).unwrap().into_iter().map(|a| a.agent_id).collect();
    let (read, fix) = (crate::models::agent_id_of(WS, "call_1", 0), crate::models::agent_id_of(WS, "call_1", 3));
    assert_eq!(ids.len(), 2, "only Read and Fix exist: {ids:?}");
    assert!(ids.contains(&read) && ids.contains(&fix), "{ids:?}");
    let waits: Vec<String> = missions.store.dependencies(WS, &fix).unwrap().into_iter().map(|d| d.depends_on).collect();
    assert_eq!(waits, [read], "Fix waits for Read by Read's place in the call");
    let all = missions.store.project_dependencies(WS).unwrap();
    assert_eq!(all.keys().collect::<Vec<_>>(), [&fix], "no `after` kept for an agent that does not exist: {all:?}");
    let starts = fake.started_len();
    let alone = tools::call(&missions, WS, "call_2", "missions_start_agents",
        &args(json!({"agents": [{"title": "X", "instructions": "x", "model": "gemini"}, {"title": "Y", "instructions": "y", "after": ["X"]}]})));
    assert_eq!(alone["ok"], false, "nothing started: {alone}");
    assert_eq!(fake.started_len(), starts);
    assert_eq!(missions.store.agents(WS).unwrap().len(), 2);
}

#[test]
fn an_agent_with_no_effort_named_runs_the_models_own_default_written_out() {
    // 1.1.73.6 (retest 23 Nov): agent 1 started with no effort at all.
    let feed = json!({
        "models": [{"id": "codex:gpt-6-luna", "label": "GPT-6 Luna", "providerStatus": "ready", "modelSource": {"kind": "subscription"},
            "modelChoice": {"connectionId": "conn_codex", "driverId": "codex", "modelId": "gpt-6-luna", "harnessId": "codex"},
            "harnessAvailability": [{"harnessId": "codex", "executable": true}],
            "reasoningEfforts": ["low", "medium", "high", "xhigh"], "defaultReasoningEffort": "high"}],
        "connections": [{"connectionId": "conn_codex", "driverId": "codex", "status": {"kind": "runnable"}}]
    });
    let entries = inventory(&json!({"tenantId": "t", "principalId": "o", "projectId": WS}), &feed, "controlled", &modes).1;
    assert_eq!(pick(&entries, "luna", None, None).unwrap().reasoning_effort.as_deref(), Some("high"));
    assert_eq!(pick(&entries, "luna", Some(" "), None).unwrap().reasoning_effort.as_deref(), Some("high"));
    assert_eq!(pick(&entries, "luna", Some("xhigh"), None).unwrap().reasoning_effort.as_deref(), Some("xhigh"), "a named effort wins");
}

/// N17: an agent that waits (the project is on pause), on a model or effort its account stopped offering meanwhile.
fn waiting_then(change: impl FnOnce(&mut Vec<Entry>)) -> (tempfile::TempDir, Missions, Fake, Agent) {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = with_models(&dir);
    missions.pause_project(WS).unwrap();
    let agents = json!([{"title": "Read it", "instructions": "Read.", "model": "luna", "effort": "high"}]);
    let queued = tools::call(&missions, WS, "call_2", "missions_start_agents", &args(json!({"agents": agents})));
    assert_eq!(queued["ok"], true, "{queued}");
    let id = queued["agents"][0]["id"].as_str().unwrap().to_owned();
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().state, AgentState::Queued);
    change(&mut fake.w().models);
    missions.resume_project(WS, &[]).unwrap();
    missions.tick(WS).unwrap();
    let agent = missions.store.agent(&id).unwrap().unwrap();
    (dir, missions, fake, agent)
}

#[test]
fn a_queued_agent_never_starts_on_an_effort_or_model_no_longer_offered() {
    let luna = |models: &Vec<Entry>| models.iter().position(|e| e.model_id == "codex:gpt-6-luna").unwrap();
    // Another model of the same account is still listed, and this one on another account.
    let sibling = move |models: &mut Vec<Entry>| {
        let mut other = models[luna(models)].clone();
        other.model_id = "codex:gpt-6-sol".into();
        other.summary["model"]["label"] = json!("GPT-6 Sol");
        other.model_choice["modelId"] = json!("gpt-6-sol");
        models.push(other);
    };
    let gone_effort = waiting_then(|models| { let at = luna(models); models[at].efforts = vec!["low".into(), "medium".into()]; });
    let gone_model = waiting_then(|models| { sibling(models); let at = luna(models); models[at].model_choice["connectionId"] = json!("conn_other"); });
    let denied = waiting_then(|models| { let at = luna(models); models[at].allowed = false; models[at].summary["entitlement"] = json!("denied"); });
    for ((_dir, missions, fake, agent), says) in [(gone_effort, "It offers: low, medium."), (gone_model, "codex:gpt-6-sol"), (denied, "claude:claude-sonnet-5-5")] {
        assert_eq!((agent.state, agent.run_id.as_deref()), (AgentState::Failed, None));
        let why = agent.last_answer.clone().unwrap();
        assert!(why.contains("codex:gpt-6-luna") && why.contains(says), "{why}");
        assert!(!fake.prompts().iter().any(|p| p.contains("Read.")), "nothing started for it");
        let target = missions.agent_target(&missions.store.project(WS).unwrap().unwrap(), &agent.conversation_id).unwrap();
        assert_eq!((target["selectedModelId"].as_str(), target["reasoningEffort"].as_str()), (Some("codex:gpt-6-luna"), Some("high")), "the choice is not changed on the quiet");
    }
}

#[test]
fn a_queued_agent_still_starts_when_its_offer_is_there_or_cannot_be_read_now() {
    let unread = |reason: &'static str| move |models: &mut Vec<Entry>| for entry in models.iter_mut() {
        entry.allowed = false;
        entry.efforts.clear();
        entry.summary["workerDispatch"]["reason"] = json!(reason);
    };
    let cases: [Box<dyn FnOnce(&mut Vec<Entry>)>; 4] =
        [Box::new(|_| {}), Box::new(|models| models.clear()), Box::new(unread("catalog_not_observed")), Box::new(unread("connection_readiness_unknown"))];
    for change in cases {
        let (_dir, _missions, _fake, agent) = waiting_then(change);
        assert_eq!(agent.state, AgentState::Working, "{:?}", agent.last_answer);
    }
}
