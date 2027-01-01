//! A writer killed at any moment, or two at once, leaves a session that opens.
//! The writer is this same test program, started again with a folder to write to.
use codevalanche_projects::{recovery::RecoveryStore, ProjectsContext};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdout, Command, Stdio};

const FOLDER: &str = "SESSION_CRASH_WRITER_FOLDER";
const WRITER: &str = "SESSION_CRASH_WRITER_NAME";

fn store(folder: &Path) -> RecoveryStore {
    RecoveryStore::new(&ProjectsContext {
        storage_root: folder.join("Projects"),
        profile_dir: folder.join("profile"),
        home_dir: folder.join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-dev".into(),
        now: "2026-10-28T10:34:56.000Z".into(),
        authorization: None,
    })
}
fn session(revision: u64, writer: &str) -> Value {
    json!({"schemaVersion":1,"revision":revision,"savedAt":"2026-08-24T10:00:00.000Z","writerId":writer,
        "tenantId":null,"project":{"workspaceId":"ws_1","workspaceRoot":"/tmp/project","label":"Project"},
        "conversationId":"conv_1","run":null,
        "draft":{"draftId":"ccd_1","body":format!("{writer} typed {revision}"),"updatedAt":"2026-08-24T10:00:00.000Z",
            "modelId":"m","mode":"chat","attachmentIds":[],"references":[]}})
}

/// Not a case of its own: the process the cases below start and kill. It takes over
/// the session it finds, then saves without a pause and says each revision it saved.
#[test]
fn the_writer_the_other_cases_kill() {
    let (Some(folder), Ok(writer)) = (std::env::var_os(FOLDER), std::env::var(WRITER)) else { return };
    let store = store(Path::new(&folder));
    loop {
        let found = store.load()["snapshot"].clone();
        let revision = found["revision"].as_u64().unwrap_or(0) + 1;
        let shown = json!({"writerId": found["writerId"], "revision": found["revision"]});
        if store.save_claiming(&session(revision, &writer), &shown)["state"] == "saved" {
            println!("\nsaved {revision}");
            std::io::stdout().flush().unwrap();
        }
    }
}

struct Writer(Child, BufReader<ChildStdout>);
impl Writer {
    fn start(folder: &Path, name: &str) -> Self {
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "the_writer_the_other_cases_kill", "--nocapture"])
            .env(FOLDER, folder)
            .env(WRITER, name)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let said = BufReader::new(child.stdout.take().unwrap());
        Self(child, said)
    }
    /// Reads until `count` more saves are announced; the last revision.
    fn saves(&mut self, count: usize) -> u64 {
        let mut last = 0;
        for _ in 0..count {
            last = loop {
                let mut line = String::new();
                assert!(self.1.read_line(&mut line).unwrap() > 0, "the writer ended by itself");
                if let Some(revision) = line.trim().strip_prefix("saved ") { break revision.parse().unwrap() }
            };
        }
        last
    }
}
impl Drop for Writer {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
/// The session that opens, whole: its words are those of the writer and revision it names.
fn opened(folder: &Path) -> (u64, String) {
    let loaded = store(folder).load();
    assert!(loaded["state"] == "loaded" || loaded["state"] == "recovered", "{loaded}");
    let kept = &loaded["snapshot"];
    let (revision, writer) = (kept["revision"].as_u64().unwrap(), kept["writerId"].as_str().unwrap());
    assert_eq!(kept["draft"]["body"], format!("{writer} typed {revision}"));
    assert_eq!((&kept["conversationId"], &kept["project"]["workspaceId"]), (&json!("conv_1"), &json!("ws_1")));
    (revision, writer.to_owned())
}

#[test]
fn a_writer_killed_while_it_saves_leaves_its_last_words_and_the_next_one_goes_on() {
    let temp = tempfile::tempdir().unwrap();
    let mut before = 0;
    for count in [1, 2, 3, 5, 8, 13, 21, 34] {
        let mut writer = Writer::start(temp.path(), "window-a");
        let first = writer.saves(1);
        assert!(first > before, "a new start went back from {before} to {first}");
        let said = if count > 1 { writer.saves(count - 1) } else { first };
        drop(writer);
        let (revision, _) = opened(temp.path());
        // One save may be lost with the process, never one more than that.
        assert!(revision + 1 >= said, "{said} was saved and {revision} opened");
        before = revision;
    }
    // A window that starts counting again does not replace what survived.
    let answer = store(temp.path()).save(&session(1, "window-a"));
    assert_eq!(answer["state"], "stale", "{answer}");
    assert_eq!(opened(temp.path()).0, before);
}

#[test]
fn a_second_window_is_refused_until_it_names_the_session_it_was_shown() {
    let temp = tempfile::tempdir().unwrap();
    let mut writer = Writer::start(temp.path(), "window-a");
    writer.saves(3);
    drop(writer);
    let (revision, _) = opened(temp.path());
    let store = store(temp.path());
    let refused = store.save(&session(revision + 50, "window-b"));
    assert_eq!((&refused["state"], &refused["stored"]["writerId"]), (&json!("conflict"), &json!("window-a")));
    assert_eq!(opened(temp.path()), (revision, "window-a".into()));
    let shown = json!({"writerId": "window-a", "revision": revision});
    let answer = store.save_claiming(&session(revision + 1, "window-b"), &shown);
    assert_eq!(answer["state"], "saved", "{answer}");
    assert_eq!(opened(temp.path()), (revision + 1, "window-b".into()));
}

#[test]
fn two_windows_that_write_at_once_leave_one_whole_session_that_can_be_read_meanwhile() {
    let temp = tempfile::tempdir().unwrap();
    let mut a = Writer::start(temp.path(), "window-a");
    a.saves(1);
    let mut b = Writer::start(temp.path(), "window-b");
    for _ in 0..10 {
        a.saves(1);
        opened(temp.path());
        b.saves(1);
        opened(temp.path());
    }
    drop(a);
    drop(b);
    let (_, writer) = opened(temp.path());
    assert!(writer == "window-a" || writer == "window-b");
}
