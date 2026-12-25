use codevalanche_missions::*;
use codevalanche_store::{Store, StoreOptions};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::BTreeMap;
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicI64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

pub const WS: &str = "sol-f-z9";
pub const START_MS: i64 = 1_800_000_000_000;

pub fn proof_dir(label: &str) -> PathBuf {
    let base = std::env::var_os("SOL_F_PROOF_ROOT")
        .map(PathBuf::from)
        .expect("SOL_F_PROOF_ROOT must point to the retained SOL-F evidence folder");
    let id = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = base.join(format!("{label}-{}-{id}", std::process::id()));
    fs::create_dir_all(&root).unwrap();
    root
}

pub fn reopen(root: &Path) -> (Missions, Arc<Runtime>) {
    let (store, report) = Store::open(
        root.join("missions.db"),
        StoreOptions {
            backup_interval: None,
            ..StoreOptions::default()
        },
    )
    .unwrap();
    assert!(
        !report.created || !root.join("checkpoint").exists(),
        "restart cannot create a replacement DB"
    );
    let runtime = Arc::new(Runtime::open(root));
    let missions = Missions::new(MissionsStore::new(Arc::new(store)), runtime.clone());
    (missions, runtime)
}

pub fn seed(m: &Missions) {
    m.on_coordinator_turn(CoordinatorTurn {
        workspace_id: WS.into(),
        tenant_id: "sol-f-tenant".into(),
        owner_id: "sol-f-owner".into(),
        coordinator_conversation_id: "sol-f-coordinator".into(),
        run_id: "owner-run".into(),
        model_id: Some("synthetic/local".into()),
        words: "Synthetic Z9 recovery".into(),
        by_missions: false,
    })
    .unwrap();
}

pub fn start_three_or_one(m: &Missions, count: usize) -> Vec<Agent> {
    m.start_agents(
        WS,
        "sol-f-initial",
        (0..count)
            .map(|i| {
                (
                    format!("Synthetic agent {i}"),
                    format!("Keep result {i}: Romanian șț and 日本語"),
                )
            })
            .collect(),
    )
    .unwrap()
}

pub fn integrity(m: &Missions) {
    assert!(m.store.database().integrity_check().unwrap().is_empty());
}

pub struct Runtime {
    pub root: PathBuf,
    db: Mutex<Connection>,
    pub clock: AtomicI64,
    crash: Mutex<Option<String>>,
}

impl Runtime {
    fn open(root: &Path) -> Self {
        let db = Connection::open(root.join("boundary.db")).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS admissions (key TEXT PRIMARY KEY, run TEXT UNIQUE NOT NULL, role TEXT NOT NULL, request TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS observations (run TEXT PRIMARY KEY, phase TEXT NOT NULL, answer TEXT NOT NULL, seq INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS chat (id TEXT PRIMARY KEY, body TEXT NOT NULL);").unwrap();
        Self {
            root: root.into(),
            db: Mutex::new(db),
            clock: AtomicI64::new(START_MS),
            crash: Mutex::new(None),
        }
    }
    pub fn arm(&self, point: &str) {
        *self.crash.lock().unwrap() = Some(point.into());
    }
    pub fn checkpoint(&self, point: &str) {
        if self.crash.lock().unwrap().as_deref() == Some(point) {
            let pending = self.root.join("checkpoint.pending");
            let mut f = fs::File::create(&pending).unwrap();
            use std::io::Write;
            f.write_all(point.as_bytes()).unwrap();
            f.sync_all().unwrap();
            drop(f);
            // Publish only a complete marker. No existing path is replaced.
            fs::rename(pending, self.root.join("checkpoint")).unwrap();
            // The parent must kill the process; unwinding/drop is not a crash.
            loop {
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
    pub fn runs(&self, role: Role) -> Vec<String> {
        let db = self.db.lock().unwrap();
        let mut q = db
            .prepare("SELECT run FROM admissions WHERE role=?1 ORDER BY key")
            .unwrap();
        q.query_map(
            [if role == Role::Agent {
                "agent"
            } else {
                "coordinator"
            }],
            |r| r.get(0),
        )
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
    }
    pub fn set(&self, run: &str, phase: Phase, answer: &str, seq: i64) {
        let phase = format!("{phase:?}");
        self.db.lock().unwrap().execute("INSERT INTO observations VALUES (?1,?2,?3,?4) ON CONFLICT(run) DO UPDATE SET phase=excluded.phase,answer=excluded.answer,seq=excluded.seq", params![run,phase,answer,seq]).unwrap();
    }
    pub fn count_posts(&self) -> i64 {
        self.db
            .lock()
            .unwrap()
            .query_row("SELECT count(*) FROM chat", [], |r| r.get(0))
            .unwrap()
    }
    pub fn cold_boot(&self) {
        self.db
            .lock()
            .unwrap()
            .execute(
                "UPDATE observations SET phase='Interrupted',seq=seq+1 WHERE phase='Running'",
                [],
            )
            .unwrap();
        self.clock.fetch_add(8 * 60 * 60 * 1000, Ordering::SeqCst);
    }
    pub fn advance(&self, ms: i64) {
        self.clock.fetch_add(ms, Ordering::SeqCst);
    }
    pub fn finish_coordinators(&self) {
        self.set("owner-run", Phase::Finished, "owner ready", 2);
        for run in self.runs(Role::Coordinator) {
            self.set(&run, Phase::Finished, "synthetic coordinator", 3);
        }
    }
}

pub type InboxRow = (i64, String, String, bool);
pub fn inbox(m: &Missions) -> Vec<InboxRow> {
    m.store.transaction(|db,_| {
        let mut stmt=db.prepare("SELECT id,recipient,body,delivered_at_ms IS NOT NULL FROM missions_inbox ORDER BY id")?;
        let rows=stmt.query_map([],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?.collect::<Result<Vec<_>,_>>()?;
        Ok(rows)
    }).unwrap()
}

pub fn assert_events(m: &Missions, expected: &BTreeMap<i64, String>) {
    let selected: Vec<_> = inbox(m)
        .into_iter()
        .filter(|r| expected.contains_key(&r.0))
        .collect();
    let actual: BTreeMap<_, _> = selected.iter().map(|r| (r.0, r.2.clone())).collect();
    assert_eq!(
        &actual, expected,
        "every committed event ID and whole body must survive"
    );
    assert_eq!(selected.len(), expected.len(), "no duplicated event IDs");
    let delivered = selected.iter().filter(|r| r.3).count();
    let pending = selected.iter().filter(|r| !r.3).count();
    assert_eq!(delivered + pending, expected.len());
    println!(
        "SOL-F ACCOUNTING written={} delivered={delivered} queued={pending}",
        expected.len()
    );
}

pub fn assert_owner_delivery(r: &Runtime, expected: &BTreeMap<i64, String>) {
    let db = r.db.lock().unwrap();
    let mut q = db
        .prepare("SELECT request FROM admissions WHERE role='agent'")
        .unwrap();
    let requests: Vec<String> = q
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    for message in expected.values() {
        let occurrences: usize = requests
            .iter()
            .map(|request| {
                let value: serde_json::Value = serde_json::from_str(request).unwrap();
                value["prompt"]
                    .as_str()
                    .unwrap()
                    .matches(message.as_str())
                    .count()
            })
            .sum();
        assert_eq!(
            occurrences, 1,
            "owner message must reach one runtime request exactly once: {message}"
        );
    }
}

pub fn queued_owner_messages(m: &Missions) -> BTreeMap<i64, String> {
    for (i, agent) in m.store.agents(WS).unwrap().into_iter().enumerate() {
        m.message_agent(
            WS,
            &agent.agent_id,
            &format!("SOL-F-OWNER-{i}: șț 日本語"),
            false,
        )
        .unwrap();
    }
    inbox(m)
        .into_iter()
        .filter(|r| r.2.starts_with("SOL-F-OWNER-"))
        .map(|r| (r.0, r.2))
        .collect()
}

pub fn finish_agents(m: &Missions, r: &Runtime, label: &str) {
    for agent in m.store.agents(WS).unwrap() {
        if agent.state.is_running() {
            let run = agent.run_id.unwrap();
            r.set(
                &run,
                Phase::Finished,
                &format!("{label}: {} șț 日本語", agent.agent_id),
                2,
            );
        }
    }
    m.tick(WS).unwrap();
}

pub fn save_manifest(root: &Path, expected: &BTreeMap<i64, String>) {
    use std::io::Write;
    let mut file = fs::File::create(root.join("manifest.json")).unwrap();
    file.write_all(&serde_json::to_vec_pretty(expected).unwrap())
        .unwrap();
    file.sync_all().unwrap();
}
pub fn manifest(root: &Path) -> BTreeMap<i64, String> {
    serde_json::from_slice(&fs::read(root.join("manifest.json")).unwrap()).unwrap()
}

impl Ports for Runtime {
    fn now_ms(&self) -> i64 {
        self.clock.load(Ordering::SeqCst)
    }
    fn create_conversation(&self, _: &Project, _: &str, key: &str) -> MissionsResult<String> {
        Ok(format!("conversation-{key}"))
    }
    fn create_worktree(&self, _: &Project, _: &str) -> MissionsResult<String> {
        panic!("no worktrees in this fixture")
    }
    fn worktrees_supported(&self, _: &Project) -> bool {
        true
    }
    fn start_run(&self, p: &Project, start: &RunStart) -> MissionsResult<String> {
        let run = format!("run-{}", start.key);
        let request = String::from_utf8(
            codevalanche_missions::wake_batches::SavedWakeRequest::of(start, p).canonical_bytes(),
        )
        .unwrap();
        {
            let mut db = self.db.lock().unwrap();
            let tx = db.transaction().unwrap();
            tx.execute(
                "INSERT OR IGNORE INTO admissions VALUES (?1,?2,?3,?4)",
                params![
                    start.key,
                    run,
                    if start.role == Role::Agent {
                        "agent"
                    } else {
                        "coordinator"
                    },
                    request
                ],
            )
            .unwrap();
            let saved: String = tx
                .query_row(
                    "SELECT request FROM admissions WHERE key=?1",
                    [&start.key],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(saved, request, "replayed admission changed its request");
            tx.execute(
                "INSERT OR IGNORE INTO observations VALUES (?1,'Running','',1)",
                [&run],
            )
            .unwrap();
            tx.commit().unwrap();
        }
        self.checkpoint(if start.role == Role::Agent {
            "worker-admission"
        } else {
            "wake-admission"
        });
        Ok(run)
    }
    fn expected_run_id(&self, start: &RunStart) -> Option<String> {
        Some(format!("run-{}", start.key))
    }
    fn lookup_admission(
        &self,
        p: &Project,
        start: &RunStart,
        hash: &str,
    ) -> MissionsResult<Option<String>> {
        assert_eq!(
            codevalanche_missions::wake_batches::SavedWakeRequest::of(start, p).hash(),
            hash
        );
        Ok(self
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT run FROM admissions WHERE key=?1",
                [&start.key],
                |r| r.get(0),
            )
            .optional()
            .unwrap())
    }
    fn observe(&self, run: &str) -> Option<Observation> {
        let db = self.db.lock().unwrap();
        db.query_row(
            "SELECT phase,answer,seq FROM observations WHERE run=?1",
            [run],
            |r| {
                let phase: String = r.get(0)?;
                Ok(Observation {
                    phase: match phase.as_str() {
                        "Running" => Phase::Running,
                        "Finished" => Phase::Finished,
                        "Failed" => Phase::Failed,
                        "Cancelled" => Phase::Cancelled,
                        "Interrupted" => Phase::Interrupted,
                        _ => panic!("unsupported fixture phase: {phase}"),
                    },
                    answer: r.get(1)?,
                    error: None,
                    seq: r.get::<_, i64>(2)? as u64,
                })
            },
        )
        .optional()
        .unwrap()
    }
    fn steer(&self, _: &str, _: &str) -> bool {
        false
    }
    fn cancel(&self, run: &str) {
        self.set(run, Phase::Cancelled, "", 10);
    }
    fn post(&self, _: &Project, id: &str, body: &str) -> MissionsResult<()> {
        self.db
            .lock()
            .unwrap()
            .execute(
                "INSERT OR IGNORE INTO chat VALUES (?1,?2)",
                params![id, body],
            )
            .unwrap();
        self.checkpoint("post-committed");
        Ok(())
    }
    fn append_memory(&self, _: &Project, file: &str, _: &str) -> MissionsResult<String> {
        Ok(format!("synthetic/{file}"))
    }
}

struct OwnedChild(Child);
impl Drop for OwnedChild {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// The test that becomes `sol_f_child` when it runs with `SOL_F_CHILD_ROOT` set.
pub const CHILD_HOST_TEST: &str = "sol_f_01_crash_after_worker_admission_recovers_the_same_run_once";

pub fn crash_at(root: &Path, scenario: &str) {
    let stdout = fs::File::create(root.join("child.stdout.log")).unwrap();
    let stderr = fs::File::create(root.join("child.stderr.log")).unwrap();
    let mut cmd = Command::new(std::env::current_exe().unwrap());
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x08000000);
    let mut child = OwnedChild(
        cmd.args(["--exact", CHILD_HOST_TEST, "--nocapture"])
            .env("SOL_F_CHILD_ROOT", root)
            .env("SOL_F_CHILD_SCENARIO", scenario)
            .stdout(Stdio::from(stdout))
            .stderr(Stdio::from(stderr))
            .spawn()
            .unwrap(),
    );
    let until = Instant::now() + Duration::from_secs(30);
    loop {
        if root.join("checkpoint").exists() {
            // Windows TerminateProcess through Child::kill; no shutdown hook runs.
            child.0.kill().unwrap();
            let status = child.0.wait().unwrap();
            assert!(!status.success(), "a graceful child exit is not a crash");
            assert_eq!(
                fs::read_to_string(root.join("checkpoint")).unwrap(),
                scenario
            );
            println!(
                "SOL-F CRASH {scenario} child={} status={status} proof={}",
                child.0.id(),
                root.display()
            );
            return;
        }
        if let Some(status) = child.0.try_wait().unwrap() {
            panic!(
                "child exited before checkpoint ({status}): {}",
                fs::read_to_string(root.join("child.stderr.log")).unwrap()
            );
        }
        assert!(
            Instant::now() < until,
            "child checkpoint timeout: {}",
            root.display()
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}
