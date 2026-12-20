//! Trusted context supplied by the native owner; request JSON cannot construct it.
use crate::{ProjectsContext, Result};
use serde_json::Value;
use std::{path::PathBuf, sync::Arc};

pub type IdSource = Arc<dyn Fn() -> String + Send + Sync>;

#[derive(Clone)]
pub struct Context {
    pub projects: ProjectsContext,
    pub ids: IdSource,
}
impl Context {
    pub fn new(projects: ProjectsContext) -> Self {
        Self::with_ids(projects, Arc::new(|| uuid::Uuid::new_v4().to_string()))
    }
    pub fn with_ids(projects: ProjectsContext, ids: IdSource) -> Self {
        Self { projects, ids }
    }
    pub fn next_id(&self) -> String {
        (self.ids)()
    }
    pub fn now(&self) -> Result<String> {
        self.projects.timestamp()
    }
    pub fn workspace(&self, id: &str, action: &str) -> Result<Value> {
        let manifest = codevalanche_projects::registry::get_with_request_manifest_source(&self.projects, id)?;
        self.projects.authorize_workspace(&manifest, action)?;
        Ok(manifest)
    }
    pub fn creator_root(&self, id: &str, action: &str) -> Result<PathBuf> {
        Ok(self.metadata_root(id, action)?.join(".creator"))
    }
    pub fn metadata_root(&self, id: &str, action: &str) -> Result<PathBuf> {
        let manifest = self.workspace(id, action)?;
        self.projects.metadata_root(&manifest)
    }
    pub fn with_now(&self, now: impl Into<String>) -> Self {
        let mut next = self.clone();
        next.projects.now = now.into();
        next
    }
}
