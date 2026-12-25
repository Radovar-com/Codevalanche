//! Gemini-only request construction from qualified native capability facts.
use super::{fail, permission, Continuity, NativeAttachment, NativePlans};
use crate::{
    actors::{
        gemini::{build_args, AcpTurn, GeminiRun},
        mcp::McpOwner,
    },
    ports::ModelReservation,
    runtime::{NativeActorPlan, NativeToolRequest, RunScope},
    AgentContext, AgentResult,
};
use serde_json::json;
use std::{collections::BTreeMap, path::PathBuf};
#[path = "native_plans_gemini_files.rs"]
mod files;
pub use files::{gemini_path, sweep_gemini_attachments, GeminiAttachmentsFolder, GEMINI_ATTACHMENTS};
pub struct GeminiFacts {
    pub wire_model: String,
    /// The installed CLI reads `@<path>` references (files and pictures).
    pub file_mentions: bool,
}
pub(super) fn prepare(
    owner: &NativePlans,
    ctx: &AgentContext,
    scope: &RunScope,
    model: &dyn ModelReservation,
    request: &NativeToolRequest,
    native: GeminiFacts,
    continuity: &Continuity,
    prompt: &str,
    attachments: &[NativeAttachment],
    directories: &[PathBuf],
) -> AgentResult<NativeActorPlan> {
    if request.user_question_resume.is_some() {
        return Err(fail("gemini_cli_question_resume_unsupported"));
    }
    let resume = match continuity {
        Continuity::Fresh => None,
        Continuity::GeminiResume { session_id } => Some(session_id.clone()),
        _ => return Err(fail("gemini_cli_continuity_kind_mismatch")),
    };
    let mode = permission(&request.input, "gemini-cli", "approvalMode")?;
    let mut prompt = prompt.to_owned();
    let mut directories = directories.to_vec();
    let mut copies = None;
    let mut named = vec![];
    // The app's own tools need ACP: the headless CLI takes no server from us.
    let offered = owner.sources.gemini_mcp(ctx, scope, model, request)?;
    if let Some((files, folder)) = files::copies(ctx, &request.run_id, attachments)? {
        if !native.file_mentions {
            return Err(fail("gemini_cli_attachment_transport_unqualified"));
        }
        if offered.is_some() {
            named = files;
        } else {
            if !prompt.is_empty() {
                prompt.push_str("\n\n")
            }
            prompt.push_str(&files::mentions(&files)?);
        }
        directories.push(folder.path().to_path_buf());
        copies = Some(folder);
    }
    if prompt.trim().is_empty() && named.is_empty() {
        return Err(fail("gemini_cli_prompt_required"));
    }
    if prompt.len() > 8 * 1024 * 1024 {
        return Err(fail("gemini_cli_prompt_too_large"));
    }
    let mut options = json!({"acp":offered.is_some(),"model":native.wire_model,"prompt":prompt,"promptViaStdin":true,"includeDirectories":&directories});
    if let Some(resume) = &resume {
        options["resumeSessionId"] = json!(resume)
    }
    if let Some(mode) = mode {
        options["approvalMode"] = json!(mode)
    }
    let (mcp, acp) = if let Some(mut primitive) = offered {
        let scope_json = serde_json::to_string(&[&scope.workspace_id, &scope.conversation_id])
            .map_err(|_| fail("gemini_peer_scope_invalid"))?;
        let name = format!(
            "cvpeer_{}",
            &codevalanche_agent_control::sha256_text(&scope_json)[..16]
        );
        primitive.options.run_id = request.run_id.clone();
        primitive.options.server_name = name.clone();
        let mcp = McpOwner::prepare(primitive.options, primitive.callback)?;
        (Some(mcp), Some(AcpTurn { cwd: scope.workspace_root.clone(), files: named, server_name: name }))
    } else {
        (None, None)
    };
    Ok(NativeActorPlan::Gemini(GeminiRun {
        helper: owner.helper.clone(),
        args: build_args(&options)?,
        prompt,
        run_id: request.run_id.clone(),
        selected_model: native.wire_model,
        resume_session_id: resume,
        known_secrets: {let mut values=owner.sources.known_secrets(ctx, model)?;values.extend_from_slice(model.private_environment_values());values},
        // The CLI starts itself again as a child, for more memory, and Stop and the
        // end of a turn end only the first: the second worked on after a Stop, and
        // over ACP it stayed open after every answer.
        environment_overlay: BTreeMap::from([("GEMINI_CLI_NO_RELAUNCH".into(), "true".into())]),
        mcp,
        acp,
        attachments: copies,
    }))
}
