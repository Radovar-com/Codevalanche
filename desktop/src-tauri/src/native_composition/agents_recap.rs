//! Give a finished reply a task-list recap after the transcript is saved.
use codevalanche_agent_runtime::{runtime::TranscriptWrite, AgentContext};

/// What one recap needs from the saved reply.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Job {
    pub workspace_id: String,
    pub conversation_id: String,
    pub run_id: String,
    pub reply: String,
}

/// Only a live finished reply can start a recap. Recovery already has the answer.
pub(crate) fn job(write: &TranscriptWrite) -> Option<Job> {
    let reply = write.role == "assistant"
        && write.message_id == format!("desktop-run-assistant:{}", write.run_id)
        && write.metadata["status"] == "finished"
        && write.metadata["recoveredReplyOnlyIfMissing"] != true
        && !write.text.trim().is_empty();
    reply.then(|| Job {
        workspace_id: write.scope.workspace_id.clone(),
        conversation_id: write.scope.conversation_id.clone(),
        run_id: write.run_id.clone(),
        reply: write.text.clone(),
    })
}

/// Starts the recap of a just-saved reply on its own thread; returns at once.
pub(crate) fn schedule(ctx: &AgentContext, write: &TranscriptWrite) {
    let Some(job) = job(write) else { return };
    let mut projects = ctx.projects.clone();
    if projects.now.is_empty() {
        projects.now = ctx.now.clone();
    }
    let _ = std::thread::Builder::new().name("codevalanche-reply-recap".into()).spawn(move || {
        let _ = codevalanche_conversations::conversations::apply_reply_recap(
            &codevalanche_conversations::Context::new(projects),
            &job.workspace_id,
            &job.conversation_id,
            &job.run_id,
            &job.reply,
        );
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use codevalanche_agent_runtime::runtime::RunScope;
    use serde_json::json;

    fn write(role: &str, message_id: &str, status: &str, text: &str) -> TranscriptWrite {
        TranscriptWrite {
            scope: RunScope { tenant_id: "t".into(), actor_id: "a".into(), workspace_id: "w".into(), workspace_root: Default::default(), conversation_id: "c".into() },
            run_id: "r1".into(),
            message_id: message_id.into(),
            role: role.into(),
            text: text.into(),
            created_at: "2026-11-08T00:00:00.000Z".into(),
            metadata: json!({"modelId": "claude:claude-opus-5-5", "status": status}),
        }
    }

    #[test]
    fn only_a_finished_agent_reply_starts_a_recap() {
        let reply = write("assistant", "desktop-run-assistant:r1", "finished", "Export fixed; 42 tests pass.");
        assert_eq!(job(&reply).map(|job| job.run_id), Some("r1".into()));
        // A person's message, the app's own notice for a stopped or failed run, an empty reply: none.
        assert_eq!(job(&write("user", "desktop-run-user:r1", "finished", "Fix the export please")), None);
        assert_eq!(job(&write("assistant", "desktop-run-assistant:r1", "cancelled", "The run was stopped before it produced an answer.")), None);
        assert_eq!(job(&write("assistant", "desktop-run-assistant:r1", "failed", "The run ended without producing an answer. Try again.")), None);
        assert_eq!(job(&write("assistant", "desktop-run-assistant:r1", "finished", "  ")), None);
        assert_eq!(job(&write("assistant", "status-line:r1", "finished", "Agent restarted")), None);
    }

    #[cfg(windows)]
    #[test]
    fn windows_recap_persists_long_markdown_and_pure_code() {
        use codevalanche_conversations::{conversations, messages, Context};
        use std::time::{Duration, Instant};

        let fixture = crate::native_composition::agents::tests::Fixture::new();
        let mut projects = fixture.base();
        projects.tenant_id = "local-dev".into();
        projects.owner_id = "local-user".into();
        projects.now = "2026-11-08T00:00:00.000Z".into();
        let ctx = AgentContext { now: projects.now.clone(), projects: projects.clone(), request_id: "recap-proof".into() };
        let view = Context::new(projects);
        let text = format!("# Build is ready\n\n{}", "The build is ready for review.\n".repeat(150));
        let code = format!("\x60\x60\x60rust\nfn write_build_log() {{\n{}}}\n\x60\x60\x60", "    write_line();\n".repeat(150));
        for (case, reply, expected) in [("markdown", text, "Build is ready"), ("code_only", code, "fn write_build_log()")] {
            assert!(reply.len() > 2_000);
            let cid = conversations::create(&view, &fixture.workspace, &json!({})).unwrap()["id"].as_str().unwrap().to_owned();
            let mut row = write("assistant", "desktop-run-assistant:r1", "finished", &reply);
            row.scope.workspace_id = fixture.workspace.clone();
            row.scope.conversation_id = cid.clone();
            let message: messages::Message = serde_json::from_value(json!({
                "id":row.message_id,"conversationId":cid,"role":"assistant","title":"Fixture",
                "body":row.text,"createdAt":row.created_at,"runId":"r1"
            })).unwrap();
            conversations::touch(&view, &fixture.workspace, &cid, &message).unwrap();
            schedule(&ctx, &row);
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                let conversation = conversations::get(&view, &fixture.workspace, &cid).unwrap().unwrap();
                if conversation["lastReplyRecap"] == expected { break; }
                assert!(Instant::now() < deadline, "recap not persisted for {case}: {}", conversation["lastReplyRecap"]);
                std::thread::sleep(Duration::from_millis(5));
            }
            println!("case={case} bytes={} recap={expected}", reply.len());
        }
    }

    #[test]
    fn restoring_a_missing_finished_reply_does_not_schedule_a_recap() {
        let mut reply = write("assistant", "desktop-run-assistant:r1", "finished", "Export fixed; 42 tests pass.");
        assert!(job(&reply).is_some(), "live finalization still schedules a recap");

        reply.metadata["recoveredReplyOnlyIfMissing"] = json!(true);
        assert!(job(&reply).is_none(), "recovering a previous reply must not overwrite the recap");
    }
}
