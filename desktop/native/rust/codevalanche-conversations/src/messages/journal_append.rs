use super::super::runtime;
use super::{fail, hash, plan, Context, Head, Message, Operation, Result, Store, TerminalEvidence};
use std::collections::BTreeSet;

impl Store<'_> {
    /// The time of the latest message in the last write. A few small files, never the history.
    pub(in super::super) fn last_written_at(&self) -> Result<Option<String>> {
        let Some(head) = self.head()?.filter(|head| head.revision > 0) else { return Ok(None) };
        let commit = self.commit(head.revision)?;
        let mut last = None;
        for number in 0..commit.page_count {
            for operation in self.page(&commit, number)?.operations {
                if let Operation::Put { message, .. } = operation {
                    last = last.max(Some(message.created_at));
                }
            }
        }
        Ok(last)
    }
    pub(super) fn append_at(
        &self,
        ctx: &Context,
        head: &Head,
        incoming: Vec<Message>,
        owner: Option<&TerminalEvidence>,
        only_missing_role: Option<&str>,
        send_admission_key: Option<&str>,
    ) -> Result<Vec<Message>> {
        if let Some(role) = only_missing_role {
            let [message] = incoming.as_slice() else {
                return Err(fail("conversation_message_recovery_reply_invalid"));
            };
            let run = message.run_id.as_deref().ok_or_else(|| fail("conversation_message_recovery_reply_invalid"))?;
            if message.role != role || message.id != format!("desktop-run-{role}:{run}") {
                return Err(fail("conversation_message_recovery_reply_invalid"));
            }
            // Recheck under the existing write lease, closing the race
            // between the startup lookup and an edit or deletion.
            let already_recorded = match role {
                "assistant" => self.reply_recorded_at(head, run)?,
                "user" => self.send_prompt_recorded_at(head, run)?,
                _ => return Err(fail("conversation_message_recovery_reply_invalid")),
            };
            if already_recorded {
                return Ok(Vec::new());
            }
        }
        let local_message_id = send_admission_key.map(runtime::local_send_message_id);
        let ids = incoming.iter().map(|m| m.id.as_str()).chain(local_message_id.as_deref()).collect::<Vec<_>>();
        let runs = incoming
            .iter()
            .filter_map(|m| m.run_id.as_deref())
            .flat_map(|run| {
                let trimmed = run.trim();
                std::iter::once(run).chain((trimmed != run).then_some(trimmed))
            })
            .collect::<Vec<_>>();
        let bodies = incoming
            .iter()
            .filter(|m| {
                only_missing_role != Some("user") && m.role == "user"
                    && m.run_id
                        .as_ref()
                        .is_some_and(|r| m.id == format!("desktop-run-user:{}", r.trim()))
            })
            .map(|m| hash(m.body.trim().to_utf8_lossy()))
            .collect::<Vec<_>>();
        let selected = self.selected(head, &ids, &runs, &bodies)?;
        let incoming = if let Some(owner) = owner {
            runtime::owner_repeat(
                &selected
                    .iter()
                    .map(|r| r.message.clone())
                    .collect::<Vec<_>>(),
                incoming,
                owner,
            )
        } else {
            incoming
        };
        let rows = selected.clone();
        let mut merged = selected
            .iter()
            .map(|r| r.message.clone())
            .collect::<Vec<_>>();
        let mut added = Vec::new();
        let mut adopted = BTreeSet::new();
        for m in incoming {
            let run = m.run_id.as_deref().map(str::trim).unwrap_or("");
            if m.role == "user"
                && !run.is_empty()
                && m.id == format!("desktop-run-user:{run}")
                && !m.extra.contains_key("promptOrigin")
                // A queued message has no copy here without its run: the same
                // words in a row without one are another message.
                && !m.extra.contains_key("queueRowId")
            {
                if let Some(i) = (0..merged.len()).rev().find(|i| {
                    !adopted.contains(i)
                        && merged[*i].role == "user"
                        && merged[*i]
                            .run_id
                            .as_ref()
                            .is_none_or(|r| r.trim().is_empty())
                        && merged[*i].conversation_id == m.conversation_id
                        && if only_missing_role == Some("user") {
                            local_message_id.as_deref() == Some(merged[*i].id.as_str())
                        } else {
                            merged[*i].body.trim() == m.body.trim()
                        }
                }) {
                    merged[i].run_id = Some(run.into());
                    adopted.insert(i);
                    continue;
                }
            }
            added.push(m)
        }
        merged.extend(added);
        let (ops, result) = plan(&selected, merged);
        self.publish(ctx, head, rows, ops, &selected)?;
        crate::search::record_delta(
            &selected
                .iter()
                .map(|r| r.message.clone())
                .collect::<Vec<_>>(),
            &result,
        );
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{messages::OBSERVED_READS, ProjectsContext};
    use serde_json::json;
    use std::path::{Path, PathBuf};

    const STORE: &str = "0123456789abcdef01234567";

    fn context(root: &Path) -> Context {
        Context::new(ProjectsContext {
            storage_root: root.join("storage"),
            profile_dir: root.join("profile"),
            home_dir: root.join("home"),
            tenant_id: "tenant".into(),
            owner_id: "owner".into(),
            now: "2026-12-06T00:00:00.000Z".into(),
            authorization: None,
        })
    }

    fn message(id: &str, run: Option<&str>) -> Message {
        serde_json::from_value(json!({
            "id": id, "conversationId": "chat", "runId": run, "role": "user",
            "title": "Prompt", "body": "Exercise the native transcript writer.",
            "createdAt": "2026-12-06T00:00:00.000Z"
        })).unwrap()
    }

    fn observed_reads(append: impl FnOnce() -> Result<Vec<Message>>) -> Vec<PathBuf> {
        OBSERVED_READS.with(|reads| reads.replace(Some(Vec::new())));
        let result = append();
        let paths = OBSERVED_READS.with(|reads| reads.take()).unwrap();
        result.unwrap();
        paths
    }

    fn run_index_reads(store: &Store<'_>, paths: &[PathBuf], run: &str, role: &str) -> usize {
        let key = serde_json::to_string(&[run, role]).unwrap();
        let index = store.index_file("run", &key).unwrap();
        paths.iter().filter(|path| **path == index).count()
    }

    #[test]
    fn append_uses_one_selection_per_role_when_run_id_is_already_trimmed() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = context(temp.path());
        let store = Store::new(temp.path(), "workspace", "chat", STORE).unwrap();
        store.append(&ctx, vec![message("existing", None)]).unwrap();
        let prompt = message("desktop-run-user:run_new", Some("run_new"));

        let paths = observed_reads(|| {
            store.append_owned(&ctx, vec![prompt], None, Some("user"), Some("fresh-send"))
        });
        let user = run_index_reads(&store, &paths, "run_new", "user");
        let assistant = run_index_reads(&store, &paths, "run_new", "assistant");
        println!("Index read attempts for run_new: user={user}, assistant={assistant}");
        // The absence check, row selection and publication read the user index.
        // The absence check and row selection read the assistant index.
        assert_eq!((user, assistant), (3, 2));

        let reopened = Store::new(temp.path(), "workspace", "chat", STORE).unwrap();
        let rows = reopened.state(&reopened.head().unwrap().unwrap()).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1].message.id, "desktop-run-user:run_new");
        assert_eq!(rows[1].message.run_id.as_deref(), Some("run_new"));
    }

    #[test]
    fn append_still_looks_up_a_distinct_trimmed_run_alias() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = context(temp.path());
        let store = Store::new(temp.path(), "workspace", "chat", STORE).unwrap();
        let paths = observed_reads(|| {
            store.append(&ctx, vec![message("legacy", Some(" run_old "))])
        });
        // Publication also reads the original user index on this path.
        assert_eq!(run_index_reads(&store, &paths, " run_old ", "user"), 2);
        assert_eq!(run_index_reads(&store, &paths, " run_old ", "assistant"), 1);
        assert_eq!(run_index_reads(&store, &paths, "run_old", "user"), 1);
        assert_eq!(run_index_reads(&store, &paths, "run_old", "assistant"), 1);
    }
}
