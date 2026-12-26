//! Preserve JSON.stringify's public field order without changing serde globally.
use super::{js_values, schema};
use crate::studio_app_ui_state::js_json::{self, JsValue as J};
use serde_json::Value;
fn object(value: &Value, keys: &[&str], overrides: Vec<(&str, J)>) -> J {
    J::Object(
        keys.iter()
            .filter_map(|key| {
                value.get(*key).map(|value| {
                    (
                        js_json::utf16(key),
                        overrides
                            .iter()
                            .find(|(name, _)| name == key)
                            .map(|(_, v)| v.clone())
                            .unwrap_or_else(|| js_values::to_js(value)),
                    )
                })
            })
            .collect(),
    )
}
fn array(value: &Value, keys: &[&str]) -> J {
    J::Array(
        value
            .as_array()
            .into_iter()
            .flatten()
            .map(|v| object(v, keys, vec![]))
            .collect(),
    )
}
pub fn stringify(body: &Value) -> String {
    let ordered = if body.get("error").is_some() {
        object(body, &["ok", "error"], vec![])
    } else if body.get("result").is_some() {
        let result = &body["result"];
        let aggregate = &result["aggregate"];
        let groups = [
            "byDay",
            "byUser",
            "byProvider",
            "byModel",
            "bySurface",
            "byBillableStatus",
            "byUsageStatus",
        ];
        let bucket_keys = [
            "key",
            "totalEvents",
            "totalInputTokens",
            "totalOutputTokens",
        ];
        let overrides = groups
            .iter()
            .map(|key| (*key, array(&aggregate[*key], &bucket_keys)))
            .collect();
        let aggregate = object(
            aggregate,
            &[
                "totalEvents",
                "totalInputTokens",
                "totalOutputTokens",
                "byDay",
                "byUser",
                "byProvider",
                "byModel",
                "bySurface",
                "byBillableStatus",
                "byUsageStatus",
            ],
            overrides,
        );
        let events = J::Array(
            result["events"]
                .as_array()
                .into_iter()
                .flatten()
                .map(schema::ordered_event)
                .collect(),
        );
        object(
            body,
            &["ok", "result"],
            vec![(
                "result",
                object(
                    result,
                    &["events", "aggregate", "hasMore", "nextCursor"],
                    vec![("events", events), ("aggregate", aggregate)],
                ),
            )],
        )
    } else if body.get("profile").is_some() {
        let profile = &body["profile"];
        let snapshot = &profile["snapshot"];
        let insights = &profile["insights"];
        let stats = object(
            &snapshot["stats"],
            &[
                "totalRuns",
                "totalTokens",
                "activeDays",
                "currentStreakDays",
                "longestStreakDays",
                "firstActivityDate",
                "lastActivityDate",
            ],
            vec![],
        );
        let snapshot = object(
            snapshot,
            &["kind", "stage", "stats", "heatmap", "providers"],
            vec![
                ("stats", stats),
                (
                    "heatmap",
                    array(&snapshot["heatmap"], &["date", "tokens", "runs", "unreportedRuns"]),
                ),
                (
                    "providers",
                    array(&snapshot["providers"], &["driverId", "tokens", "runs", "unreportedRuns"]),
                ),
            ],
        );
        let nullable = |value: &Value, keys: &[&str]| {
            if value.is_null() {
                J::Null
            } else {
                object(value, keys, vec![])
            }
        };
        let insights = object(
            insights,
            &[
                "topProvider",
                "peakDay",
                "mostActiveHour",
                "mostWorkedProject",
                "topReasoning",
                "totalThreads",
                "totalPrompts",
            ],
            vec![
                (
                    "topProvider",
                    nullable(
                        &insights["topProvider"],
                        &["driverId", "tokens", "runs", "percentOfTokens"],
                    ),
                ),
                (
                    "peakDay",
                    nullable(&insights["peakDay"], &["date", "tokens", "runs"]),
                ),
                (
                    "mostWorkedProject",
                    nullable(&insights["mostWorkedProject"], &["title", "promptCount"]),
                ),
                (
                    "topReasoning",
                    nullable(&insights["topReasoning"], &["effort", "percent"]),
                ),
            ],
        );
        let profile = object(
            profile,
            &["subject", "snapshot", "coverage", "models", "insights"],
            vec![
                (
                    "coverage",
                    object(
                        &profile["coverage"],
                        &["countingSince", "earlierUntil", "unreportedRuns", "unreportedBy"],
                        vec![("unreportedBy", array(&profile["coverage"]["unreportedBy"], &["driverId", "runs"]))],
                    ),
                ),
                (
                    "subject",
                    object(&profile["subject"], &["tenantId", "userId"], vec![]),
                ),
                ("snapshot", snapshot),
                (
                    "models",
                    array(
                        &profile["models"],
                        &["driverId", "modelId", "tokens", "runs", "unreportedRuns", "percentOfTokens"],
                    ),
                ),
                ("insights", insights),
            ],
        );
        object(body, &["ok", "profile"], vec![("profile", profile)])
    } else {
        js_values::to_js(body)
    };
    js_json::stringify(&ordered, false)
}
