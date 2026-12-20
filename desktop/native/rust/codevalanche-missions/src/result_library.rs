//! Durable Coordinator results in the local document store.

use codevalanche_store::{Expect, StoreError};
use rusqlite::params;
use serde_json::{json, Value};

use crate::{resources, Missions, MissionsError, MissionsResult, Project};

const RESULT_KIND: &str = "missions.result.v1";
const TITLE_MAX: usize = 120;
const CONTENT_MAX: usize = 16_000;
const PAGE_SIZE: usize = 20;

fn domain(project: &Project) -> String {
    // Different project identities can use the same physical folder.
    let scope = resources::hash(&json!([
        project.tenant_id,
        project.owner_id,
        project.workspace_id
    ]));
    format!("{RESULT_KIND}:{scope}")
}

fn valid_result_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn invalid(message: impl Into<String>) -> MissionsError {
    MissionsError::invalid("missions_result_invalid", message)
}

impl Missions {
    pub(crate) fn save_result(
        &self,
        workspace_id: &str,
        run_id: Option<&str>,
        call_id: &str,
        title: &str,
        content: &str,
    ) -> MissionsResult<Value> {
        let title = title.trim();
        if title.is_empty() || title.chars().count() > TITLE_MAX {
            return Err(invalid(format!(
                "Give a title of 1 to {TITLE_MAX} characters."
            )));
        }
        if content.trim().is_empty() || content.chars().count() > CONTENT_MAX {
            return Err(invalid(format!(
                "Give nonempty result text of at most {CONTENT_MAX} characters."
            )));
        }
        let Some(run_id) = run_id.filter(|run| !run.is_empty()) else {
            return Err(invalid("Save the result from a Coordinator turn."));
        };
        let project = self.project_of(workspace_id)?;
        let domain = domain(&project);
        let id = resources::hash(&json!([domain, run_id, call_id]));
        let source = json!({
            "conversationId": project.coordinator_conversation_id,
            "runId": run_id,
            "callId": call_id,
        });
        let title = title.to_owned();
        let content = content.to_owned();
        let saved = self.store.database().write(move |writer| {
            if let Some(document) = writer.get_document(&domain, &id)? {
                let Value::Object(mut result) = document.body else {
                    return Err(StoreError::InvalidInput("Invalid saved result.".into()));
                };
                if result.get("title").and_then(Value::as_str) != Some(title.as_str())
                    || result.remove("content").as_ref().and_then(Value::as_str)
                        != Some(content.as_str())
                {
                    return Ok(None);
                }
                return Ok(Some(Value::Object(result)));
            }

            let receipt = json!({
                "id": id,
                "title": title,
                "source": source,
                "savedAtMs": writer.now_ms(),
            });
            let mut body = receipt.clone();
            body["content"] = json!(content);
            writer.put_document(&domain, &id, RESULT_KIND, &body, Expect::Absent)?;
            Ok(Some(receipt))
        })?;
        let result = saved.ok_or_else(|| {
            MissionsError::conflict(
                "missions_result_call_conflict",
                "This call already saved a different result.",
            )
        })?;
        Ok(json!({"ok": true, "result": result}))
    }

    pub(crate) fn list_results(
        &self,
        workspace_id: &str,
        after: Option<&str>,
    ) -> MissionsResult<Value> {
        if after.is_some_and(|id| !valid_result_id(id)) {
            return Err(invalid("Use the nextCursor from the previous result list."));
        }
        let domain = domain(&self.project_of(workspace_id)?);
        let summaries = self.store.read(|db| {
            let mut stmt = db.prepare(
                "SELECT json_remove(body, '$.content') FROM documents
                 WHERE domain = ?1 AND key > ?2 ORDER BY key LIMIT ?3",
            )?;
            let rows = stmt.query_map(
                params![domain, after.unwrap_or(""), (PAGE_SIZE + 1) as i64],
                |row| row.get::<_, String>(0),
            )?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })?;
        let results = summaries
            .iter()
            .take(PAGE_SIZE)
            .map(|row| serde_json::from_str::<Value>(row))
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)?;
        let next_cursor = if summaries.len() > PAGE_SIZE {
            results.last().and_then(|last| last["id"].as_str())
        } else {
            None
        };
        Ok(json!({"ok": true, "results": results, "nextCursor": next_cursor}))
    }

    pub(crate) fn read_result(&self, workspace_id: &str, id: &str) -> MissionsResult<Value> {
        if !valid_result_id(id) {
            return Err(invalid("Give a result ID from the library list."));
        }
        let domain = domain(&self.project_of(workspace_id)?);
        let saved = self
            .store
            .database()
            .get_document(&domain, id)?
            .ok_or_else(|| {
                MissionsError::not_found(
                    "missions_result_not_found",
                    "This result was not found in this project's library.",
                )
            })?;
        Ok(json!({"ok": true, "result": saved.body}))
    }
}
