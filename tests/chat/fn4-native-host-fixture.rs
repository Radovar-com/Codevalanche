// The FN-4 native host fixture: owners that record what the host asks of
// them, the host built on a temporary profile, and one call helper. Included
// by fn4-native-host.rs and used as a module by the shell's FN-4 ingress test
// (desktop/src-tauri/src/proxy/http_ingress/tests/fn4_native_ingress.rs).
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
