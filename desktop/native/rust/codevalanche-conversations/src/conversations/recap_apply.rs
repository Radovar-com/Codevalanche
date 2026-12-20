//! Commit a local reply recap once the corresponding turn is saved.
use super::{messages, metadata_string, mutate, reply_recap};
use crate::{Context, Result};
use serde_json::json;

/// Write a run's reply recap to `lastReplyRecap` only while that run is still the
/// conversation's latest activity (a newer turn, or a person's message, keeps
/// its own line). Ok(false): nothing written, the line there was stays.
pub fn apply_reply_recap(ctx: &Context, wid: &str, cid: &str, run_id: &str, recap: &str) -> Result<bool> {
    let Some(text) = reply_recap(recap) else { return Ok(false) };
    let hash = messages::journal::hash(serde_json::to_string(
        &json!({"version":1,"conversationId":cid,"kind":"run","logicalId":run_id.trim()}),
    )?);
    let id = format!("cwa_{hash}");
    mutate(ctx, wid, |rows, workspace| {
        // A restored summary can still carry the run id of a deleted chat.
        messages::assert_visible(&ctx.projects.metadata_root(workspace)?, cid)?;
        let Some(r) = rows.iter_mut().find(|r| r.id == cid) else { return Ok(false) };
        if !metadata_string(r, "lastActivityId").as_ref().is_some_and(|s| s == id.as_str()) {
            return Ok(false);
        }
        r.rest.insert("lastReplyRecap".into(), json!(text));
        Ok(true)
    }).or_else(|e| if e.status == 410 { Ok(false) } else { Err(e) })
}
