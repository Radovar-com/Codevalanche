//! The ledger keeps the newest goals. One still being worked on is never the one to go.
use super::{text, Value};

const KEPT: usize = 500;

fn live(goal: &Value) -> bool {
    text(goal, "status") != "complete" && text(goal, "controlState") != "stopped"
}

pub(super) fn has_room(goals: &[Value]) -> bool {
    goals.len() < KEPT || goals.iter().filter(|goal| live(goal)).count() < KEPT
}

/// Trim history only. Even an oversized legacy ledger must expose every
/// unfinished goal so the owner can still stop or complete it.
pub(super) fn newest(goals: &mut Vec<Value>) {
    goals.sort_by(|a, b| text(b, "updatedAt").cmp(text(a, "updatedAt")));
    let mut excess = goals.len().saturating_sub(KEPT);
    let mut at = goals.len();
    while excess > 0 && at > 0 {
        at -= 1;
        if !live(&goals[at]) {
            goals.remove(at);
            excess -= 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::{attachments::disk, goals};
    use serde_json::json;

    fn after(finished: usize) -> (serde_json::Value, usize) {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let goal = |cid: &str| goals::action(&ctx, &wid, cid, &json!({"action":"set_goal","objective":"Ship it"}), None).unwrap();
        goal("long-running");
        let root = ctx.creator_root(&wid, "workspace.read").unwrap();
        let mut doc = disk::read_json(&root, goals::FILE).unwrap().unwrap();
        for n in 0..finished {
            let mut done = doc["goals"][0].clone();
            done["id"] = json!(format!("goal_done_{n}"));
            done["conversationId"] = json!(format!("chat-{n}"));
            done["status"] = json!("complete");
            done["updatedAt"] = json!("2099-01-01T00:00:00.000Z");
            doc["goals"].as_array_mut().unwrap().push(done);
        }
        disk::write_json(&root, goals::FILE, &doc).unwrap();
        goal("another");
        let kept = disk::read_json(&root, goals::FILE).unwrap().unwrap()["goals"].as_array().unwrap().len();
        (goals::list(&ctx, &wid, "long-running", true).unwrap()["activeGoal"].clone(), kept)
    }

    #[test]
    fn a_goal_still_worked_on_outlives_five_hundred_finished_ones() {
        let (goal, kept) = after(500);
        assert_eq!(goal["objective"], "Ship it");
        assert_eq!(kept, 500);
    }
    #[test]
    fn retained_bytes_41_live_paused_and_blocked_survive_newer_history() {
        let mut rows = vec![
            json!({"status":"active","controlState":"paused","updatedAt":"01"}),
            json!({"status":"active","controlState":"running","updatedAt":"02"}),
            json!({"status":"blocked","updatedAt":"03"}),
        ];
        for i in 0..super::KEPT {
            rows.push(json!({"status":"complete","updatedAt":format!("10-{i:03}")}));
        }
        rows.push(json!({"status":"active","controlState":"stopped","updatedAt":"00"}));
        super::newest(&mut rows);
        assert_eq!(rows.len(), super::KEPT);
        assert!(super::has_room(&rows));
        let tail = &rows[super::KEPT - 3..];
        assert_eq!(tail[0]["status"], "blocked");
        assert_eq!(tail[1]["controlState"], "running");
        assert_eq!(tail[2]["controlState"], "paused");
    }

    #[test]
    fn a_short_ledger_loses_nothing() {
        let (goal, kept) = after(3);
        assert_eq!(goal["objective"], "Ship it");
        assert_eq!(kept, 5);
    }
}
