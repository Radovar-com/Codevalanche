#[path = "fn4-test-support.rs"]
mod support;
use codevalanche_conversations::{Context, ProjectsContext};
use std::sync::Arc;

fn context(base: &std::path::Path) -> Context {
    Context::with_ids(ProjectsContext {
        storage_root: base.join("storage"), profile_dir: base.join("profile"), home_dir: base.join("home"),
        tenant_id: "local-dev".into(), owner_id: "local-user".into(), now: "2026-10-29T00:00:00.000Z".into(), authorization: None,
    }, Arc::new(|| "injected-id".into()))
}
#[test]
fn context_retains_trusted_authority_clock_and_identity() {
    let profile = support::profile("context");
    let ctx = context(profile.path());
    assert_eq!(ctx.next_id(), "injected-id");
    assert_eq!(ctx.now().unwrap(), "2026-10-29T00:00:00.000Z");
    assert_eq!(ctx.projects.owner_id, "local-user");
}
#[test]
fn missing_or_unsafe_workspace_reads_never_create_profile_data() {
    let profile = support::profile("context-missing");
    let ctx = context(profile.path());
    assert!(ctx.workspace("cws_missing", "workspace.read").is_err());
    assert!(ctx.workspace("../outside", "workspace.read").is_err());
    assert!(!ctx.projects.storage_root.exists());
}
