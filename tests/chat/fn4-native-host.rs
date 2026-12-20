#[path = "fn4-test-support.rs"]
mod support;
use codevalanche_conversations::{
    host::{HistoryPagingOwner, HostConfig, NativeHost, OwnerBindings},
    http::{Request, Response},
    projection::{HandoffRun, HandoffScope, ProjectionOwner, SourceSnapshot},
    services::ConversationMutation,
    voice::{VoiceAuthorization, VoiceConfig},
    *,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
};
struct Owners {
    denied: AtomicBool,
    calls: AtomicUsize,
}
impl VoiceAuthorization for Owners {
    fn authorize(&self, _: &Context, _: &str) -> Result<()> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if self.denied.load(Ordering::SeqCst) {
            Err(Error::new(403, "", "Denied by the live owner."))
        } else {
            Ok(())
        }
    }
}
impl services::UploadAdmissionOwner for Owners {
    fn admit(&self, _: &Context) -> Result<Option<Response>> {
        panic!("this fixture does not bind upload security")
    }
}
impl HistoryPagingOwner for Owners {
    fn enabled(&self, _: &Context) -> Result<bool> {
        Err(Error::new(
            503,
            "fn7_owner_required",
            "A verified feature feed is required.",
        ))
    }
}
impl ProjectionOwner for Owners {
    fn sources(&self, _: &Context, _: &str, _: &str) -> Result<SourceSnapshot> {
        panic!("this fixture does not bind agent history")
    }
    fn handoff_run(&self, _: &HandoffScope<'_>) -> Result<HandoffRun> {
        panic!("this fixture does not bind handoff")
    }
}
impl messages::RuntimeMessageEvidence for Owners {
    fn run_status(&self, _: &str, _: &str) -> Result<Option<String>> {
        panic!("import does not infer runtime status")
    }
    fn terminal_settlement(
        &self,
        _: &str,
        _: &str,
        _: &str,
    ) -> Result<Option<messages::NativeSettlement>> {
        panic!("import cannot manufacture settlement")
    }
}
impl ConversationMutation for Owners {
    fn reserve(
        &self,
        _: &Context,
        _: &str,
        _: &str,
        _: &str,
        _: bool,
    ) -> Result<Box<dyn archive::Admission>> {
        panic!("this fixture does not bind native runtime admission")
    }
    fn retire_retained_and_cancel_wakes(&self, _: &Context, _: &str, _: &str) -> Result<()> {
        panic!("this fixture does not bind native runtime retirement")
    }
}
fn fixture() -> (tempfile::TempDir, Context, NativeHost, Arc<Owners>) {
    let temp = support::profile("native-host");
    let root = temp.path();
    let ctx = Context::new(ProjectsContext {
        storage_root: root.join("projects"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: "tenant".into(),
        owner_id: "owner".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
        authorization: None,
    });
    let owners = Arc::new(Owners {
        denied: AtomicBool::new(false),
        calls: AtomicUsize::new(0),
    });
    let cfg = HostConfig {
        voice: VoiceConfig::for_profile(
            ctx.projects.profile_dir.clone(),
            root.join("unused-ort.dll"),
        ),
        import_roots: imports::SourceRoots {
            claude: root.join("sources/claude"),
            codex: root.join("sources/codex"),
            cursor_user: root.join("sources/cursor"),
            temporary: root.join("import-tmp"),
            working_directory: None,
            max_session_file_bytes: 64 * 1024 * 1024,
        },
    };
    let host = NativeHost::new(
        cfg,
        OwnerBindings {
            authorization: owners.clone(),
            upload_admission: owners.clone(),
            workspace_authorization: Arc::new(codevalanche_projects::OwnerUnboundAuthorization),
            history_paging: owners.clone(),
            projection: owners.clone(),
            message_evidence: owners.clone(),
            goal_evidence: None,
            conversation_mutation: owners.clone(),
            archive_evidence: Arc::new(archive::UnavailableArchiveOwners),
            archive_policy: Arc::new(archive::UnavailableArchiveOwners),
            project_automation: Arc::new(
                codevalanche_projects::registry::NoScheduledProjectAuthorities,
            ),
            project_lifecycle: Arc::new(codevalanche_projects::registry::NoProjectAgentState),
            cloud: None,
            dialogue: None,
        },
    )
    .unwrap();
    (temp, ctx, host, owners)
}
fn call(host: &NativeHost, ctx: &Context, path: &str, body: &Value) -> Response {
    host.handle(
        ctx,
        &Request {
            method: "POST",
            path,
            query: &BTreeMap::new(),
            headers: &BTreeMap::from([("content-type".into(), "application/json".into())]),
            body: &serde_json::to_vec(body).unwrap(),
        },
        &AtomicBool::new(false),
    )
    .unwrap_or_else(Response::from_error)
}
pub(crate) fn ingress_fixture() -> (tempfile::TempDir, Context, NativeHost) {
    let (temp, mut ctx, host, _) = fixture();
    ctx.projects.tenant_id = "local-dev".into();
    ctx.projects.owner_id = "local-user".into();
    (temp, ctx, host)
}
#[test]
fn cached_import_is_live_scoped_and_authorized_before_sources_or_sink() {
    use services::NativeServices;
    let (temp, ctx, host, owners) = fixture();
    owners.denied.store(true, Ordering::SeqCst);
    let response = call(
        &host,
        &ctx,
        "/api/codevalanche-desktop/import/run",
        &json!({"sourceId":"claude-code"}),
    );
    assert_eq!(response.status, 403);
    assert!(!ctx.projects.profile_dir.exists());
    assert!(!ctx.projects.storage_root.exists());
    owners.denied.store(false, Ordering::SeqCst);
    let sources = temp.path().join("sources/claude/project");
    std::fs::create_dir_all(&sources).unwrap();
    std::fs::write(sources.join("session.jsonl"),"{\"type\":\"user\",\"uuid\":\"u\",\"timestamp\":\"2026-10-29T00:00:00.000Z\",\"message\":{\"content\":\"Synthetic question\"}}\n{\"type\":\"assistant\",\"uuid\":\"a\",\"timestamp\":\"2026-10-29T00:00:01.000Z\",\"message\":{\"content\":\"Synthetic answer\"}}\n").unwrap();
    let response = call(
        &host,
        &ctx,
        "/api/codevalanche-desktop/import/run",
        &json!({"sourceId":"claude-code"}),
    );
    assert_eq!(
        response.status,
        200,
        "{}",
        String::from_utf8_lossy(&response.body)
    );
    let service = host.import_service(&ctx).unwrap();
    assert!(Arc::ptr_eq(&service, &host.import_service(&ctx).unwrap()));
    let state = service.store.load();
    assert_eq!(state.conversations.len(), 1);
    let workspace = &state.conversations[0].workspace_id;
    let conversation = &state.conversations[0].conversation_id;
    let rows = messages::list(&ctx, workspace, conversation).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1].body, "Synthetic answer");
    let outside = ctx.clone().with_now("2026-10-30T00:00:00.000Z");
    let mut outside = outside;
    outside.projects.profile_dir = temp.path().join("foreign-profile");
    assert_eq!(
        host.import_service(&outside).err().unwrap().code,
        "native_profile_mismatch"
    );
    host.shutdown().unwrap();
}
#[test]
fn construction_and_rejected_voice_do_not_load_models_or_create_a_profile() {
    let (_temp, ctx, host, owners) = fixture();
    assert!(!ctx.projects.profile_dir.exists());
    owners.denied.store(true, Ordering::SeqCst);
    let response = call(
        &host,
        &ctx,
        "/api/codevalanche-desktop/voice/synthesis",
        &json!({"action":"speak","text":"synthetic","voiceId":"local:F1","rate":1}),
    );
    assert_eq!(response.status, 403);
    assert!(!ctx.projects.profile_dir.exists());
    assert_eq!(host.resident_voice_sessions(), 0);
    host.shutdown().unwrap();
}
#[test]
fn automatic_methods_match_actual_next_without_calling_domain_owners() {
    let (_temp, ctx, host, owners) = fixture();
    owners.denied.store(true, Ordering::SeqCst);
    let inventory: Value = serde_json::from_str(include_str!("fn4-route-inventory.json")).unwrap();
    let output = std::process::Command::new(support::node())
        .arg(support::repository().join("tests/chat/fn4-auto-methods-oracle.mjs"))
        .arg(inventory["routes"].to_string())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let expected: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap();
    for row in expected {
        let path = row["path"]
            .as_str()
            .unwrap()
            .replace("[workspaceId]", "w")
            .replace("[conversationId]", "c");
        let answer = host
            .handle(
                &ctx,
                &Request {
                    method: "OPTIONS",
                    path: &path,
                    query: &BTreeMap::new(),
                    headers: &BTreeMap::new(),
                    body: &[],
                },
                &AtomicBool::new(false),
            )
            .unwrap();
        assert_eq!(
            answer.status,
            row["status"].as_u64().unwrap() as u16,
            "{path}"
        );
        assert_eq!(
            answer.headers.get("allow").map(String::as_str),
            row["allow"].as_str(),
            "{path}"
        );
        assert!(answer.body.is_empty());
    }
    assert_eq!(owners.calls.load(Ordering::SeqCst), 0);
    assert!(!ctx.projects.profile_dir.exists());
}
#[test]
fn head_runs_the_get_action_and_suppresses_success_and_denial_bodies() {
    let (_temp, ctx, host, owners) = fixture();
    let path = "/api/codevalanche-desktop/import/status";
    let query = BTreeMap::new();
    let headers = BTreeMap::new();
    let get = host
        .handle(
            &ctx,
            &Request {
                method: "GET",
                path,
                query: &query,
                headers: &headers,
                body: &[],
            },
            &AtomicBool::new(false),
        )
        .unwrap();
    let head = host
        .handle(
            &ctx,
            &Request {
                method: "HEAD",
                path,
                query: &query,
                headers: &headers,
                body: &[],
            },
            &AtomicBool::new(false),
        )
        .unwrap();
    assert_eq!(head.status, get.status);
    assert_eq!(head.headers, get.headers);
    assert!(head.body.is_empty());
    owners.denied.store(true, Ordering::SeqCst);
    let head = host
        .handle(
            &ctx,
            &Request {
                method: "HEAD",
                path,
                query: &query,
                headers: &headers,
                body: &[],
            },
            &AtomicBool::new(false),
        )
        .unwrap();
    assert_eq!(head.status, 403);
    assert!(head.body.is_empty());
    host.shutdown().unwrap();
}
#[test]
fn shutdown_fences_cached_import_requests_and_future_boot_scheduling(){
    use services::NativeServices;
    let(_temp,ctx,host,_)=fixture();
    let cached=host.import_service(&ctx).unwrap();
    host.shutdown().unwrap();
    assert!(cached.set_autosync(true).is_err(),"A cached service must not rearm a stopped host");
    let result=host.import_service(&ctx);assert!(result.is_err(),"A stopped host may not issue cached native services");
    assert_eq!(result.err().unwrap().code,"native_host_stopped");
    assert_eq!(host.schedule_at_boot(&ctx,Arc::new(AtomicBool::new(true))).err().expect("A stopped host may not schedule work").code,"native_host_stopped");
    let response=call(&host,&ctx,"/api/codevalanche-desktop/import/run",&json!({"sourceId":"claude-code"}));
    assert_eq!(response.status,503);assert!(!cached.runtime().health().running);assert!(!ctx.projects.profile_dir.exists());
    host.shutdown().unwrap();
}
