//! The scheduler owner supplies retirement in-process; Projects never edits scheduler-owned state.
use super::*;
use std::path::Path;
pub trait ProjectAutomationService {
    /// Prove the retirement API is available and the project has no running scheduler deliveries before staging.
    fn prepare_project_deletion(
        &self,
        ctx: &ProjectsContext,
        code_roots: &[PathBuf],
    ) -> ProjectsResult<()>;
    /// Called after project definitions leave the live registry. Implement the scheduler owner's census/retirement policy.
    fn retire_project_authorities(
        &self,
        ctx: &ProjectsContext,
        code_roots: &[PathBuf],
    ) -> ProjectsResult<Vec<String>>;
}
pub struct NoScheduledProjectAuthorities;
fn root_digest(root: &Path) -> String {
    use sha2::{Digest, Sha256};
    let mut p = path_text(root).replace('\\', "/");
    if cfg!(windows) && p.as_bytes().get(1) == Some(&b':') {
        p.replace_range(0..1, &p[..1].to_lowercase());
    }
    format!("{:x}", Sha256::digest(p.as_bytes()))
}
fn matching(ctx: &ProjectsContext, roots: &[PathBuf]) -> ProjectsResult<bool> {
    let path = ctx
        .profile_dir
        .join("automation-delivery/authority-v1.json");
    if !path.exists() {
        return Ok(false);
    }
    let v = disk::read_json(&path)?;
    let records=v["authorities"].as_object().ok_or_else(||error(409,"project_automation_service_required","The native Automation service must inspect this project's scheduled work before deletion."))?;
    let keys = roots
        .iter()
        .map(|r| root_digest(r))
        .collect::<BTreeSet<_>>();
    if keys.is_empty() && !records.is_empty() {
        return Ok(true);
    }
    Ok(records.values().any(|record| {
        record["projection"]["workspaceRootDigest"]
            .as_str()
            .is_none_or(|digest| keys.contains(digest))
    }))
}
impl ProjectAutomationService for NoScheduledProjectAuthorities {
    fn prepare_project_deletion(
        &self,
        ctx: &ProjectsContext,
        roots: &[PathBuf],
    ) -> ProjectsResult<()> {
        if matching(ctx, roots)? {
            return Err(error(
                409,
                "project_automation_service_required",
                "The native Automation service must retire this project's scheduled work before deletion.",
            ));
        }
        Ok(())
    }
    fn retire_project_authorities(
        &self,
        ctx: &ProjectsContext,
        roots: &[PathBuf],
    ) -> ProjectsResult<Vec<String>> {
        self.prepare_project_deletion(ctx, roots)?;
        Ok(vec![])
    }
}
