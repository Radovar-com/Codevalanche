//! "Archive project" says so on the chat itself, in the write that archives it:
//! "Bring back" returns the chats with this mark and no others.
use super::Summary;
use serde_json::Value;

const MARK: &str = "archivedWithProject";

/// Marks the chat, or clears the mark of one archived on its own. Answers the moment, for its archive record.
pub(super) fn mark(row: &mut Summary, input: &Value, at: Value) -> Value {
    if input[MARK] == true {
        row.rest.insert(MARK.into(), at.clone());
        if !row.rest_order.iter().any(|key| key == MARK) {
            row.rest_order.push(MARK.into());
        }
    } else {
        row.rest.shift_remove(MARK);
    }
    at
}

/// A chat is brought back into its project: one off the list, with its data kept, has nowhere to show it.
pub(super) fn refuse_without_project(ctx: &crate::Context, wid: &str, input: &Value) -> crate::Result<()> {
    if input["archived"] == false && codevalanche_projects::registry::removed(&ctx.projects, wid)? {
        return Err(crate::Error::new(409, "archive_project_removed", "archive_project_removed"));
    }
    Ok(())
}

pub(super) fn brought_back(row: &mut Summary) {
    row.rest.insert("archiveRecord".into(), Value::Null);
    row.rest.shift_remove(MARK);
}

#[cfg(test)]
#[path = "archived_with_project_tests.rs"]
mod tests;
