//! The restart resume's tests. Moved out of `restart_resume.rs` on 28 Nov 2026 (the file passed
//! its size ceiling); unchanged but for one path that named the module by its place.
use super::*;

#[cfg(test)]
mod listed_turn_tests {
    use super::{has_later_conversation_run, ListedTurn, RunStatus};
    use serde_json::json;

    #[test]
    fn a_listed_turn_answers_what_its_state_answers() {
        let state = json!({"runId": "r1", "status": "failed", "startedAt": "2026-11-28T10:00:00.000Z",
            "workspace": {"id": "w", "conversationId": "c"}});
        let turn = ListedTurn::of(&state);
        assert_eq!(turn.id(), "r1");
        assert_eq!(turn.started_at, "2026-11-28T10:00:00.000Z");
        assert_eq!(turn.status, Some(RunStatus::Failed));
        assert!(turn.ended() && crate::runtime::transitions::ended(&state));
        assert!(turn.of_conversation("w", "c") && !turn.of_conversation("w", "other"));
        // A run with no conversation is of no conversation, not of the one named "".
        let bare = ListedTurn::of(&json!({"runId": "r2", "status": "running", "workspace": {"id": "w"}}));
        assert!(!bare.ended() && !bare.of_conversation("w", ""));
        assert_eq!(bare.started_at, "");
    }

    #[test]
    fn a_later_run_of_the_conversation_is_found_only_after_the_source() {
        let run = |id: &str, conversation: &str| ListedTurn::of(&json!({"runId": id, "workspace": {"id": "w", "conversationId": conversation}}));
        let runs = [run("r1", "a"), run("r2", "b"), run("r3", "a")];
        assert!(has_later_conversation_run(&runs, "r1", "w", "a"));
        assert!(!has_later_conversation_run(&runs, "r3", "w", "a"));
        assert!(!has_later_conversation_run(&runs, "r2", "w", "b"));
        assert!(!has_later_conversation_run(&runs, "missing", "w", "a"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_prompt_names_each_stopped_command_and_asks_to_continue() {
        let prompt = resume_prompt(
            &[StoppedCommand {
                command: Some("for i in $(seq -w 1 30); do touch fise/fisa-$i; sleep 20; done".into()),
                description: Some("Generate fise".into()),
                started_at: Some("2026-11-16T20:00:00.000Z".into()),
            }],
            1,
            Some("2026-11-16T20:05:00.000Z"),
        );
        assert!(prompt.starts_with("[Codevalanche] The app was closed and started again (restarted at 2026-11-16T20:05:00.000Z)."), "{prompt}");
        assert!(prompt.contains("- `for i in $(seq -w 1 30); do touch fise/fisa-$i; sleep 20; done` (Generate fise), running since 2026-11-16T20:00:00.000Z"), "{prompt}");
        assert!(prompt.contains("continue your task"), "{prompt}");
        assert!(prompt.contains("Only say you are done when the whole task is done."), "{prompt}");
    }

    #[test]
    fn the_interrupted_prompt_names_what_was_running_and_asks_to_continue() {
        let prompt = interrupted_prompt(
            Some("`sleep 60` (Wait)"),
            &[StoppedCommand { command: Some("./gen.sh".into()), description: None, started_at: None }],
            Some("2026-11-16T20:05:00.000Z"),
        );
        assert!(prompt.starts_with("[Codevalanche] The app was closed and started again (restarted at 2026-11-16T20:05:00.000Z) while you were in the middle of this turn."), "{prompt}");
        assert!(prompt.contains("When the app closed you were running: `sleep 60` (Wait)"), "{prompt}");
        assert!(prompt.contains("- `./gen.sh`"), "{prompt}");
        assert!(prompt.contains("Only say you are done when the whole task is done."), "{prompt}");
        let unknown = interrupted_prompt(None, &[], None);
        assert!(unknown.contains("does not know exactly what you were running"), "{unknown}");
        assert!(!unknown.contains("Commands you had started in the background"), "{unknown}");
    }

    #[test]
    fn a_tool_use_is_described_by_its_command_or_its_target() {
        assert_eq!(describe_tool_use("Bash", &json!({"command":"sleep 60","description":"Wait"})), "`sleep 60` (Wait)");
        assert_eq!(describe_tool_use("BashOutput", &json!({"bash_id":"bash_1"})), "BashOutput (reading background command bash_1)");
        assert_eq!(describe_tool_use("Write", &json!({"file_path":"/x/fisa-11.txt"})), "Write /x/fisa-11.txt");
        let frame = json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_w","name":"Bash","input":{"command":"sleep 60"}}]}});
        let events = vec![json!({"kind":"evidence.added","payload":{"kind":"stream_json","content":frame.to_string()}})];
        assert_eq!(tool_uses(&events), vec![("toolu_w".into(), "Bash".into(), json!({"command":"sleep 60"}))]);
    }

    #[test]
    fn an_unknown_command_points_to_the_earlier_messages() {
        let prompt = resume_prompt(&[], 2, None);
        assert!(prompt.contains("stopped the 2 commands"), "{prompt}");
        assert!(prompt.contains("it is in your earlier messages above"), "{prompt}");
    }

    #[test]
    fn the_journal_names_a_task_s_command_through_its_tool_use() {
        let frame = json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"./gen.sh","description":"Generate","run_in_background":true}}]}});
        let started = json!({"type":"system","subtype":"task_started","task_id":"b1","tool_use_id":"toolu_1","description":"./gen.sh"});
        let events = vec![
            json!({"kind":"tool.progress","payload":{"entry":{"kind":"stream_json","content":frame.to_string()}}}),
            json!({"kind":"tool.progress","payload":{"entry":{"kind":"stream_json","content":started.to_string()}}}),
        ];
        let (uses, begun) = background_commands(&events);
        assert_eq!(uses, vec![("toolu_1".into(), "./gen.sh".into(), Some("Generate".into()))]);
        assert_eq!(begun, vec![("b1".into(), "toolu_1".into(), Some("./gen.sh".into()))]);
    }
}
