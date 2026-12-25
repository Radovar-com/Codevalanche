//! The page and the engine name the same next run, also where the clock law changed in 2026.
#![expect(clippy::unwrap_used, clippy::indexing_slicing, reason = "a missing or malformed fixture must fail the test")]
use chrono::DateTime;
use codevalanche_automation_delivery::{latest_due_occurrence, next_occurrence, ScheduleSpecV1};

const FIXTURE: &str = include_str!("../../../../../tests/_fixtures/automation-zone-rules.json");
include!("../../../../../tests/_helpers/single_icu_zone.rs");

fn ms(value: &serde_json::Value) -> i64 {
    DateTime::parse_from_rfc3339(value.as_str().unwrap()).unwrap().timestamp_millis()
}

#[test]
fn the_engine_gives_every_next_run_the_page_gives() {
    let fixture: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
    let rows = fixture["rows"].as_array().unwrap();
    assert!(rows.len() > 300);
    let eastern = single_icu_zone("ro-RO");
    assert_eq!(rows.iter().filter(|row| row["timeZone"] == "ro-RO").count(), 20);
    let mut different = Vec::new();
    for row in rows {
        let spec: ScheduleSpecV1 = serde_json::from_value(row["schedule"].clone()).unwrap();
        let (zone, now, next) = (row["timeZone"].as_str().unwrap(), ms(&row["now"]), ms(&row["next"]));
        let zone = if zone == "ro-RO" { eastern.as_str() } else { zone };
        let engine = next_occurrence(&spec, zone, now).unwrap();
        // The run is also delivered at that instant, and not a minute before.
        let early = latest_due_occurrence(&spec, zone, now, next - 60_000).unwrap();
        let due = latest_due_occurrence(&spec, zone, now, next).unwrap();
        if (engine, early, due) != (Some(next), None, Some(next)) {
            different.push(format!("{row} engine {engine:?}"));
        }
    }
    assert!(different.is_empty(), "{} different:\n{}", different.len(), different.join("\n"));
}
