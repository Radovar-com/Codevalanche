//! What a paired phone hears about: a run that waits for the person, ended or
//! failed. Told once per durable commit, with no store lock held.
use super::RuntimeStore;
use serde_json::Value;
use std::sync::{Arc, OnceLock};

pub type RunAlertObserver = Arc<dyn Fn(&Value) + Send + Sync>;

#[derive(Default)]
pub(super) struct RunAlerts(OnceLock<RunAlertObserver>);

impl RunAlerts {
    pub(super) fn committed(&self, kind: &str, event: &Value) {
        if matches!(kind, "approval.requested" | "user_question.requested" | "run.finished" | "run.failed") {
            if let Some(observer) = self.0.get() {
                observer(event);
            }
        }
    }
}

/// One such event, with the conversation it happened in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunAlert {
    /// `approval`, `question`, `finished` or `failure`.
    pub event: &'static str,
    /// The approval's or the question's id; the run's when it ended.
    pub id: String,
    pub run_id: String,
    pub workspace_id: String,
    pub conversation_id: String,
}

impl RuntimeStore {
    /// `observer` runs on the thread that committed: it only hands the event on.
    /// One observer per store; `false` when there is one already.
    pub fn observe_run_alerts(&self, observer: RunAlertObserver) -> bool {
        self.alerts.0.set(observer).is_ok()
    }

    /// What `event` says now: `None` for a request that no longer waits (answered
    /// at once by a rule) or that no list shows, and for a run of no conversation.
    pub fn run_alert(&self, event: &Value) -> Option<RunAlert> {
        let run_id = event["runId"].as_str()?;
        let (workspace_id, conversation_id) = self.indexed_transition_scope(run_id).ok().flatten()?;
        if workspace_id.is_empty() || conversation_id.is_empty() {
            return None;
        }
        let (event, id) = match event["kind"].as_str()? {
            "run.finished" => ("finished", run_id.to_owned()),
            "run.failed" => ("failure", run_id.to_owned()),
            _ => {
                let state = self.read_run_projection(run_id).ok().flatten()?.0;
                let (kind, id, _) = crate::http::runs::waiting_request(state.logic_view(), &self.read_run(run_id).ok()?)?;
                (kind, id?)
            }
        };
        Some(RunAlert { event, id, run_id: run_id.to_owned(), workspace_id, conversation_id })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;

    #[test]
    fn a_run_is_told_when_it_waits_ends_or_fails_and_never_for_an_answered_request() {
        let dir = tempfile::tempdir().unwrap();
        let store = RuntimeStore::open(crate::JournalConfig {
            root_dir: dir.path().canonicalize().unwrap().join("journal"),
            owner_id: "notices".into(),
            external_key: None,
            created_at: "2026-12-23T12:00:00.000Z".into(),
        })
        .unwrap();
        let told = Arc::new(Mutex::new(vec![]));
        let sink = told.clone();
        assert!(store.observe_run_alerts(Arc::new(move |event| sink.lock().unwrap().push(event.clone()))));
        assert!(!store.observe_run_alerts(Arc::new(|_| {})));
        let append = |run: &str, kind: &str, payload: Value| {
            store.append(run, kind, &payload, "2026-12-23T12:00:00.000Z").unwrap();
        };
        let start = |run: &str, workspace: Value| {
            append(run, "run.started", json!({"actor":{"id":"local-user","kind":"local_user"},"workspace":workspace,"permissionSnapshot":[]}));
        };
        let tool = json!({"capabilityId":"external_agent.run","providerId":"codex-cli","toolCallId":"build"});
        start("run_one", json!({"id":"ws_1","rootRef":"local:C:/repo","conversationId":"c1"}));
        let mut request = tool.clone();
        request["input"] = json!({"prompt":"Build"});
        request["cancelPolicy"] = json!("reversible");
        append("run_one", "tool.requested", request);
        append("run_one", "tool.started", tool.clone());
        let mut approval = tool.clone();
        approval["approvalId"] = json!("native_codex_1");
        approval["scope"] = json!("terminal.exec");
        approval["boundary"] = json!("run");
        append("run_one", "approval.requested", approval.clone());
        let asked = told.lock().unwrap().pop().expect("told of the request");
        let notice = |event: &'static str, id: &str| RunAlert {
            event, id: id.into(), run_id: "run_one".into(), workspace_id: "ws_1".into(), conversation_id: "c1".into(),
        };
        assert_eq!(store.run_alert(&asked), Some(notice("approval", "native_codex_1")));
        append("run_one", "approval.granted", approval);
        assert_eq!(store.run_alert(&asked), None, "answered at once: nobody waits");
        assert!(told.lock().unwrap().is_empty(), "an answer is not told");
        let mut failure = tool.clone();
        failure["error"] = json!({"code":"provider_failed","message":"provider_failed"});
        append("run_one", "tool.failed", failure);
        append("run_one", "run.failed", json!({"reason":"provider_failed"}));
        let failed = told.lock().unwrap().pop().expect("told of the end");
        assert_eq!(store.run_alert(&failed), Some(notice("failure", "run_one")));
        start("run_private", json!({"id":"ws_1","rootRef":"local:C:/repo"}));
        append("run_private", "run.failed", json!({"reason":"provider_failed"}));
        let private = told.lock().unwrap().pop().unwrap();
        assert_eq!(store.run_alert(&private), None, "a run of no conversation has nowhere to open");
    }
}
