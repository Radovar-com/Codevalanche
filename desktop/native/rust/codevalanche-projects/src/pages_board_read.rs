//! One authorized, read-only view for one Pages index or media request.
//! No caller-supplied manifest or path. Do not retain it between requests.
use super::{boards, catalog, file_scopes, location, ConversationFiles};
use crate::{registry, ProjectsContext, ProjectsResult};
use serde_json::Value;
use std::path::PathBuf;

pub struct BoardRead<'a> {
    ctx: &'a ProjectsContext,
    project: &'a str,
    manifest: Value,
}

impl<'a> BoardRead<'a> {
    pub fn open(ctx: &'a ProjectsContext, project: &'a str) -> ProjectsResult<Self> {
        // Reopens the manifest now. Falls back to the full reader for
        // recovery, unsettled deletions, legacy projects and writeback.
        let manifest = registry::read_manifest_for_run(ctx, project)?;
        ctx.authorize_workspace(&manifest, "workspace.read")?;
        Ok(Self { ctx, project, manifest })
    }

    pub fn manifest(&self) -> &Value {
        &self.manifest
    }

    fn store(&self) -> ProjectsResult<Option<PathBuf>> {
        location::open_authorized(self.ctx, self.project, self.ctx.workspace_dir(self.project)?)
    }

    pub fn index(&self) -> ProjectsResult<(Vec<Value>, Vec<Value>)> {
        let Some(root) = self.store()? else {
            return Ok((Vec::new(), Vec::new()));
        };
        let deleted = catalog::deleted_at(&self.ctx.metadata_root(&self.manifest)?)?;
        let pages = catalog::list_at(&root, self.project, &deleted)?;
        Ok((pages, boards::boards_at(&root, self.project)?))
    }

    pub fn files(&self) -> ProjectsResult<BoardFiles<'_>> {
        Ok(BoardFiles { ctx: self.ctx, manifest: &self.manifest, store: self.store()? })
    }
}

/// A single file-list pass. A fresh, independent read checks the revisions
/// again before the native owner can publish this list for reuse.
pub struct BoardFiles<'a> {
    ctx: &'a ProjectsContext,
    manifest: &'a Value,
    store: Option<PathBuf>,
}

impl BoardFiles<'_> {
    pub fn revisions(&self, chats: &[String]) -> ProjectsResult<Vec<Option<String>>> {
        match &self.store {
            Some(root) => file_scopes::revisions_at(root, chats),
            None => Ok(Vec::new()),
        }
    }

    pub fn files_left(&self, chats: &[String]) -> ProjectsResult<Vec<(String, String, Value)>> {
        match &self.store {
            Some(root) => file_scopes::left_at(root, chats),
            None => Ok(Vec::new()),
        }
    }

    pub fn conversation(&self, chat: &str) -> ProjectsResult<ConversationFiles> {
        ConversationFiles::with_witnesses(self.ctx, self.manifest, chat, || match &self.store {
            Some(root) => file_scopes::load(root, chat),
            None => Ok(Default::default()),
        })
    }
}
