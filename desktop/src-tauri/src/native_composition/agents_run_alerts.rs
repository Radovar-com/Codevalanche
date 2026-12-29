//! Run alerts for paired phones and the hidden Studio share a journal observer.
//! Each channel stays independent. The app shell applies settings and deduplication.
use codevalanche_agent_runtime::{RunAlert, RuntimeStore};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{atomic::{AtomicBool, Ordering}, mpsc, Arc};

/// `publishRunNotification`'s fields for `notice`, in the app's words.
/// No `projectsRun`: the Studio alerts on this computer by itself.
fn notification(notice: &RunAlert, (title, body): (String, String)) -> Value {
    let RunAlert { event, id, run_id, workspace_id, conversation_id } = notice;
    let key = match *event {
        "finished" => "run-completed",
        "failure" => "run-failed",
        request => request,
    };
    let mut fields = json!({"event": event, "eventId": format!("codevalanche-{key}:{id}"), "runId": run_id,
        "workspaceId": workspace_id, "conversationId": conversation_id, "title": title, "body": body});
    if *event == "approval" {
        fields["approvalId"] = json!(id);
    }
    fields
}

/// Sends what `store` commits to `publish`, on a thread of its own: a commit
/// never waits for it. `false` when the store has its observer already.
fn observe(
    store: &Arc<RuntimeStore>,
    phone_enabled: impl Fn() -> bool + Send + 'static,
    hidden: Arc<AtomicBool>,
    words: impl Fn(&str) -> Option<(String, String)> + Send + 'static,
    publish: impl Fn(&Value, bool, bool) + Send + 'static,
) -> bool {
    let (send, committed) = mpsc::channel::<(Value, bool)>();
    // Weak: the store holds the sender, so the thread ends with the store.
    let source = Arc::downgrade(store);
    let sending = std::thread::Builder::new().name("codevalanche-run-alerts".into()).spawn(move || {
        for (event, background) in committed {
            let phone = phone_enabled();
            if !(phone || background) {
                continue;
            }
            let Some(notice) = source.upgrade().and_then(|store| store.run_alert(&event)) else { continue };
            if let Some(words) = words(notice.event) {
                publish(&notification(&notice, words), background, phone);
            }
        }
    });
    sending.is_ok() && store.observe_run_alerts(Arc::new(move |event| {
        let _ = send.send((json!({"runId": event["runId"], "kind": event["kind"]}), hidden.load(Ordering::Acquire)));
    }))
}

/// Startup's call, once the app shell exists; nothing when no run runtime composed.
pub fn start(
    user_data_path: PathBuf,
    hidden: Arc<AtomicBool>,
    words: impl Fn(&str) -> Option<(String, String)> + Send + 'static,
    publish: impl Fn(&Value, bool, bool) + Send + 'static,
) {
    if let Some(store) = super::agents::composed_journal() {
        observe(&store, move || crate::feature_flags::is_phone_companion_enabled(&user_data_path), hidden, words, publish);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    #[test]
    fn background_run_alerts_keep_the_phone_channel_independent() {
        let dir = tempfile::tempdir().unwrap();
        let store = RuntimeStore::open(codevalanche_agent_runtime::JournalConfig {
            root_dir: dir.path().canonicalize().unwrap().join("journal"),
            owner_id: "run-alerts".into(),
            external_key: None,
            created_at: "2026-12-23T12:00:00.000Z".into(),
        })
        .unwrap();
        let on = Arc::new(AtomicBool::new(false));
        let (send, published) = mpsc::channel();
        let enabled = on.clone();
        let hidden = Arc::new(AtomicBool::new(false));
        assert!(observe(&store, move || enabled.load(Ordering::SeqCst), hidden.clone(), |event| Some((event.to_owned(), "words".to_owned())), move |value, background, phone| {
            let _ = send.send((value.clone(), background, phone));
        }));
        let fail = |run: &str| {
            for (kind, payload) in [
                ("run.started", json!({"actor":{"id":"local-user","kind":"local_user"},"workspace":{"id":"ws_1","rootRef":"local:C:/repo","conversationId":"c1"},"permissionSnapshot":[]})),
                ("run.failed", json!({"reason":"provider_failed"})),
            ] {
                store.append(run, kind, &payload, "2026-12-23T12:00:00.000Z").unwrap();
            }
        };
        fail("run_off");
        assert!(published.recv_timeout(Duration::from_millis(500)).is_err(), "phone access is off");
        on.store(true, Ordering::SeqCst);
        fail("run_on");
        assert_eq!(published.recv_timeout(Duration::from_secs(5)).unwrap(), (json!({"event": "failure", "eventId": "codevalanche-run-failed:run_on",
            "runId": "run_on", "workspaceId": "ws_1", "conversationId": "c1", "title": "failure", "body": "words"}), false, true));
        on.store(false, Ordering::SeqCst);
        hidden.store(true, Ordering::Release);
        fail("run_hidden");
        hidden.store(false, Ordering::Release);
        let (notice, background, phone) = published.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(notice["runId"], "run_hidden");
        assert!(background && !phone);
        assert!(published.recv_timeout(Duration::from_millis(200)).is_err(), "once");
    }

    #[test]
    fn a_request_names_itself() {
        let notice = |event, id: &str| RunAlert { event, id: id.into(), run_id: "r".into(), workspace_id: "w".into(), conversation_id: "c".into() };
        let words = || ("t".to_owned(), "b".to_owned());
        let approval = notification(&notice("approval", "ap_1"), words());
        assert_eq!((&approval["eventId"], &approval["approvalId"]), (&json!("codevalanche-approval:ap_1"), &json!("ap_1")));
        let question = notification(&notice("question", "q_1"), words());
        assert_eq!((&question["eventId"], question.get("approvalId")), (&json!("codevalanche-question:q_1"), None));
    }
}
