use super::*;
use crate::journal_compaction::{expiry_pacing_tests::{attempt_at_budget_with_hook, paced_store}, file_size, journal_bytes, parse_iso};
use codevalanche_agent_durable_writer::RecordVerifier;

fn copy_generation(from: &Path, to: &Path, pass: &Value) {
    let id = pass["id"].as_str().unwrap();
    fs::create_dir_all(to.join("archive")).unwrap();
    let source = archive::paths(from, id);
    let copy = archive::paths(to, id);
    fs::copy(source.archive, copy.archive).unwrap();
    fs::copy(source.index, copy.index).unwrap();
}

fn generation_bytes(root: &Path, signed: &ledger::Ledger) -> i64 {
    let paths = archive::paths(root, signed.document["passes"][0]["id"].as_str().unwrap());
    (file_size(&paths.archive) + file_size(&paths.index)) as i64 + ledger::serialize(signed).len() as i64
}

// All three alternatives must start from exactly the same published gzip, index and ledger.
fn measured_saving(root: &Path, signed: &ledger::Ledger, signer: &RecordVerifier, selection: &[(String, Vec<u64>)], now: i64, tag: u32) -> i64 {
    let id = format!("{}Z-{:08x}", swap::stamp(now), tag);
    let pass = replace(root, &signed.document["passes"][0], &id, selection, now).unwrap();
    let candidate = ledger::sign(signer, signed.line_count, signed.rewritten_count, &signed.bitmap, &signed.digest, vec![pass]).unwrap();
    let saving = generation_bytes(root, signed) - generation_bytes(root, &candidate);
    let files = archive::paths(root, &id);
    fs::remove_file(files.archive).unwrap();
    fs::remove_file(files.index).unwrap();
    saving
}

#[test]
fn m10_window_boundary_joins_adjacent_groups_after_publication() {
    let (dir, store) = paced_store();
    let root = store.journal_root();
    let now = parse_iso("2026-01-10T00:00:00Z").unwrap();
    let shared: String = (0..28).map(|k| sha256_hex(format!("shared-{k}").as_bytes())).collect();
    let mut groups = Vec::new();
    let mut histories = Vec::new();
    for n in 0..33 {
        let (id, at, body) = if n < 31 {
            let body = (0..8).map(|k| sha256_hex(format!("early-{n}-{k}").as_bytes())).collect();
            (format!("early-{n:02}"), "2026-01-01T00:00:00Z", body)
        } else {
            (format!("{}-{}", "z".repeat(153), n), "2026-01-02T00:00:00Z", shared.clone())
        };
        seed_command(&store, &id, at, 1, &body);
        histories.push(store.read_run_full(&id).unwrap());
        groups.push((id, vec![4u64]));
    }
    let archived = store.compact_journal(CompactionOptions { force: true, now_ms: Some(now), ..Default::default() }).unwrap();
    assert_eq!(archived.reason, "archived");
    let signer = store.compaction_exclusive(|j| j.record_verifier()).unwrap();
    let old = ledger::parse(&ledger::read_raw(root).unwrap().unwrap(), &signer).unwrap();
    assert_eq!(old.passes().len(), 1);
    let scratch = dir.path().join("calibration");
    copy_generation(root, &scratch, &old.document["passes"][0]);
    let before = journal_bytes(root).unwrap();
    let early_saved = measured_saving(&scratch, &old, &signer, &groups[..31], now, 1);
    assert!(early_saved > 0 && early_saved + 128 < generation_bytes(root, &old));
    let budget = before - early_saved as u64 - 128;
    // Measure the historical 31-group boundary independently. The operator must
    // now get directly to the final state with one generation and publication.
    let observed = scratch;
    let virtual_id = format!("{}Z-{:08x}", swap::stamp(now), 99);
    let after_early = replace(&observed, &old.document["passes"][0], &virtual_id, &groups[..31], now).unwrap();
    let source = ledger::sign(&signer, old.line_count, old.rewritten_count, &old.bitmap, &old.digest, vec![after_early]).unwrap();
    let old_files = archive::paths(root, old.document["passes"][0]["id"].as_str().unwrap());
    let source_len = file_size(&old_files.archive) + file_size(&old_files.index);
    SELECTIONS.with_borrow_mut(|trace| *trace = Some(Vec::new()));
    expiry_policy::metrics::GENERATIONS.with_borrow_mut(|g| g.clear());
    let (log, _, rewrites) = attempt_at_budget_with_hook(&store, now, u64::MAX, "window_boundary", budget, None);
    let (publications, read, written) = expiry_policy::metrics::GENERATIONS.with_borrow(|g| g.values().fold(
        (0u32, 0u64, 0u64), |(p, r, w), v| (p + v.publications, r + v.read, w + v.written)
    ));
    let trials = SELECTIONS.with_borrow_mut(Option::take).unwrap();
    let pass = &source.document["passes"][0];
    let id = pass["id"].as_str().unwrap();
    let index: Value = serde_json::from_slice(&fs::read(archive::paths(&observed, id).index).unwrap()).unwrap();
    let same_member = index["members"].as_array().unwrap().iter().any(|member| {
        let ids = member["runIds"].as_array().unwrap();
        groups[31..].iter().all(|(run, _)| ids.contains(&json!(run)))
    });
    let remaining = before as i64 - early_saved - budget as i64;
    let b = measured_saving(&observed, &source, &signer, &groups[31..32], now, 2);
    let c = measured_saving(&observed, &source, &signer, &groups[32..], now, 3);
    let both = measured_saving(&observed, &source, &signer, &groups[31..], now, 4);
    let tried = trials.len() == 1 && trials[0].1 == groups;
    let after = log["totalAfterBytes"].as_u64().unwrap();
    println!("boundary_witness groups=33 calibrated_early=31 same_member={same_member} b_net={b} c_net={c} pair_net={both} early_net={early_saved} remaining={remaining} before={before} budget={budget} after={after} pair_tried={tried} rewrites={rewrites} publications={publications} archive_read={read} archive_written={written}");
    let final_ledger = ledger::parse(&ledger::read_raw(root).unwrap().unwrap(), &signer).unwrap();
    let markers = &final_ledger.document["passes"][0]["expiredDetails"];
    check_histories_and_restart(store, &groups, &histories, markers);
    let source_read = expiry_policy::metrics::GENERATIONS.with_borrow(|g| g[old.document["passes"][0]["id"].as_str().unwrap()].read);
    assert_eq!((rewrites, publications, source_read), (1, 1, source_len));
    assert!(same_member && b <= 0 && c <= 0 && remaining > 0 && both >= remaining, "synthetic geometry must be measured on the calibrated source");
    assert!(tried && after <= budget && groups[31..].iter().all(|(id, _)| markers[id] == json!([4])), "the scheduler missed a covering boundary pair");
}

fn check_histories_and_restart(store: std::sync::Arc<RuntimeStore>, groups: &[(String, Vec<u64>)], histories: &[Vec<Value>], markers: &Value) {
    let compare = |store: &RuntimeStore| {
        for ((id, _), original) in groups.iter().zip(histories) {
            let actual = store.read_run_full(id).unwrap();
            assert_eq!(&actual[..3], &original[..3]);
            assert_eq!(&actual[4..], &original[4..]);
            if markers[id] == json!([4]) { assert_eq!(actual[3]["payload"]["chunk"], ""); }
            else { assert_eq!(actual[3], original[3]); }
        }
    };
    let config = crate::JournalConfig { root_dir:store.journal_root().to_owned(), owner_id:"fixture".into(), external_key:None, created_at:"2026-01-01T00:00:00Z".into() };
    compare(&store);
    drop(store);
    compare(&RuntimeStore::open(config).unwrap());
}

#[test]
fn m10_exhausted_window_keeps_its_unpublished_boundary_pair() {
    exercise_exhausted_window(31, false);
}

#[test]
fn m10_rejected_boundary_preserves_the_next_windows_own_prefix() {
    exercise_exhausted_window(32, false);
}

#[test]
fn m12_full_pass_cannot_exceed_the_read_or_write_budget_on_expiry_alone() {
    exercise_exhausted_window(31, true);
}

fn seed_exhausted_window(store: &RuntimeStore, cheap_groups: usize) -> (Vec<(String, Vec<u64>)>, Vec<Vec<Value>>) {
    let shared: String = (0..28).map(|n| sha256_hex(format!("shared-{n}").as_bytes())).collect();
    let mut groups = Vec::new();
    let mut histories = Vec::new();
    for n in 0..cheap_groups + 2 {
        let id = format!("{}-{n:02}", "z".repeat(153));
        let body = if n < cheap_groups { "x" } else { &shared };
        seed_command(store, &id, "2026-01-01T00:00:00Z", 1, body);
        histories.push(store.read_run_full(&id).unwrap());
        groups.push((id, vec![4]));
    }
    (groups, histories)
}

#[test]
fn m12_diagnostic_same_full_pass_setup_on_restart() {
    use crate::journal_compaction::{compact, cost::Cost};
    let (_dir, store) = paced_store();
    let root = store.journal_root().to_owned();
    let now = parse_iso("2026-01-10T00:00:00Z").unwrap();
    let (groups, histories) = seed_exhausted_window(&store, 31);
    let audit = fs::read(root.join("events.audit.jsonl")).unwrap();
    let artifacts = || {
        let mut files = Vec::new();
        for entry in fs::read_dir(&root).unwrap().filter_map(Result::ok) {
            let path = entry.path();
            if path.is_file() {
                files.push((entry.file_name().to_string_lossy().into_owned(), sha256_hex(&fs::read(path).unwrap())));
            }
        }
        if let Ok(dirs) = fs::read_dir(root.join(swap::BACKUPS_DIR)) {
            for dir in dirs.filter_map(Result::ok) {
                for entry in fs::read_dir(dir.path()).unwrap().filter_map(Result::ok) {
                    let path = entry.path();
                    if path.is_file() {
                        files.push((path.strip_prefix(&root).unwrap().to_string_lossy().into_owned(), sha256_hex(&fs::read(&path).unwrap())));
                    }
                }
            }
        }
        files.sort();
        files
    };
    let tick = |store: &RuntimeStore, ordinal| {
        let before = artifacts();
        let meter = Cost::begin(&root).unwrap();
        let outcome = meter.run(|| compact::compact_measured(store, CompactionOptions {
            force: true, now_ms: Some(now), ..Default::default()
        }, meter.before_bytes));
        let after = artifacts();
        let (status, reason, backup) = match outcome {
            Ok(result) => (result.outcome, result.reason, result.backup_dir),
            Err(error) => ("error", error, None),
        };
        println!("m12_same_full_pass {}", json!({"tick":ordinal,"reason":reason,"outcome":status,
            "backup":backup,"before":before,"after":after,"cost":meter.receipt()}));
        for ((id, _), history) in groups.iter().zip(&histories) {
            assert_eq!(&store.read_run_full(id).unwrap(), history);
        }
        assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(), audit);
    };
    tick(&store, 1);
    drop(store);
    let reopened = RuntimeStore::open(crate::JournalConfig { root_dir:root.clone(), owner_id:"fixture".into(),
        external_key:None, created_at:"2026-01-01T00:00:00Z".into() }).unwrap();
    tick(&reopened, 2);
}

fn exercise_exhausted_window(cheap_groups: usize, check_io_budget: bool) {
    let (dir, store) = paced_store();
    let root = store.journal_root();
    let now = parse_iso("2026-01-10T00:00:00Z").unwrap();
    let (groups, histories) = seed_exhausted_window(&store, cheap_groups);
    let archived = store.compact_journal(CompactionOptions { force: true, now_ms: Some(now), ..Default::default() }).unwrap();
    assert_eq!(archived.reason, "archived");
    let signer = store.compaction_exclusive(|j| j.record_verifier()).unwrap();
    let original = ledger::parse(&ledger::read_raw(root).unwrap().unwrap(), &signer).unwrap();
    assert_eq!(original.passes().len(), 1);
    let pass = &original.document["passes"][0];
    let id = pass["id"].as_str().unwrap();
    let scratch = dir.path().join("calibration");
    copy_generation(root, &scratch, pass);
    let index: Value = serde_json::from_slice(&fs::read(archive::paths(&scratch, id).index).unwrap()).unwrap();
    assert!(index["members"].as_array().unwrap().iter().any(|m| {
        groups[cheap_groups..].iter().all(|(run, _)| m["runIds"].as_array().unwrap().contains(&json!(run)))
    }));

    // Measure every distinct legal trial in the first window on the original signed source.
    let gain = |selection: &[(String, Vec<u64>)]| measured_saving(&scratch, &original, &signer, selection, now, 1);
    let prefixes: Vec<_> = (1..=32).map(|end| gain(&groups[..end])).collect();
    let singles: Vec<_> = groups.chunks(1).map(gain).collect();
    let neighbors: Vec<_> = groups.windows(2).map(gain).collect();
    let prefix_max = *prefixes.iter().max().unwrap();
    let single_max = *singles.iter().max().unwrap();
    let other_pair_max = *neighbors[..cheap_groups].iter().max().unwrap();
    let (b, c, pair) = (singles[cheap_groups], singles[cheap_groups + 1], neighbors[cheap_groups]);
    let before = journal_bytes(root).unwrap();
    let budget = before - 128;
    println!("exhausted_geometry early_groups={cheap_groups} first_window_distinct=63 max_prefix={prefix_max} max_single={single_max} max_other_adjacent_pair={other_pair_max} b_net={b} c_net={c} pair_net={pair} deficit=128");
    assert!(prefix_max <= 0 && single_max <= 0 && other_pair_max <= 0 && pair >= 128);

    SELECTIONS.with_borrow_mut(|trace| *trace = Some(Vec::new()));
    expiry_policy::metrics::GENERATIONS.with_borrow_mut(|g| g.clear());
    let (log, _, rewrites) = attempt_at_budget_with_hook(&store, now, u64::MAX, "exhausted_window", budget, None);
    let trials = SELECTIONS.with_borrow_mut(Option::take).unwrap();
    let (pubs, read, written) = expiry_policy::metrics::GENERATIONS.with_borrow(|g| g.values().fold(
        (0u32, 0u64, 0u64), |(p, r, w), v| (p + v.publications, r + v.read, w + v.written)
    ));
    let tried = trials.iter().any(|(from, sel)| from == id && sel == &groups[cheap_groups..]);
    let distinct = trials.iter().collect::<HashSet<_>>().len();
    let after = log["totalAfterBytes"].as_u64().unwrap();
    println!("exhausted_schedule early_groups={cheap_groups} before={before} budget={budget} after={after} pair_on_original={tried} rewrites={rewrites} distinct={distinct} publications={pubs} archive_read={read} archive_written={written}");
    assert_eq!(rewrites as usize, distinct);
    assert!(trials.iter().all(|(from, selection)| from == id && selection.len() <= 32));
    let final_ledger = ledger::parse(&ledger::read_raw(root).unwrap().unwrap(), &signer).unwrap();
    let markers = &final_ledger.document["passes"][0]["expiredDetails"];
    assert!(!root.join(RECEIPT).exists());
    assert_eq!(fs::read_dir(root.join("archive")).unwrap().count(), 2);
    check_histories_and_restart(store, &groups, &histories, markers);
    assert!(tried && pubs == 1 && after <= budget, "the unpublished boundary pair must cover the deficit");
    assert!(markers.as_object().is_some_and(|m| m.len() == 2));
    assert!(groups[cheap_groups..].iter().all(|(run, _)| markers[run] == json!([4])));
    if check_io_budget {
        // The whole initial journal is an intentionally generous upper bound on unique source bytes.
        // Archive-only transfers are a lower bound on the measured mechanism, sufficient to detect a breach.
        let receipt=&log["cost"];
        println!("m12_full_expiry_cost {receipt}");
        assert_eq!(receipt["coverageComplete"],true);
        for key in ["readBytes","writtenBytes"] {
            assert!(receipt["io"]["total"][key].as_u64().unwrap()<=receipt["confirmedLimits"][key].as_u64().unwrap());
        }
        let read_limit = before * 3;
        let write_limit = before + before / 2;
        println!("m12_io_lower_bound initial_journal={before} read_limit={read_limit} write_limit={write_limit} archive_read={read} archive_written={written}");
        assert!(read <= read_limit && written <= write_limit, "archive transfers alone exceed the full pass budget");
    }
    let original_files = archive::paths(&scratch, id);
    let source_len = file_size(&original_files.archive) + file_size(&original_files.index);
    let source_read = expiry_policy::metrics::GENERATIONS.with_borrow(|g| g[id].read);
    assert_eq!((rewrites, pubs, source_read), (1, 1, source_len), "one source pass and one streamed generation");
}
