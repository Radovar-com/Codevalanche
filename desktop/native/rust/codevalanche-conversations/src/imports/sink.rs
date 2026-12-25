//! Projects publishes workspaces; the conversation message authority owns its journal.
use crate::Context;
use codevalanche_conversation_import::sink::*;
use serde_json::json;
pub struct NativeImportSink<'a> {
    ctx: &'a Context,
}
impl<'a> NativeImportSink<'a> {
    pub fn new(ctx: &'a Context) -> Self {
        Self { ctx }
    }
}
/// Deleting a project kept inside the app leaves its folder, with a note of the
/// deletion, so reading it fails like a damaged one.
fn deleted(project: &std::path::Path) -> bool {
    std::fs::read(project.join("registry-removed.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .is_some_and(|note| note["appDataDeletedAt"].is_string())
}
impl NativeImportSink<'_> {
    /// Whether this failed read means the signed-in account does not have the project.
    fn absent(&self, wid: &str, code: &str) -> bool {
        code == "workspace_not_found" || self.ctx.projects.workspace_dir(wid).is_ok_and(|dir| deleted(&dir))
    }
    /// The import remembers its projects for the whole computer. One of another
    /// account is not gone: its messages wait until that account is signed in.
    fn kept_by_another_account(&self, wid: &str) -> bool {
        let root = &self.ctx.projects.storage_root;
        let kept = |project: std::path::PathBuf| project.is_dir() && !deleted(&project);
        // Projects that cannot be listed may still be there.
        let Ok(accounts) = std::fs::read_dir(root) else { return true };
        kept(root.join(wid)) || accounts.flatten().any(|account| {
            // An older arrangement kept them one folder deeper, under the same name again.
            let folder = account.path();
            kept(folder.join(wid)) || kept(folder.join(account.file_name()).join(wid))
        })
    }
}
impl ImportSink for NativeImportSink<'_> {
    fn account(&self) -> Option<&str> {
        Some(&self.ctx.projects.tenant_id)
    }
    fn waits_for_another_account(&self, id: &str) -> bool {
        codevalanche_projects::registry::get(&self.ctx.projects, id).is_err_and(|e| self.absent(id, &e.code))
            && self.kept_by_another_account(id)
    }
    fn workspace_exists(&mut self, id: &str) -> Result<bool, String> {
        match codevalanche_projects::registry::get(&self.ctx.projects, id) {
            Ok(_) => Ok(true),
            Err(e) if self.absent(id, &e.code) => Ok(false),
            Err(e) => Err(e.to_string()),
        }
    }
    fn create_workspace(&mut self, input: &CreateWorkspace) -> Result<String, String> {
        let mut name = String::from_utf16(input.name.units()).map_err(|_| {
            "The Projects service does not support this workspace name.".to_string()
        })?;
        // The shared importer falls back to the protocol ID for local adapters.
        if let Some(suffix) = name.strip_prefix("t3-code — ") {
            name = format!("{} — {suffix}", super::sources::label("t3-code"));
        }
        let ids = self.ctx.ids.clone();
        let identity_source = std::sync::Arc::new(move || {
            uuid::Uuid::parse_str(&ids())
                .map_err(|e| crate::Error::new(500, "native_identity_invalid", e.to_string()))
        });
        let response = codevalanche_projects::registry::create_with_identity_source(
            &self.ctx.projects,
            &json!({"name":name,"templateId":input.template_id}),
            identity_source,
        )
        .map_err(|e| e.to_string())?;
        response["workspace"]["id"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| "The Projects service did not publish a workspace identity.".into())
    }
    fn conversation_live(&mut self, wid: &str, cid: &str) -> Result<bool, String> {
        match crate::conversations::get_import(self.ctx, wid, cid) {
            Ok(found) => Ok(found.is_some()),
            // Deleted for good: nothing to update, and no reason to retry for ever.
            Err(e) if &*e.code == "conversation_permanently_deleted" => Ok(false),
            Err(e) if self.absent(wid, &e.code) && !self.kept_by_another_account(wid) => Ok(false),
            Err(e) => Err(e.to_string()),
        }
    }
    fn create_conversation(
        &mut self,
        input: &CreateConversation,
    ) -> Result<CreatedConversation, String> {
        crate::conversations::create_import(self.ctx, input).map_err(|e| e.to_string())
    }
    fn list_messages(&mut self, wid: &str, cid: &str) -> Result<Vec<StoredMessage>, String> {
        crate::messages::list(self.ctx, wid, cid)
            .map(|rows| {
                rows.into_iter()
                    .map(|m| StoredMessage {
                        id: m.id,
                        role: m.role,
                        body: m.body,
                    })
                    .collect()
            })
            .map_err(|e| e.to_string())
    }
    fn append_messages(
        &mut self,
        wid: &str,
        cid: &str,
        rows: &[ImportMessage],
    ) -> Result<ImportAppend, String> {
        crate::messages::append_import(self.ctx, wid, cid, rows).map_err(|e| e.to_string())
    }
}
