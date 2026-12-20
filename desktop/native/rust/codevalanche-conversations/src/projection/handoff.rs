use super::{report, text, HandoffScope, ProjectionOwner, ReportOptions};
use crate::{attachments::disk, conversations, messages, Context, Error, Result};
use codevalanche_conversation_import::JsString;
use serde::Serialize;
use serde_json::{json, Value};
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffEntry {
    pub kind: String,
    pub body: JsString,
    pub changed_paths: Vec<JsString>,
    pub status: String,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffSource {
    pub entries: Vec<HandoffEntry>,
    pub execution_context: Option<Value>,
}
/// The route's 409 body: the reader's own `studio.handoff.*` refusal, anything
/// else as `studio.handoff.historyFailed` (Node handoff/route.ts, b6ae50316).
pub fn route_code(error: &Error) -> &str {
    if error.message.starts_with("studio.handoff.") {
        &error.message
    } else {
        "studio.handoff.historyFailed"
    }
}
fn failure() -> Error {
    Error::new(409, "", "studio.handoff.historyFailed")
}
fn normalize_context(v: Value) -> Result<Value> {
    if !v.is_object()
        || v.as_object()
            .unwrap()
            .keys()
            .any(|k| k != "additionalFolderPaths" && k != "environment")
    {
        return Err(failure());
    }
    if v["additionalFolderPaths"].as_array().is_none_or(|a| {
        a.len() > 32
            || a.iter().any(|p| {
                p.as_str()
                    .is_none_or(|s| s.is_empty() || s.encode_utf16().count() > 4096)
            })
    }) {
        return Err(failure());
    }
    if !v["environment"].is_null() {
        let env = &v["environment"];
        match text(env, "kind") {
            "existing-worktree"
                if env.as_object().is_some_and(|m| m.len() == 2)
                    && text(env, "path").encode_utf16().count() <= 4096
                    && !text(env, "path").is_empty() =>
            {
                ()
            }
            "new-worktree"
                if env.as_object().is_some_and(|m| m.len() == 3)
                    && ["branch", "startPoint"].iter().all(|k| {
                        !text(env, k).is_empty() && text(env, k).encode_utf16().count() <= 256
                    }) =>
            {
                ()
            }
            _ => return Err(failure()),
        }
    }
    Ok(v)
}
pub fn handoff(
    ctx: &Context,
    wid: &str,
    cid: &str,
    owner: &dyn ProjectionOwner,
) -> Result<HandoffSource> {
    let manifest = ctx.workspace(wid, "workspace.read")?;
    let cid = messages::normalize_id(cid);
    if conversations::get_import(ctx, wid, &cid)?.is_none() {
        return Err(failure());
    }
    let full = report(
        ctx,
        wid,
        &cid,
        &ReportOptions {
            include_readiness: false,
            entry_limit: None,
            page: None,
        },
        owner,
    )
    .map_err(|_| failure())?;
    let rows = messages::list(ctx, wid, &cid).map_err(|_| failure())?;
    let latest = rows
        .iter()
        .rev()
        .find(|m| m.run_id.is_some() && messages::canonical(m));
    let mut context = None;
    if let Some(latest) = latest {
        let root = ctx.projects.root(&manifest)?;
        let state = owner
            .handoff_run(&HandoffScope {
                tenant_id: &ctx.projects.tenant_id,
                workspace_id: wid,
                conversation_id: &cid,
                workspace_root: &root,
                run_id: latest.run_id.as_deref().unwrap(),
            })
            // An absent owner keeps its code, so the host can relay this read.
            .map_err(|error| {
                if error.status == 503 {
                    error
                } else {
                    failure()
                }
            })?;
        // Node b6ae50316: the history above is the conversation's own; only
        // this run's worktree needs the journal, so an unverified or unclean
        // journal leaves the execution context null instead of failing.
        if state.verified && state.clean {
            if state.tenant_id != ctx.projects.tenant_id
                || state.workspace_id != wid
                || state.conversation_id != cid
                || state.root_ref != format!("local:{}", text(&manifest, "rootDir"))
            {
                return Err(Error::new(409, "", "studio.handoff.changed"));
            }
            if !["finished", "cancelled", "failed"].contains(&state.status.as_str()) {
                return Err(Error::new(409, "", "studio.handoff.stopUnconfirmed"));
            }
            context = state.execution_context.map(normalize_context).transpose()?;
            if let Some(c) = context.as_mut() {
                if c["environment"]["kind"] == "new-worktree" {
                    let creator = ctx.creator_root(wid, "workspace.read")?;
                    if cid.contains(['/', '\\']) {
                        return Err(Error::new(409, "", "studio.handoff.changed"));
                    }
                    let binding =
                        disk::read_json(&creator, &format!("conversation-execution/{cid}.json"))
                            .map_err(|_| failure())?
                            .ok_or_else(failure)?;
                    if binding["workspaceId"] != wid
                        || binding["conversationId"] != cid
                        || binding["path"].as_str().is_none()
                        || binding["requested"] != serde_json::to_string(&c["environment"])?
                    {
                        return Err(Error::new(409, "", "studio.handoff.changed"));
                    }
                    c["environment"] = json!({"kind":"existing-worktree","path":binding["path"]});
                }
            }
        }
    }
    Ok(HandoffSource {
        entries: full
            .entries
            .into_iter()
            .map(|e| HandoffEntry {
                kind: e.kind,
                body: e.body,
                changed_paths: e.changed_paths,
                status: e.status,
            })
            .collect(),
        execution_context: context,
    })
}
