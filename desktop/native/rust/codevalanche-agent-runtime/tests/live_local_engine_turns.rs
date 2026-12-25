//! Live proof (check of 1.1.58, 12 Nov 2026), run by hand only, with the
//! owner's app closed:
//! `CV_LIVE_ENGINE=1 cargo test --test live_local_engine_turns -- --ignored --nocapture`.
//! Starts the installed engine-control on a scratch profile and scratch ports
//! with the owner's models (read only), and drives Claude Code turns through
//! `launch::environment` (turn queue -> wait -> receipt -> binding -> round),
//! as a run does: several turns in one conversation, switches between two
//! models back and forth, two conversations on the same model at once, and a
//! turn on another model sent while one answers. After every step the engine
//! must hold no round.
use codevalanche_agent_runtime::{
    ports::ModelChoice,
    provider_routes::{
        engine::{self, control::{ControlConfig, EngineControl}},
        launch,
    },
};
use codevalanche_ai_connections::{transport::NativeTransport, Context, SecretCustody};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Instant,
};

struct NoCustody;
impl SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unavailable".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("unavailable".into())
    }
}

fn need(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} is required"))
}

struct Live {
    started: Instant,
    ctx: Context,
    raw: BTreeMap<String, String>,
    control: Arc<EngineControl>,
    profile: PathBuf,
    claude: String,
    port: String,
}

impl Live {
    fn stamp(&self) -> String {
        format!("[{:>6.1}s]", self.started.elapsed().as_secs_f64())
    }

    /// The engine's own count of held rounds (token only in the header).
    fn active_rounds(&self) -> (String, String, u64) {
        let lock: Value = std::fs::read_to_string(find_lock(&self.profile).expect("engine.lock")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
        let token = lock["token"].as_str().unwrap_or_default().to_owned();
        let mut stream = std::net::TcpStream::connect(format!("127.0.0.1:{}", self.port)).expect("engine-control answers");
        write!(stream, "GET /api/runtime/status HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n").unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).unwrap();
        let body = reply.split("\r\n\r\n").nth(1).unwrap_or_default();
        let body = if reply.to_ascii_lowercase().contains("transfer-encoding: chunked") { dechunk(body) } else { body.to_owned() };
        let status: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
        let runtime = &status["runtime"];
        (runtime["status"].as_str().unwrap_or("?").to_owned(), runtime["tag"].as_str().unwrap_or("-").to_owned(), runtime["activeRounds"].as_u64().unwrap_or(u64::MAX))
    }

    /// One turn of `conversation` on `tag`: admission (waiting its turn, a
    /// switch, a load), Claude Code answers, the round goes back.
    fn turn(&self, who: &str, conversation: &str, tag: &str, prompt: &str, follow_up: bool) -> Result<(String, Vec<String>), String> {
        let lines = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen = lines.clone();
        let notice = move |line: &str| {
            let value: Value = serde_json::from_str(line.trim()).unwrap_or(Value::Null);
            seen.lock().unwrap().push(value["phase"].as_str().unwrap_or("?").to_owned());
        };
        let choice = ModelChoice { connection_id: "local".into(), driver_id: engine::DRIVER_ID.into(), model_id: tag.into(), harness_id: "claude-code".into() };
        let route = launch::route_of("claude-code", engine::DRIVER_ID).expect("the managed engine route");
        let run_id = format!("run-live-{who}-{}", self.started.elapsed().as_millis());
        eprintln!("{} {who}: asks {tag} in {conversation}: {prompt:?}", self.stamp());
        let admitted = launch::environment(
            route,
            &launch::LaunchInput {
                ctx: &self.ctx,
                raw_env: &self.raw,
                choice: &choice,
                workspace_id: "ws-live",
                conversation_id: conversation,
                run_id: &run_id,
                request: &Value::Null,
                projects: None,
                starter: self.control.clone(),
                cancelled: &|| false,
                connections: codevalanche_ai_connections::connections_runtime::RuntimeAuthority::shared(),
                notice: Some(&notice),
                cache_authority: None,
            },
        );
        let (env, hold) = admitted.map_err(|error| format!("admission refused: {} — {}", error.code, error.message))?;
        let hold = hold.expect("a managed-engine run holds the engine");
        let waited: Vec<String> = lines.lock().unwrap().clone();
        eprintln!("{} {who}: has the engine on {} (lines while waiting: {waited:?})", self.stamp(), hold.tag);
        let folder = self.profile.join("work").join(conversation);
        std::fs::create_dir_all(&folder).unwrap();
        let mut args = vec!["-p".to_owned(), prompt.to_owned(), "--model".to_owned(), tag.to_owned()];
        if follow_up {
            args.push("--continue".into());
        }
        if let Ok(debug) = std::env::var("CV_LIVE_DEBUG_DIR") {
            std::fs::create_dir_all(&debug).unwrap();
            args.push("--debug-file".into());
            args.push(Path::new(&debug).join(format!("{who}.txt")).to_string_lossy().into_owned());
        }
        eprintln!("{} {who}: window given to Claude Code: {:?}", self.stamp(), env.get("CLAUDE_CODE_MAX_CONTEXT_TOKENS"));
        let output = std::process::Command::new(&self.claude).env_clear().envs(&env).current_dir(&folder).args(&args).output();
        drop(hold);
        let out = output.map_err(|error| format!("claude did not start: {error}"))?;
        let answer = String::from_utf8_lossy(&out.stdout).trim().chars().take(300).collect::<String>();
        eprintln!("{} {who}: exit={:?} ANSWER: {answer}", self.stamp(), out.status.code());
        if out.status.success() && !answer.is_empty() { Ok((answer, waited)) } else { Err(format!("no answer: {}", String::from_utf8_lossy(&out.stderr).chars().take(400).collect::<String>())) }
    }

    fn rounds_back_to_zero(&self, step: &str) {
        let (status, tag, rounds) = self.active_rounds();
        eprintln!("{} after {step}: engine {status} on {tag}, activeRounds={rounds}", self.stamp());
        assert_eq!(rounds, 0, "{step}: every round given back");
    }
}

fn dechunk(body: &str) -> String {
    let mut out = String::new();
    let mut rest = body;
    while let Some((size, tail)) = rest.split_once("\r\n") {
        let Ok(n) = usize::from_str_radix(size.trim(), 16) else { break };
        if n == 0 || tail.len() < n {
            break;
        }
        out.push_str(&tail[..n]);
        rest = tail[n..].trim_start_matches("\r\n");
    }
    out
}

fn find_lock(root: &Path) -> Option<PathBuf> {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).ok()?.flatten() {
            let path = entry.path();
            if path.is_dir() && !path.ends_with("work") {
                stack.push(path);
            } else if path.file_name().is_some_and(|n| n == "engine.lock") {
                return Some(path);
            }
        }
    }
    None
}

#[test]
#[ignore = "needs the installed engine, a local model and a live profile (CV_LIVE_ENGINE=1, CV_LIVE_PROFILE)"]
fn local_conversations_answer_every_turn_switch_back_and_forth_and_wait_their_turn() {
    if std::env::var("CV_LIVE_ENGINE").as_deref() != Ok("1") {
        return;
    }
    let profile = PathBuf::from(need("CV_LIVE_PROFILE"));
    std::fs::create_dir_all(&profile).unwrap();
    let resources = PathBuf::from(need("CV_LIVE_RESOURCES"));
    let mut raw: BTreeMap<String, String> = std::env::vars().collect();
    for key in ["CODEVALANCHE_DESKTOP_USER_DATA_DIR", "CODEVALANCHE_MANAGED_ENGINE_PORT", "CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT"] {
        raw.remove(key);
    }
    for (upper, proper) in [("SYSTEMROOT", "SystemRoot"), ("COMSPEC", "ComSpec")] {
        if let Some(value) = raw.remove(upper) {
            raw.entry(proper.into()).or_insert(value);
        }
    }
    let port = need("CV_LIVE_PORT");
    raw.insert("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), profile.to_string_lossy().into());
    raw.insert("CODEVALANCHE_MANAGED_ENGINE_PORT".into(), port.clone());
    raw.insert("CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT".into(), need("CV_LIVE_LLAMA_PORT"));
    raw.insert("CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE".into(), need("CV_LIVE_MODEL_STORE"));
    raw.insert("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH".into(), resources.to_string_lossy().into());
    raw.insert("CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE".into(), resources.join("runtime/engine-control/codevalanche-engine-control.exe").to_string_lossy().into());
    raw.insert("CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE".into(), resources.join("runtime/engine-host/codevalanche-engine-host.exe").to_string_lossy().into());

    let transport = Arc::new(NativeTransport::from_environment(&BTreeMap::new()).unwrap());
    let ctx = Context::new(profile.clone(), raw.clone(), now_ms(), transport.clone(), Arc::new(NoCustody)).unwrap();
    let mut config = ControlConfig::new(raw.clone(), profile.clone(), transport);
    config.profile = Some(ctx.clone());
    config.log = Arc::new(|line: &str| eprintln!("[engine-control starter] {line}"));
    let control = Arc::new(EngineControl::new(config));
    let live = Live { started: Instant::now(), ctx, raw, control: control.clone(), profile, claude: need("CV_LIVE_CLAUDE"), port };
    let (lfm, gemma) = (need("CV_LIVE_MODEL_A"), need("CV_LIVE_MODEL_B"));

    let steps = std::env::var("CV_LIVE_STEPS").unwrap_or_else(|_| "all".into());
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if steps == "gemma6" {
            // A Gemma conversation on the Claude Code route keeps answering
            // turn after turn (the third turn used to end in "Prompt is too long").
            let conversation = format!("conv-g6-{}", now_ms());
            let words = ["TULIP", "one fruit", "one color", "one animal", "one river", "the word I asked you to remember first"];
            for (index, word) in words.iter().enumerate() {
                let prompt = if index == 0 { format!("Remember the word {word}. Reply only: OK.") } else if index == 5 { format!("Name {word}. Reply with the word only.") } else { format!("Name {word}. Reply with one word.") };
                let who = format!("G6-{}", index + 1);
                let (answer, _) = live.turn(&who, &conversation, &gemma, &prompt, index > 0).unwrap();
                live.rounds_back_to_zero(&who);
                if index == 5 {
                    assert!(answer.to_uppercase().contains("TULIP"), "the conversation kept its context: {answer}");
                }
            }
            return;
        }
        if steps == "4-5" {
            concurrent_steps(&live, &lfm, &gemma);
            return;
        }
        // 1. Conversation A on LFM2.5: three prompts in a row.
        live.turn("A1", "conv-a", &lfm, "Remember the word PELICAN. Reply only: OK.", false).unwrap();
        live.rounds_back_to_zero("A turn 1");
        live.turn("A2", "conv-a", &lfm, "What is 2 + 3? Reply with one short sentence.", true).unwrap();
        live.rounds_back_to_zero("A turn 2");
        let (third, _) = live.turn("A3", "conv-a", &lfm, "Which word did I ask you to remember? Reply with the word only.", true).unwrap();
        live.rounds_back_to_zero("A turn 3");
        assert!(third.to_uppercase().contains("PELICAN"), "the same conversation kept its context: {third}");

        // 2. Conversation B on Gemma: two prompts (the engine switches models).
        live.turn("B1", "conv-b", &gemma, "Remember the word TULIP. Reply only: OK.", false).unwrap();
        live.rounds_back_to_zero("B turn 1");
        live.turn("B2", "conv-b", &gemma, "Which word did I ask you to remember? Reply with the word only.", true).unwrap();
        live.rounds_back_to_zero("B turn 2");

        // 3. Back to A (switch to LFM2.5), then back to B (switch to Gemma).
        live.turn("A4", "conv-a", &lfm, "Name one color. Reply with one word.", true).unwrap();
        live.rounds_back_to_zero("back to A");
        live.turn("B3", "conv-b", &gemma, "Name one fruit. Reply with one word.", true).unwrap();
        live.rounds_back_to_zero("back to B");
        concurrent_steps(&live, &lfm, &gemma);
    }));
    eprintln!("{} stopping the engine this test started", live.stamp());
    control.shutdown();
    eprintln!("{} stopped", live.stamp());
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

/// Steps 4 and 5, each on fresh conversations.
fn concurrent_steps(live: &Live, lfm: &str, gemma: &str) {
    let fresh = now_ms();
    let (cc, dd, gg, ll) = (format!("conv-c-{fresh}"), format!("conv-d-{fresh}"), format!("conv-g-{fresh}"), format!("conv-l-{fresh}"));
    {
        // 4. Two conversations on Gemma sending at once: one waits its turn.
        let (c, d) = std::thread::scope(|scope| {
            let c = scope.spawn(|| live.turn("C", &cc, gemma, "Write two sentences about the sea.", false));
            std::thread::sleep(std::time::Duration::from_millis(300));
            let d = scope.spawn(|| live.turn("D", &dd, gemma, "Write two sentences about mountains.", false));
            (c.join().unwrap(), d.join().unwrap())
        });
        let (c, d) = (c.unwrap(), d.unwrap());
        assert!(c.1.contains(&"turn".to_owned()) || d.1.contains(&"turn".to_owned()), "one of them waited for its turn: C {:?} D {:?}", c.1, d.1);
        live.rounds_back_to_zero("two Gemma conversations at once");

        // 5. An LFM2.5 turn sent while Gemma answers: it waits, then switches.
        let (g, l) = std::thread::scope(|scope| {
            let g = scope.spawn(|| live.turn("G", &gg, gemma, "Write four sentences about winter.", false));
            std::thread::sleep(std::time::Duration::from_millis(300));
            let l = scope.spawn(|| live.turn("L", &ll, lfm, "Name one animal. Reply with one word.", false));
            (g.join().unwrap(), l.join().unwrap())
        });
        let (_, l) = (g.unwrap(), l.unwrap());
        assert!(l.1.contains(&"queued".to_owned()), "the LFM2.5 turn waited for Gemma, then loaded: {:?}", l.1);
        live.rounds_back_to_zero("LFM2.5 while Gemma answered");
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64
}
