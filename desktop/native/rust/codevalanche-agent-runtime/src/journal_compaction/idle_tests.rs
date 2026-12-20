use super::{attempt, fs, json, RuntimeStore, Value};
use crate::journal_compaction::{cost::Cost, swap};

// The refusal marker is durable, but its explanatory record was interrupted.
// Count real directory opens through the scheduler's own I/O observer.
pub(super) fn check_repeated_refusal(store: &RuntimeStore, now: i64, cold: &Value) {
    let root = store.journal_root();
    let audit = fs::read(root.join("events.audit.jsonl")).unwrap();
    let history = store.read_run_full("large-active-23").unwrap();
    let marker_dirs = [swap::BACKUPS_DIR, "leases", "worker-leases"]
        .iter()
        .filter(|dir| root.join(dir).is_dir())
        .count() as u64;
    let meter = Cost::begin(root).unwrap();
    let inventory = meter.run(|| meter.receipt())["io"]["operations"]["directory"]
        .as_u64()
        .unwrap();
    let mut opens = Vec::new();
    for tick in 2..=3 {
        let (again, scans, rewrites) = attempt(store, now + tick, u64::MAX, "idle_after_interruption");
        assert_eq!(again["reason"], "read_budget_infeasible");
        assert_eq!(
            again["cost"]["io"]["total"],
            json!({"readBytes":0,"writtenBytes":0})
        );
        for field in ["cumulative", "conservativeCumulative"] {
            assert_eq!(again["cost"]["io"][field], cold["cost"]["io"][field]);
        }
        assert_eq!(again["cost"]["confirmedLimits"], cold["cost"]["confirmedLimits"]);
        assert_eq!(again["totalBeforeBytes"], again["totalAfterBytes"]);
        assert_eq!((scans, rewrites), ((0, 0, 0, 0), 0));
        let directories = again["cost"]["io"]["operations"]["directory"].as_u64().unwrap();
        println!(
            "idle tick={tick} directories={directories} inventory={inventory} identity={marker_dirs} io={}",
            again["cost"]["io"]["total"]
        );
        opens.push(directories);
    }
    assert_eq!(store.read_run_full("large-active-23").unwrap(), history);
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(), audit);
    assert_eq!(
        opens,
        [inventory + marker_dirs + 1; 2],
        "one root scan for all pacing markers"
    );
}

#[test]
fn fresh_marker_names_do_not_authorize_an_unsigned_decision() {
    use crate::journal_compaction::{cost_pacing, CompactionOptions};

    let (_dir, store) = super::paced_store();
    super::seed(&store, "old", "2026-01-01T00:00:00Z");
    let root = store.journal_root();
    let now = super::parse_iso("2026-01-10T00:00:00Z").unwrap();
    let options = CompactionOptions::default();
    let first = cost_pacing::live_markers(root).unwrap();
    assert!(first.debits.is_empty() && first.reviews.is_empty() && first.holds.is_empty());
    let tag = "0".repeat(64);
    let deadline = i64::MAX;
    for name in [
        format!("events.compaction-read-hold.all-{deadline}.{deadline}.{tag}"),
        format!("events.archive-reviewed.{deadline}.{deadline}.{tag}"),
        format!("events.compaction-live-debit.1-1-1-1-unknown_absent.{tag}"),
        "events.compaction-read-hold.incomplete".to_owned(),
    ] {
        fs::write(root.join(name), []).unwrap();
    }
    let next = cost_pacing::live_markers(root).unwrap();
    assert_eq!(
        (next.debits.len(), next.reviews.len(), next.holds.len()),
        (1, 1, 1)
    );
    assert_eq!(cost_pacing::inherit_debit(&store, next.debits).unwrap(), None);
    assert!(!cost_pacing::reviewed(&store, &options, now, next.reviews).unwrap());
    assert_eq!(
        cost_pacing::read_hold(&store, now, &options, next.holds).unwrap(),
        None
    );
}
