//! Audit de performanță (7 nov 2026): costul unui append nu are voie să crească
//! cu lungimea jurnalului.
//!
//! Înainte, fiecare `append` recitea și re-verifica TOT lanțul semnat (parse
//! JSON + HMAC + SHA-256 pe fiecare linie), deci un jurnal cu N evenimente
//! costa O(N) la fiecare eveniment nou și O(N²) pe o sesiune. Un agent care
//! transmite text produce un eveniment pe fiecare fragment, iar toți agenții
//! trec prin același scriitor, așa că un profil vechi încetinea toți agenții.
//!
//! Garanțiile rămân: deschiderea, `refresh`, `verified_events` și orice
//! schimbare observată pe disc între două appenduri (cap, ancoră, lungime sau
//! dată de modificare a fișierelor, tranzacție rămasă) duc la verificarea
//! completă, ca înainte.
use super::*;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

const NOW: &str = "2026-11-07T12:00:00.000Z";

struct CountingReader(Arc<AtomicUsize>);
impl LegacyJournalReader for CountingReader {
    fn decode_event(&mut self, raw: &str) -> Result<Value> {
        self.0.fetch_add(1, Ordering::SeqCst);
        serde_json::from_str(raw).map_err(err)
    }
    fn begin(&mut self, _: &Path, _: &RecordVerifier) -> Result<()> {
        Ok(())
    }
    fn rewritten(&mut self, _: u64, _: &str, _: &str) -> Result<bool> {
        Ok(false)
    }
    fn finish(&mut self, _: u64) -> Result<()> {
        Ok(())
    }
}

/// Un fragment de răspuns așa cum îl comite runtime-ul (`tool.stdout` cu un
/// cadru `codevalanche.assistant_delta.v1`).
fn delta(run: &str, seq: u64) -> Value {
    if seq == 1 {
        return json!({"v":1,"runId":run,"seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{"task":"perf"}});
    }
    let frame = json!({"format":"codevalanche.assistant_delta.v1","text":format!("fragment {seq}: un rând obișnuit de răspuns, cu câteva cuvinte în plus. ")}).to_string();
    json!({"v":1,"runId":run,"seq":seq,"ts":NOW,"kind":"tool.stdout","payloadV":1,
        "payload":{"toolCallId":"call_perf","capabilityId":"external_agent.run","providerId":"codex","chunk":format!("{frame}\n")}})
}

fn counting(root: &Path) -> (Journal, Arc<AtomicUsize>) {
    let decoded = Arc::new(AtomicUsize::new(0));
    let journal = Journal::open_with_reader(
        root,
        NOW,
        "perf-owner",
        None,
        Some(Box::new(CountingReader(decoded.clone()))),
    )
    .unwrap();
    (journal, decoded)
}

fn push_time_forward(path: &Path) {
    let file = fs::OpenOptions::new().write(true).open(path).unwrap();
    let later = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
    file.set_modified(later).unwrap();
}

#[test]
fn an_append_does_not_rewalk_the_chain_it_committed_itself() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let (mut journal, decoded) = counting(&root);
    for seq in 1..=60 {
        journal.append(&delta("run_perf", seq), NOW).unwrap();
    }
    decoded.store(0, Ordering::SeqCst);
    for seq in 61..=70 {
        journal.append(&delta("run_perf", seq), NOW).unwrap();
    }
    assert_eq!(
        decoded.load(Ordering::SeqCst),
        0,
        "zece appenduri pe un jurnal de 60 de linii nu trebuie să recitească lanțul"
    );
    drop(journal);
    // Lanțul scris pe calea rapidă rămâne complet și verificabil de la zero.
    let (_reopened, decoded) = counting(&root);
    assert_eq!(decoded.load(Ordering::SeqCst), 70);
}

#[test]
fn a_refused_append_keeps_the_fast_path_consistent() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let (mut journal, decoded) = counting(&root);
    for seq in 1..=5 {
        journal.append(&delta("run_perf", seq), NOW).unwrap();
    }
    // Secvență greșită și un al doilea run.started: refuzate fără octeți scriși.
    assert!(journal.append(&delta("run_perf", 9), NOW).is_err());
    assert!(journal.append(&delta("run_perf", 1), NOW).is_err());
    decoded.store(0, Ordering::SeqCst);
    journal.append(&delta("run_perf", 6), NOW).unwrap();
    assert_eq!(decoded.load(Ordering::SeqCst), 0);
    drop(journal);
    let (_reopened, decoded) = counting(&root);
    assert_eq!(decoded.load(Ordering::SeqCst), 6);
}

#[test]
fn b2_appends_reuse_the_same_owner_lease_until_half_its_ttl_has_passed() {
    use codevalanche_fs_atomic::io_scope::{Observer, Scope};
    use std::io;
    use std::sync::Mutex;

    #[derive(Default)]
    struct LeaseWrites {
        replacements: AtomicUsize,
        transaction: Mutex<Option<Value>>,
    }
    impl Observer for LeaseWrites {
        fn transfer(
            &self,
            _: &str,
            _: &Path,
            _: u64,
            _: bool,
            requested: usize,
            operation: &mut dyn FnMut(usize) -> io::Result<usize>,
        ) -> io::Result<usize> {
            operation(requested)
        }
        fn replaced(&self, path: &Path) {
            if path.ends_with("run_perf.lease.json") {
                self.replacements.fetch_add(1, Ordering::SeqCst);
            } else if path.ends_with("events.transaction.json") && path.is_file() {
                let transaction = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
                *self.transaction.lock().unwrap() = Some(transaction);
            }
        }
        fn operation(&self, _: &str, _: &'static str) {}
    }

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let (mut journal, _) = counting(&root);
    let writes = Arc::new(LeaseWrites::default());
    let lease = lease_file(&root, "run_perf");
    let boundary = "2026-11-07T12:00:15.000Z";
    let past_boundary = "2026-11-07T12:00:15.001Z";
    let past_expiry = "2026-11-07T12:01:00.000Z";
    for (index, (now, count, heartbeat)) in [
        (NOW, 1, NOW),
        ("2026-11-07T12:00:00.030Z", 1, NOW),
        (boundary, 1, NOW),
        (past_boundary, 2, past_boundary),
        (boundary, 3, boundary), // Clock moved back before the durable heartbeat.
        (past_expiry, 4, past_expiry),
    ]
    .into_iter()
    .enumerate()
    {
        let previous_lease = disk::optional_lease(&lease).unwrap().unwrap_or(Value::Null);
        let mut event = delta("run_perf", index as u64 + 1);
        event["ts"] = json!(now);
        Scope::run(Some(Scope::new(writes.clone(), "append")), || {
            journal.append(&event, now).unwrap();
        });
        assert_eq!(
            writes.replacements.load(Ordering::SeqCst),
            count,
            "append at {now}"
        );
        let persisted = disk::json(&lease).unwrap();
        assert_eq!(
            persisted,
            json!({"v":1,"ownerId":"perf-owner","acquiredAt":NOW,"heartbeatAt":heartbeat,"expiresAt":add_ms(heartbeat, 30_000).unwrap()}),
            "append at {now}"
        );
        let tx = writes.transaction.lock().unwrap().take().unwrap();
        assert_eq!(tx["previousLease"], previous_lease);
        for field in ["ownerId", "acquiredAt", "heartbeatAt", "expiresAt"] {
            assert_eq!(
                tx["leaseGrant"][field], persisted[field],
                "grant {field} at {now}"
            );
        }
    }

    drop(journal);
    let (mut reopened, _) = counting(&root);
    let events = reopened.verified_events().unwrap();
    let sequences: Vec<_> = events.iter().map(|event| event["seq"].as_u64().unwrap()).collect();
    assert_eq!(sequences, [1, 2, 3, 4, 5, 6]);
}

#[test]
fn b2_foreign_project_lease_still_requires_an_exact_takeover_grant_at_expiry() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let run = format!("project-control:{}", "a".repeat(64));
    let lease = lease_file(&root, &run);
    let project_event = |seq: u64, now: &str, kind: &str, payload: Value| {
        json!({"v":1,"runId":run,"seq":seq,"ts":now,"kind":kind,"payloadV":1,"payload":payload})
    };
    let not_expired = "2026-11-07T12:00:29.999Z";
    let expiry = "2026-11-07T12:00:30.000Z";
    let takeover_expiry = "2026-11-07T12:01:00.000Z";
    let mut previous = Journal::open(&root, NOW, "previous-owner").unwrap();
    previous
        .append(&project_event(1, NOW, "project.created", json!({})), NOW)
        .unwrap();
    let active = "2026-11-07T12:00:00.030Z";
    previous
        .append(&project_event(2, active, "project.transition", json!({})), active)
        .unwrap();
    drop(previous);

    let (mut journal, _) = counting(&root);
    let mut transition = project_event(3, expiry, "project.transition", json!({}));
    assert_eq!(
        journal.append(&transition, not_expired).unwrap_err(),
        "run_lease_held"
    );
    assert_eq!(
        journal.append(&transition, expiry).unwrap_err(),
        "run_lease_expired_requires_takeover"
    );
    let grant = json!({"ownerId":"perf-owner","previousOwnerId":"previous-owner","acquiredAt":expiry,"heartbeatAt":expiry,"expiresAt":takeover_expiry,
        "previousHeartbeatAt":NOW,"previousExpiresAt":expiry,"reason":"takeover"});
    transition["payload"]["leaseGrant"] = grant.clone();
    assert_eq!(
        journal.append(&transition, not_expired).unwrap_err(),
        "run_lease_held"
    );
    transition["payload"]["leaseGrant"]["heartbeatAt"] = json!(takeover_expiry);
    assert_eq!(
        journal.append(&transition, expiry).unwrap_err(),
        "project_control_lease_grant_future_clock"
    );
    transition["payload"]["leaseGrant"] = grant.clone();
    transition["payload"]["leaseGrant"]["previousHeartbeatAt"] = json!(not_expired);
    assert_eq!(
        journal.append(&transition, expiry).unwrap_err(),
        "run_lease_takeover_grant_mismatch"
    );
    assert_eq!(disk::json(&lease).unwrap()["ownerId"], "previous-owner");

    transition["payload"]["leaseGrant"] = grant;
    journal.append(&transition, expiry).unwrap();
    assert_eq!(
        disk::json(&lease).unwrap(),
        json!({"v":1,"ownerId":"perf-owner","acquiredAt":expiry,"heartbeatAt":expiry,"expiresAt":takeover_expiry})
    );
    drop(journal);
    let (mut reopened, _) = counting(&root);
    assert_eq!(reopened.verified_events().unwrap().len(), 3);
}

#[test]
fn a_same_length_edit_between_appends_is_still_refused() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let (mut journal, _) = counting(&root);
    for seq in 1..=4 {
        journal.append(&delta("run_perf", seq), NOW).unwrap();
    }
    let path = root.join("events.jsonl");
    let bytes = fs::read_to_string(&path).unwrap();
    assert!(bytes.contains("fragment 3:"));
    fs::write(&path, bytes.replace("fragment 3:", "fragment 7:")).unwrap();
    push_time_forward(&path);
    assert!(journal.append(&delta("run_perf", 5), NOW).is_err());
}

#[test]
fn a_foreign_line_after_the_head_is_still_refused() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let (mut journal, _) = counting(&root);
    for seq in 1..=3 {
        journal.append(&delta("run_perf", seq), NOW).unwrap();
    }
    let mut file = fs::OpenOptions::new()
        .append(true)
        .open(root.join("events.jsonl"))
        .unwrap();
    std::io::Write::write_all(&mut file, b"{\"foreign\":true}\n").unwrap();
    drop(file);
    assert!(journal.append(&delta("run_perf", 4), NOW).is_err());
}

#[test]
fn a_replayed_older_head_is_still_refused() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let (mut journal, _) = counting(&root);
    for seq in 1..=3 {
        journal.append(&delta("run_perf", seq), NOW).unwrap();
    }
    let head_path = root.join("events.head.json");
    let older = fs::read(&head_path).unwrap();
    journal.append(&delta("run_perf", 4), NOW).unwrap();
    fs::write(&head_path, older).unwrap();
    assert!(journal.append(&delta("run_perf", 5), NOW).is_err());
}

#[test]
fn a_changed_key_is_still_refused_on_the_fast_path() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let (mut journal, _) = counting(&root);
    for seq in 1..=3 {
        journal.append(&delta("run_perf", seq), NOW).unwrap();
    }
    fs::write(root.join("events.audit.key"), "another-key\n").unwrap();
    assert!(journal.append(&delta("run_perf", 4), NOW).is_err());
}

#[test]
fn a_pending_transaction_takes_the_complete_recovery_path() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let (mut journal, decoded) = counting(&root);
    for seq in 1..=3 {
        journal.append(&delta("run_perf", seq), NOW).unwrap();
    }
    // O tranzacție nesemnată lăsată pe disc: recuperarea completă o refuză,
    // exact ca înainte; calea rapidă nu are voie să o ocolească.
    fs::write(
        root.join("events.transaction.json"),
        "{\"v\":1,\"mac\":\"x\"}\n",
    )
    .unwrap();
    decoded.store(0, Ordering::SeqCst);
    assert!(journal.append(&delta("run_perf", 4), NOW).is_err());
}

/// Benchmark manual, nu rulează în suita obișnuită:
/// `cargo test --release -p codevalanche-agent-durable-writer append_cost_benchmark -- --ignored --nocapture`
#[test]
#[ignore = "benchmark run by hand in release mode; prints timings, checks nothing"]
fn append_cost_benchmark() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let (mut journal, decoded) = counting(&root);
    let checkpoints: Vec<u64> = std::env::var("PERF_JOURNAL_CHECKPOINTS")
        .ok()
        .map(|v| v.split(',').filter_map(|s| s.trim().parse().ok()).collect())
        .unwrap_or_else(|| vec![100, 1000, 2000, 4000]);
    let sample = 20u64;
    let mut seq = 0u64;
    let started = std::time::Instant::now();
    for checkpoint in checkpoints {
        while seq < checkpoint {
            seq += 1;
            journal.append(&delta("run_perf", seq), NOW).unwrap();
        }
        decoded.store(0, Ordering::SeqCst);
        let at = std::time::Instant::now();
        for _ in 0..sample {
            seq += 1;
            journal.append(&delta("run_perf", seq), NOW).unwrap();
        }
        let per_append = at.elapsed().as_secs_f64() * 1000.0 / sample as f64;
        let bytes = fs::metadata(root.join("events.jsonl")).unwrap().len();
        println!(
            "PERF journal_events={checkpoint} journal_bytes={bytes} append_ms={per_append:.3} lines_reread_per_append={}",
            decoded.load(Ordering::SeqCst) as u64 / sample
        );
    }
    println!(
        "PERF total_appends={seq} total_seconds={:.2}",
        started.elapsed().as_secs_f64()
    );
}

/// Owner, 9 Nov 2026 (1.1.40): reading one old run after a restart walked the
/// whole log again (15-19 s on 359 MB). The complete walk notes where each
/// run's lines are; a later read of a few runs reads only their lines, while
/// the files are exactly what that walk and this writer's commits left.
#[test]
fn reading_a_few_runs_reads_only_their_lines_and_any_change_on_disk_walks_again() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let (mut journal, _) = counting(&root);
    for seq in 1..=20 {
        for run in ["run_a", "run_b", "run_c"] {
            journal.append(&delta(run, seq), NOW).unwrap();
        }
    }
    drop(journal);
    let (mut journal, decoded) = counting(&root);
    let wanted: std::collections::HashSet<String> = ["run_b".to_owned()].into_iter().collect();
    let walked: Vec<Value> = {
        let mut all = Vec::new();
        journal.verified_events_each(&mut |event| {
            if event["runId"] == "run_b" {
                all.push(event);
            }
            Ok(())
        }).unwrap();
        all
    };
    decoded.store(0, Ordering::SeqCst);
    let read = journal.verified_events_of(&wanted).unwrap();
    assert_eq!(read, walked, "the indexed read gives exactly the walked events, in order");
    assert_eq!(decoded.load(Ordering::SeqCst), 20, "only run_b's 20 lines are read, not all 60");
    // This writer's own commits extend what it knows.
    for seq in 21..=25 {
        journal.append(&delta("run_b", seq), NOW).unwrap();
    }
    journal.append(&delta("run_a", 21), NOW).unwrap();
    decoded.store(0, Ordering::SeqCst);
    let read = journal.verified_events_of(&wanted).unwrap();
    assert_eq!(read.len(), 25);
    assert_eq!(read.last().unwrap()["seq"], 25);
    assert_eq!(decoded.load(Ordering::SeqCst), 25);
    // A change on disk that this writer did not make is never read from the index.
    let path = root.join("events.jsonl");
    let bytes = fs::read_to_string(&path).unwrap();
    fs::write(&path, bytes.replacen("fragment 3:", "fragment 8:", 1)).unwrap();
    push_time_forward(&path);
    assert!(journal.verified_events_of(&wanted).is_err(), "an edited log is walked and refused");
}

/// The plan lets a reader off the writer's thread read authenticated lines;
/// it holds across this writer's own commits and never across a change on disk.
#[test]
fn a_line_plan_holds_across_own_commits_and_not_across_a_change_on_disk() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let (mut journal, _) = counting(&root);
    for seq in 1..=5 {
        journal.append(&delta("run_a", seq), NOW).unwrap();
        journal.append(&delta("run_b", seq), NOW).unwrap();
    }
    drop(journal);
    let (mut journal, _) = counting(&root);
    let wanted: std::collections::HashSet<String> = ["run_a".to_owned()].into_iter().collect();
    let plan = journal.line_plan(&wanted).unwrap().expect("a complete walk at opening");
    assert_eq!(plan.lines.len(), 5);
    let bytes = fs::read(&plan.path).unwrap();
    for (seq, (offset, length)) in plan.lines.iter().enumerate() {
        let line: Value = serde_json::from_slice(&bytes[*offset as usize..(*offset + *length as u64) as usize]).unwrap();
        assert_eq!(line["runId"], "run_a");
        assert_eq!(line["seq"], seq as u64 + 1);
    }
    journal.append(&delta("run_a", 6), NOW).unwrap();
    assert!(journal.line_plan_holds(plan.generation).unwrap(), "own commits keep the plan");
    let path = root.join("events.jsonl");
    let text = fs::read_to_string(&path).unwrap();
    fs::write(&path, text.replacen("fragment 2:", "fragment 9:", 1)).unwrap();
    push_time_forward(&path);
    assert!(!journal.line_plan_holds(plan.generation).unwrap(), "a change on disk never holds");
    assert!(journal.line_plan(&wanted).unwrap().is_none());
}
