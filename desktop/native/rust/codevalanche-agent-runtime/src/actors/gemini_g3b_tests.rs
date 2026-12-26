use super::*;
use crate::ports::{LaunchMaterial, ModelFacts, ModelReservation};
use std::sync::{atomic::AtomicBool, Arc, Mutex};
struct Unused;
impl ModelReservation for Unused {
    fn facts(&self) -> &ModelFacts {
        panic!("no model lookup expected")
    }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
        panic!("no process expected")
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
impl ActorAuthority for Unused {
    fn before_setup(&self) -> std::io::Result<Box<dyn codevalanche_agent_process::SetupGuard>> {
        Ok(Box::new(()))
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
impl codevalanche_agent_process::HelperRunner for Unused {
    fn run(
        &self,
        _: &mut std::process::Command,
        _: Duration,
        _: usize,
        _: &AtomicBool,
        _: mpsc::SyncSender<Result<(), codevalanche_agent_process::ProbeError>>,
    ) -> Result<codevalanche_agent_process::ProbeOutput, codevalanche_agent_process::ProbeError>
    {
        panic!("no process expected")
    }
}
#[derive(Default)]
struct Capture(Mutex<Vec<Value>>);
impl ActorEventSink for Capture {
    fn commit(&self, event: Value) -> AgentResult<()> {
        self.0.lock().unwrap().push(event);
        Ok(())
    }
    fn result(&self, _: ActorResult) -> AgentResult<()> {
        Ok(())
    }
}
fn lab() -> (Stream, ActorResources, ActorInbox, Arc<Capture>) {
    let config = GeminiRun {
        helper: PathBuf::new(),
        args: vec![],
        prompt: String::new(),
        run_id: "fixture".into(),
        selected_model: String::new(),
        resume_session_id: None,
        known_secrets: vec![
            "success".into(),
            "1".into(),
            "synthetic-private-value".into(),
        ],
        environment_overlay: BTreeMap::new(),
        mcp: None,
        acp: None,
        attachments: None,
    };
    let sink = Arc::new(Capture::default());
    let resources = ActorResources {
        accepted_material: None,
        model: Arc::new(Unused),
        authority: Arc::new(Unused),
        runner: Arc::new(Unused),
        sink: sink.clone(),
    };
    let (_handle, inbox) = control_channel(4);
    (Stream::new(&config), resources, inbox, sink)
}
#[test]
fn n10_g3b_gemini_parses_native_success_before_masking_public_output() {
    let (mut stream, resources, inbox, _) = lab();
    stream
        .stdout_text(
            "{\"type\":\"result\",\"status\":\"success\"}\n",
            &resources,
            &inbox,
        )
        .unwrap();
    assert_eq!(stream.collector.snapshot()["resultStatus"], "success");
    assert!(inbox.completed_answer.load(Ordering::Acquire));
}
#[test]
fn n10_g3b_gemini_masks_private_values_split_between_assistant_deltas() {
    let (mut stream, resources, inbox, sink) = lab();
    for piece in ["synthetic-private-", "value"] {
        stream
            .stdout_text(
                &format!(
                    "{}\n",
                    json!({"type":"message","role":"assistant","delta":true,"content":piece})
                ),
                &resources,
                &inbox,
            )
            .unwrap();
    }
    let events = sink.0.lock().unwrap();
    let shown = events
        .iter()
        .filter_map(|event| serde_json::from_str::<Value>(event["text"].as_str()?).ok())
        .filter(|frame| frame["format"] == "codevalanche.assistant_delta.v1")
        .filter_map(|frame| frame["text"].as_str().map(str::to_owned))
        .collect::<String>();
    assert!(!shown.contains("synthetic-private-value"), "{shown}");
    assert!(shown.contains("[REDACTED]"));
}
/// V13: neither the answer nor the CLI's own lines show a vendor key that came
/// cut between two frames, and the text after it is complete.
#[test]
fn a_vendor_key_cut_between_frames_is_never_shown() {
    for (prefix, length) in [("AIza", 35), ("ya29.", 60), ("sk-", 48), ("xai-", 80)] {
        let body: String = "aB3xQ9mK2pL7vR4t".chars().cycle().take(length).collect();
        let whole = format!("Use {prefix}{body} and then go on.");
        for cut in 1..whole.len() {
            let (mut stream, resources, inbox, sink) = lab();
            for piece in [&whole[..cut], &whole[cut..]] {
                let line = json!({"type":"message","role":"assistant","delta":true,"content":piece});
                stream.stdout_text(&format!("{line}\n"), &resources, &inbox).unwrap();
            }
            stream.finish(&resources, &inbox).unwrap();
            let events = sink.0.lock().unwrap();
            let read = |field: &str| events.iter()
                .filter_map(|event| serde_json::from_str::<Value>(event["text"].as_str()?).ok())
                .filter_map(|frame| frame[field].as_str().map(str::to_owned))
                .collect::<String>();
            for shown in [read("text"), read("content")] {
                assert!(!shown.contains(&body[length - 10..]), "{prefix} cut at {cut}: {shown}");
                assert!(shown.starts_with("Use ") && shown.ends_with(" and then go on."), "{shown}");
            }
        }
    }
}
/// The end of a word can be the start of a key: it waits, and is there before
/// the tool that follows and in a message the CLI sent whole.
#[test]
fn what_waited_is_shown_before_a_tool_and_nothing_is_lost() {
    let (mut stream, resources, inbox, sink) = lab();
    for line in [
        json!({"type":"message","role":"assistant","delta":true,"content":"First answer"}),
        json!({"type":"tool_use","tool_name":"ls","tool_id":"t","parameters":{}}),
        json!({"type":"message","role":"assistant","delta":false,"content":"Whole answer"}),
    ] {
        stream.stdout_text(&format!("{line}\n"), &resources, &inbox).unwrap();
    }
    let events = sink.0.lock().unwrap();
    let frames: Vec<Value> = events.iter().flat_map(|event| event["text"].as_str().unwrap_or_default().lines().map(|line| serde_json::from_str(line).unwrap()).collect::<Vec<_>>()).collect();
    let tool = frames.iter().position(|frame| frame["type"] == "tool_use").unwrap();
    let read = |field: &str, frames: &[Value]| frames.iter().filter_map(|frame| frame[field].as_str()).collect::<String>();
    assert_eq!(read("text", &frames[..tool]), "First answer");
    assert_eq!(read("content", &frames[..tool]), "First answer");
    assert_eq!(read("content", &frames[tool..]), "Whole answer");
}
