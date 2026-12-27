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
        use crate::usage_profile::display as view;
        let profile = &body["profile"];
        let snapshot = &profile["snapshot"];
        let insights = &profile["insights"];
        let stats = object(
            &snapshot["stats"],
            view::Stats::FIELDS,
            vec![],
        );
        let snapshot = object(
            snapshot,
            view::Snapshot::FIELDS,
            vec![
                ("stats", stats),
                (
                    "heatmap",
                    array(&snapshot["heatmap"], view::Day::FIELDS),
                ),
                (
                    "providers",
                    array(&snapshot["providers"], view::Driver::FIELDS),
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
            view::Insights::FIELDS,
            vec![
                (
                    "topProvider",
                    nullable(
                        &insights["topProvider"],
                        view::TopDriver::FIELDS,
                    ),
                ),
                (
                    "peakDay",
                    nullable(&insights["peakDay"], view::Peak::FIELDS),
                ),
                (
                    "mostWorkedProject",
                    nullable(&insights["mostWorkedProject"], view::MostWorked::FIELDS),
                ),
                (
                    "topReasoning",
                    nullable(&insights["topReasoning"], view::Reasoning::FIELDS),
                ),
            ],
        );
        let profile = object(
            profile,
            view::Profile::FIELDS,
            vec![
                (
                    "coverage",
                    object(
                        &profile["coverage"],
                        view::Coverage::FIELDS,
                        vec![("unreportedBy", array(&profile["coverage"]["unreportedBy"], view::Unreported::FIELDS))],
                    ),
                ),
                (
                    "subject",
                    object(&profile["subject"], view::Subject::FIELDS, vec![]),
                ),
                ("snapshot", snapshot),
                (
                    "models",
                    array(
                        &profile["models"],
                        view::ModelTotals::FIELDS,
                    ),
                ),
                ("insights", insights),
            ],
        );
        object(body, view::Reply::FIELDS, vec![("profile", profile)])
    } else {
        js_values::to_js(body)
    };
    js_json::stringify(&ordered, false)
}
