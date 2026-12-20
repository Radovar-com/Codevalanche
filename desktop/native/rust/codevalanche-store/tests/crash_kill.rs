//! Brutal-kill durability: a child process writes transactions in a loop and
//! is killed (TerminateProcess on Windows, SIGKILL elsewhere) at a random
//! moment, 1,000 times against the same database. After every kill:
//!
//! * the store opens and `PRAGMA integrity_check` is clean;
//! * every transaction the child reported as committed is present;
//! * no transaction is partial: each one writes 3 events and 1 document with
//!   the same number, and the counts always line up.
//!
//! The child is this same test binary, re-run with an environment variable
//! that turns `child_writer` into the writer loop.
//! `CODEVALANCHE_STORE_CRASH_ITERATIONS` overrides the 1,000 (e.g. for a quick
//! local run); the seed is printed so a failure can be replayed with
//! `CODEVALANCHE_STORE_CRASH_SEED`.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use codevalanche_store::{Expect, Store, StoreOptions};
use serde_json::json;

const CHILD_ENV: &str = "CODEVALANCHE_STORE_CRASH_CHILD_DB";
const EVENTS_PER_TXN: u64 = 3;

fn child_options() -> StoreOptions {
    StoreOptions {
        // Small interval so kills also land inside automatic backups.
        backup_interval: Some(Duration::from_millis(15)),
        keep_backups: 3,
        ..StoreOptions::default()
    }
}

/// In the child: open, then commit transactions forever, printing `C <n>`
/// after each commit returns. Every 40th transaction also forces a backup.
#[test]
fn child_writer() {
    let Ok(db) = std::env::var(CHILD_ENV) else {
        return;
    };
    let (store, _) = Store::open(&db, child_options()).expect("child open");
    let mut n = store.read(|v| v.last_stream_seq("crash")).unwrap() / EVENTS_PER_TXN;
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    writeln!(out, "READY {n}").unwrap();
    out.flush().unwrap();
    loop {
        n += 1;
        let k = n;
        store
            .write(move |w| {
                for part in 0..EVENTS_PER_TXN {
                    w.append_event(
                        "crash",
                        "tick",
                        &json!({"n": k, "part": part, "pad": "p".repeat((k % 7) as usize * 300)}),
                    )?;
                }
                w.put_document(
                    "crash",
                    "counter",
                    "counter.v1",
                    &json!({"n": k}),
                    Expect::Any,
                )?;
                Ok(())
            })
            .expect("child write");
        writeln!(out, "C {n}").unwrap();
        out.flush().unwrap();
        if n.is_multiple_of(40) {
            store.backup_now().expect("child backup");
        }
    }
}

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        // xorshift64*
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

fn verify(db: &Path, committed: u64, iteration: u32) -> (u64, bool) {
    let (store, report) = Store::open(
        db,
        StoreOptions {
            backup_interval: None,
            ..StoreOptions::default()
        },
    )
    .unwrap_or_else(|e| panic!("iteration {iteration}: open failed: {e}"));
    assert!(
        report.recovery.is_none(),
        "iteration {iteration}: a kill must never need recovery: {report:?}"
    );
    let problems = store.integrity_check().unwrap();
    assert!(
        problems.is_empty(),
        "iteration {iteration}: integrity_check: {problems:?}"
    );
    let (events, last, counter) = store
        .read(|v| {
            Ok((
                v.count_events("crash")?,
                v.last_stream_seq("crash")?,
                v.get_document("crash", "counter")?
                    .map(|d| d.body["n"].as_u64().unwrap()),
            ))
        })
        .unwrap();
    assert_eq!(
        events, last,
        "iteration {iteration}: stream_seq must stay dense"
    );
    assert_eq!(
        events % EVENTS_PER_TXN,
        0,
        "iteration {iteration}: partial transaction ({events} events)"
    );
    let txns = events / EVENTS_PER_TXN;
    assert_eq!(
        counter.unwrap_or(0),
        txns,
        "iteration {iteration}: document and events disagree"
    );
    // The kill can land after a commit but before `C n` was printed: the
    // database may be one ahead of what the child reported, never behind.
    assert!(
        txns == committed || txns == committed + 1,
        "iteration {iteration}: child reported {committed} committed, database has {txns}"
    );
    if txns > 0 {
        let tail = store
            .read(|v| v.events("crash", last - EVENTS_PER_TXN, 10))
            .unwrap();
        assert!(
            tail.iter().all(|e| e.body["n"].as_u64() == Some(txns)),
            "iteration {iteration}: last transaction mixed"
        );
    }
    (txns, !report.stale_temporaries_removed.is_empty())
}

#[test]
fn kill_during_writes_never_loses_or_tears_a_commit() {
    if std::env::var(CHILD_ENV).is_ok() {
        return;
    }
    let iterations: u32 = std::env::var("CODEVALANCHE_STORE_CRASH_ITERATIONS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1000);
    let seed: u64 = std::env::var("CODEVALANCHE_STORE_CRASH_SEED")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or_else(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos() as u64
                | 1
        });
    eprintln!("crash test: {iterations} iterations, seed {seed}");
    let mut rng = Rng(seed);
    let dir = tempfile::tempdir().unwrap();
    let db: PathBuf = dir.path().join("crash.sqlite");
    let exe = std::env::current_exe().unwrap();
    let mut committed = 0u64;
    let mut killed_before_ready = 0u32;
    let mut killed_mid_backup = 0u32;
    let started = Instant::now();

    for iteration in 0..iterations {
        let mut child = Command::new(&exe)
            .args([
                "child_writer",
                "--exact",
                "--nocapture",
                "--test-threads=1",
                "--quiet",
            ])
            .env(CHILD_ENV, &db)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let last = Arc::new(AtomicU64::new(u64::MAX));
        let ready = Arc::new(AtomicU64::new(0));
        let reader = {
            let (last, ready) = (Arc::clone(&last), Arc::clone(&ready));
            std::thread::spawn(move || {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    if let Some(n) = line.strip_prefix("C ") {
                        last.store(n.trim().parse().unwrap(), Ordering::SeqCst);
                    } else if line.starts_with("READY") {
                        ready.store(1, Ordering::SeqCst);
                    }
                }
            })
        };
        // A quarter of the kills land anywhere from spawn on (open, recovery,
        // migration, the backup taken at open); the rest land at a random
        // moment of the write loop, after the child reported ready.
        if rng.below(4) == 0 {
            std::thread::sleep(Duration::from_millis(rng.below(60)));
        } else {
            let deadline = Instant::now() + Duration::from_secs(10);
            while ready.load(Ordering::SeqCst) == 0 && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(1));
            }
            std::thread::sleep(Duration::from_millis(rng.below(80)));
        }
        child.kill().unwrap();
        let status = child.wait().unwrap();
        assert!(
            !status.success(),
            "iteration {iteration}: child exited on its own: {status:?}"
        );
        reader.join().unwrap();
        if ready.load(Ordering::SeqCst) == 0 {
            killed_before_ready += 1;
        }
        let reported = last.load(Ordering::SeqCst);
        let reported = if reported == u64::MAX {
            committed
        } else {
            reported
        };
        let (txns, mid_backup) = verify(&db, reported, iteration);
        committed = txns;
        killed_mid_backup += u32::from(mid_backup);
    }
    eprintln!(
        "crash test: {iterations} kills in {:?}, {committed} transactions committed, {killed_before_ready} kills before the child was ready, {killed_mid_backup} kills in the middle of a backup",
        started.elapsed()
    );
    assert!(
        committed > iterations as u64,
        "the child must make real progress between kills"
    );
}
