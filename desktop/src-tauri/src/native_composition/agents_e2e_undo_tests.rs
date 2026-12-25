//! Undo of a turn whose Claude Code process is kept for the next message (Sol,
//! 1.1.17, 3 Nov 2026: such a turn had no Undo until the next message). Over the
//! production owners and the fake Claude Code CLI: the turn is closed at its
//! answer while the process stays, what happens between two messages belongs to
//! neither, and what the agent left running is never overwritten by an Undo.
use super::*;
use codevalanche_agent_runtime::http::{runs::service::RunsService, AgentRequest, RequestLease};
use codevalanche_agent_runtime::workspace::{turns, BodyState};
use codevalanche_agent_runtime::{AgentContext, AgentResult};

struct NoLease;
impl RequestLease for NoLease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

fn eventually<T>(what: &str, mut ask: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(value) = ask() {
            return value;
        }
        assert!(Instant::now() < deadline, "{what}");
        std::thread::park_timeout(Duration::from_millis(20));
    }
}

fn alive(turn: &CliTurn) -> bool {
    let pid = std::fs::read_to_string(turn.launch.join("pid")).unwrap();
    // The CLI's own command line: a reused pid is another program.
    std::fs::read(format!("/proc/{}/cmdline", pid.trim())).is_ok_and(|line| String::from_utf8_lossy(&line).contains("/fake-cli/claude"))
}

#[cfg(target_os = "linux")]
#[test]
fn a_turn_whose_claude_process_is_kept_is_closed_at_its_answer_and_can_be_undone() {
    install_helper().expect("FN3_AGENT_HELPER: build codevalanche-agent-process-host");
    // The run host, journal and turn guardian bind process-wide: a child process of its own.
    if std::env::var_os(CHILD).is_none() {
        let name = format!("{}::a_turn_whose_claude_process_is_kept_is_closed_at_its_answer_and_can_be_undone", module_path!().split_once("::").unwrap().1);
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &name, "--nocapture", "--test-threads=1"])
            .env(CHILD, "1")
            .output()
            .expect("child test process");
        let said = String::from_utf8_lossy(&result.stdout);
        assert!(said.contains("running 1 test"), "the child runs this exact test: {said}");
        assert!(result.status.success(), "{said}{}", String::from_utf8_lossy(&result.stderr));
        return;
    }
    let world = world();
    let note = world.root.join("note.txt");
    let read = || std::fs::read_to_string(&note).unwrap();
    let ctx = || ProjectsContext { now: now_iso(), ..fn4(&world).projects };
    let manifest = registry::read_manifest_raw(&ctx(), &world.workspace).unwrap();
    // The card under the answer reads and presses this same route.
    let owner = super::super::super::agents_owners_turns::turns_owner();
    let card = |run: &str| turns::handle(&ctx(), &manifest, owner.as_ref(), "GET", Some(run), None, &Value::Null).unwrap().body["turn"].clone();
    let undo = |run: &str| turns::handle(&ctx(), &manifest, owner.as_ref(), "POST", None, None, &json!({"runId":run,"action":"undo"})).unwrap();
    // The run as the changes window reads it.
    let diff = |run: &str| {
        let ctx = AgentContext { projects: ctx(), request_id: "read-run".into(), now: now_iso() };
        let answer = RunsService::new(world.runtime()).dispatch(&ctx, &AgentRequest {
            method: "GET".into(), path: format!("/api/codevalanche-desktop/agent/runs/{run}"), query: Default::default(),
            query_pairs: vec![], headers: Default::default(), body: BodyState::Absent, cancelled: Default::default(),
        }, &NoLease).unwrap();
        let body: Value = serde_json::from_slice(&answer.body).unwrap();
        assert_eq!(body["ok"], true, "{body}");
        body["state"]["toolCalls"][0]["output"]["diffArtifact"].clone()
    };
    // One message, answered; its CLI turn once the turn itself is closed.
    let answered = |conversation: Option<&str>, key: &str, mode: &str| {
        set_mode(&world, mode);
        let (run, conversation) = start(&world, conversation, key, "Edit the note");
        let (finished, turn) = stream_turn(&world, &run, mode);
        assert_eq!(finished["status"], "finished", "{finished}");
        let turn_card = eventually("the answered turn is still open", || Some(card(&run)).filter(|t| t["status"] == "complete"));
        assert_eq!(turn_card["changes"], json!([{"path":"note.txt","kind":"modified"}]), "{turn_card}");
        assert!(alive(&turn), "the CLI is kept for the next message");
        assert_ne!(diff(&run)["unavailable"], true, "the changes of a kept turn can be read");
        assert!(diff(&run)["content"].as_str().is_some_and(|text| text.contains("note.txt") && text.contains("+edit ")), "{}", diff(&run));
        eventually("the turn is not in the project's operation history", || {
            let history = std::fs::read_to_string(world.root.join(".creator/operation-history.json")).unwrap_or_default();
            history.contains(&format!("tool_{key}:note.txt")).then_some(())
        });
        (run, conversation, turn)
    };

    // 1. The answer closes the turn; its Undo is there while the CLI waits.
    std::fs::write(&note, "before").unwrap();
    let (_, conversation, kept) = answered(None, "undo-first", "edit");
    assert_eq!(read(), "edit 1");
    assert!(alive(&kept));

    // 2. What the person writes between two messages belongs to neither turn.
    std::fs::write(world.root.join("mine.txt"), "by hand").unwrap();
    let (second, _, reused) = answered(Some(&conversation), "undo-second", "edit");
    assert_eq!((&reused.launch, reused.number), (&kept.launch, 2), "the same process takes the next message");
    assert_eq!(read(), "edit 2");
    let pressed = undo(&second);
    assert_eq!(pressed.status, 200, "{}", pressed.body);
    assert_eq!(read(), "edit 1", "back to how the second message found it");
    assert_eq!(std::fs::read_to_string(world.root.join("mine.txt")).unwrap(), "by hand");
    assert!(alive(&kept), "Undo ends no process");

    // 3. A background command goes on after the answer and writes the same
    // file: an Undo then is refused and its words stay.
    let (third, _, _) = answered(Some(&conversation), "undo-background", "edit_background");
    assert_eq!(read(), "edit 3");
    std::fs::write(world.fake_dir.join("go"), "").unwrap();
    eventually("the background command did not write", || (read() == "background").then_some(()));
    let refused = undo(&third);
    assert_eq!((refused.status, &refused.body["conflicts"]), (409, &json!(["note.txt"])), "{}", refused.body);
    assert_eq!(read(), "background");
    close_idle_agent(&world, &conversation);
    assert!(diff(&third)["content"].as_str().is_some_and(|text| text.contains("+edit 3")), "also once the CLI is gone: {}", diff(&third));
}
