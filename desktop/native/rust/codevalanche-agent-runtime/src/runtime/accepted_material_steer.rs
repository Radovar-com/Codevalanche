//! The files of a message sent while the agent works: the same store, the same
//! checks and the same native folder as a turn's own files.
use super::*;

/// A steered message's files, ready for the agent, and the rows its queue entry
/// needs if the agent gives the message back.
pub(crate) struct SteeredFiles {
    pub files: Vec<NativeAttachment>,
    pub queue_rows: Vec<Value>,
}

impl AcceptedMaterialProducer {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn steered(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        run_id: &str,
        facts: &ModelFacts,
        materials: &[Value],
        clock: &dyn RuntimeClock,
        conversations: &dyn ConversationOwner,
    ) -> AgentResult<SteeredFiles> {
        let batch = text(&materials[0]["batchId"]);
        let ids: Vec<String> = materials.iter().map(|row| text(&row["id"]).to_owned()).collect();
        let root = current_roots(ctx, scope, conversations)?;
        let mut projects = ctx.projects.clone();
        projects.now = clock.now();
        let resolve = |expected: Option<&[Value]>, hold: Option<&str>| {
            attachments::resolve_material(&projects, &root, &scope.workspace_id, batch, run_id, &ids, expected, hold, &NativeAttachmentIntegrity)
                .map_err(map_attachment)
        };
        let references: Vec<Value> = resolve(None, None)?
            .iter()
            .map(|(row, bytes)| json!({"id":row["id"],"batchId":row["batchId"],"fileName":row["fileName"],"mimeType":row["mimeType"],
                "kind":row["kind"],"sizeBytes":bytes.len(),"sha256":sha(bytes)}))
            .collect();
        // Held like a turn's own files: the store does not clear them as unsent.
        resolve(Some(&references), Some(&input_digest(&json!(references))))?;
        let files = materialize_accepted(&projects, clock.unix_ms(), &root, &scope.workspace_root, &scope.workspace_id, batch, run_id, &ids, &references)?;
        let pictures = files.iter().any(|file| file.kind == "image");
        let seen = !pictures || self.images.supports_images(ctx, facts)? == ImageSupport::Supported;
        let queue_rows = references
            .iter()
            .map(|row| json!({"localId":row["id"],"id":row["id"],"batchId":row["batchId"],"fileName":row["fileName"],"mimeType":row["mimeType"],
                "sizeBytes":row["sizeBytes"],"kind":row["kind"],"previewUrl":null,"status":"ready","error":null}))
            .collect();
        Ok(SteeredFiles { files: if seen { files } else { crate::runtime::native_plans::paths::as_files(files) }, queue_rows })
    }
}
