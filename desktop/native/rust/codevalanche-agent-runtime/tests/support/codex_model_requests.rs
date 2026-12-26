//! What the real Codex CLI sends the model when the app's instructions change
//! during a conversation. `FN3_REAL_CODEX` names the Codex executable; the
//! model is a local server, the Codex home is the test's own and no account is
//! read. Without it the test says so and checks nothing. The test that goes
//! back a version also needs an earlier Codex, in `FN3_REAL_CODEX_BEFORE`.
use super::*;
use std::{io::{Read, Write}, net::{TcpListener, TcpStream}, time::Duration};

struct RealCodex(Arc<dyn ModelReservation>, PathBuf);
impl ModelReservation for RealCodex {
    fn facts(&self) -> &ModelFacts { self.0.facts() }
    fn assert_current(&self) -> AgentResult<()> { self.0.assert_current() }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        let mut material = self.0.launch_material(args)?;
        material.executable = self.1.clone();
        Ok(material)
    }
}

/// Answers every `POST …/responses` with one short message and keeps its body.
/// While `unfinished` is set, an answer begins and then waits for the client to leave.
fn serve(mut stream: TcpStream, bodies: &Mutex<Vec<Value>>, unfinished: &AtomicBool) -> std::io::Result<()> {
    let mut seen = Vec::new();
    let mut part = [0u8; 8192];
    let head = loop {
        if let Some(end) = seen.windows(4).position(|w| w == b"\r\n\r\n") { break end + 4; }
        match stream.read(&mut part)? { 0 => return Ok(()), n => seen.extend_from_slice(&part[..n]) }
    };
    let headers = String::from_utf8_lossy(&seen[..head]).to_ascii_lowercase();
    let length = headers.lines().find_map(|l| l.strip_prefix("content-length:")).and_then(|v| v.trim().parse().ok()).unwrap_or(0);
    while seen.len() < head + length {
        match stream.read(&mut part)? { 0 => return Ok(()), n => seen.extend_from_slice(&part[..n]) }
    }
    if !headers.starts_with("post ") || !headers.lines().next().unwrap_or("").contains("/responses") {
        return stream.write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
    }
    let mut kept = bodies.lock().unwrap();
    let mut asked: Value = serde_json::from_slice(&seen[head..head + length]).unwrap();
    asked["userAgent"] = json!(headers.lines().find_map(|l| l.strip_prefix("user-agent:")).unwrap_or("").trim());
    kept.push(asked);
    let id = format!("r{}", kept.len());
    drop(kept);
    if unfinished.load(std::sync::atomic::Ordering::Acquire) {
        let created = json!({"type":"response.created","response":{"id":id}});
        write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\nevent: response.created\ndata: {created}\n\n")?;
        stream.flush()?;
        let _ = stream.read(&mut part);
        return Ok(());
    }
    let events = [
        json!({"type":"response.created","response":{"id":id}}),
        json!({"type":"response.output_item.done","output_index":0,"item":{"type":"message","role":"assistant","id":format!("m-{id}"),"content":[{"type":"output_text","text":"done"}]}}),
        json!({"type":"response.completed","response":{"id":id,"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}),
    ];
    let body: String = events.iter().map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap())).collect();
    write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len())
}

/// The app's instructions in one request to the model, in order.
fn instructions(body: &Value) -> Vec<&'static str> {
    let mut found = vec![];
    for item in body["input"].as_array().unwrap().iter().filter(|item| item["role"] == "developer") {
        for text in item["content"].as_array().unwrap().iter().filter_map(|part| part["text"].as_str()) {
            for name in ["PERSONAL", "GOAL-A", "GOAL-B", "no longer apply", "For voice replies"] {
                if text.contains(name) { found.push(name); }
            }
        }
    }
    found
}

/// One conversation on the real Codex, each message in a process of its own.
struct Conversation {
    root: PathBuf,
    home: PathBuf,
    address: String,
    bodies: Arc<Mutex<Vec<Value>>>,
    thread: Option<String>,
    program: PathBuf,
    unfinished: Arc<AtomicBool>,
}
impl Conversation {
    fn new(root: &std::path::Path) -> Self {
        let home = root.join("codex-home");
        std::fs::create_dir(&home).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let bodies = Arc::new(Mutex::new(Vec::<Value>::new()));
        let kept = bodies.clone();
        let unfinished = Arc::new(AtomicBool::new(false));
        let held = unfinished.clone();
        std::thread::spawn(move || for stream in listener.incoming().flatten() { let _ = serve(stream, &kept, &held); });
        let program = std::env::var_os("FN3_REAL_CODEX").unwrap().into();
        let conversation = Self { root: root.into(), home, address, bodies, thread: None, program, unfinished };
        conversation.settings("local", "medium");
        conversation
    }

    /// The person's own Codex settings.
    fn settings(&self, model: &str, effort: &str) {
        std::fs::write(self.home.join("config.toml"), format!(
            "developer_instructions=\"PERSONAL\"\nmodel=\"{model}\"\nmodel_reasoning_effort=\"{effort}\"\nmodel_provider=\"local\"\ncheck_for_update_on_startup=false\n[analytics]\nenabled=false\n[model_providers.local]\nname=\"local\"\nbase_url=\"http://{}/v1\"\nwire_api=\"responses\"\nenv_key=\"LOCAL_KEY\"\nrequest_max_retries=0\nstream_max_retries=0\nsupports_websockets=false\n",
            self.address,
        )).unwrap();
    }

    /// Starts one message on the conversation's thread.
    fn begin(&self, mut plan: actors::codex::CodexRun) -> (actors::RunningActor, Arc<support::Sink>) {
        let actors::codex::ThreadAction::Resume(mut params) = plan.thread else { panic!("a resumed thread") };
        plan.thread = match &self.thread {
            Some(id) => { params["threadId"] = json!(id); actors::codex::ThreadAction::Resume(params) }
            None => {
                for field in ["threadId", "excludeTurns"] { params.as_object_mut().unwrap().remove(field); }
                actors::codex::ThreadAction::Start(params)
            }
        };
        plan.startup.api_key = None;
        let mut environment = support::environment();
        for key in ["PATH", "TEMP", "TMP", "ComSpec"] { if let Ok(value) = std::env::var(key) { environment.insert(key.into(), value); } }
        for key in ["CODEX_HOME", "USERPROFILE", "HOME"] { environment.insert(key.into(), self.home.to_str().unwrap().into()); }
        environment.insert("LOCAL_KEY".into(), "local".into());
        let (runner, _captured, release) = support::runner();
        release.send(true).unwrap();
        let sink = Arc::new(support::Sink::default());
        let mut resources = support::resources_with_environment(&self.root, runner, sink.clone(), environment);
        resources.model = Arc::new(RealCodex(resources.model.clone(), self.program.clone()));
        (actors::codex::spawn(resources, plan, 4), sink)
    }

    /// Sends one message on the conversation's thread, and returns what the model was asked.
    fn send(&mut self, plan: actors::codex::CodexRun) -> Value {
        self.finish(plan, false)
    }

    /// Sends one message and stops it once the model has begun to answer.
    fn stop(&mut self, plan: actors::codex::CodexRun) -> Value {
        self.finish(plan, true)
    }

    fn finish(&mut self, plan: actors::codex::CodexRun, stops: bool) -> Value {
        use std::sync::atomic::Ordering::Release;
        let before = self.bodies.lock().unwrap().len();
        self.unfinished.store(stops, Release);
        let (actor, sink) = self.begin(plan);
        if stops {
            let end = std::time::Instant::now() + Duration::from_secs(60);
            while self.bodies.lock().unwrap().len() == before {
                assert!(std::time::Instant::now() < end, "the model is asked");
                std::thread::park_timeout(Duration::from_millis(10));
            }
            actor.handle.stop();
        }
        let done = actor.completion.recv_timeout(Duration::from_secs(90)).expect("Codex answers");
        assert_eq!(done.failure, None);
        assert_eq!(sink.1.lock().unwrap().last().unwrap().outcome == ActorOutcome::Stopped, stops);
        self.unfinished.store(false, Release);
        let Some(NativeIdentity::Codex { thread_id, .. }) = sink.1.lock().unwrap().pop().unwrap().identity else { panic!("a Codex thread") };
        assert!(self.thread.as_ref().is_none_or(|id| *id == thread_id), "the same conversation continues");
        self.thread = Some(thread_id);
        let bodies = self.bodies.lock().unwrap();
        assert_eq!(bodies.len(), before + 1, "one request for each message");
        bodies.last().unwrap().clone()
    }
}

fn no_real_codex() -> bool {
    let missing = std::env::var_os("FN3_REAL_CODEX").is_none();
    if missing { eprintln!("FN3_REAL_CODEX is not set: name a Codex executable to run this test"); }
    missing
}

/// "Automatic": every message runs on the model the person's Codex would pick
/// then, on the same thread, also after a message on a chosen model.
#[test]
fn real_codex_follows_its_own_default_on_one_thread() {
    if no_real_codex() { return; }
    let (tmp, ctx, scope, model, sources, mut request) = fixture(false, true);
    let mut conversation = Conversation::new(tmp.path());
    request.input["attachmentIds"] = json!([]);
    request.input["prompt"] = json!("Hello");
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
    let mut ran = vec![];
    for (settings, chosen) in [(("first", "medium"), false), (("second", "high"), false), (("second", "high"), true), (("second", "high"), false)] {
        conversation.settings(settings.0, settings.1);
        let NativeActorPlan::Codex(mut plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap() else { panic!("a Codex plan") };
        if chosen {
            plan.turn["effort"] = json!("low");
        } else {
            // As the plan of a run that names no model.
            let actors::codex::ThreadAction::Resume(params) = &mut plan.thread else { panic!("a resumed thread") };
            params.as_object_mut().unwrap().remove("model");
            for field in ["model", "effort"] { plan.turn.as_object_mut().unwrap().remove(field); }
            plan.startup.follow_default_model = conversation.thread.is_some();
        }
        let body = conversation.send(plan);
        ran.push((body["model"].as_str().unwrap().to_owned(), body["reasoning"]["effort"].as_str().unwrap_or("").to_owned()));
        let said = body["input"].as_array().unwrap().iter().filter(|item| item["role"] == "assistant").count();
        assert_eq!(said, ran.len() - 1, "the earlier answers are Codex's own history");
    }
    let expected = [("first", "medium"), ("second", "high"), ("future-native-model", "low"), ("second", "high")];
    assert_eq!(ran.iter().map(|(model, effort)| (model.as_str(), effort.as_str())).collect::<Vec<_>>(), expected);
}

#[test]
fn real_codex_tells_the_model_the_instructions_each_message_has() {
    use codevalanche_agent_runtime::workspace::queue_coalesce::build_voice;
    if no_real_codex() { return; }
    let (tmp, ctx, scope, model, sources, mut request) = fixture(false, true);
    let mut conversation = Conversation::new(tmp.path());
    request.input["attachmentIds"] = json!([]);
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
    let mut heard = vec![];
    for (goal, spoken) in [(None, false), (None, true), (Some("GOAL-A"), false), (Some("GOAL-A"), true), (Some("GOAL-B"), false), (None, false), (None, false)] {
        request.input["prompt"] = if spoken { json!(build_voice("Hello")) } else { json!("Hello") };
        request.input["coordinatorTurn"] = goal.map_or(Value::Null, |goal| json!({"instructions": goal}));
        let NativeActorPlan::Codex(mut plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap() else { panic!("a Codex plan") };
        plan.turn["effort"] = json!("low");
        let body = conversation.send(plan);
        assert_eq!((&body["model"], &body["reasoning"]["effort"]), (&json!("future-native-model"), &json!("low")), "the chosen model and effort");
        heard.push(instructions(&body));
    }
    let last = |turn: usize| heard[turn].last().copied();
    assert_eq!(heard[0], ["PERSONAL"], "nothing of the app's: only the person's own");
    assert_eq!(last(1), Some("For voice replies"), "{heard:?}");
    assert_eq!(last(2), Some("GOAL-A"), "{heard:?}");
    assert!(heard[3].contains(&"GOAL-A") && heard[3].contains(&"For voice replies"), "{heard:?}");
    assert_eq!(last(4), Some("GOAL-B"), "{heard:?}");
    assert_eq!(last(5), Some("no longer apply"), "{heard:?}");
    assert_eq!(heard[6], heard[5], "said once: {heard:?}");
    assert_eq!(heard[6].iter().filter(|name| **name == "GOAL-A").count(), 1, "the same goal is not repeated: {heard:?}");
}

/// Going back a version keeps the conversations: one begun, stopped and
/// continued on the newer Codex continues on the earlier one, which also starts,
/// stops and continues a conversation of its own; the newer one then takes both on.
#[test]
fn real_codex_keeps_conversations_when_the_engine_goes_back_a_version() {
    if no_real_codex() { return; }
    let Some(before) = std::env::var_os("FN3_REAL_CODEX_BEFORE").map(PathBuf::from) else {
        eprintln!("FN3_REAL_CODEX_BEFORE is not set: name an earlier Codex executable to run this test");
        return;
    };
    let after = PathBuf::from(std::env::var_os("FN3_REAL_CODEX").unwrap());
    let version = |program: &PathBuf| {
        let said = std::process::Command::new(program).arg("--version").output().unwrap().stdout;
        String::from_utf8(said).unwrap().trim().trim_start_matches("codex-cli ").to_owned()
    };
    let (newer, earlier) = (version(&after), version(&before));
    assert_ne!(newer, earlier);
    let (tmp, ctx, scope, model, sources, mut request) = fixture(false, true);
    request.input["attachmentIds"] = json!([]);
    let plans = NativePlans::new(support::helper(), "1.0.1".into(), sources);
    let mut plan = |prompt: &str| {
        request.input["prompt"] = json!(prompt);
        let NativeActorPlan::Codex(mut plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap() else { panic!("a Codex plan") };
        plan.turn["effort"] = json!("low");
        plan
    };
    // What the person said so far, as the model hears it, and the program that asked.
    let heard = |body: &Value, version: &str| {
        let agent = body["userAgent"].as_str().unwrap();
        assert!(agent.contains(version), "{version} asked, not {agent}");
        let said = body["input"].to_string();
        ["first-a", "stopped-a", "second-a", "third-a", "fourth-a", "first-b", "stopped-b", "second-b", "third-b"].into_iter().filter(|text| said.contains(text)).collect::<Vec<_>>()
    };
    let mut a = Conversation::new(tmp.path());
    a.program = after.clone();
    assert_eq!(heard(&a.send(plan("first-a")), &newer), ["first-a"]);
    a.stop(plan("stopped-a"));
    assert_eq!(heard(&a.send(plan("second-a")), &newer), ["first-a", "stopped-a", "second-a"]);
    a.program = before.clone();
    assert_eq!(heard(&a.send(plan("third-a")), &earlier), ["first-a", "stopped-a", "second-a", "third-a"], "the newer version's conversation continues");
    // A new conversation of the earlier version, in the same Codex home.
    let begun = a.thread.take();
    assert_eq!(heard(&a.send(plan("first-b")), &earlier), ["first-b"]);
    assert_ne!(a.thread, begun);
    a.stop(plan("stopped-b"));
    assert_eq!(heard(&a.send(plan("second-b")), &earlier), ["first-b", "stopped-b", "second-b"]);
    // The update is installed again.
    a.program = after;
    assert_eq!(heard(&a.send(plan("third-b")), &newer), ["first-b", "stopped-b", "second-b", "third-b"]);
    a.thread = begun;
    assert_eq!(heard(&a.send(plan("fourth-a")), &newer), ["first-a", "stopped-a", "second-a", "third-a", "fourth-a"]);
}
