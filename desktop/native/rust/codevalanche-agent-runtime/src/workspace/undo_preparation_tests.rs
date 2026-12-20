#[test]
fn undo_preparation_reads_once_then_validates_again_under_lock() {
    use crate::workspace::undo::{self, HISTORY_READS};
    use sha2::{Digest, Sha256};
    let mut measurements = vec![];
    for size in [1, 1000] {
        let (_t, c, m) = workspace();
        let file = c.root(&m).unwrap().join("chosen.txt");
        let mut entries = prior_operations(&m, size - 1);
        let mut chosen = group(&m, "chosen", &["chosen.txt"]).pop().unwrap();
        chosen["createdAt"] = json!("2026-12-19T00:00:00.000Z");
        chosen["postOperationState"][0]["contentSha256"] = json!(format!("{:x}", Sha256::digest(b"after")));
        entries.push(chosen);
        append(&c, &m, entries).unwrap();
        let original = std::fs::read(path(&c, &m)).unwrap();
        std::fs::write(&file, "after").unwrap();
        let stamp = file.metadata().unwrap().modified().unwrap();
        HISTORY_READS.with(|n| n.set(0));
        let plan = undo::plan(&c, &m, Some("chosen")).unwrap();
        let plan_reads = HISTORY_READS.with(|n| n.replace(0));
        assert_eq!(plan["operationRunId"], "chosen");

        // A different file with the same length and mtime must still be refused.
        std::fs::write(&file, "mine!").unwrap();
        std::fs::File::options().write(true).open(&file).unwrap().set_modified(stamp).unwrap();
        let refused = undo::handle(&c, &m, &json!({})).unwrap();
        let refusal_reads = HISTORY_READS.with(|n| n.replace(0));
        assert_eq!(refused.status, 409);
        assert_eq!(std::fs::read(&file).unwrap(), b"mine!");
        assert_eq!(std::fs::read(path(&c, &m)).unwrap(), original);

        std::fs::write(&file, "after").unwrap();
        let done = undo::handle(&c, &m, &json!({})).unwrap();
        let success_reads = HISTORY_READS.with(|n| n.replace(0));
        assert_eq!(done.status, 200);
        assert_eq!(done.body["result"]["plan"], plan);
        assert!(done.body["redoSnapshotId"].is_string());
        assert_eq!(undo::plan(&c, &m, Some("chosen")).unwrap()["code"], "operation_already_consumed");
        eprintln!("undo_history size={size} plan_reads={plan_reads} refusal_reads={refusal_reads} success_reads={success_reads}");
        measurements.push((plan_reads, refusal_reads, success_reads));
    }
    // Count complete reads of the JSON document. The successful path also
    // compares the original bytes at publication without parsing them.
    assert_eq!(measurements, [(1, 2, 3); 2]);
}

#[test]
fn undo_scoped_plan_preserves_aliases_ties_missing_turn_and_incomplete_state() {
    use crate::workspace::undo;
    let (_t, c, m) = workspace();
    let mut entries = group(&m, "external_chosen", &["b", "a"]);
    entries.extend(group(&m, "automation_external_chosen", &["c"]));
    entries.extend(group(&m, "chosen", &["d"]));
    entries.extend(group(&m, "external_chosen_extra", &["e"]));
    let check = |entries: &[Value]| {
        std::fs::write(path(&c, &m), encode(entries).unwrap()).unwrap();
        undo::plan(&c, &m, Some("chosen")).unwrap()
    };
    let first = check(&entries);
    assert_eq!(first["operationRunId"], "external_chosen");
    assert_eq!(first["affectedPaths"], json!(["a", "b"]));
    assert_eq!(first["operationRevision"], undo::selection_revision(&entries[..2]));
    assert_eq!(undo::plan(&c, &m, Some("missing")).unwrap()["snapshotFallbackAllowed"], false);
    entries[0]["undoConsumedAt"] = json!(c.now);
    assert_eq!(check(&entries)["operationRunId"], "automation_external_chosen");
    entries[2]["undoConsumedAt"] = json!(c.now);
    assert_eq!(check(&entries)["operationRunId"], "chosen");
    entries[3]["operationKind"] = json!("NativeUndoUnavailable");
    entries[3]["inverseOperations"] = json!([]);
    assert_eq!(check(&entries)["snapshotFallbackReason"], "incomplete_preimage");
}
