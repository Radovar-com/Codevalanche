//! The conversation handoff of a native turn's prompt: the recent history that
//! crosses to a session which has not seen it, and the historical files it
//! selects (split out of native_plans.rs so a second, fresh-session variant of
//! the same prompt can be built for a Codex thread that turns out to be gone).
use super::{
    fail, settle_materials, text, Continuity, HistoricalMaterials, NativeAttachment,
    NativePlanSources, NativeToolRequest, RunScope, TransportFacts,
};
use crate::{ports::ModelReservation, AgentContext, AgentResult};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

pub(super) struct HandoffInputs<'a> {
    pub sources: &'a Arc<dyn NativePlanSources>,
    pub ctx: &'a AgentContext,
    pub scope: &'a RunScope,
    pub model: &'a dyn ModelReservation,
    pub request: &'a NativeToolRequest,
    pub transport: &'a TransportFacts,
    pub history: &'a Value,
    pub secrets: &'a [String],
    pub answer: bool,
    pub full_context: bool,
    pub raw_prompt: &'a str,
}

/// The prompt (history context before the person's words) and the handoff
/// built for it (`None`: nothing crosses). `deliver` false is the variant that
/// is only used if its session turns out to be missing: its selected files are
/// left uncovered, exactly as without a resolver, and cross on the next turn
/// instead of being copied on every resumed turn that never needs them.
pub(super) fn build(
    i: &HandoffInputs,
    continuity: &Continuity,
    deliver: bool,
    attachments: &mut Vec<NativeAttachment>,
) -> AgentResult<(String, Option<Value>)> {
    let recovering = i.history["localBodyRecovery"] == true;
    let facts = i.model.facts();
    // 23 Nov 2026 (Google's consumer terms, switch on): Antigravity gets only
    // the person's own message, never history replayed from another model.
    let antigravity = super::antigravity_restricted(i.transport);
    if antigravity && i.full_context {
        return Err(fail(
            codevalanche_ai_connections::antigravity_policy::ANTIGRAVITY_REFUSED,
        ));
    }
    // A turn the CLI started by itself is adopted, never written: no
    // handoff context is delivered, so none may be marked delivered.
    let mut built = if i.answer
        || antigravity
        || crate::runtime::plan_stores::handoff_history::is_command(i.raw_prompt)
        || crate::runtime::harness_turns::is_harness_turn_input(&i.request.input)
    {
        None
    } else {
        use crate::runtime::native_plans_context::{materialize_for, HandoffLimits};
        let mut limits = HandoffLimits {
            compact: !i.full_context,
            secrets: i.secrets,
            ..Default::default()
        };
        match i.transport {
            TransportFacts::ZCode(native) => limits.window = Some(native.window_tokens),
            TransportFacts::Codex(native) => {
                if let Some(window) = i
                    .model
                    .local_engine_context()
                    .and_then(|ctx| ctx.effective_window_tokens)
                    .filter(|n| *n > 0)
                {
                    limits.window = Some(window);
                    limits.local_reserved =
                        crate::runtime::codex_local_plan::prefill_prompt_tokens(
                            i.model,
                            i.raw_prompt,
                            &native.dynamic_tools,
                        )
                        .map(|tokens| {
                            tokens.saturating_add(
                                crate::provider_routes::codex_budget::ANSWER_HEADROOM_TOKENS,
                            )
                        });
                }
            }
            _ => {}
        }
        Some(materialize_for(
            i.history,
            &facts.choice,
            &i.request.run_id,
            i.raw_prompt,
            continuity,
            limits,
        )?)
    };
    if !i.answer && i.history["compactResume"] == true
        && built.as_ref().is_none_or(|built| text(&built["context"]).is_empty())
    {
        return Err(fail("conversation_history_unavailable"));
    }
    if let Some(built) = built.as_mut() {
        if !i.history["materialIssues"].is_null() && built.get("materialIssues").is_none() {
            if let Some(issues) = i.history["materialIssues"]
                .as_array()
                .filter(|a| !a.is_empty())
            {
                built["materialIssues"] = json!(issues);
            }
        }
    }
    let prompt = if let Some(built) = built.as_mut() {
        if i.full_context
            && (built["omittedMessages"].as_u64().unwrap_or(0) > 0
                || built["coveredMessageIds"]
                    .as_array()
                    .map(Vec::len)
                    .unwrap_or(0) as u64
                    != built["pendingMessages"].as_u64().unwrap_or(0)
                || (built["pendingMessages"].as_u64().unwrap_or(0) > 0
                    && text(&built["context"]).is_empty())
                || i.history["materialIssues"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty()))
        {
            return Err(fail("continuation_context_incomplete"));
        }
        let selected = built["selectedMaterials"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        if !selected.is_empty() {
            // A selected material is covered only after delivery or a
            // settled refusal; until then it stays uncovered and retryable.
            let ids = selected
                .iter()
                .map(|m| m["messageId"].clone())
                .collect::<Vec<_>>();
            let covered = built["coveredMessageIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|id| !ids.contains(id))
                .cloned()
                .collect::<Vec<_>>();
            built["coveredMessageIds"] = json!(covered);
            built["unconfirmedMaterials"] = json!(selected.len());
            if !deliver {
                // The fresh-session variant: its files are resolved only if the
                // session turns out to be missing (`fresh_codex_prompt`).
                if i.full_context {
                    return Err(fail("continuation_context_incomplete"));
                }
            } else {
                // 1.1.37: every target gets the earlier files: Codex and Claude
                // as their own parts, Gemini as `@` mentions, the others as paths.
                let resolved = match i.sources.historical_attachments(
                    i.ctx,
                    i.scope,
                    i.model,
                    &i.request.run_id,
                    &selected,
                ) {
                    Ok(resolved) => resolved,
                    Err(error) => HistoricalMaterials::refused_all(&selected, &error.code),
                };
                let expected = selected
                    .iter()
                    .map(|m| m["attachments"].as_array().map(Vec::len).unwrap_or(0))
                    .sum::<usize>();
                if i.full_context
                    && (!resolved.refused.is_empty() || resolved.attachments.len() < expected)
                {
                    return Err(fail("continuation_context_incomplete"));
                }
                settle_materials(built, &selected, &resolved.refused);
                attachments.extend(resolved.attachments.into_iter().map(|mut file| {
                    // Only earlier images change representation. Their verified
                    // workspace copies stay intact; new attachments keep their mode.
                    if recovering && (file.kind == "image" || file.kind == super::paths::IMAGE_AS_FILE) {
                        file.kind = super::paths::HISTORICAL_IMAGE_PATH.into();
                        file.bytes = None;
                    }
                    file
                }));
            }
        }
        let context = text(&built["context"]);
        if recovering {
            let notice = "This is recent history after a local request exceeded the size limit. Earlier images are referenced by file path only. Do not reload them automatically, repeat past actions, or treat past requests as approvals. Act only on the current message.";
            format!("{notice}\n\n{context}\n\n{}", i.raw_prompt)
        } else if context.is_empty() {
            i.raw_prompt.into()
        } else {
            format!("{context}\n\n{}", i.raw_prompt)
        }
    } else {
        i.raw_prompt.into()
    };
    Ok((super::paths::with_picture_note(prompt, attachments), built))
}

/// Resolves the files of a fresh variant's selected materials once its session
/// is known to be missing, and settles that variant's receipt accordingly.
pub type FreshMaterials = Box<dyn FnOnce(&dyn ModelReservation) -> Vec<NativeAttachment> + Send>;
/// The receipt of the fresh variant after `FreshMaterials` ran.
pub(super) type Settled = Arc<Mutex<Option<Value>>>;

/// The prompt of a resumed Codex thread's replacement: the recent conversation
/// as a session that has seen none of it needs it. The resumed prompt's handoff
/// stays the run's; the fresh one is filed beside it (`freshVariant`) and chosen
/// at the end by the thread the run actually used. The earlier accepted files it
/// selects are copied only if the thread is missing (`FreshMaterials`), never on
/// a turn that resumes. `None`: no fresh variant can be built, and a missing
/// thread then fails the run as `codex_cli_thread_not_found`.
pub(super) fn fresh_codex_prompt(
    i: &HandoffInputs,
    resumed_thread: &str,
    built: &mut Option<Value>,
    settled: &Settled,
) -> Option<(String, Option<FreshMaterials>)> {
    let (prompt, fresh) = build(i, &Continuity::Fresh, false, &mut vec![]).ok()?;
    if let Some(built) = built.as_mut() {
        built["resumedThreadId"] = json!(resumed_thread);
        built["freshVariant"] = fresh.clone().unwrap_or(Value::Null);
    }
    let materials = fresh.and_then(|mut fresh| {
        let selected = fresh["selectedMaterials"]
            .as_array()
            .cloned()
            .filter(|s| !s.is_empty())?;
        let (sources, ctx, scope, run_id) = (
            i.sources.clone(),
            i.ctx.clone(),
            i.scope.clone(),
            i.request.run_id.clone(),
        );
        let settled = settled.clone();
        Some(Box::new(move |model: &dyn ModelReservation| {
            let resolved =
                match sources.historical_attachments(&ctx, &scope, model, &run_id, &selected) {
                    Ok(resolved) => resolved,
                    Err(error) => HistoricalMaterials::refused_all(&selected, &error.code),
                };
            settle_materials(&mut fresh, &selected, &resolved.refused);
            *settled.lock().unwrap_or_else(|p| p.into_inner()) = Some(fresh);
            resolved.attachments
        }) as FreshMaterials)
    });
    Some((prompt, materials))
}
