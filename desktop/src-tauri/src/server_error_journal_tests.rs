use super::*;

fn record(message: &str) -> ErrorRecord {
    let mut record = process_record(message.into(), Some("src/x.rs:1:2".into()), "panic");
    record.time = "2026-10-29T10:00:00.000Z".into();
    record
}

fn lines(journal: &Journal) -> Vec<serde_json::Value> {
    fs::read_to_string(journal.path())
        .unwrap_or_default()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[test]
fn writes_the_node_record_shape_to_the_same_file() {
    let home = tempfile::tempdir().unwrap();
    let journal = Journal::for_user_data(home.path()).unwrap();
    assert_eq!(journal.path(), home.path().join("logs").join("server-errors.log"));
    journal.record(&record("boom"), 0);
    let written = lines(&journal);
    assert_eq!(written.len(), 1);
    let keys: Vec<&str> = written[0].as_object().unwrap().keys().map(String::as_str).collect();
    // `CodevalancheServerRequestErrorRecord`, in its declaration order.
    assert_eq!(
        keys,
        ["time", "digest", "name", "message", "stack", "path", "method", "routePath", "routeType", "renderSource"]
    );
    assert_eq!(written[0]["path"], "(process)");
    assert_eq!(written[0]["routeType"], "process");
    assert_eq!(written[0]["digest"], serde_json::Value::Null);
}

#[test]
fn repeats_fold_into_one_aggregate_per_minute() {
    let home = tempfile::tempdir().unwrap();
    let journal = Journal::for_user_data(home.path()).unwrap();
    journal.record(&record("same"), 0);
    journal.record(&record("same"), 1_000);
    journal.record(&record("same"), 2_000);
    journal.record(&record("other"), 3_000);
    assert_eq!(lines(&journal).len(), 2);
    journal.record(&record("same"), 61_000);
    let written = lines(&journal);
    assert_eq!(written.len(), 3);
    assert_eq!(written[2]["kind"], "repeated_error_aggregate");
    assert_eq!(written[2]["suppressed"], 3);
    // Idle signatures are forgotten after five minutes and written again.
    journal.record(&record("other"), 3_000 + IDLE_MS);
    assert_eq!(lines(&journal).len(), 4);
}

#[test]
fn rotation_keeps_the_family_bounded() {
    let home = tempfile::tempdir().unwrap();
    let journal = Journal::for_user_data(home.path()).unwrap();
    fs::create_dir_all(journal.path().parent().unwrap()).unwrap();
    fs::write(journal.path(), vec![b'x'; MAX_BYTES as usize]).unwrap();
    journal.record(&record("after-cap"), 0);
    let rotated = PathBuf::from(format!("{}.1", journal.path().display()));
    assert_eq!(fs::metadata(&rotated).unwrap().len(), MAX_BYTES);
    assert_eq!(lines(&journal).len(), 1);
}

#[test]
fn a_relative_profile_has_no_journal() {
    assert!(Journal::for_user_data(Path::new("relative")).is_none());
}
