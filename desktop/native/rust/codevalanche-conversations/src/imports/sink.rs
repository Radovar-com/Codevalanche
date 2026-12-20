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
impl ImportSink for NativeImportSink<'_> {
    fn workspace_exists(&mut self, id: &str) -> Result<bool, String> {
        Ok(codevalanche_projects::registry::get(&self.ctx.projects, id).is_ok())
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
        crate::conversations::get_import(self.ctx, wid, cid)
            .map(|v| v.is_some())
            .map_err(|e| e.to_string())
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
