//! Read-only lifetime Profile projection. ICU supplies calendar and collation
//! primitives; all ledger admission, grouping and product semantics live here.
use crate::ai_usage::{self, number, text, trimmed};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

#[path = "usage_profile/display.rs"]
pub(crate) mod display;

fn days(year: i64, month: i64, day: i64) -> i64 {
    let year = year - if month <= 2 { 1 } else { 0 };
    let era = year.div_euclid(400);
    let y = year - era * 400;
    let m = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * m + 2) / 5 + day - 1;
    era * 146097 + y * 365 + y / 4 - y / 100 + doy - 719468
}
fn date(day: i64) -> String {
    let z = day + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    let year = year + if month <= 2 { 1 } else { 0 };
    format!("{year:04}-{month:02}-{day:02}")
}
fn day_key(s: &str) -> Option<i64> {
    let s = s.get(..10)?;
    let b = s.as_bytes();
    if b[4] != b'-'
        || b[7] != b'-'
        || !b
            .iter()
            .enumerate()
            .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
    {
        return None;
    }
    let year = s[..4].parse::<i64>().ok()?;
    if year < 100 {
        return None;
    }
    let month = s[5..7].parse().ok()?;
    let day = s[8..10].parse().ok()?;
    let n = days(year, month, day);
    (date(n) == s).then_some(n)
}
fn prompt(row: &Value) -> Option<String> {
    ["turnId", "messageId", "runId"]
        .iter()
        .map(|key| trimmed(row["context"][*key].as_str().unwrap_or("")))
        .find(|s| !s.is_empty())
        .map(str::to_owned)
}
fn prompt_or_event(row: &Value) -> String {
    prompt(row).unwrap_or_else(|| format!("event:{}", text(row, "id")))
}
fn label(row: &Value) -> String {
    let context = &row["context"];
    let project = trimmed(context["projectNameSnapshot"].as_str().unwrap_or(""));
    if !project.is_empty() {
        project.to_owned()
    } else {
        trimmed(context["workspaceNameSnapshot"].as_str().unwrap_or("")).to_owned()
    }
}
/// The project an answer belongs to: its workspace, whatever it was called at
/// the time. Older answers without one have only the name, and stay apart: the
/// same name may since belong to another project.
fn project_key(row: &Value) -> Option<(bool, String)> {
    let id = trimmed(row["context"]["workspaceId"].as_str().unwrap_or("")).to_owned();
    let key = if id.is_empty() { (false, label(row)) } else { (true, id) };
    (!key.1.is_empty()).then_some(key)
}
/// One project's prompts, under the last name it was worked on with.
#[derive(Default)]
struct Project {
    title: String,
    named_at: String,
    prompts: BTreeSet<String>,
}
fn effort(row: &Value) -> String {
    trimmed(
        row["metadata"]["providerExecution"]["executedReasoningEffort"]
            .as_str()
            .unwrap_or(""),
    )
    .to_owned()
}
fn provider(row: &Value) -> String {
    let raw = text(row, "provider");
    let value = trimmed(&raw);
    if value.is_empty() || value == "unknown" {
        agent(row).unwrap_or("unknown").to_owned()
    } else {
        value.to_owned()
    }
}
/// The agent of an answer whose provider the ledger has no name for, from the
/// writer's own anchor (`worker:<agent>:<run>`).
fn agent(row: &Value) -> Option<&'static str> {
    let anchor = row["metadata"]["requestIdAnchor"].as_str()?;
    let named = anchor.strip_prefix("worker:")?.split(':').next()?;
    ["acp", "pi", "opencode", "muse"].into_iter().find(|agent| *agent == named)
}
/// The writer in the desktop shell (`native_composition::usage_ledger`).
const RECORDER: &str = "codevalanche-native-usage/v1";
fn model(row: &Value) -> String {
    let raw = text(row, "modelId");
    let value = trimmed(&raw);
    if value.is_empty() {
        "unknown".to_owned()
    } else {
        value.to_owned()
    }
}
fn percentage(part: f64, total: f64) -> f64 {
    if total > 0.0 {
        (part / total * 1000.0).round() / 10.0
    } else {
        0.0
    }
}
fn finalize(continuation: &Value, calendar: &Value, ranks: &Value) -> Value {
    let rows = continuation["rows"].as_array().unwrap();
    let mut timestamps = BTreeMap::new();
    if let Some(pairs) = calendar.as_array() {
        for pair in pairs {
            if let (Some(k), Some(v)) = (pair[0].as_str(), pair[1].as_str()) {
                timestamps.insert(k.to_owned(), v.to_owned());
            }
        }
    }
    let rank = |key: &str| {
        ranks
            .as_array()
            .and_then(|r| {
                r.iter().position(|v| {
                    v.as_str() == Some(key)
                        || v.as_array()
                            .is_some_and(|group| group.iter().any(|s| s.as_str() == Some(key)))
                })
            })
            .unwrap_or(usize::MAX)
    };
    let mut by_day: BTreeMap<i64, (f64, u64)> = BTreeMap::new();
    let mut by_provider: BTreeMap<String, (f64, u64)> = BTreeMap::new();
    let mut by_model: BTreeMap<(String, String), (f64, u64)> = BTreeMap::new();
    let mut model_order = vec![];
    let mut total_tokens = 0.0;
    let mut total_runs = 0u64;
    let mut hours: BTreeMap<u32, u64> = BTreeMap::new();
    let mut seen_hours = BTreeSet::new();
    let mut projects: BTreeMap<(bool, String), Project> = BTreeMap::new();
    let mut efforts: BTreeMap<String, u64> = BTreeMap::new();
    let mut seen_efforts = BTreeSet::new();
    let mut prompts = BTreeSet::new();
    let mut unbound = 0u64;
    let mut threads = BTreeSet::new();
    // What the figures do not cover (`coverage`).
    let mut unreported: BTreeMap<String, u64> = BTreeMap::new();
    let mut unreported_days: BTreeMap<i64, u64> = BTreeMap::new();
    let mut unreported_models: BTreeMap<(String, String), u64> = BTreeMap::new();
    let mut counting_since: Option<i64> = None;
    let mut earlier_until: Option<i64> = None;
    for row in rows {
        let original = text(row, "createdAt");
        let timestamp = timestamps.get(&original).unwrap_or(&original);
        let local_day = day_key(timestamp);
        let tokens = number(row, "totalTokens").max(0.0).floor();
        if let Some(day) = local_day {
            total_runs += 1;
            total_tokens += tokens;
            let bucket = by_day.entry(day).or_default();
            bucket.0 += tokens;
            bucket.1 += 1;
            if !ai_usage::reported(row) {
                *unreported_days.entry(day).or_default() += 1;
            }
            if row["metadata"]["recorderVersion"] == RECORDER {
                counting_since = Some(counting_since.map_or(day, |since| since.min(day)));
            } else {
                earlier_until = Some(earlier_until.map_or(day, |until| until.max(day)));
            }
        }
        // Provider/model statistics use the admitted original UTC date, as before.
        if day_key(&original).is_some() {
            let p = provider(row);
            let m = model(row);
            if !ai_usage::reported(row) {
                *unreported.entry(p.clone()).or_default() += 1;
                *unreported_models.entry((p.clone(), m.clone())).or_default() += 1;
            }
            let bucket = by_provider.entry(p.clone()).or_default();
            bucket.0 += tokens;
            bucket.1 += 1;
            if !by_model.contains_key(&(p.clone(), m.clone())) {
                model_order.push((p.clone(), m.clone()));
            }
            let bucket = by_model.entry((p, m)).or_default();
            bucket.0 += tokens;
            bucket.1 += 1;
        }
        let id = prompt_or_event(row);
        if seen_hours.insert(id.clone()) {
            if let Some(hour) = timestamp.get(11..13).and_then(|h| h.parse::<u32>().ok()) {
                *hours.entry(hour).or_default() += 1;
            }
        }
        if let Some(key) = project_key(row) {
            let project = projects.entry(key).or_default();
            project.prompts.insert(id.clone());
            let title = label(row);
            if !title.is_empty() && original >= project.named_at {
                (project.title, project.named_at) = (title, original.clone());
            }
        }
        let e = effort(row);
        if !e.is_empty() && seen_efforts.insert(id) {
            *efforts.entry(e).or_default() += 1;
        }
        if let Some(id) = prompt(row) {
            prompts.insert(id);
        } else {
            unbound += 1
        }
        if let Some(thread) = row["context"]["conversationId"].as_str() {
            if !thread.is_empty() {
                threads.insert(thread.to_owned());
            }
        }
    }
    let today_text = text(continuation, "today");
    let today = day_key(&today_text);
    let mut current = 0u64;
    let mut longest = 0u64;
    let mut run = 0u64;
    let mut previous = None;
    for day in by_day.keys() {
        run = if previous == Some(*day - 1) {
            run + 1
        } else {
            1
        };
        longest = longest.max(run);
        previous = Some(*day);
    }
    if let Some(today) = today {
        let mut day = if by_day.contains_key(&today) {
            today
        } else {
            today - 1
        };
        while by_day.contains_key(&day) {
            current += 1;
            day -= 1;
        }
    }
    let heatmap = if let Some(today) = today {
        (today - 273..=today)
            .map(|day| {
                let (tokens, runs) = by_day.get(&day).copied().unwrap_or_default();
                display::Day {
                    date: date(day), tokens, runs,
                    unreported_runs: unreported_days.get(&day).copied().unwrap_or(0),
                }
            })
            .collect::<Vec<_>>()
    } else {
        vec![]
    };
    // Preserve the old ranking at numeric overflow (JSON null ranked as zero).
    let ranked = |tokens: f64| if tokens.is_finite() { tokens } else { 0.0 };
    let mut providers: Vec<_> = by_provider
        .iter()
        .map(|(driver, &(tokens, runs))| display::Driver {
            driver_id: driver.clone(), tokens, runs,
            unreported_runs: unreported.get(driver).copied().unwrap_or(0),
        })
        .collect();
    providers.sort_by(|a, b| {
        ranked(b.tokens).total_cmp(&ranked(a.tokens))
            .then_with(|| rank(&a.driver_id).cmp(&rank(&b.driver_id)))
    });
    let provider_total = by_provider.values().map(|(tokens, _)| tokens).sum::<f64>();
    let mut models: Vec<_> = model_order.iter().map(|key| {
        let (tokens, runs) = by_model[key];
        display::ModelTotals {
            driver_id: key.0.clone(), model_id: key.1.clone(), tokens, runs,
            unreported_runs: unreported_models.get(key).copied().unwrap_or(0),
            percent_of_tokens: percentage(tokens, provider_total),
        }
    }).collect();
    models.sort_by(|a, b| {
        ranked(b.tokens).total_cmp(&ranked(a.tokens))
            .then_with(|| rank(&a.driver_id).cmp(&rank(&b.driver_id)))
            .then_with(|| rank(&a.model_id).cmp(&rank(&b.model_id)))
    });
    let top_provider = providers.first().filter(|p| ranked(p.tokens) > 0.0).map(|p| display::TopDriver {
        driver_id: p.driver_id.clone(), tokens: p.tokens, runs: p.runs,
        percent_of_tokens: percentage(p.tokens, provider_total),
    });
    let peak = by_day
        .iter()
        .filter(|(_, v)| v.0 > 0.0)
        .max_by(|(ad, a), (bd, b)| a.0.total_cmp(&b.0).then_with(|| bd.cmp(ad)))
        .map(|(day, &(tokens, runs))| display::Peak { date: date(*day), tokens, runs });
    let hour = hours
        .iter()
        .max_by(|(ah, a), (bh, b)| a.cmp(b).then_with(|| bh.cmp(ah)))
        .map(|(hour, _)| *hour);
    let project = projects
        .values()
        .filter(|project| !project.title.is_empty())
        .min_by(|a, b| {
            b.prompts
                .len()
                .cmp(&a.prompts.len())
                .then_with(|| rank(&a.title).cmp(&rank(&b.title)))
        })
        .map(|project| display::MostWorked {
            title: project.title.clone(), prompt_count: project.prompts.len(),
        });
    let effort_total = efforts.values().sum::<u64>() as f64;
    let top_effort = efforts.iter()
        .max_by(|(ak, a), (bk, b)| a.cmp(b).then_with(|| rank(bk).cmp(&rank(ak))))
        .map(|(effort, count)| display::Reasoning {
            effort: effort.clone(), percent: ((*count as f64 / effort_total) * 100.0).round(),
        });
    // Nothing counted is not "0": a figure nobody measured has no value.
    let known = !rows.is_empty();
    let stats = display::Stats {
        total_runs: known.then_some(total_runs),
        total_tokens: rows.iter().any(ai_usage::reported).then_some(total_tokens),
        active_days: known.then_some(by_day.len()),
        current_streak_days: known.then_some(current),
        longest_streak_days: known.then_some(longest),
        first_activity_date: by_day.first_key_value().map(|(day, _)| date(*day)),
        last_activity_date: by_day.last_key_value().map(|(day, _)| date(*day)),
    };
    let mut unreported: Vec<_> = unreported.into_iter().collect();
    unreported.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let coverage = display::Coverage {
        counting_since: counting_since.map(date),
        earlier_until: earlier_until.map(date),
        unreported_runs: unreported.iter().map(|(_, runs)| runs).sum(),
        unreported_by: unreported.into_iter().map(|(driver_id, runs)| display::Unreported { driver_id, runs }).collect(),
    };
    let subject = &continuation["subject"];
    let profile = display::Profile {
        subject: display::Subject {
            tenant_id: subject["tenantId"].as_str().map(str::to_owned),
            user_id: subject["userId"].as_str().map(str::to_owned),
        },
        snapshot: display::Snapshot {
            kind: display::KIND.into(), stage: display::STAGE.into(), stats, heatmap, providers,
        },
        coverage,
        models,
        insights: display::Insights {
            top_provider, peak_day: peak, most_active_hour: hour, most_worked_project: project,
            top_reasoning: top_effort, total_threads: known.then_some(threads.len()),
            total_prompts: known.then_some(prompts.len() as u64 + unbound),
        },
    };
    ai_usage::success(json!(display::Reply { ok: true, profile }))
}
pub fn handle(input: &Value) -> Value {
    if input.get("continuation").is_some() {
        return finalize(
            &input["continuation"],
            &input["calendarPrimitives"],
            &input["collationPrimitives"],
        );
    }
    let query = ai_usage::query(input);
    let raw_zone = query.get("timeZone").map(String::as_str).unwrap_or("");
    if ai_usage::js_values::units(raw_zone).len() > 128
        || input["timeZonePrimitive"]["valid"] != true
    {
        return ai_usage::error(400, "Invalid Profile timezone.");
    }
    let subject = &input["subject"];
    let rows = match ai_usage::read_events(
        Path::new(&text(input, "rootPath")),
        &text(subject, "tenantId"),
        None,
        None,
    ) {
        Ok(rows) => rows,
        Err(e) => return ai_usage::ledger_error(e),
    };
    let mut rows: Vec<_> = rows
        .into_iter()
        .filter(|row| row["tenantId"] == subject["tenantId"] && row["userId"] == subject["userId"])
        .collect();
    rows.sort_by(|a, b| ai_usage::string_cmp(&ai_usage::cursor(a), &ai_usage::cursor(b)));
    if rows.len() > 10_000_000 {
        return ai_usage::error(
            500,
            "Profile lifetime history exceeded the safe pagination limit.",
        );
    }
    let mut timestamps = BTreeSet::new();
    let mut collation = BTreeSet::new();
    for row in &rows {
        timestamps.insert(text(row, "createdAt"));
        collation.insert(provider(row));
        collation.insert(model(row));
        collation.insert(label(row));
        collation.insert(effort(row));
    }
    json!({"continuation":{"rows":rows,"subject":subject,"today":input["timeZonePrimitive"]["today"]},"timestamps":timestamps,"collationValues":collation})
}
#[cfg(test)]
mod tests {
    use super::*;

    fn answer(at: &str, provider: &str, anchor: &str, status: &str, tokens: u64) -> Value {
        json!({"id":at,"createdAt":at,"provider":provider,"modelId":"m","usageStatus":status,"tokenCompleteness":if status=="unavailable"{"none"}else{"complete"},
            "totalTokens":tokens,"context":{"runId":at},"metadata":{"recorderVersion":RECORDER,"requestIdAnchor":anchor}})
    }
    fn profile(rows: Vec<Value>) -> Value {
        let response = finalize(&json!({"rows":rows,"subject":{},"today":"2026-12-24"}), &json!([]), &json!([]));
        serde_json::from_str::<Value>(response["bodyJson"].as_str().unwrap()).unwrap()["profile"].clone()
    }

    #[test]
    fn an_empty_ledger_has_no_figures_not_zeros() {
        let profile = profile(vec![]);
        for figure in ["totalRuns", "totalTokens", "activeDays", "currentStreakDays", "longestStreakDays"] {
            assert!(profile["snapshot"]["stats"][figure].is_null(), "{figure}");
        }
        assert_eq!(profile["coverage"], json!({"countingSince":null,"earlierUntil":null,"unreportedRuns":0,"unreportedBy":[]}));
    }

    #[test]
    fn an_answer_without_counts_is_named_and_never_counted_as_zero_tokens() {
        let silent = profile(vec![answer("2026-12-23T10:00:00.000Z", "unknown", "worker:acp:r1", "unavailable", 0)]);
        assert!(silent["snapshot"]["stats"]["totalTokens"].is_null());
        assert_eq!(silent["snapshot"]["stats"]["totalRuns"], 1);
        assert_eq!(silent["snapshot"]["providers"][0], json!({"driverId":"acp","tokens":0,"runs":1,"unreportedRuns":1}));

        let mut earlier = answer("2026-11-02T10:00:00.000Z", "codex", "worker:codex:r0", "complete", 50);
        earlier["metadata"]["recorderVersion"] = json!("ai-usage-recorder-v1");
        let mixed = profile(vec![
            earlier,
            answer("2026-12-23T10:00:00.000Z", "unknown", "worker:pi:r1", "complete", 7),
            answer("2026-12-24T10:00:00.000Z", "unknown", "worker:muse:r2", "unavailable", 0),
        ]);
        assert_eq!(mixed["snapshot"]["stats"]["totalTokens"], 57);
        assert_eq!(mixed["coverage"], json!({"countingSince":"2026-12-23","earlierUntil":"2026-11-02","unreportedRuns":1,"unreportedBy":[{"driverId":"muse","runs":1}]}));
        let today = mixed["snapshot"]["heatmap"].as_array().unwrap().last().unwrap().clone();
        assert_eq!(today, json!({"date":"2026-12-24","tokens":0,"runs":1,"unreportedRuns":1}));
    }
    /// Audit 6, point 6: a rename split one project in two, and a name used
    /// again made one of two projects.
    #[test]
    fn the_most_worked_project_is_one_workspace_whatever_its_name_was() {
        let work = |rows: &[(&str, &str, usize)]| {
            let mut at = 0;
            let rows = rows.iter().flat_map(|(id, name, prompts)| std::iter::repeat_n((*id, *name), *prompts)).map(|(id, name)| {
                at += 1;
                let mut row = answer(&format!("2026-12-23T10:{at:02}:00.000Z"), "codex", "worker:codex:r", "complete", 1);
                row["context"]["workspaceId"] = if id.is_empty() { Value::Null } else { json!(id) };
                row["context"]["projectNameSnapshot"] = json!(name);
                row
            });
            profile(rows.collect())["insights"]["mostWorkedProject"].clone()
        };
        assert_eq!(work(&[("a", "Demo", 2), ("a", "Nova", 2), ("c", "Core", 3)]), json!({"title":"Nova","promptCount":4}));
        assert_eq!(work(&[("a", "Demo", 2), ("b", "Demo", 2), ("c", "Core", 3)]), json!({"title":"Core","promptCount":3}));
        // Without an id only the name is known, and it is not added to a project that has one.
        assert_eq!(work(&[("", "Demo", 2), ("a", "Demo", 2), ("c", "Core", 3)]), json!({"title":"Core","promptCount":3}));
        assert_eq!(work(&[("", "Demo", 4), ("a", "Demo", 3)]), json!({"title":"Demo","promptCount":4}));
        // An answer that kept no name still counts for its project.
        assert_eq!(work(&[("a", "Demo", 2), ("a", "", 2), ("c", "Core", 3)]), json!({"title":"Demo","promptCount":4}));
        assert_eq!(work(&[("a", "", 2)]), Value::Null);
    }
    #[test]
    fn gregorian_calendar_roundtrip() {
        for day in [-719468, 0, 20590, 2932896] {
            assert_eq!(
                day_key(&date(day)),
                if date(day).starts_with("00") {
                    None
                } else {
                    Some(day)
                }
            );
        }
    }
    #[test]
    fn invalid_zone_is_refused_before_reading() {
        assert_eq!(
            handle(&json!({"query":[["timeZone","bad"]],"timeZonePrimitive":{"valid":false}}))["status"],
            400
        );
    }
}
