//! The Usage view from the tokens each run of the project reported when its
//! turn ended (the harness's own count, kept per run in `missions_usage`), in
//! the shape of `projectProjectsUsage`: totals, one row per thread (the
//! coordinator first, then its agents, then the project's other
//! conversations), one row per model, and the coordinator's share. Shares are
//! of the new tokens (n10 K15.6: new input + cache written + output), so a
//! cached re-read does not weigh like new work, and nothing is weighed by a
//! price. Every count is a token count; no amount of money (K15.1).

use serde_json::{json, Value};

use crate::model::{Agent, Project, UsageRecord};
use crate::views::{iso, COORDINATOR_THREAD};

/// What a harness reported, read the same way whatever its spelling:
/// Claude's `input_tokens` leaves the cached prompt out (added back here),
/// Codex's and Gemini's include it. Counts may come as whole floats (the
/// Claude adapter's run telemetry rounds them). `None` when it reports no
/// tokens.
pub fn normalize(usage: &Value) -> Option<(Option<u64>, Option<u64>, Option<u64>, Option<u64>, u64)> {
    let usage = ["last", "total"].iter().map(|k| &usage[*k]).find(|v| v.is_object()).unwrap_or(usage);
    usage.as_object()?;
    let count = |v: &Value| v.as_u64().or_else(|| v.as_f64().filter(|f| f.is_finite() && *f >= 0.0 && f.fract() == 0.0).map(|f| f as u64));
    let n = |keys: &[&str]| keys.iter().find_map(|k| count(&usage[*k]));
    let mut input = n(&["input_tokens", "inputTokens", "prompt_tokens", "promptTokens"]);
    let output = n(&["output_tokens", "outputTokens", "completion_tokens", "completionTokens"]);
    let cache_read = n(&["cache_read_input_tokens", "cacheReadInputTokens", "cached_input_tokens", "cachedInputTokens", "cachedTokens",
        "cacheReadTokens"]);
    let cache_write = n(&["cache_creation_input_tokens", "cacheCreationInputTokens", "cacheWriteTokens"]);
    let anthropic = ["cache_read_input_tokens", "cache_creation_input_tokens", "cacheReadInputTokens", "cacheCreationInputTokens"]
        .iter()
        .any(|k| usage.get(*k).is_some());
    if anthropic {
        input = input.map(|i| i + cache_read.unwrap_or(0) + cache_write.unwrap_or(0));
    }
    let parts = match (input, output) {
        (None, None) => None,
        (i, o) => Some(i.unwrap_or(0) + o.unwrap_or(0)),
    };
    // A total of the provider's own may leave the cache out: it is never under its parts.
    let total = n(&["total_tokens", "totalTokens"]).max(parts)?;
    Some((input, output, cache_read, cache_write, total))
}

/// What one turn used, as [`normalize`] reads it, with the helpers it started:
/// Claude Code counts those apart from the conversation. Every page that says
/// what a turn used asks this.
pub fn of_turn(usage: &Value) -> Option<(Option<u64>, Option<u64>, Option<u64>, Option<u64>, u64)> {
    normalize(usage.get("withHelpers").unwrap_or(usage))
}

/// `totals()`: a field is a sum only when every run reported it. n10 K15.2:
/// the new input (`inputNewTokens`) apart from both cache parts; the new
/// tokens (K15.4) and the turns counted.
pub(crate) fn totals(records: &[&UsageRecord]) -> Value {
    if records.is_empty() {
        return json!({"totalTokens": null, "inputTokens": null, "outputTokens": null, "cacheReadTokens": null,
            "cacheWriteTokens": null, "cacheHitRate": null, "inputNewTokens": null, "newTokens": null, "turns": 0});
    }
    let all = |f: fn(&UsageRecord) -> Option<u64>| records.iter().map(|r| f(r)).sum::<Option<u64>>();
    let (input, read) = (all(|r| r.input), all(|r| r.cache_read));
    let rate = match (input, read) {
        (Some(input), Some(read)) if input > 0 => json!(read as f64 / input as f64),
        _ => Value::Null,
    };
    json!({"totalTokens": records.iter().map(|r| r.total).sum::<u64>(), "inputTokens": input, "outputTokens": all(|r| r.output),
        "cacheReadTokens": read, "cacheWriteTokens": all(|r| r.cache_write), "cacheHitRate": rate,
        "inputNewTokens": all(new_input), "newTokens": records.iter().map(|r| new_tokens(r)).sum::<u64>(), "turns": records.len()})
}

fn new_input(r: &UsageRecord) -> Option<u64> {
    crate::budget::input_new(r)
}

fn new_tokens(r: &UsageRecord) -> u64 {
    crate::budget::new_tokens(r)
}

pub(crate) fn share(part: &[&UsageRecord], grand: u64) -> Value {
    if part.is_empty() || grand == 0 {
        return Value::Null;
    }
    json!(part.iter().map(|r| new_tokens(r)).sum::<u64>() as f64 / grand as f64)
}

/// `ProjectsUsageView`. `titles` names the project's other conversations
/// (id, title); one that reported tokens but is no longer listed (deleted)
/// counts in the totals without a row of its own.
pub fn view(project: &Project, agents: &[Agent], records: &[UsageRecord], titles: &[(String, String)]) -> Value {
    view_running(project, agents, records, titles, &[])
}

/// [`view`] where the conversations in `running` have a turn going on now
/// (n10 I2.2): their row says `runningTurn`, and `runningTurnCounted` is
/// false because no harness gives its count before the turn ends ("the
/// turn going on is not counted yet").
pub fn view_running(project: &Project, agents: &[Agent], records: &[UsageRecord], titles: &[(String, String)], running: &[String]) -> Value {
    let known = agents.iter().filter_map(|a| a.run_id.clone()).chain(project.coordinator_run_id.clone()).collect();
    view_of_runs(project, agents, records, titles, running, known)
}

/// [`view_running`] over the runs that should have reported by now
/// (`usage_scope`): what is missing among them is said, never assumed.
pub(crate) fn view_of_runs(project: &Project, agents: &[Agent], records: &[UsageRecord], titles: &[(String, String)], running: &[String],
    mut runs: std::collections::BTreeSet<String>) -> Value {
    let records: Vec<&UsageRecord> = records.iter().filter(|r| r.workspace_id == project.workspace_id).collect();
    let all = totals(&records);
    let grand: u64 = records.iter().map(|r| new_tokens(r)).sum();
    let mut rows = vec![(COORDINATOR_THREAD.to_owned(), project.coordinator_conversation_id.clone(), "Coordinator".to_owned(), true)];
    rows.extend(agents.iter().map(|a| (a.agent_id.clone(), a.conversation_id.clone(), a.title.clone(), false)));
    for (conversation, title) in titles {
        if records.iter().any(|r| &r.conversation_id == conversation) && !rows.iter().any(|(_, known, _, _)| known == conversation) {
            rows.push((conversation.clone(), conversation.clone(), title.clone(), false));
        }
    }
    let threads: Vec<Value> = rows
        .iter()
        .map(|(thread, conversation, title, coordinator)| {
            let own: Vec<&UsageRecord> = records.iter().copied().filter(|r| &r.conversation_id == conversation).collect();
            let latest = own.iter().max_by_key(|r| r.recorded_at_ms);
            // F09: a thread that changed models is not all the last one's.
            let mut model_ids: Vec<&str> = vec![];
            for id in own.iter().rev().filter_map(|r| r.model_id.as_deref()) {
                if !model_ids.contains(&id) {
                    model_ids.push(id);
                }
            }
            let mut row = totals(&own);
            let live = running.contains(conversation);
            let fields = json!({"threadId": thread, "conversationId": conversation, "title": title, "modelLabel": null,
                "coordinator": coordinator, "verifier": project.settings.verifiers.contains_key(thread), "modelId": latest.and_then(|r| r.model_id.clone()), "modelIds": model_ids,
                "lastActivityAt": latest.map(|r| iso(r.recorded_at_ms)), "share": share(&own, grand),
                "runningTurn": live, "runningTurnCounted": !live});
            for (k, v) in fields.as_object().into_iter().flatten() {
                row[k] = v.clone();
            }
            row
        })
        .collect();
    // `None`: the runs whose model nobody named, so the table adds up to the total.
    let mut model_ids: Vec<Option<&str>> = vec![];
    for id in records.iter().map(|r| r.model_id.as_deref()) {
        if !model_ids.contains(&id) {
            model_ids.push(id);
        }
    }
    let mut models: Vec<Value> = model_ids
        .iter()
        .map(|model| {
            let own: Vec<&UsageRecord> = records.iter().copied().filter(|r| r.model_id.as_deref() == *model).collect();
            let sum = totals(&own);
            let regular = match (sum["inputTokens"].as_u64(), sum["cacheReadTokens"].as_u64(), sum["cacheWriteTokens"].as_u64()) {
                (Some(i), Some(r), Some(w)) => json!(i.saturating_sub(r + w)),
                _ => Value::Null,
            };
            let threads: std::collections::BTreeSet<&str> = own.iter().map(|r| r.conversation_id.as_str()).collect();
            json!({"modelId": model, "modelLabel": null, "totalTokens": sum["totalTokens"].as_u64().unwrap_or(0), "regularInputTokens": regular,
                "outputTokens": sum["outputTokens"], "cacheReadTokens": sum["cacheReadTokens"], "cacheWriteTokens": sum["cacheWriteTokens"],
                "inputNewTokens": sum["inputNewTokens"], "newTokens": sum["newTokens"], "turns": sum["turns"], "threadCount": threads.len()})
        })
        .collect();
    models.sort_by(|a, b| b["totalTokens"].as_u64().cmp(&a["totalTokens"].as_u64()));
    runs.extend(records.iter().map(|r| r.run_id.clone()));
    // Counted in the totals, in no row: a conversation deleted since.
    let unlisted: Vec<&UsageRecord> = records.iter().copied().filter(|r| !rows.iter().any(|(_, known, _, _)| known == &r.conversation_id)).collect();
    let reported: std::collections::BTreeSet<&str> = records.iter().map(|r| r.run_id.as_str()).collect();
    let coordinator: Vec<&UsageRecord> = records.iter().copied().filter(|r| r.conversation_id == project.coordinator_conversation_id).collect();
    // What checking the work of others used, apart from doing it.
    let checked = |r: &&UsageRecord| agents.iter().any(|a| a.conversation_id == r.conversation_id && project.settings.verifiers.contains_key(&a.agent_id));
    let verification: Vec<&UsageRecord> = records.iter().copied().filter(checked).collect();
    let mut out = all;
    for (k, v) in json!({
        "runCount": runs.len(), "unreportedRunCount": runs.len() - reported.len(), "reported": !records.is_empty(), "cost": null,
        "threads": threads, "models": models,
        "coordinatorShare": if grand > 0 { share(&coordinator, grand).as_f64().map_or(json!(0.0), |s| json!(s)) } else { Value::Null },
        "verificationShare": share(&verification, grand),
        "codeChanges": null,
        "unlisted": if unlisted.is_empty() { Value::Null } else { totals(&unlisted) },
        // Their re-reads were not reported, so all of them counts as new.
        "wholeCountedTurns": records.iter().filter(|r| r.cache_read.is_none()).count(),
        "runningTurns": running.len(), "runningTurnCounted": running.is_empty(),
    })
    .as_object()
    .into_iter()
    .flatten()
    {
        out[k] = v.clone();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_harness_spelling_reads_the_same() {
        // Claude: cached prompt tokens are reported apart from input.
        let claude = json!({"input_tokens": 10, "output_tokens": 5, "cache_read_input_tokens": 80, "cache_creation_input_tokens": 10});
        assert_eq!(normalize(&claude), Some((Some(100), Some(5), Some(80), Some(10), 105)));
        // Claude's run telemetry, as the actor hands it over: camelCase, whole floats.
        let telemetry = json!({"provenance": "worker_reported", "inputTokens": 10.0, "outputTokens": 5.0, "totalTokens": null,
            "cacheCreationInputTokens": 10.0, "cacheReadInputTokens": 80.0, "durationMs": 7});
        assert_eq!(normalize(&telemetry), Some((Some(100), Some(5), Some(80), Some(10), 105)));
        let bare = json!({"provenance": "worker_reported", "inputTokens": 1.0, "outputTokens": 2.0, "totalTokens": null,
            "cacheCreationInputTokens": null, "cacheReadInputTokens": null});
        assert_eq!(normalize(&bare), Some((Some(1), Some(2), None, None, 3)));
        // Codex: input includes the cached part; a total may be given.
        let codex = json!({"input_tokens": 100, "cached_input_tokens": 60, "output_tokens": 7, "total_tokens": 107});
        assert_eq!(normalize(&codex), Some((Some(100), Some(7), Some(60), None, 107)));
        let codex_last = json!({"total": {"inputTokens": 900, "outputTokens": 9}, "last": {"inputTokens": 50, "outputTokens": 5}});
        assert_eq!(normalize(&codex_last), Some((Some(50), Some(5), None, None, 55)));
        // Gemini (already normalized by its collector).
        let gemini = json!({"totalTokens": 30, "inputTokens": 20, "outputTokens": 10, "cachedTokens": 4});
        assert_eq!(normalize(&gemini), Some((Some(20), Some(10), Some(4), None, 30)));
        assert_eq!(normalize(&json!({"durationMs": 3})), None);
        assert_eq!(normalize(&Value::Null), None);
    }

    fn record(run: &str, conversation: &str, model: &str, input: Option<u64>, read: Option<u64>, total: u64, at: i64) -> UsageRecord {
        UsageRecord {
            run_id: run.into(),
            workspace_id: "ws1".into(),
            conversation_id: conversation.into(),
            model_id: Some(model.into()),
            input,
            output: Some(total - input.unwrap_or(0)),
            cache_read: read,
            cache_write: read.map(|_| 0),
            total,
            recorded_at_ms: at,
        }
    }

    #[test]
    fn the_view_sums_per_thread_and_model_with_the_coordinator_share() {
        let dir = tempfile::tempdir().unwrap();
        let (missions, _fake) = crate::engine_tests::setup(&dir);
        crate::tools::call(&missions, crate::engine_tests::WS, "call_1", "missions_start_agents",
            json!({"agents": [{"title": "A", "instructions": "x"}, {"title": "B", "instructions": "y"}]}).as_object().unwrap());
        let project = missions.store.project(crate::engine_tests::WS).unwrap().unwrap();
        let agents = missions.store.agents(crate::engine_tests::WS).unwrap();
        let coord = project.coordinator_conversation_id.clone();
        let records = vec![
            record("run_coord_1", &coord, "anthropic:sonnet", Some(80), Some(40), 100, 1_000),
            record("run_a", &agents[0].conversation_id, "anthropic:sonnet", Some(250), Some(50), 300, 2_000),
            record("run_b", &agents[1].conversation_id, "openai:gpt", None, None, 600, 3_000),
        ];
        let view = view(&project, &agents, &records, &[]);
        assert_eq!(view["totalTokens"], 1000);
        assert_eq!(view["inputTokens"], Value::Null, "one run did not report its input");
        assert_eq!(view["reported"], true);
        // n10 K15.6, by new tokens: the coordinator 40 new input + 20 output = 60;
        // A 200 + 50 = 250; B reported only its total: 600.
        let close = |v: &Value, want: f64| (v.as_f64().unwrap() - want).abs() < 1e-9;
        assert!(close(&view["coordinatorShare"], 60.0 / 910.0), "{}", view["coordinatorShare"]);
        let threads = view["threads"].as_array().unwrap();
        assert_eq!(threads.len(), 3);
        assert_eq!((threads[0]["coordinator"].as_bool(), threads[0]["totalTokens"].as_u64()), (Some(true), Some(100)));
        assert_eq!(threads[0]["cacheHitRate"], json!(0.5));
        assert!(close(&threads[1]["share"], 250.0 / 910.0));
        assert_eq!(threads[1]["modelId"], "anthropic:sonnet");
        assert_eq!(threads[2]["lastActivityAt"], iso(3_000));
        let models = view["models"].as_array().unwrap();
        assert_eq!((models[0]["modelId"].as_str(), models[0]["totalTokens"].as_u64()), (Some("openai:gpt"), Some(600)));
        assert_eq!((models[1]["totalTokens"].as_u64(), models[1]["regularInputTokens"].as_u64(), models[1]["threadCount"].as_u64()),
            (Some(400), Some(240), Some(2)));
        let started = agents.iter().filter(|a| a.run_id.is_some()).count();
        assert_eq!(view["runCount"].as_u64().unwrap() as usize, 3 + agents.iter().filter(|a| a.run_id.as_deref().is_some_and(|r| r != "run_a" && r != "run_b")).count());
        assert!(started <= 2);

        let empty = super::view(&project, &[], &[], &[]);
        assert_eq!((empty["totalTokens"].clone(), empty["reported"].clone(), empty["coordinatorShare"].clone()), (Value::Null, json!(false), Value::Null));
        assert_eq!(empty["unreportedRunCount"], 1, "the coordinator's run reported nothing");
    }

    #[test]
    fn the_project_s_own_conversations_count_and_a_cached_re_read_is_not_new_work() {
        let dir = tempfile::tempdir().unwrap();
        let (missions, _fake) = crate::engine_tests::setup(&dir);
        let project = missions.store.project(crate::engine_tests::WS).unwrap().unwrap();
        let coord = project.coordinator_conversation_id.clone();
        // The coordinator re-reads a long conversation from the cache; a direct
        // conversation does real work. By raw tokens the coordinator would look like 90%.
        let wake = UsageRecord { cache_write: Some(0), ..record("run_wake", &coord, "anthropic:opus", Some(9_000), Some(9_000), 9_000, 1_000) };
        let direct = UsageRecord { cache_write: Some(0), ..record("run_direct", "cwc_direct", "anthropic:opus", Some(800), Some(0), 1_000, 2_000) };
        let gone = record("run_gone", "cwc_deleted", "anthropic:opus", None, None, 50, 3_000);
        let titles = vec![("cwc_direct".to_owned(), "Repară login-ul".to_owned()), ("cwc_idle".to_owned(), "Nimic încă".to_owned())];
        let view = view(&project, &[], &[wake, direct, gone], &titles);
        // n10 K15.6: the coordinator's re-read is all cache: 0 new tokens; direct 800 + 200 = 1,000; the deleted one 50.
        assert!(view["coordinatorShare"].as_f64().unwrap().abs() < 1e-9, "{}", view["coordinatorShare"]);
        assert_eq!(view["totalTokens"], 10_050, "a deleted conversation still counts in the totals");
        let threads = view["threads"].as_array().unwrap();
        let titled: Vec<(&str, &str)> = threads.iter().map(|t| (t["conversationId"].as_str().unwrap(), t["title"].as_str().unwrap())).collect();
        assert_eq!(titled, vec![(coord.as_str(), "Coordinator"), ("cwc_direct", "Repară login-ul")],
            "a listed conversation without tokens and a deleted one get no row");
        assert_eq!((threads[1]["coordinator"].as_bool(), threads[1]["threadId"].as_str()), (Some(false), Some("cwc_direct")));
        assert!((threads[1]["share"].as_f64().unwrap() - 1_000.0 / 1_050.0).abs() < 1e-9);
    }
}
