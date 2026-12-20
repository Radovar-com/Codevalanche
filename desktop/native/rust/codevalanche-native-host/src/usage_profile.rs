//! Read-only lifetime Profile projection. ICU supplies calendar and collation
//! primitives; all ledger admission, grouping and product semantics live here.
use crate::ai_usage::{self, number, text, trimmed};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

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
    if value.is_empty() {
        "unknown".to_owned()
    } else {
        value.to_owned()
    }
}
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
    let mut project_order = vec![];
    let mut total_tokens = 0.0;
    let mut total_runs = 0u64;
    let mut hours: BTreeMap<u32, u64> = BTreeMap::new();
    let mut seen_hours = BTreeSet::new();
    let mut projects: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut efforts: BTreeMap<String, u64> = BTreeMap::new();
    let mut seen_efforts = BTreeSet::new();
    let mut prompts = BTreeSet::new();
    let mut unbound = 0u64;
    let mut threads = BTreeSet::new();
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
        }
        // Provider/model statistics use the admitted original UTC date, as before.
        if day_key(&original).is_some() {
            let p = provider(row);
            let m = model(row);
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
        let project = label(row);
        if !project.is_empty() {
            if !projects.contains_key(&project) {
                project_order.push(project.clone());
            }
            projects.entry(project).or_default().insert(id.clone());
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
                json!({"date":date(day),"tokens":tokens,"runs":runs})
            })
            .collect::<Vec<_>>()
    } else {
        vec![]
    };
    let mut providers: Vec<_> = by_provider
        .iter()
        .map(|(driver, (tokens, runs))| json!({"driverId":driver,"tokens":tokens,"runs":runs}))
        .collect();
    providers.sort_by(|a, b| {
        number(b, "tokens")
            .total_cmp(&number(a, "tokens"))
            .then_with(|| {
                rank(a["driverId"].as_str().unwrap()).cmp(&rank(b["driverId"].as_str().unwrap()))
            })
    });
    let provider_total = by_provider.values().map(|(tokens, _)| tokens).sum::<f64>();
    let mut models:Vec<_>=model_order.iter().map(|key|{let(tokens,runs)=&by_model[key];(key,(tokens,runs))}).map(|((driver,model),(tokens,runs))|json!({"driverId":driver,"modelId":model,"tokens":tokens,"runs":runs,"percentOfTokens":percentage(*tokens,provider_total)})).collect();
    models.sort_by(|a, b| {
        number(b, "tokens")
            .total_cmp(&number(a, "tokens"))
            .then_with(|| {
                rank(a["driverId"].as_str().unwrap()).cmp(&rank(b["driverId"].as_str().unwrap()))
            })
            .then_with(|| {
                rank(a["modelId"].as_str().unwrap()).cmp(&rank(b["modelId"].as_str().unwrap()))
            })
    });
    let top_provider=providers.first().filter(|p|number(p,"tokens")>0.0).map(|p|json!({"driverId":p["driverId"],"tokens":p["tokens"],"runs":p["runs"],"percentOfTokens":percentage(number(p,"tokens"),provider_total)})).unwrap_or(Value::Null);
    let peak = by_day
        .iter()
        .filter(|(_, v)| v.0 > 0.0)
        .max_by(|(ad, a), (bd, b)| a.0.total_cmp(&b.0).then_with(|| bd.cmp(ad)))
        .map(|(day, (tokens, runs))| json!({"date":date(*day),"tokens":tokens,"runs":runs}))
        .unwrap_or(Value::Null);
    let hour = hours
        .iter()
        .max_by(|(ah, a), (bh, b)| a.cmp(b).then_with(|| bh.cmp(ah)))
        .map(|(hour, _)| json!(hour))
        .unwrap_or(Value::Null);
    project_order.sort_by(|a, b| {
        projects[b]
            .len()
            .cmp(&projects[a].len())
            .then_with(|| rank(a).cmp(&rank(b)))
    });
    let project = project_order
        .first()
        .map(|title| json!({"title":title,"promptCount":projects[title].len()}))
        .unwrap_or(Value::Null);
    let effort_total = efforts.values().sum::<u64>() as f64;
    let top_effort=efforts.iter().max_by(|(ak,a),(bk,b)|a.cmp(b).then_with(||rank(bk).cmp(&rank(ak)))).map(|(effort,count)|json!({"effort":effort,"percent":((*count as f64/effort_total)*100.0).round()})).unwrap_or(Value::Null);
    let stats = json!({"totalRuns":total_runs,"totalTokens":total_tokens,"activeDays":by_day.len(),"currentStreakDays":current,"longestStreakDays":longest,"firstActivityDate":by_day.first_key_value().map(|(day,_)|date(*day)),"lastActivityDate":by_day.last_key_value().map(|(day,_)|date(*day))});
    ai_usage::success(
        json!({"ok":true,"profile":{"subject":continuation["subject"],"snapshot":{"kind":"ready","stage":"full","stats":stats,"heatmap":heatmap,"providers":providers},"models":models,"insights":{"topProvider":top_provider,"peakDay":peak,"mostActiveHour":hour,"mostWorkedProject":project,"topReasoning":top_effort,"totalThreads":threads.len(),"totalPrompts":prompts.len() as u64+unbound}}}),
    )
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
