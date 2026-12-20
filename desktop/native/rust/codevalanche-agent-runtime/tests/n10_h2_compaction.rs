//! n10 H2 (MANDAT-FINAL, H2.2 and H2.3): the archive compaction of a journal
//! of 200,000 signed events finishes, loses nothing a reader still needs,
//! keeps the old data when it is stopped half way, picks up again to the same
//! end, and takes a verified backup before it writes anything.
#[path = "support/n10_h2_journal.rs"]
mod journal;
use codevalanche_agent_durable_writer::persisted_json_line;
use codevalanche_agent_runtime::journal_compaction::KILLED;
use journal::*;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn sha(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}
fn file_sha(root: &Path, name: &str) -> String {
    sha(&std::fs::read(root.join(name)).unwrap())
}
fn digest(events: &[Value]) -> String {
    let mut hasher = Sha256::new();
    for event in events {
        hasher.update(persisted_json_line(event).as_bytes());
    }
    hex(&hasher.finalize())
}
/// Raw output a pass may move to the archive (`line.rs`); everything else is
/// kept as written, less the old byte copy `line` an evidence entry carried
/// (`without_line`).
fn raw_output(event: &Value) -> bool {
    matches!(event["kind"].as_str(), Some("tool.stdout" | "tool.stderr"))
        || (event["kind"] == "evidence.added" && event["payload"]["kind"] == "stream_json")
}
fn without_line(event: &Value) -> Value {
    let mut event = event.clone();
    if event["kind"] == "evidence.added" {
        if let Some(payload) = event["payload"].as_object_mut() {
            payload.shift_remove("line");
        }
    }
    event
}

/// What a person can read of every run: the run list as the app shows it,
/// every run's full history (archived output restored), and its events
/// other than raw output, as the journal holds them.
#[derive(Debug, PartialEq)]
struct Readable {
    projections: Vec<Value>,
    full: HashMap<String, String>,
    kept: HashMap<String, String>,
    live: HashMap<String, String>,
    /// The kept events of one old run, line by line, to name a difference.
    sample: Vec<String>,
}
const SAMPLE_RUN: &str = "run_h2_old_00080";
fn readable(root: &Path) -> Readable {
    let store = open(root);
    let runs = &fixture().runs;
    store.hold_runs(&runs.iter().cloned().collect()).unwrap();
    let mut full = HashMap::new();
    let mut kept = HashMap::new();
    let mut live = HashMap::new();
    let mut sample = Vec::new();
    for run in runs {
        let events = store.read_run(run).unwrap();
        assert_eq!(events.len(), EVENTS_PER_RUN, "{run}");
        let not_raw: Vec<Value> = events.iter().filter(|e| !raw_output(e)).map(without_line).collect();
        if run == SAMPLE_RUN {
            sample = not_raw.iter().map(persisted_json_line).collect();
        }
        kept.insert(run.clone(), digest(&not_raw));
        live.insert(run.clone(), digest(&events));
        full.insert(run.clone(), digest(&store.read_run_full(run).unwrap()));
    }
    let projections = store.list_runs().unwrap();
    store.drain_for_shutdown().unwrap();
    Readable { projections, full, kept, live, sample }
}

/// Which runs' projections differ, and in which fields: a short answer
/// instead of two whole run lists. With `archived`, an old run's raw output
/// (`raw_output_path`) may read as its stub: the
/// owner's 12 Oct rule moves exactly that text to the archive, and the full
/// history (`read_run_full`) restores it, which the callers check apart.
fn projection_diff(before: &[Value], after: &[Value], archived: bool) -> Option<String> {
    if before.len() != after.len() {
        return Some(format!("{} runs before, {} after", before.len(), after.len()));
    }
    let mut lines = Vec::new();
    for (b, a) in before.iter().zip(after) {
        if b == a {
            continue;
        }
        let mut fields = Vec::new();
        fn walk(path: String, b: &Value, a: &Value, out: &mut Vec<String>) {
            match (b, a) {
                (Value::Object(bo), Value::Object(ao)) => {
                    for key in bo.keys().chain(ao.keys().filter(|k| !bo.contains_key(*k))) {
                        walk(format!("{path}.{key}"), bo.get(key).unwrap_or(&Value::Null), ao.get(key).unwrap_or(&Value::Null), out);
                    }
                }
                (Value::Array(ba), Value::Array(aa)) if ba.len() == aa.len() => {
                    for (i, (x, y)) in ba.iter().zip(aa).enumerate() {
                        walk(format!("{path}[{i}]"), x, y, out);
                    }
                }
                _ if b != a => {
                    let short = |v: &Value| v.to_string().chars().take(120).collect::<String>();
                    out.push(format!("{path}: {} -> {}", short(b), short(a)));
                }
                _ => {}
            }
        }
        walk(String::new(), b, a, &mut fields);
        let old = b["runId"].as_str().is_some_and(|id| id.starts_with("run_h2_old_"));
        fields.retain(|f| !(archived && old && raw_output_path(f)));
        if fields.is_empty() {
            continue;
        }
        lines.push(format!("{}: {}", b["runId"], fields.into_iter().take(4).collect::<Vec<_>>().join(" | ")));
    }
    (!lines.is_empty()).then(|| format!("{} runs differ; first: {}", lines.len(), lines.into_iter().take(3).collect::<Vec<_>>().join("\n")))
}

/// The projection fields that carry what `raw_output` names: a tool call's
/// `stdout`/`stderr` chunks and an evidence entry's stream `content`/`line`.
fn raw_output_path(field: &str) -> bool {
    let inner = |prefix: &str, names: &[&str]| {
        field
            .strip_prefix(prefix)
            .and_then(|rest| rest.split_once("]."))
            .is_some_and(|(_, rest)| names.iter().any(|n| rest.starts_with(n)))
    };
    inner(".toolCalls[", &["stdout", "stderr"]) || inner(".evidence[", &["content", "line"])
}

/// The fixture as built, read once.
fn before() -> &'static Readable {
    static BEFORE: OnceLock<Readable> = OnceLock::new();
    BEFORE.get_or_init(|| readable(&copy().root))
}

/// An uninterrupted pass on its own copy: the end every pass must reach.
struct Compacted {
    events: String,
    head: String,
    before_bytes: u64,
    after_bytes: u64,
    archived_events: u64,
}
fn compacted() -> &'static Compacted {
    static ONE: OnceLock<Compacted> = OnceLock::new();
    ONE.get_or_init(|| {
        let copy = copy();
        let before_bytes = size(&copy.root, "events.jsonl");
        let store = open(&copy.root);
        let result = store.compact_journal(options()).unwrap();
        assert_eq!((result.outcome, result.reason.as_str()), ("committed", "archived"), "{result:?}");
        assert!(result.backup_removed, "the verified pass removes its backup (#182)");
        let held = result.held_runs.expect("held runs counted");
        assert_eq!((held.open, held.recent), (OPEN_RUNS as u64, RECENT_RUNS as u64), "{held:?}");
        drop(store);
        Compacted {
            events: file_sha(&copy.root, "events.jsonl"),
            head: std::fs::read_to_string(copy.root.join("events.head.json")).unwrap(),
            before_bytes,
            after_bytes: size(&copy.root, "events.jsonl"),
            archived_events: result.archived_events,
        }
    })
}

#[test]
fn n10_h2_01_compaction_runs_and_completes() {
    let one = compacted();
    assert!(one.archived_events > 0);
    assert!(
        one.after_bytes * 2 < one.before_bytes,
        "the journal shrinks: {} MB -> {} MB",
        one.before_bytes >> 20,
        one.after_bytes >> 20
    );
    println!(
        "n10_h2_01: {} events; events.jsonl {} MB -> {} MB; {} events archived",
        EVENTS,
        one.before_bytes >> 20,
        one.after_bytes >> 20,
        one.archived_events
    );
}

#[test]
fn n10_h2_02_no_needed_event_lost() {
    let before = before();
    let copy = copy();
    let store = open(&copy.root);
    let result = store.compact_journal(options()).unwrap();
    assert_eq!(result.outcome, "committed", "{result:?}");
    drop(store);
    let after = readable(&copy.root);
    // The run list and every run's visible history, as the app shows them.
    assert_eq!(projection_diff(&before.projections, &after.projections, true), None, "the run list is unchanged");
    assert!(projection_diff(&before.projections, &after.projections, false).is_some(), "old runs show the stub until opened in full");
    let first = before.sample.iter().zip(&after.sample).position(|(b, a)| b != a);
    assert_eq!(
        (before.sample.len(), first),
        (after.sample.len(), None),
        "{SAMPLE_RUN}: kept event {first:?}:\n{:.600}\n->\n{:.600}",
        first.map(|i| before.sample[i].as_str()).unwrap_or(""),
        first.map(|i| after.sample[i].as_str()).unwrap_or("")
    );
    for run in &fixture().runs {
        // Every event that is not raw output (answers, steps, files touched,
        // approvals, the turn registry's references, evidence metadata) stays
        // exactly as written.
        assert_eq!(after.kept[run], before.kept[run], "{run}: kept events");
        // The raw output that went to the archive reads back from it.
        assert_eq!(after.full[run], before.full[run], "{run}: full history from the archive");
        // Open and recent runs are not touched at all.
        if !run.starts_with("run_h2_old_") {
            assert_eq!(after.live[run], before.live[run], "{run}: held run untouched");
        }
    }
    assert!(
        fixture().runs.iter().filter(|r| r.starts_with("run_h2_old_")).any(|r| after.live[r] != before.live[r]),
        "old runs did lose their raw output from the live journal"
    );
}

#[test]
fn n10_h2_03_interrupted_compaction_keeps_old_data() {
    let copy = copy();
    let original = file_sha(&copy.root, "events.jsonl");
    let store = open(&copy.root);
    let mut options = options();
    options.fault = Some(Arc::new(|step: &str| step == "rewrite-midway"));
    let error = store.compact_journal(options).unwrap_err();
    assert!(error.message.contains(&format!("{KILLED}rewrite-midway")), "{}", error.message);
    // The process dies here: nothing of it cleans up.
    drop(store);
    assert_eq!(file_sha(&copy.root, "events.jsonl"), original, "the journal is the one from before");
    let after = readable(&copy.root);
    let before = before();
    assert_eq!(projection_diff(&before.projections, &after.projections, false), None);
    assert!(after.live == before.live, "every run reads as before");
}

#[test]
fn n10_h2_04_compaction_is_resumable() {
    let copy = copy();
    // Stopped half way through the rewrite, and once more after the swap
    // committed but before it cleaned up.
    for step in ["rewrite-midway", "swapped"] {
        let store = open(&copy.root);
        let mut options = options();
        let at = step.to_owned();
        options.fault = Some(Arc::new(move |s: &str| s == at));
        let error = store.compact_journal(options).unwrap_err();
        assert!(error.message.contains(&format!("{KILLED}{step}")), "{step}: {}", error.message);
        drop(store);
        if step == "swapped" {
            break;
        }
    }
    let store = open(&copy.root);
    let result = store.compact_journal(journal::options()).unwrap();
    assert!(matches!(result.outcome, "committed" | "skipped"), "{result:?}");
    drop(store);
    let one = compacted();
    assert_eq!(file_sha(&copy.root, "events.jsonl"), one.events, "the same journal as an uninterrupted pass");
    assert_eq!(std::fs::read_to_string(copy.root.join("events.head.json")).unwrap(), one.head);
    assert!(!copy.root.join("backups").exists(), "no backup left behind");
    let after = readable(&copy.root);
    assert_eq!(projection_diff(&before().projections, &after.projections, true), None);
    assert!(after.full == before().full);
}

#[test]
fn n10_h2_06_backup_before_first_compaction() {
    let copy = copy();
    let original = file_sha(&copy.root, "events.jsonl");
    let original_bytes = size(&copy.root, "events.jsonl");
    let seen: Arc<Mutex<Option<(Value, String, bool)>>> = Arc::default();
    let root = copy.root.clone();
    let mut options = options();
    {
        let seen = seen.clone();
        let original = original.clone();
        options.fault = Some(Arc::new(move |step: &str| {
            if step == "backup-written" {
                // Nothing of the journal is rewritten yet.
                let untouched = file_sha(&root, "events.jsonl") == original;
                let dirs: Vec<_> = std::fs::read_dir(root.join("backups")).unwrap().flatten().collect();
                assert_eq!(dirs.len(), 1, "one backup");
                let dir = dirs[0].path();
                let manifest: Value = serde_json::from_slice(&std::fs::read(dir.join("backup.json")).unwrap()).unwrap();
                *seen.lock().unwrap() = Some((manifest, file_sha(&dir, "events.jsonl"), untouched));
            }
            false
        }));
    }
    let store = open(&copy.root);
    let result = store.compact_journal(options).unwrap();
    assert_eq!(result.outcome, "committed", "{result:?}");
    let (manifest, backup_sha, untouched) = seen.lock().unwrap().take().expect("the pass wrote a backup first");
    assert!(untouched, "the backup is written before the journal changes");
    assert_eq!(manifest["format"], "codevalanche.journal-compaction-backup.v1");
    assert_eq!(manifest["state"], "prepared");
    // Its integrity: the copy is byte for byte the journal it was taken from,
    // and says so in its own manifest.
    assert_eq!(backup_sha, original, "the backup is the journal as it was");
    assert_eq!(manifest["eventsSha256"], Value::String(original.clone()));
    assert_eq!(manifest["eventsBytes"], original_bytes);
    assert_eq!(manifest["eventCount"], EVENTS as u64);
}
