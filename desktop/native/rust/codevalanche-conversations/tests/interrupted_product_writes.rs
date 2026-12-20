//! P12 (execution 36): a save killed mid-write leaves the old or the new whole version, never a
//! part. A child process (this same test binary) saves the project name and model, the task title
//! and model, and the draft through the product routes in a loop, numbering every round. The
//! parent kills it (TerminateProcess on Windows) at a random moment, reopens the profile and checks:
//!
//! * every file of the profile is whole JSON;
//! * every value read through the product readers is the last round the child confirmed or the
//!   round it was in when it died, never an older one and never a mix inside one file;
//! * right after the kill the product saves again at once (no lock or temporary left behind
//!   blocks it).
//!
//! `CODEVALANCHE_KILL_ITERATIONS` overrides the 120 kills; the seed is printed and
//! `CODEVALANCHE_KILL_SEED` replays it.

#[path = "support/profil.rs"]
mod profil;

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const CHILD_PROFILE: &str = "CODEVALANCHE_KILL_CHILD_PROFILE";
const CHILD_WORKSPACE: &str = "CODEVALANCHE_KILL_CHILD_WORKSPACE";
const CHILD_CONVERSATION: &str = "CODEVALANCHE_KILL_CHILD_CONVERSATION";
const CHILD_START: &str = "CODEVALANCHE_KILL_CHILD_START";

fn clock(n: u64) -> String {
    let base = chrono::DateTime::parse_from_rfc3339(profil::NOW).unwrap();
    (base + chrono::Duration::milliseconds(n as i64)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Large enough that a kill often lands while the bytes are being written.
fn pad(n: u64) -> String {
    "x".repeat(2_000 + (n % 17) as usize * 900)
}

fn round(c: &codevalanche_conversations::Context, ids: &profil::Ids, n: u64) {
    let c = c.with_now(clock(n));
    profil::set_project(&c, ids, &format!("Proiect {n}"), &format!("model-{n}"), "high");
    profil::set_conversation(&c, ids, &format!("Task {n}"), &format!("model-{n}"));
    profil::set_draft(&c, ids, &format!("ciorna {n} {}", pad(n)), &format!("model-{n}"), &clock(n));
}

#[test]
fn child_saver() {
    let Ok(profile) = std::env::var(CHILD_PROFILE) else {
        return;
    };
    let ids = profil::Ids {
        workspace: std::env::var(CHILD_WORKSPACE).unwrap(),
        conversation: std::env::var(CHILD_CONVERSATION).unwrap(),
    };
    let start: u64 = std::env::var(CHILD_START).unwrap().parse().unwrap();
    let c = profil::context(Path::new(&profile), profil::TENANT, profil::OWNER);
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    writeln!(out, "READY").unwrap();
    out.flush().unwrap();
    for n in start.. {
        round(&c, &ids, n);
        writeln!(out, "C {n}").unwrap();
        out.flush().unwrap();
    }
}

fn number(value: &serde_json::Value, prefix: &str) -> u64 {
    let text = value.as_str().unwrap_or_else(|| panic!("{prefix}: no value ({value})"));
    let rest = text.strip_prefix(prefix).unwrap_or_else(|| panic!("{prefix}: unexpected {text:.60}"));
    rest.split(' ').next().unwrap().parse().unwrap_or_else(|_| panic!("{prefix}: unexpected {text:.60}"))
}

/// The round each family holds, read through the product readers.
fn durable(c: &codevalanche_conversations::Context, ids: &profil::Ids) -> [u64; 6] {
    let s = profil::snapshot(c, ids);
    assert_eq!(s["projectListed"], true, "the project is still listed: {s}");
    assert_eq!(s["taskListed"], true, "the task is still listed: {s}");
    [
        number(&s["projectName"], "Proiect "),
        number(&s["projectModel"], "model-"),
        number(&s["taskTitle"], "Task "),
        number(&s["taskModel"], "model-"),
        number(&s["draftBody"], "ciorna "),
        number(&s["draftModel"], "model-"),
    ]
}

fn every_json_file_is_whole(dir: &Path) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            every_json_file_is_whole(&path);
        } else if path.extension().is_some_and(|e| e == "json") {
            let bytes = std::fs::read(&path).unwrap();
            assert!(
                serde_json::from_slice::<serde_json::Value>(&bytes).is_ok(),
                "{} is not whole JSON after a kill ({} bytes)",
                path.display(),
                bytes.len()
            );
        }
    }
}

fn count_files(dir: &Path) -> usize {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .map(|p| if p.is_dir() { count_files(&p) } else { 1 })
        .sum()
}

fn held_next(now: &[u64; 6]) -> u64 {
    now.iter().max().unwrap() + 1
}

/// Kills the child even when an assertion fails first, so no saver outlives the test.
struct Killed(std::process::Child);
impl Drop for Killed {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn seed() -> u64 {
    std::env::var("CODEVALANCHE_KILL_SEED").ok().and_then(|s| s.parse().ok()).unwrap_or_else(|| {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos() as u64
    })
}

fn next(state: &mut u64) -> u64 {
    *state ^= *state << 13;
    *state ^= *state >> 7;
    *state ^= *state << 17;
    *state
}

#[test]
fn a_save_killed_mid_write_leaves_the_old_or_the_new_whole_version() {
    if std::env::var_os(CHILD_PROFILE).is_some() {
        return;
    }
    let iterations: u64 = std::env::var("CODEVALANCHE_KILL_ITERATIONS").ok().and_then(|s| s.parse().ok()).unwrap_or(120);
    let seed = seed();
    eprintln!("kill seed {seed} (CODEVALANCHE_KILL_SEED replays it), {iterations} kills");
    let mut rng = seed | 1;
    let temp = tempfile::tempdir().unwrap();
    let profile: PathBuf = temp.path().join("creator-desktop");
    let c = profil::context(&profile, profil::TENANT, profil::OWNER);
    let ids = profil::generate(&c);
    round(&c, &ids, 1);
    let mut held = durable(&c, &ids);
    assert_eq!(held, [1; 6]);
    let mut next_round = 2;
    let exe = std::env::current_exe().unwrap();
    let mut confirmed_total = 0;
    let started = Instant::now();
    for iteration in 0..iterations {
        let child = Command::new(&exe)
            .args(["--exact", "child_saver", "--nocapture", "--test-threads=1"])
            .env(CHILD_PROFILE, &profile)
            .env(CHILD_WORKSPACE, &ids.workspace)
            .env(CHILD_CONVERSATION, &ids.conversation)
            .env(CHILD_START, next_round.to_string())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut child = Killed(child);
        let (tx, rx) = mpsc::channel();
        let stdout = child.0.stdout.take().unwrap();
        let reader = std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let ready = Instant::now();
        loop {
            match rx.recv_timeout(Duration::from_secs(20)) {
                // libtest prints "test child_saver ... " on the same line first.
                Ok(line) if line.ends_with("READY") => break,
                Ok(_) => {}
                Err(_) => panic!("iteration {iteration}: the child did not open the profile within 20 s (seed {seed})"),
            }
        }
        // Let it confirm a few rounds most of the time, and sometimes kill it in its first one.
        let wait = Duration::from_millis(next(&mut rng) % 700);
        let until = std::time::Instant::now() + wait;
        while let Some(left) = until.checked_duration_since(std::time::Instant::now()) {
            std::thread::park_timeout(left);
        }
        drop(child);
        reader.join().unwrap();
        let confirmed = rx.try_iter().filter_map(|l| l.strip_prefix("C ").map(|n| n.parse::<u64>().unwrap())).max();
        assert!(ready.elapsed() < Duration::from_secs(30));

        every_json_file_is_whole(&profile);
        let now = durable(&c, &ids);
        for (family, (&was, &is)) in held.iter().zip(now.iter()).enumerate() {
            match confirmed {
                Some(last) => assert!(
                    is == last || is == last + 1,
                    "iteration {iteration}, family {family}: holds round {is}, the child confirmed {last} (seed {seed})"
                ),
                None => assert!(
                    is == was || is == next_round,
                    "iteration {iteration}, family {family}: holds round {is}, before it held {was}, the child was in {next_round} (seed {seed})"
                ),
            }
        }
        if let Some(last) = confirmed {
            confirmed_total += last + 1 - next_round;
        }
        // The person reopens the app and saves at once: a lock the killed saver held must not refuse
        // it (it did: `conversation_index_lock_held` until the lock aged 30 s, and never under a
        // clock that does not move on its own).
        let reopened = held_next(&now);
        round(&c, &ids, reopened);
        held = durable(&c, &ids);
        assert_eq!(held, [reopened; 6], "iteration {iteration}: the save after the kill is whole (seed {seed})");
        next_round = reopened + 1;
    }
    // After all the kills, the product still saves and reads normally.
    round(&c, &ids, next_round);
    assert_eq!(durable(&c, &ids), [next_round; 6]);
    let files = count_files(&profile);
    eprintln!(
        "{iterations} kills, {confirmed_total} confirmed rounds, {files} files in the profile, {:.1} s",
        started.elapsed().as_secs_f64()
    );
    assert!(confirmed_total > 0, "the kills must land after some confirmed rounds too");
    // Temporaries a killed save left behind must not pile up without bound.
    assert!(files < 200, "{files} files left in the profile after {iterations} kills");
}
