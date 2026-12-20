//! Per-call text usage (migration 4) and the migration engine's handling of a
//! version that is missing from a database already past it.

use codevalanche_store::{schema, Store, StoreOptions, TextUsage};

fn opts() -> StoreOptions {
    StoreOptions { backup_interval: None, ..StoreOptions::default() }
}
fn usage(at: i64, provider: &str, model: &str, outcome: &str, tokens: Option<(u64, u64)>) -> TextUsage {
    TextUsage {
        recorded_at_ms: at,
        provider: provider.into(),
        model_id: model.into(),
        outcome: outcome.into(),
        input_tokens: tokens.map(|t| t.0),
        output_tokens: tokens.map(|t| t.1),
        total_tokens: tokens.map(|t| t.0 + t.1),
        cache_read_tokens: None,
        cache_creation_tokens: None,
        reasoning_tokens: None,
        usage_source: Some(if tokens.is_some() { "provider" } else { "unavailable" }.into()),
        latency_ms: 12,
        billing_mode: Some("metered_api".into()),
        request_id: None,
    }
}

#[test]
fn calls_are_recorded_listed_and_totalled() {
    let dir = tempfile::tempdir().unwrap();
    let (store, _) = Store::open(dir.path().join("s.sqlite"), opts()).unwrap();
    store.record_text_usage(usage(100, "zai", "zai:glm-5.2", "success", Some((11, 3)))).unwrap();
    store.record_text_usage(usage(200, "zai", "zai:glm-5.2", "success", Some((20, 5)))).unwrap();
    store.record_text_usage(usage(300, "zai", "zai:glm-5.2", "failure", None)).unwrap();
    store.record_text_usage(usage(400, "openai", "openai:gpt", "success", Some((1, 1)))).unwrap();
    let window = store.text_usage_between(100, 400, 10).unwrap();
    assert_eq!(window.len(), 3);
    assert_eq!(window[2].input_tokens, None, "an unreported count stays unreported");
    assert_eq!(window[0].total_tokens, Some(14));
    let totals = store.text_usage_totals(0, 1000).unwrap();
    assert_eq!(totals.len(), 2);
    assert_eq!((totals[1].provider.as_str(), totals[1].calls, totals[1].failures), ("zai", 3, 1));
    assert_eq!((totals[1].input_tokens, totals[1].output_tokens), (31, 8));
    assert_eq!(store.latest_text_usage_at().unwrap(), Some(400));
    assert_eq!(store.text_usage_between(0, 1000, 2).unwrap().len(), 2);
}

#[test]
fn a_negative_or_unknown_outcome_is_refused_by_the_table() {
    let dir = tempfile::tempdir().unwrap();
    let (store, _) = Store::open(dir.path().join("s.sqlite"), opts()).unwrap();
    assert!(store.record_text_usage(usage(1, "zai", "zai:glm-5.2", "maybe", None)).is_err());
    assert!(store.record_text_usage(usage(1, "", "zai:glm-5.2", "success", None)).is_err());
}

#[test]
fn a_version_missing_below_the_current_one_is_still_applied() {
    // A database that ran version 4 before version 3 existed (3 is the missions work of another branch).
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s.sqlite");
    drop(Store::open(&path, opts()).unwrap());
    let conn = rusqlite::Connection::open(&path).unwrap();
    // Forget version 2 as if the build that ran 4 had not known it.
    conn.execute("DELETE FROM schema_migrations WHERE version = 2", []).unwrap();
    conn.execute_batch("DROP TABLE import_event_origins; DROP TABLE import_files;").unwrap();
    drop(conn);
    let (_store, report) = Store::open(&path, opts()).unwrap();
    assert_eq!(report.migrations_applied, vec![2]);
    assert_eq!(report.schema_version, schema::LATEST_VERSION);
}
