//! 26 Dec 2026: with the clock set back three hours, a new message stood above the old ones, and
//! stayed there after the conversation was opened again.
use super::*;
use crate::{messages, ProjectsContext};
use serde_json::{json, Value};

struct Chat { folder: tempfile::TempDir, workspace: String, conversation: String }
impl Chat {
    fn new() -> Self {
        let folder = tempfile::tempdir().unwrap();
        let mut chat = Self { folder, workspace: String::new(), conversation: String::new() };
        let ctx = chat.at("13:00:00.000");
        let made = codevalanche_projects::registry::handle(&ctx.projects, "POST", None, &Default::default(), &json!({"name":"Clock"})).unwrap();
        chat.workspace = made["workspace"]["id"].as_str().unwrap().into();
        chat.conversation = crate::conversations::create(&ctx, &chat.workspace, &json!({"title":"Clock"})).unwrap()["id"].as_str().unwrap().into();
        chat
    }
    fn at(&self, now: &str) -> Context {
        Context::new(ProjectsContext {
            storage_root: self.folder.path().join("storage"), profile_dir: self.folder.path().join("profile"),
            home_dir: self.folder.path().join("home"), tenant_id: "tenant".into(), owner_id: "owner".into(),
            now: day(now), authorization: None,
        })
    }
    /// One saved message, told in short: `u1` is the prompt of run 1, `a1` its answer, `s1` a message sent into it.
    fn save(&self, now: &str, what: &str, created: &str, authority: AppendAuthority) -> Vec<Message> {
        let (kind, run) = what.split_at(1);
        let (id, role, run) = match kind {
            "u" => (format!("desktop-run-user:run_{run}"), "user", json!(format!("run_{run}"))),
            "a" => (format!("desktop-run-assistant:run_{run}"), "assistant", json!(format!("run_{run}"))),
            _ => (format!("desktop-run-steer:run_{run}:m"), "user", Value::Null),
        };
        let row = serde_json::from_value(json!({"id":id,"conversationId":self.conversation,"role":role,"title":"T","body":what,
            "runId":run,"createdAt":day(created)})).unwrap();
        messages::append(&self.at(now), &self.workspace, &self.conversation, &[row], authority).unwrap()
    }
    fn shown(&self) -> String {
        messages::list(&self.at("09:00:00.000"), &self.workspace, &self.conversation).unwrap()
            .iter().map(|row| row.body.to_utf8_lossy()).collect::<Vec<_>>().join(" ")
    }
    fn time(&self, what: &str) -> String {
        messages::list(&self.at("09:00:00.000"), &self.workspace, &self.conversation).unwrap()
            .into_iter().find(|row| row.body.to_utf8_lossy() == what).unwrap().created_at
    }
}
fn day(time: &str) -> String { format!("2026-12-26T{time}Z") }
use AppendAuthority::{Fork, Import, Runtime, RuntimeRecovery};

#[test]
fn messages_sent_after_the_clock_went_back_stay_under_the_old_ones() {
    let chat = Chat::new();
    chat.save("13:00:00.000", "u1", "13:00:00.000", Runtime);
    chat.save("13:00:05.000", "a1", "13:00:05.000", Runtime);
    assert_eq!(chat.save("10:00:00.000", "u2", "10:00:00.000", Runtime).len(), 1, "the saved message is reported");
    chat.save("10:00:04.000", "s2", "10:00:04.000", Runtime);
    chat.save("10:00:09.000", "a2", "10:00:09.000", Runtime);
    chat.save("10:01:00.000", "u3", "10:01:00.000", Runtime);
    chat.save("10:01:09.000", "a3", "10:01:09.000", Runtime);
    assert_eq!(chat.shown(), "u1 a1 u2 s2 a2 u3 a3");
    // Written once more, a message stays where it is.
    chat.save("10:02:00.000", "u2", "10:00:00.000", Runtime);
    chat.save("10:02:00.000", "a2", "10:00:09.000", Runtime);
    assert_eq!(chat.shown(), "u1 a1 u2 s2 a2 u3 a3");
    // The clock has passed the last message: times are the clock's again.
    chat.save("13:30:00.000", "u4", "13:30:00.000", Runtime);
    assert_eq!(chat.time("u4"), day("13:30:00.000"));
}

/// P14: a stopped answer is dated at the Stop, above the message that replaced it.
#[test]
fn an_answer_stopped_after_the_clock_went_back_stays_above_the_next_message() {
    let chat = Chat::new();
    chat.save("13:00:00.000", "u1", "13:00:00.000", Runtime);
    chat.save("10:00:00.000", "u2", "10:00:00.000", Runtime);
    chat.save("10:00:03.000", "u3", "10:00:03.000", Runtime);
    chat.save("10:00:04.000", "a2", "10:00:02.000", RuntimeRecovery);
    assert_eq!(chat.shown(), "u1 u2 a2 u3");
}

#[test]
fn an_older_message_is_not_moved_while_the_clock_is_right() {
    let chat = Chat::new();
    chat.save("13:00:00.000", "u1", "13:00:00.000", Runtime);
    chat.save("13:05:00.000", "u3", "13:05:00.000", Runtime);
    // A turn recovered later, and copies from elsewhere, keep their own times.
    chat.save("13:06:00.000", "u2", "13:01:00.000", Runtime);
    chat.save("13:06:00.000", "a2", "13:02:00.000", RuntimeRecovery);
    chat.save("10:00:00.000", "u0", "09:00:00.000", Import);
    chat.save("10:00:00.000", "a0", "09:01:00.000", Fork);
    assert_eq!(chat.shown(), "u0 a0 u1 u2 a2 u3");
    assert_eq!([chat.time("u2"), chat.time("a2")], [day("13:01:00.000"), day("13:02:00.000")]);
}

/// The prompt is written again when its run starts, and that can be after the clock passed the last message.
#[test]
fn a_message_written_again_once_the_clock_is_past_the_last_one_keeps_its_place() {
    let chat = Chat::new();
    chat.save("13:00:00.000", "u1", "13:00:00.000", Runtime);
    chat.save("13:00:05.000", "a1", "13:00:05.000", Runtime);
    chat.save("12:59:58.000", "u2", "12:59:58.000", Runtime);
    chat.save("13:00:06.000", "u2", "12:59:58.000", Runtime);
    assert_eq!(chat.shown(), "u1 a1 u2");
    chat.save("13:00:20.000", "a2", "13:00:04.000", RuntimeRecovery);
    assert_eq!(chat.shown(), "u1 a1 u2 a2");
}
