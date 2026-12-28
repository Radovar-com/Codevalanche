//! Settings search is opt-in. The renderer gets row metadata, never a message
//! list. No path supplied by the renderer is used to open a file.
use super::{Body, Response, Result};
use crate::imports::{
    encode, sink::NativeImportSink, sources::SCAN_SOURCE_IDS, state::failure,
    wire::{self, ImportCandidate, Writer}, ImportService,
};
use codevalanche_conversation_import::{
    conversation_key,
    engine::{self, ImportState},
    ExternalConversation,
};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};

fn fingerprint(row: &ExternalConversation) -> Result<String> {
    Ok(format!("{:x}", Sha256::digest(encode(row)?)))
}

// Keep the ordinary importer's source limits and its exclusion of the
// application's own Claude sessions. Manual archive readers have separate
// preview requirements and never participate in a background scan.
fn eligible(
    service: &ImportService,
    source: &str,
    state: &ImportState,
) -> Option<Vec<ExternalConversation>> {
    let mut rows = service.roots.scan(source, None).ok()?.rows;
    if source == "claude-code" && !rows.is_empty() {
        let owned =
            crate::archive::cli_copies::bound_claude_sessions(&service.ctx.projects.profile_dir);
        rows.retain(|row| {
            !owned.contains(&row.external_id.to_utf8_lossy())
                || state
                    .conversations
                    .contains_key(&conversation_key(source, &row.external_id))
        });
    }
    Some(rows)
}

pub(super) fn catalog(service: &ImportService) -> Result<wire::Encoded<wire::ImportSources>> {
    let state = service.store.load();
    let mut conversations = Vec::new();
    let mut incomplete = false;
    for source in SCAN_SOURCE_IDS {
        service.check_live()?;
        let Some(rows) = eligible(service, source, &state) else {
            incomplete = true;
            continue;
        };
        for row in rows {
            conversations.push(ImportCandidate {
                preview: fingerprint(&row)?,
                title: codevalanche_agent_process::redaction::answer(&row.title.to_utf8_lossy()),
                source_id: row.source_id,
                external_id: row.external_id.to_utf8_lossy(),
                source_path: row.source_path.map(|path| path.to_utf8_lossy()),
                updated_at: row.updated_at,
            });
        }
    }
    conversations.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    service.check_live()?;
    wire::ImportSources::candidates(wire::Candidates { ok: wire::Success, conversations, incomplete })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SingleImport {
    source_id: String,
    selection: ImportSelection,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ImportSelection {
    source_id: String,
    preview: String,
}

pub(super) fn run(service: &ImportService, body: &Body) -> Result<Response> {
    let parsed = serde_json::from_str::<SingleImport>(body.raw.get())
        .ok()
        .filter(|input| {
            input.source_id == "single"
                && SCAN_SOURCE_IDS.contains(&input.selection.source_id.as_str())
                && input.selection.preview.len() == wire::PREVIEW_HEX
                && input
                    .selection
                    .preview
                    .bytes()
                    .all(|c| c.is_ascii_hexdigit())
        });
    let Some(input) = parsed else {
        return wire::invalid(
            super::INVALID_IMPORT,
            vec![json!({"code":"invalid_value","path":["selection"]})],
        );
    };
    let selection = input.selection;
    service.check_live()?;
    let result = service.store.transaction_optional(|state| {
        let source = selection.source_id.as_str();
        let Some(rows) = eligible(service, source, state) else {
            return Ok((None, false));
        };
        for row in rows {
            if fingerprint(&row)? != selection.preview {
                continue;
            }
            service.check_live()?;
            let ctx = service.operation_context();
            let mut sink = NativeImportSink::new(&ctx);
            // Same materializer, history and 100-message limit. A single
            // selection must never advance the source-wide sync cursor.
            let mut run = engine::import_file_source(
                state,
                source,
                "manual",
                &[row],
                &mut sink,
                &ctx.now()?,
                "",
            )
            .map_err(|error| failure(&error))?;
            service.finish_run_identity(state, &mut run);
            return Ok((Some(run), true));
        }
        Ok((None, false))
    })?;
    match result {
        Some(run) => Writer::<wire::ImportRunPost>::send(wire::ImportRunPost::encode(wire::Runs {
            ok: wire::Success, runs: vec![run],
        })?),
        None => super::missing_preview(),
    }
}
