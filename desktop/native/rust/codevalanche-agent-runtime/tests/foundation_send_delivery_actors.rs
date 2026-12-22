#![allow(dead_code)]
#[path = "support/actors.rs"]
mod support;

use codevalanche_agent_runtime::{
    actors::{self, *},
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    AgentResult,
};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

const SESSION: &str = "11111111-1111-4111-8111-111111111111";
const UUID: &str = "22222222-2222-4222-8222-222222222222";

#[derive(Default)]
struct Observations {
    writes: Mutex<usize>,
    accepted: Mutex<Vec<Vec<String>>>,
    keep: bool,
}
impl ActorEventSink for Observations {
    fn retain_idle_process(&self) -> bool {
        self.keep
    }
    fn send_message_uuid(&self) -> Option<&str> {
        Some(UUID)
    }
    fn turn_input_written(&self) {
        *self.writes.lock().unwrap() += 1;
    }
    fn turn_input_accepted(&self, identity: &[&str]) -> AgentResult<()> {
        self.accepted
            .lock()
            .unwrap()
            .push(identity.iter().map(|s| s.to_string()).collect());
        Ok(())
    }
    fn commit(&self, _: Value) -> AgentResult<()> {
        Ok(())
    }
    fn result(&self, _: ActorResult) -> AgentResult<()> {
        Ok(())
    }
}
fn resources(
    root: &Path,
    env: std::collections::BTreeMap<String, String>,
    sink: Arc<Observations>,
) -> ActorResources {
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let mut resources = support::resources_with_environment(root, runner, Default::default(), env);
    resources.sink = sink;
    resources
}

struct Transfer;
impl actors::parked::RetainedHandoffAuthority for Transfer {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> {
        Ok(Box::new(()))
    }
}

fn codex_plan(thread: actors::codex::ThreadAction) -> actors::codex::CodexRun {
    actors::codex::CodexRun {
        startup: Default::default(),
        operation: actors::codex::CodexOperation::Turn,
        helper: support::helper(),
        args: vec!["codex".into()],
        initialize: json!({"clientInfo":{"name":"fixture","version":"1"}}),
        thread,
        turn: json!({"input":[{"type":"text","text":"Same question","text_elements":[]}]}),
        known_secrets: vec![],
        base_time_ms: 0,
        image_store: Box::new(|| {
            Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)
        }),
        plugin: None,
    }
}

#[test]
fn codex_start_and_adoption_wait_for_their_own_native_reply() {
    let temp = support::temporary();
    let root = temp.path();
    let gate = root.join("release-ack");
    let launches = root.join("launches");
    let mut env = support::environment();
    for (key, path) in [
        ("FN3_FIXTURE_TURN_START_GATE", gate.clone()),
        ("FN3_FIXTURE_NATIVE_LAUNCHES", launches.clone()),
        ("FN3_FIXTURE_NATIVE_THREAD_LOCK", root.join("thread-lock")),
    ] {
        env.insert(key.into(), path.to_string_lossy().into_owned());
    }
    env.insert("FN3_FIXTURE_AUTO_ANSWER".into(), "1".into());
    let first = Arc::new(Observations {
        keep: true,
        ..Default::default()
    });
    let second = Arc::new(Observations {
        keep: true,
        ..Default::default()
    });
    let actor = actors::codex::spawn(
        resources(root, env.clone(), first.clone()),
        codex_plan(actors::codex::ThreadAction::Start(json!({}))),
        4,
    );
    support::wait_until(|| *first.writes.lock().unwrap() == 1);
    assert!(first.accepted.lock().unwrap().is_empty());
    std::fs::write(&gate, b"open").unwrap();
    support::wait_until(|| actor.handle.is_retained());
    assert_eq!(
        *first.accepted.lock().unwrap(),
        [vec!["fixture-thread", "fixture-turn-1"]]
    );
    std::fs::remove_file(&gate).unwrap();
    let handoff = actors::codex::CodexHandoff {
        resources: resources(root, env, second.clone()),
        authority: Box::new(Transfer),
        config: codex_plan(actors::codex::ThreadAction::Resume(
            json!({"threadId":"fixture-thread"}),
        )),
    };
    let reply = actor
        .handle
        .submit(ControlCommand::CodexHandoff(Box::new(handoff)))
        .unwrap();
    assert_eq!(
        reply.recv_timeout(Duration::from_secs(5)).unwrap(),
        ControlReply::Accepted
    );
    assert_eq!(*second.writes.lock().unwrap(), 1);
    assert!(
        second.accepted.lock().unwrap().is_empty(),
        "transport ACK on the kept process"
    );
    std::fs::write(&gate, b"open").unwrap();
    support::wait_until(|| !second.accepted.lock().unwrap().is_empty());
    actor.handle.retire();
    assert!(
        actor
            .completion
            .recv_timeout(Duration::from_secs(10))
            .unwrap()
            .closure_confirmed
    );
    assert_eq!(
        *second.accepted.lock().unwrap(),
        [vec!["fixture-thread", "fixture-turn-2"]]
    );
    assert_eq!(
        std::fs::read_to_string(launches).unwrap().lines().count(),
        1
    );
}

// A script speaks stream-json to the real Claude adapter through the same isolated process helper.
#[cfg(windows)]
struct ScriptedModel {
    original: Arc<dyn ModelReservation>,
    script: PathBuf,
}
#[cfg(windows)]
impl ModelReservation for ScriptedModel {
    fn facts(&self) -> &ModelFacts {
        self.original.facts()
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.original.assert_current()
    }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
        let mut launch = self.original.launch_material(&[])?;
        launch.executable = PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32/WindowsPowerShell/v1.0/powershell.exe");
        launch.args = vec![
            "-NoProfile".into(),
            "-NonInteractive".into(),
            "-File".into(),
            self.script.to_string_lossy().into(),
        ];
        Ok(launch)
    }
}

/// The longest a hosted machine may need to start and close the scripted programs; a normal run ends in a few seconds.
#[cfg(windows)]
const HOSTED_MACHINE_WAIT: Duration = Duration::from_secs(60);
#[cfg(windows)]
fn claude_replay(emit_matching: bool) {
    let temp = support::temporary();
    let script = temp.path().join("cli.ps1");
    std::fs::write(&script,r#"
$line = [Console]::ReadLine() | ConvertFrom-Json
$session = '11111111-1111-4111-8111-111111111111'
function Emit($frame) { [Console]::WriteLine(($frame | ConvertTo-Json -Compress -Depth 8)) }
Emit @{type='system';subtype='init';session_id=$session;model='fixture-model';tools=@()}
$replay = @{type='user';isReplay=$true;session_id=$session;uuid='33333333-3333-4333-8333-333333333333';message=$line.message}
Emit $replay
if ($env:FIXTURE_MATCH -eq 'yes') { $replay.uuid=$line.uuid; Emit $replay }
Emit @{type='assistant';session_id=$session;message=@{id='answer';role='assistant';model='fixture-model';content=@(@{type='text';text='Answer'})}}
Emit @{type='result';subtype='success';is_error=$false;result='Answer';session_id=$session;num_turns=1;usage=@{input_tokens=1;output_tokens=1}}
"#).unwrap();
    let seen = Arc::new(Observations::default());
    let mut env = support::environment();
    env.insert(
        "FIXTURE_MATCH".into(),
        if emit_matching { "yes" } else { "no" }.into(),
    );
    let mut resources = resources(temp.path(), env, seen.clone());
    resources.model = Arc::new(ScriptedModel {
        original: resources.model,
        script,
    });
    let actor = actors::claude::spawn(
        resources,
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true}),
            collector_options: json!({"replayUserMessages":true}),
            initial_input: json!({"type":"user","uuid":UUID,"message":{"role":"user","content":"Same question"}}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        },
        4,
    );
    let completion = actor
        .completion
        .recv_timeout(HOSTED_MACHINE_WAIT)
        .unwrap();
    assert!(completion.failure.is_none(), "{completion:?}");
    assert_eq!(*seen.writes.lock().unwrap(), 1);
    let expected = if emit_matching {
        vec![vec![SESSION, UUID]]
    } else {
        vec![]
    };
    assert_eq!(*seen.accepted.lock().unwrap(), expected);
}

#[test]
#[cfg(windows)]
fn claude_needs_the_sent_message_uuid() {
    claude_replay(false);
}
#[test]
#[cfg(windows)]
fn claude_confirms_the_matching_native_replay() {
    claude_replay(true);
}
