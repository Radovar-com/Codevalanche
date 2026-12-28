pub use codevalanche_agent_runtime::{workspace, AgentContext, AgentError, AgentResult};
use codevalanche_agent_runtime::http as native;
use native::*;
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
};
struct Lease(bool);
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        if self.0 {
            Ok(())
        } else {
            Err(AgentError::new(403, "revoked", "revoked"))
        }
    }
}
struct Host {
    calls: AtomicUsize,
    allow: bool,
    current: bool,
}
impl NativeIngressAdmission for Host {
    fn admit(
        &self,
        ctx: &AgentContext,
        _: &AgentRequest,
        route: &routes::RouteMatch<'_>,
        action: &str,
    ) -> AgentResult<AdmittedRequest> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        assert_eq!(route.params.get("workspaceId"), Some(&"workspace-fixture"));
        assert_eq!(action, "workspace.read");
        if !self.allow {
            return Err(AgentError::new(403, "forbidden", "forbidden"));
        }
        Ok(AdmittedRequest {
            context: ctx.clone(),
            lease: Box::new(Lease(self.current)),
        })
    }
}
fn context() -> AgentContext {
    let root = PathBuf::from(
        std::env::var_os("FN3_TEST_ROOT")
            .expect("FN3_TEST_ROOT must identify an owned temporary directory"),
    );
    AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: root.join("projects"),
            profile_dir: root.join("profile"),
            home_dir: root.join("home"),
            tenant_id: "tenant-fixture".into(),
            owner_id: "actor-fixture".into(),
            now: "2026-10-29T00:00:00.000Z".into(),
            authorization: None,
        },
        request_id: "request-fixture".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
    }
}
fn request(method: &str) -> AgentRequest {
    AgentRequest {
        method: method.into(),
        path: "/api/codevalanche/workspaces/workspace-fixture/conversations/default/harness-turn".into(),
        query: BTreeMap::new(),
        query_pairs: Vec::new(),
        headers: BTreeMap::new(),
        body: workspace::BodyState::Absent,
        cancelled: Arc::new(AtomicBool::new(false)),
    }
}
#[test]
fn workspace_facade_preserves_methods_and_checks_live_admission_before_dispatch() {
    let ctx = context();
    let host = Host {
        calls: AtomicUsize::new(0),
        allow: true,
        current: true,
    };
    let response = prepare_workspace(&ctx, &request("OPTIONS"), &host)
        .unwrap()
        .err()
        .unwrap();
    assert_eq!(response.status, 204);
    assert_eq!(response.headers["allow"], "GET, HEAD, OPTIONS");
    let response = prepare_workspace(&ctx, &request("POST"), &host)
        .unwrap()
        .err()
        .unwrap();
    assert_eq!(response.status, 405);
    assert_eq!(host.calls.load(Ordering::SeqCst), 0);
    let mut head = request("HEAD");
    head.body = workspace::BodyState::Malformed;
    let prepared = prepare_workspace(&ctx, &head, &host).unwrap().ok().unwrap();
    assert_eq!(prepared.request.method, "GET");
    assert_eq!(prepared.request.tail, "harness-turn");
    assert!(prepared.suppress_body);
    assert!(matches!(
        prepared.request.body,
        workspace::BodyState::Malformed
    ));
    assert_eq!(host.calls.load(Ordering::SeqCst), 1);
    let denied = Host {
        calls: AtomicUsize::new(0),
        allow: false,
        current: true,
    };
    assert_eq!(
        prepare_workspace(&ctx, &request("GET"), &denied)
            .unwrap()
            .err()
            .unwrap()
            .status,
        403
    );
    let revoked = Host {
        calls: AtomicUsize::new(0),
        allow: true,
        current: false,
    };
    assert_eq!(
        prepare_workspace(&ctx, &request("GET"), &revoked)
            .unwrap()
            .err()
            .unwrap()
            .status,
        403
    );
}
