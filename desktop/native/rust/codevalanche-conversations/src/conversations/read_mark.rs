//! Born read: a copy's messages are what the person already has on screen.
use super::{metadata_string, mutate};
use crate::{Context, Result};
use serde_json::{json, Value};

/// Marks an unread conversation read up to its last activity, as Node's
/// `forkWorkspaceConversation` does for a copy (its messages are what the
/// person already has on screen). It works on the stored row, so a title that
/// is not valid UTF-16 never blocks it; like a plain mark-read it leaves
/// `updatedAt` alone.
pub fn mark_read_through_last_activity(ctx: &Context, wid: &str, cid: &str) -> Result<()> {
    let now = ctx.now()?;
    mutate(ctx, wid, |rows, _| {
        let Some(r) = rows.iter_mut().find(|r| r.id == cid) else {
            return Ok(());
        };
        let has_activity = metadata_string(r, "lastActivityId").is_some_and(|s| !s.is_empty());
        let unread = !r.raw_metadata.contains_key("readAt")
            && r.rest.get("readAt").is_none_or(Value::is_null);
        if has_activity && unread {
            r.rest.insert("readAt".into(), json!(now));
        }
        Ok(())
    })
}
