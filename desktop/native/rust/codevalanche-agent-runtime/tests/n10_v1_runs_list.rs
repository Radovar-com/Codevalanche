//! V1 acceptance and measurement only. No artificial sleeps or production changes.
//! Synthetic projects use the same registry/get/root calls as Fn4RunConversations.
//! Fixtures are kept for inspection (no automatic directory deletion).
#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}

use codevalanche_agent_runtime::{
    http::{runs::service::RunsService, AgentRequest, RequestLease},
    runtime::{ArchiveDeletion, ConversationOwner, NativeRuntime, RunScope, TranscriptWrite},
    workspace::BodyState,
    AgentContext, AgentResult, JournalConfig, RealClock, RuntimeStore,
};
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{atomic::AtomicBool, Arc, Mutex},
    time::Instant,
};

const NOW: &str = "2026-11-14T18:00:00.000Z";
struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

#[derive(Default)]
struct Counts {
    /// n10 V1: project opens (registry get + agent.run policy + root check).
    opens: usize,
    scopes: usize,
    archives: usize,
    registry_ms: f64,
    root_ms: f64,
    archive_read_ms: f64,
}
struct DiskOwner {
    counts: Mutex<Counts>,
}
impl DiskOwner {
    fn workspace(&self, ctx: &AgentContext, id: &str) -> AgentResult<(Value, PathBuf)> {
        self.counts.lock().unwrap().opens += 1;
        let at = Instant::now();
        let manifest = registry::get(&ctx.projects, id)?;
        ctx.projects.authorize_workspace(&manifest, "agent.run")?;
        self.counts.lock().unwrap().registry_ms += at.elapsed().as_secs_f64() * 1000.0;
        let at = Instant::now();
        let physical = ctx.projects.root(&manifest)?;
        let root = manifest["rootDir"]
            .as_str()
            .map(PathBuf::from)
            .unwrap_or(physical);
        self.counts.lock().unwrap().root_ms += at.elapsed().as_secs_f64() * 1000.0;
        Ok((manifest, root))
    }
    fn take(&self) -> Value {
        let c = std::mem::take(&mut *self.counts.lock().unwrap());
        json!({"opens":c.opens,"scope_calls":c.scopes,"archive_calls":c.archives,
               "registry_ms":c.registry_ms,"root_ms":c.root_ms,"archive_read_ms":c.archive_read_ms})
    }
}
impl ConversationOwner for DiskOwner {
    fn read_scope(
        &self,
        ctx: &AgentContext,
        id: &str,
        conv: Option<&str>,
        _: Option<&str>,
    ) -> AgentResult<RunScope> {
        self.counts.lock().unwrap().scopes += 1;
        let (manifest, root) = self.workspace(ctx, id)?;
        Ok(RunScope {
            tenant_id: ctx.projects.tenant_id.clone(),
            actor_id: ctx.projects.owner_id.clone(),
            workspace_id: manifest["id"].as_str().unwrap().into(),
            workspace_root: root,
            conversation_id: conv.unwrap_or("default").into(),
        })
    }
    fn resolve(
        &self,
        ctx: &AgentContext,
        id: &str,
        conv: Option<&str>,
        key: Option<&str>,
    ) -> AgentResult<RunScope> {
        self.read_scope(ctx, id, conv, key)
    }
    /// As `Fn4RunConversations::read_scopes`: the workspace is opened once
    /// for all the conversations asked in this call.
    fn read_scopes(&self, ctx: &AgentContext, id: &str, convs: &[Option<&str>]) -> Vec<AgentResult<RunScope>> {
        self.counts.lock().unwrap().scopes += 1;
        match self.workspace(ctx, id) {
            Err(error) => convs.iter().map(|_| Err(error.clone())).collect(),
            Ok((manifest, root)) => convs
                .iter()
                .map(|conv| {
                    Ok(RunScope {
                        tenant_id: ctx.projects.tenant_id.clone(),
                        actor_id: ctx.projects.owner_id.clone(),
                        workspace_id: manifest["id"].as_str().unwrap().into(),
                        workspace_root: root.clone(),
                        conversation_id: conv.unwrap_or("default").into(),
                    })
                })
                .collect(),
        }
    }
    fn archive_deletions(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
    ) -> AgentResult<Vec<ArchiveDeletion>> {
        self.counts.lock().unwrap().archives += 1;
        let (manifest, _) = self.workspace(ctx, &scope.workspace_id)?;
        let at = Instant::now();
        let root = ctx.projects.metadata_root(&manifest)?;
        let path = codevalanche_projects::fs::checked_path(
            &root,
            ".creator/archive-deletions.json",
            false,
        )?;
        let rows: Value = match std::fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!([]),
            Err(e) => return Err(e.into()),
        };
        self.counts.lock().unwrap().archive_read_ms += at.elapsed().as_secs_f64() * 1000.0;
        Ok(rows
            .as_array()
            .unwrap()
            .iter()
            .map(|r| ArchiveDeletion {
                conversation_id: r["conversationId"].as_str().unwrap().into(),
                run_ids: r["runIds"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_str().unwrap().into())
                    .collect(),
            })
            .collect())
    }
    fn persist(&self, _: &AgentContext, _: &TranscriptWrite) -> AgentResult<()> {
        panic!("settled history must not persist transcripts")
    }
}

struct Fixture {
    base: PathBuf,
    ctx: AgentContext,
    runtime: Arc<NativeRuntime>,
    owner: Arc<DiskOwner>,
}
impl Fixture {
    fn new() -> Self {
        let parent = std::env::var_os("FN3_TEST_ROOT")
            .expect("FN3_TEST_ROOT must name the isolated lot directory");
        let base = tempfile::Builder::new()
            .prefix("n10-v1-")
            .tempdir_in(parent)
            .unwrap()
            .keep();
        let ctx = AgentContext {
            projects: ProjectsContext {
                storage_root: base.join("storage"),
                profile_dir: base.join("profile"),
                home_dir: base.join("home"),
                tenant_id: "v1-tenant".into(),
                owner_id: "v1-owner-a".into(),
                now: NOW.into(),
                authorization: None,
            },
            request_id: "n10-v1".into(),
            now: NOW.into(),
        };
        std::fs::create_dir_all(&ctx.projects.home_dir).unwrap();
        let owner = Arc::new(DiskOwner {
            counts: Mutex::new(Counts::default()),
        });
        let mut services = runtime_fixture::fixture_services(&base);
        services.conversations = owner.clone();
        let store = RuntimeStore::open(JournalConfig {
            root_dir: base.join("journal"),
            owner_id: "v1-journal".into(),
            external_key: None,
            created_at: NOW.into(),
        })
        .unwrap();
        let runtime = NativeRuntime::new(store, services, Arc::new(RealClock));
        println!("V1_FIXTURE {}", base.display());
        Self {
            base,
            ctx,
            runtime,
            owner,
        }
    }
    fn project(&self, ctx: &AgentContext, name: &str) -> Value {
        registry::handle(
            &ctx.projects,
            "POST",
            None,
            &BTreeMap::new(),
            &json!({"name":name,"fidelityMode":"close"}),
        )
        .unwrap()["workspace"]
            .clone()
    }
    fn seed(&self, manifest: &Value, count: usize, conversations: usize, prefix: &str) {
        let oracle: Value = serde_json::from_str(include_str!(
            "../../../../../tests/fixtures/fn3-agent-runtime/runs-list-node.json"
        ))
        .unwrap();
        for i in 0..count {
            let id = format!("{prefix}_{i:03}");
            let mut start = oracle["events"][0]["payload"].clone();
            start["workspace"] = json!({"id":manifest["id"],"rootRef":format!("local:{}",manifest["rootDir"].as_str().unwrap()),
                             "conversationId":format!("conversation_{:03}",i%conversations)});
            self.runtime
                .store
                .append(&id, "run.started", &start, NOW)
                .unwrap();
            self.runtime
                .store
                .append(
                    &id,
                    "run.finished",
                    &json!({"reason":"completed"}),
                    "2026-11-14T18:00:01.000Z",
                )
                .unwrap();
        }
    }
    fn list(&self, ctx: &AgentContext) -> Vec<Value> {
        let request = AgentRequest {
            method: "GET".into(),
            path: "/api/codevalanche-desktop/agent/runs".into(),
            query: BTreeMap::new(),
            query_pairs: vec![],
            headers: BTreeMap::new(),
            body: BodyState::Absent,
            cancelled: Arc::new(AtomicBool::new(false)),
        };
        let response = RunsService::new(self.runtime.clone())
            .dispatch(ctx, &request, &Lease)
            .unwrap();
        assert_eq!(
            response.status,
            200,
            "{}",
            String::from_utf8_lossy(&response.body)
        );
        let body: Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(body["ok"], true, "{body}");
        body["runs"].as_array().unwrap().clone()
    }
}

#[test]
fn n10_v1_01_the_run_list_of_200_runs_answers_under_300ms_p95() {
    let conversations = std::env::var("N10_V1_CONVERSATIONS")
        .ok()
        .map(|s| s.parse::<usize>().unwrap())
        .unwrap_or(1);
    measure_200_runs(conversations);
}

fn measure_200_runs(conversations: usize) {
    let f = Fixture::new();
    assert!((1..=200).contains(&conversations));
    let m = f.project(&f.ctx, "V1 performance");
    f.seed(&m, 200, conversations, "run_v1_perf");
    f.owner.take();
    let mut times = Vec::new();
    for sample in 1..=20 {
        let at = Instant::now();
        let rows = f.list(&f.ctx);
        let ms = at.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(rows.len(), 200);
        times.push(ms);
        println!(
            "V1_SAMPLE {}",
            json!({"sample":sample,"ms":ms,"runs":rows.len(),"conversations":conversations,"port":f.owner.take()})
        );
    }
    let mut ranked = times.clone();
    ranked.sort_by(f64::total_cmp);
    let p95 = ranked[18]; // nearest rank ceil(20 * 0.95), 1-based
    println!(
        "V1_RESULT {}",
        json!({"times_ms":times,"p95_ms":p95,"conversations":conversations,"fixture":f.base})
    );
    assert!(
        p95 <= 300.0,
        "p95={p95:.3} ms exceeds 300 ms, {conversations} conversations"
    );
}

/// Distinguishes many histories of one conversation from many distinct scopes.
/// n10 V1 (integrator, 14 Nov 2026): 200 runs in 200 distinct conversations
/// of one project. The run list read the project once per conversation.
#[test]
fn n10_v1_05_list_200_distinct_conversations_p95_under_300ms() {
    measure_200_runs(200);
}

/// n10 V1 (V1.2): what a request guarantees. Every project of a listing is
/// read for that request; a revocation or an archive written before a
/// request begins is seen by it, for every conversation of the project, and
/// another project's runs are untouched.
#[test]
fn n10_v1_06_revoked_project_hides_every_conversation_on_the_next_request() {
    let f = Fixture::new();
    let a = f.project(&f.ctx, "V1 revoke many");
    let b = f.project(&f.ctx, "V1 kept");
    f.seed(&a, 200, 200, "run_v1_many");
    f.seed(&b, 2, 2, "run_v1_kept");
    assert_eq!(f.list(&f.ctx).len(), 202);
    let path = f.ctx.projects.metadata_root(&a).unwrap().join(".creator/workspace.json");
    let mut changed: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    changed["ownerId"] = json!("v1-owner-b");
    std::fs::write(path, changed.to_string()).unwrap();
    let archive = f.ctx.projects.metadata_root(&b).unwrap().join(".creator/archive-deletions.json");
    std::fs::write(archive, json!([{"conversationId":"conversation_001","projectId":b["id"],"deletedAt":NOW,"runIds":[]}]).to_string()).unwrap();
    let rows = f.list(&f.ctx);
    let ids: Vec<&str> = rows.iter().map(|r| r["runId"].as_str().unwrap()).collect();
    assert_eq!(ids, ["run_v1_kept_000"], "the revoked project and the archived conversation are gone at once");
}

/// n10 V1 (V1.1): a project is opened a bounded number of times per request,
/// whatever its number of conversations, and opened again by the next
/// request: nothing read for one request answers another.
#[test]
fn n10_v1_07_each_request_opens_each_project_again_and_only_once() {
    let f = Fixture::new();
    let m = f.project(&f.ctx, "V1 opens");
    f.seed(&m, 200, 50, "run_v1_opens");
    f.owner.take();
    for request in 1..=3 {
        assert_eq!(f.list(&f.ctx).len(), 200);
        let port = f.owner.take();
        let opens = port["opens"].as_u64().unwrap();
        assert!((1..=2).contains(&opens), "request {request}: {opens} project opens for 50 conversations of one project ({port})");
    }
}

#[test]
fn v1_diagnostic_registry_breakdown() {
    let f = Fixture::new();
    let m = f.project(&f.ctx, "V1 registry breakdown");
    let id = m["id"].as_str().unwrap();
    for sample in 1..=20 {
        let mut phases = serde_json::Map::new();
        macro_rules! time {
            ($name:expr,$call:expr) => {{
                let at = Instant::now();
                $call.unwrap();
                phases.insert($name.into(), json!(at.elapsed().as_secs_f64() * 1000.0));
            }};
        }
        time!(
            "read_manifest_raw_ms",
            registry::read_manifest_raw(&f.ctx.projects, id)
        );
        time!(
            "durability_ms",
            codevalanche_projects::studio::durability(&f.ctx.projects, &m)
        );
        time!(
            "read_manifest_ms",
            registry::read_manifest(&f.ctx.projects, id)
        );
        time!("get_ms", registry::get(&f.ctx.projects, id));
        time!("root_ms", f.ctx.projects.root(&m));
        time!("metadata_root_ms", f.ctx.projects.metadata_root(&m));
        println!("V1_REGISTRY {}", json!({"sample":sample,"phases":phases}));
    }
}

/// Controlled contention experiment, not a claimed measurement of production
/// contention. A history read enters the shared mutation/recovery lock.
#[test]
fn v1_diagnostic_listing_waits_for_project_mutation_lock() {
    let f = Fixture::new();
    let m = f.project(&f.ctx, "V1 lock experiment");
    f.seed(&m, 1, 1, "run_v1_lock");
    let owner = f.owner.clone();
    f.owner.take();
    let guard = codevalanche_projects::files::mutation_lock();
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        let at = Instant::now();
        let rows = f.list(&f.ctx);
        done_tx
            .send((rows.len(), at.elapsed().as_secs_f64() * 1000.0))
            .unwrap();
    });
    let wait = Instant::now();
    while owner.counts.lock().unwrap().scopes == 0 {
        assert!(wait.elapsed() < std::time::Duration::from_secs(5));
        std::thread::yield_now();
    }
    let held_at = Instant::now();
    let before_release = done_rx.recv_timeout(std::time::Duration::from_millis(250));
    let controlled_hold_ms = held_at.elapsed().as_secs_f64() * 1000.0;
    drop(guard);
    let released_at = Instant::now();
    assert!(matches!(
        before_release,
        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
    ));
    let (count, total_ms) = done_rx
        .recv_timeout(std::time::Duration::from_secs(10))
        .unwrap();
    assert_eq!(count, 1);
    worker.join().unwrap();
    println!(
        "V1_LOCK {}",
        json!({"controlled_hold_ms":controlled_hold_ms,"completion_after_release_ms":released_at.elapsed().as_secs_f64()*1000.0,
        "total_ms":total_ms,"port":owner.take(),"note":"Controlled lock hold; does not prove this caused the historical 45s samples"})
    );
}

#[test]
fn n10_v1_02_an_archived_conversation_leaves_the_run_list() {
    let f = Fixture::new();
    let m = f.project(&f.ctx, "V1 archive");
    f.seed(&m, 2, 2, "run_v1_archive");
    assert_eq!(f.list(&f.ctx).len(), 2);
    let path = f
        .ctx
        .projects
        .metadata_root(&m)
        .unwrap()
        .join(".creator/archive-deletions.json");
    std::fs::write(path,json!([{"conversationId":"conversation_000","projectId":m["id"],"deletedAt":NOW,"runIds":["run_v1_archive_000"]}]).to_string()).unwrap();
    let rows = f.list(&f.ctx);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["runId"], "run_v1_archive_001");
}

#[test]
fn n10_v1_03_a_revoked_scope_leaves_the_run_list() {
    let f = Fixture::new();
    let m = f.project(&f.ctx, "V1 revoke");
    f.seed(&m, 2, 1, "run_v1_revoke");
    assert_eq!(f.list(&f.ctx).len(), 2);
    let path = f
        .ctx
        .projects
        .metadata_root(&m)
        .unwrap()
        .join(".creator/workspace.json");
    let mut changed: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    changed["ownerId"] = json!("v1-owner-b");
    std::fs::write(path, changed.to_string()).unwrap();
    assert!(f.list(&f.ctx).is_empty());
}

#[test]
fn n10_v1_04_the_run_list_keeps_nothing_between_requests() {
    let f = Fixture::new();
    let a = f.project(&f.ctx, "V1 caller A");
    let mut bctx = f.ctx.clone();
    bctx.projects.owner_id = "v1-owner-b".into();
    let b = f.project(&bctx, "V1 caller B");
    f.seed(&a, 1, 1, "run_v1_a");
    f.seed(&b, 1, 1, "run_v1_b");
    for (ctx, want) in [
        (&f.ctx, "run_v1_a_000"),
        (&bctx, "run_v1_b_000"),
        (&f.ctx, "run_v1_a_000"),
        (&bctx, "run_v1_b_000"),
    ] {
        let rows = f.list(ctx);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["runId"], want);
    }
}
