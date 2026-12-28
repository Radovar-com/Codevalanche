//! Group commit (1.1.85.3). On Linux under host disk load one fsync took
//! 0.4-0.7 s and every streamed text piece was its own durable commit (about
//! nine fsyncs), so a 27 s answer took about 18 minutes to reach the window.
//! Consecutive events of one run now share one transaction and one set of
//! syncs; every receipt still exists only after that shared commit is durable.
use super::*;
use crate::disk::slow_disk;
use std::{
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const NOW: &str = "2026-12-17T12:00:00.000Z";

fn event(run: &str, seq: u64) -> Value {
    if seq == 1 {
        return json!({"v":1,"runId":run,"seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{"task":"group"}});
    }
    let frame = json!({"format":"codevalanche.assistant_delta.v1","itemId":"msg","text":format!("piece {seq} "),"done":false}).to_string();
    json!({"v":1,"runId":run,"seq":seq,"ts":NOW,"kind":"tool.stdout","payloadV":1,
        "payload":{"toolCallId":"call_group","capabilityId":"external_agent.run","providerId":"codex","chunk":format!("{frame}\n")}})
}
fn finished(run: &str, seq: u64) -> Value {
    json!({"v":1,"runId":run,"seq":seq,"ts":NOW,"kind":"run.finished","payloadV":1,"payload":{"reason":"done"}})
}
fn batch(events: impl IntoIterator<Item = Value>) -> Vec<(Value, String)> {
    events.into_iter().map(|e| (e, NOW.to_owned())).collect()
}
fn syncs() -> u64 {
    slow_disk::SYNCS.with(|n| n.get())
}

#[test]
fn group_commit_answers_what_one_by_one_answers_with_one_set_of_syncs() {
    let temp = tempfile::tempdir().unwrap();
    let (one, group) = (temp.path().join("one"), temp.path().join("group"));
    let mut a = Journal::open(&one, NOW, "owner").unwrap();
    let mut b = Journal::open(&group, NOW, "owner").unwrap();
    let before = syncs();
    let singles: Vec<_> = (1..=20).map(|seq| a.append_with_event(&event("run_g", seq), NOW).unwrap()).collect();
    let single_syncs = syncs() - before;
    let before = syncs();
    let grouped: Vec<_> = b
        .append_batch(&batch((1..=20).map(|seq| event("run_g", seq))))
        .into_iter()
        .map(Result::unwrap)
        .collect();
    let group_syncs = syncs() - before;
    assert_eq!(singles, grouped, "the same receipts and the same masked events");
    assert_eq!(fs::read(one.join("events.jsonl")).unwrap(), fs::read(group.join("events.jsonl")).unwrap());
    assert!(
        group_syncs * 10 <= single_syncs,
        "20 events in one group must cost about one event's syncs: {group_syncs} vs {single_syncs}"
    );
    assert_eq!(b.head()["eventCount"], 20);
    // The chain the group wrote is the chain a full walk accepts.
    drop(b);
    let mut reopened = Journal::open(&group, NOW, "owner").unwrap();
    assert_eq!(reopened.verified_events().unwrap().len(), 20);
    reopened.append(&finished("run_g", 21), NOW).unwrap();
}

#[test]
fn a_group_after_single_appends_and_a_terminal_last_event_keep_the_run_rules() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let mut j = Journal::open(&root, NOW, "owner").unwrap();
    j.append(&event("run_t", 1), NOW).unwrap();
    let mut group: Vec<_> = (2..=5).map(|seq| event("run_t", seq)).collect();
    group.push(finished("run_t", 6));
    assert!(j.append_batch(&batch(group)).iter().all(Result::is_ok));
    assert!(!lease_file(&root, "run_t").exists(), "the terminal event releases the run lease");
    assert!(!root.join("events.transaction.json").exists());
    assert_eq!(
        j.append(&event("run_t", 7), NOW).unwrap_err(),
        "invalid_codevalanche_agent_event_log",
        "nothing follows a terminal event"
    );
    drop(j);
    assert_eq!(Journal::open(&root, NOW, "owner").unwrap().verified_events().unwrap().len(), 6);
}

#[test]
fn a_refusal_inside_a_group_answers_exactly_as_one_by_one() {
    let temp = tempfile::tempdir().unwrap();
    let (one, group) = (temp.path().join("one"), temp.path().join("group"));
    let mut a = Journal::open(&one, NOW, "owner").unwrap();
    let mut b = Journal::open(&group, NOW, "owner").unwrap();
    // seq 4 is missing: 1..3 commit, 5 and 6 are refused; another run, a
    // terminal event in the middle, all take the one-by-one path.
    for events in [
        vec![event("r", 1), event("r", 2), event("r", 3), event("r", 5), event("r", 6)],
        vec![event("r", 4), event("other", 1), event("r", 5)],
        vec![finished("r", 6), event("r", 7)],
    ] {
        let singles: Vec<_> = events.iter().map(|e| a.append_with_event(e, NOW)).collect();
        assert_eq!(singles, b.append_batch(&batch(events)));
    }
    assert_eq!(a.head()["eventCount"], b.head()["eventCount"]);
    assert_eq!(fs::read(one.join("events.jsonl")).unwrap(), fs::read(group.join("events.jsonl")).unwrap());
}

#[test]
fn a_group_that_fails_after_the_files_moved_fails_every_event_and_leaves_the_previous_commit() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let mut j = Journal::open(&root, NOW, "owner").unwrap();
    j.append(&event("run_f", 1), NOW).unwrap();
    let committed = j.head().clone();
    WRITE_FAULTS.lock().unwrap().push((root.clone(), "after_event_line"));
    let results = j.append_batch(&batch((2..=6).map(|seq| event("run_f", seq))));
    WRITE_FAULTS.lock().unwrap().retain(|(r, _)| *r != root);
    assert_eq!(results.len(), 5);
    assert!(results.iter().all(|r| r.as_ref().unwrap_err() == "test_write_fault_after_event_line"));
    assert!(!j.last_append_refused_before_write(), "a partial write is never 'nothing written'");
    assert_eq!(j.head(), &committed);
    assert!(!root.join("events.transaction.json").exists());
    j.append(&event("run_f", 2), NOW).unwrap();
    drop(j);
    assert_eq!(Journal::open(&root, NOW, "owner").unwrap().verified_events().unwrap().len(), 2);
}

#[test]
fn a_crash_after_a_group_reached_the_anchor_recovers_forward_to_the_whole_group() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let mut j = Journal::open(&root, NOW, "owner").unwrap();
    j.append(&event("run_c", 1), NOW).unwrap();
    WRITE_FAULTS.lock().unwrap().push((root.clone(), "before_group_transaction_removed"));
    let results = j.append_batch(&batch((2..=8).map(|seq| event("run_c", seq))));
    WRITE_FAULTS.lock().unwrap().retain(|(r, _)| *r != root);
    assert!(results.iter().all(Result::is_err), "the process 'died' before any receipt");
    assert!(root.join("events.transaction.json").exists(), "the group's transaction is left behind");
    drop(j);
    // Recovery sees the anchor at the group's next head: the whole group stands.
    let mut reopened = Journal::open(&root, NOW, "owner").unwrap();
    assert!(!root.join("events.transaction.json").exists());
    assert_eq!(reopened.head()["eventCount"], 8);
    assert_eq!(reopened.verified_events().unwrap().len(), 8);
    reopened.append(&event("run_c", 9), NOW).unwrap();
}

#[test]
fn a_recovery_over_a_damaged_beginning_is_refused_and_changes_no_file() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let mut j = Journal::open(&root, NOW, "owner").unwrap();
    j.append(&event("run_d", 1), NOW).unwrap();
    WRITE_FAULTS.lock().unwrap().push((root.clone(), "before_group_transaction_removed"));
    assert!(j.append_batch(&batch((2..=3).map(|seq| event("run_d", seq)))).iter().all(Result::is_err));
    WRITE_FAULTS.lock().unwrap().retain(|(r, _)| *r != root);
    drop(j);
    let (events, pending) = (root.join("events.jsonl"), root.join("events.transaction.json"));
    let whole = fs::read_to_string(&events).unwrap();
    let damaged = whole.replacen("run_d", "run_x", 1);
    fs::write(&events, &damaged).unwrap();
    let transaction = fs::read(&pending).unwrap();
    assert!(Journal::open(&root, NOW, "owner").is_err());
    assert_eq!(fs::read_to_string(&events).unwrap(), damaged);
    assert_eq!(fs::read(&pending).unwrap(), transaction);
    // With its beginning back, the same journal opens.
    fs::write(&events, &whole).unwrap();
    assert_eq!(Journal::open(&root, NOW, "owner").unwrap().verified_events().unwrap().len(), 3);
}

#[test]
fn the_writer_commits_queued_appends_of_one_run_together_and_answers_each_in_order() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let writer = WriterClient::open(&root, NOW, "owner").unwrap();
    let ManyAdmission::Admitted(first) = writer.append_many((1..=10).map(|seq| event("run_w", seq)).collect(), NOW.into()) else {
        panic!("the group was not admitted");
    };
    // Single appends of the same run queued behind it join the next group.
    let singles: Vec<_> = (11..=20)
        .map(|seq| match writer.append(event("run_w", seq), NOW.into()) {
            Admission::Admitted(ticket) => ticket,
            _ => panic!("not admitted"),
        })
        .collect();
    for (n, ticket) in first.into_iter().chain(singles).enumerate() {
        assert_eq!(ticket.wait().unwrap()["seq"], n as u64 + 1);
    }
    assert_eq!(writer.last_committed_head().unwrap().document()["eventCount"], 20);
    // The first ten were one durable commit; the counter says so.
    assert!((2..=11).contains(&writer.durable_commits()), "{}", writer.durable_commits());
    // A refused group member answers as it would alone and blocks nothing else.
    let ManyAdmission::Admitted(tickets) =
        writer.append_many(vec![event("run_w", 21), event("run_w", 23)], NOW.into())
    else {
        panic!("not admitted");
    };
    let answers: Vec<_> = tickets.into_iter().map(Ticket::wait).collect();
    assert!(answers[0].is_ok());
    assert_eq!(answers[1].as_ref().unwrap_err(), "invalid_codevalanche_agent_event_log");
    let Admission::Admitted(next) = writer.append(event("run_w", 22), NOW.into()) else {
        panic!("not admitted");
    };
    next.wait().unwrap();
    writer.drain_for_shutdown().unwrap();
    drop(writer);
    assert_eq!(Journal::open(&root, NOW, "owner").unwrap().verified_events().unwrap().len(), 22);
}

#[test]
fn group_acknowledgement_helper() {
    let Some(root) = std::env::var_os("GROUP_WRITER_KILL_ROOT") else {
        return;
    };
    use std::io::Write;
    let writer = WriterClient::open(Path::new(&root), NOW, "fixture").unwrap();
    writeln!(std::io::stdout().lock()).unwrap();
    let mut seq = 1;
    loop {
        let group: Vec<_> = (seq..seq + 7).map(|s| event("kill_group", s)).collect();
        let ManyAdmission::Admitted(tickets) = writer.append_many(group, NOW.into()) else {
            panic!("not admitted");
        };
        for ticket in tickets {
            ticket.wait().unwrap();
        }
        seq += 7;
        let mut output = std::io::stdout().lock();
        writeln!(output, "GROUP_DURABLE_ACK {}", seq - 1).unwrap();
        output.flush().unwrap();
    }
}

#[test]
fn every_acknowledged_group_replays_after_an_abrupt_process_kill() {
    use std::{
        io::BufRead,
        process::{Command, Stdio},
    };
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "group_commit_tests::group_acknowledgement_helper", "--nocapture"])
        .env("GROUP_WRITER_KILL_ROOT", &root)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let output = child.stdout.take().unwrap();
    let (observed, acknowledgements) = mpsc::channel();
    let reader = thread::spawn(move || {
        for line in std::io::BufReader::new(output).lines().map_while(std::io::Result::ok) {
            if let Some(seq) = line.strip_prefix("GROUP_DURABLE_ACK ") {
                let _ = observed.send(seq.parse::<u64>().unwrap());
            }
        }
    });
    // Kill the writer in the middle of its stream, after a few acknowledged groups.
    let acked = (0..5)
        .map_while(|_| acknowledgements.recv_timeout(Duration::from_secs(20)).ok())
        .last()
        .expect("the helper acknowledged no group");
    child.kill().unwrap();
    child.wait().unwrap();
    reader.join().unwrap();
    let late = acknowledgements.try_iter().last().unwrap_or(acked);
    let mut reopened = Journal::open(&root, NOW, "fixture").unwrap();
    let replayed = reopened.verified_events().unwrap().len() as u64;
    assert!(replayed >= late, "acknowledged {late} events, replayed {replayed}");
    assert_eq!(replayed % 7, 0, "a group is all or nothing: {replayed}");
    assert!(!root.join("events.transaction.json").exists());
}

/// Benchmark (run alone): `cargo test -p codevalanche-agent-durable-writer --lib
/// group_commit_benchmark -- --ignored --exact --nocapture`. A Codex answer of 200
/// text pieces arriving every 10 ms (2 s), on a disk where every fsync takes
/// `GROUP_BENCH_FSYNC_MS` (default 50 ms; 400-700 ms was measured on Linux under
/// load). Before: one durable commit per piece, the producer waiting for each
/// receipt (the runtime's path today). After: a committer that takes every piece
/// already waiting and commits them together (`append_many`).
#[test]
#[ignore = "benchmark run by hand alone; simulates a slow fsync disk for seconds and prints timings"]
fn group_commit_benchmark() {
    let fsync_ms: u64 = std::env::var("GROUP_BENCH_FSYNC_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(50);
    let pieces: u64 = std::env::var("GROUP_BENCH_PIECES").ok().and_then(|v| v.parse().ok()).unwrap_or(200);
    slow_disk::DELAY_MICROS.store(fsync_ms * 1000, std::sync::atomic::Ordering::SeqCst);
    let arrival = Duration::from_millis(10);
    let run = |grouped: bool| -> (Duration, u64) {
        let temp = tempfile::tempdir().unwrap();
        let writer = std::sync::Arc::new(WriterClient::open(&temp.path().join("journal"), NOW, "bench").unwrap());
        let (tx, rx) = mpsc::channel::<Value>();
        let started = Instant::now();
        let producer = thread::spawn(move || {
            for seq in 1..=pieces {
                tx.send(event("run_bench", seq)).unwrap();
                thread::sleep(arrival);
            }
        });
        let mut commits = 0;
        let mut done = 0;
        while done < pieces {
            let mut group = vec![rx.recv().unwrap()];
            if grouped {
                group.extend(rx.try_iter().take(MAX_GROUP_BENCH - 1));
            }
            let count = group.len() as u64;
            let tickets = match writer.append_many(group, NOW.into()) {
                ManyAdmission::Admitted(tickets) => tickets,
                _ => panic!("not admitted"),
            };
            for ticket in tickets {
                ticket.wait().unwrap();
            }
            commits += 1;
            done += count;
        }
        let elapsed = started.elapsed();
        producer.join().unwrap();
        (elapsed, commits)
    };
    let (before, before_commits) = run(false);
    let (after, after_commits) = run(true);
    slow_disk::DELAY_MICROS.store(0, std::sync::atomic::Ordering::SeqCst);
    let rate = |d: Duration| pieces as f64 / d.as_secs_f64();
    println!(
        "GROUP_BENCH fsync={fsync_ms}ms pieces={pieces} arrival=10ms | one-by-one: {:.1}s, {} commits, {:.1} events/s | grouped: {:.1}s, {} commits, {:.1} events/s | speedup {:.1}x",
        before.as_secs_f64(), before_commits, rate(before),
        after.as_secs_f64(), after_commits, rate(after),
        before.as_secs_f64() / after.as_secs_f64()
    );
    assert!(after < before);
}
const MAX_GROUP_BENCH: usize = 64;

#[test]
fn mixed_commits_bind_each_receipt_to_the_persisted_line_and_reject_a_changed_tail() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("journal");
    let mut journal = Journal::open(&root, NOW, "owner").unwrap();
    let mut receipts = vec![journal.append(&event("mixed", 1), NOW).unwrap()];
    for answer in journal.append_batch(&batch((2..=4).map(|seq| event("mixed", seq)))) {
        receipts.push(answer.unwrap().0);
    }
    assert_eq!(journal.durable_commits(), 2);
    drop(journal);

    let path = root.join("events.jsonl");
    let lines = fs::read_to_string(&path).unwrap();
    let audit = fs::read_to_string(root.join("events.audit.jsonl")).unwrap();
    assert_eq!(lines.lines().count(), 4);
    assert_eq!(audit.lines().count(), 4);
    for ((line, signed), receipt) in lines.lines().zip(audit.lines()).zip(receipts) {
        let row: Value = serde_json::from_str(signed).unwrap();
        let digest = hash(line);
        assert_eq!(receipt["sha256"], digest);
        assert_eq!(row["eventHash"], format!("sha256:{digest}"));
    }
    let damaged = lines.replace("piece 4", "piece 5");
    assert_ne!(damaged, lines);
    fs::write(&path, &damaged).unwrap();
    assert_eq!(Journal::open(&root, NOW, "owner").err().unwrap(), "journal_chain_mismatch");
    assert_eq!(fs::read_to_string(path).unwrap(), damaged);
}
