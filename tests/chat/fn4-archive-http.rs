use codevalanche_conversations::{
    archive::{
        http::{self, ArchiveServices},
        ArchivePolicy, ArchiveSettings, AutomationRun, UnavailableArchiveOwners,
    },
    http::Request,
    Context, ProjectsContext,
};
use codevalanche_projects::registry::{NoProjectAgentState, NoScheduledProjectAuthorities};
use serde_json::{json, Value};
use std::collections::BTreeMap;
struct Policy;
impl ArchivePolicy for Policy {
    fn settings(&self, _: &Context) -> codevalanche_conversations::Result<ArchiveSettings> {
        Ok(ArchiveSettings {
            auto_archive_inactive_conversations: false,
            archive_after_days: 7,
        })
    }
    fn automation_runs(
        &self,
        _: &Context,
        _: &Value,
    ) -> codevalanche_conversations::Result<Vec<AutomationRun>> {
        panic!("empty fixture cannot read automation runs")
    }
}
fn fixture() -> (tempfile::TempDir, Context) {
    let root =
        tempfile::tempdir_in(std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required"))
            .unwrap();
    let ctx = Context::new(ProjectsContext {
        storage_root: root.path().join("projects"),
        profile_dir: root.path().join("profile"),
        home_dir: root.path().join("home"),
        tenant_id: "tenant".into(),
        owner_id: "owner".into(),
        now: "2026-10-29T12:00:00.000Z".into(),
        authorization: None,
    });
    (root, ctx)
}
#[test]
fn workspaces_and_sweep_gets_preserve_query_passthrough_and_preview_threshold() {
    let (_root, ctx) = fixture();
    let services = ArchiveServices {
        evidence: &UnavailableArchiveOwners,
        policy: &Policy,
        automation: &NoScheduledProjectAuthorities,
        lifecycle: &NoProjectAgentState,
    };
    let query = BTreeMap::from([("unknown".into(), "ignored".into())]);
    let response = http::handle(
        &ctx,
        &Request {
            method: "GET",
            path: "/api/codevalanche-desktop/archive/workspaces",
            query: &query,
            headers: &BTreeMap::new(),
            body: &[],
        },
        &services,
    )
    .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&response.body).unwrap(),
        json!({"ok":true,"projects":[],"unlisted":[]})
    );
    let query = BTreeMap::from([
        ("preview".into(), "1".into()),
        ("previewDays".into(), "0099".into()),
        ("unknown".into(), "accepted".into()),
    ]);
    let response = http::handle(
        &ctx,
        &Request {
            method: "GET",
            path: "/api/codevalanche-desktop/archive/sweep-plan",
            query: &query,
            headers: &BTreeMap::new(),
            body: &[],
        },
        &services,
    )
    .unwrap();
    assert_eq!(response.status, 200);
    let body: Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(body["plan"]["thresholdDays"], 99);
    assert_eq!(body["settings"]["archiveAfterDays"], 7);
    assert_eq!(body["confirmation"]["requiresConfirmation"], false);
    assert!(!ctx.projects.profile_dir.exists());
    let tenant = ctx.projects.tenant_root().unwrap();
    if tenant.exists() {
        assert!(std::fs::read_dir(tenant).unwrap().next().is_none());
    }
}
#[test]
fn archive_valid_utf16_identity_is_a_per_reference_refusal_not_a_schema_error() {
    let (_root, ctx) = fixture();
    let services = ArchiveServices {
        evidence: &UnavailableArchiveOwners,
        policy: &Policy,
        automation: &NoScheduledProjectAuthorities,
        lifecycle: &NoProjectAgentState,
    };
    let response=http::handle(&ctx,&Request{method:"DELETE",path:"/api/codevalanche-desktop/archive/conversations/delete",query:&BTreeMap::new(),headers:&BTreeMap::new(),body:br#"{"projectId":"missing","conversationIds":[{"workspaceId":"missing","conversationId":"\ud800"}]}"#},&services).unwrap();
    assert_eq!(response.status, 200);
    let body: codevalanche_conversations::imports::raw::Json =
        serde_json::from_slice(&response.body).unwrap();
    assert_eq!(body.get("failed").array().len(), 1);
    assert_eq!(
        body.get("failed").array()[0]
            .get("conversationId")
            .string()
            .unwrap()
            .units(),
        &[0xd800]
    );
    assert_eq!(
        body.get("failed").array()[0].get("reason").text().unwrap(),
        "error"
    );
}
