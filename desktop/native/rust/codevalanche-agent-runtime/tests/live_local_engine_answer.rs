//! Live proof (check of 1.1.57, 11 Nov 2026), run by hand only:
//! `CV_LIVE_ENGINE=1 cargo test --test live_local_engine_answer -- --ignored --nocapture`.
//! Starts the installed engine-control on a scratch profile and scratch ports,
//! admits a Claude Code run on the local Gemma through `launch::environment`
//! (receipt -> binding -> round), asks Claude Code one question with the env the
//! run gets, and stops everything it started.
use codevalanche_agent_runtime::{
    ports::ModelChoice,
    provider_routes::{
        engine::{self, control::{ControlConfig, EngineControl}},
        launch,
    },
};
use codevalanche_ai_connections::{transport::NativeTransport, Context, SecretCustody};
use serde_json::Value;
use std::{collections::BTreeMap, path::PathBuf, sync::Arc, time::Instant};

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

#[test]
#[ignore = "needs the installed engine and a downloaded local Gemma model (CV_LIVE_ENGINE=1)"]
fn a_local_gemma_answers_a_claude_code_run_through_the_fixed_path() {
    if std::env::var("CV_LIVE_ENGINE").as_deref() != Ok("1") {
        return;
    }
    let started = Instant::now();
    let stamp = || format!("[{:>6.1}s]", started.elapsed().as_secs_f64());
    let profile = PathBuf::from(need("CV_LIVE_PROFILE"));
    std::fs::create_dir_all(&profile).unwrap();
    let resources = PathBuf::from(need("CV_LIVE_RESOURCES"));
    let mut raw: BTreeMap<String, String> = std::env::vars().collect();
    for key in ["CODEVALANCHE_DESKTOP_USER_DATA_DIR", "CODEVALANCHE_MANAGED_ENGINE_PORT", "CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT"] {
        raw.remove(key);
    }
    // Git Bash spells it SYSTEMROOT; a Windows child needs `SystemRoot` to open sockets.
    for (upper, proper) in [("SYSTEMROOT", "SystemRoot"), ("COMSPEC", "ComSpec")] {
        if let Some(value) = raw.remove(upper) {
            raw.entry(proper.into()).or_insert(value);
        }
    }
    let set = |raw: &mut BTreeMap<String, String>, k: &str, v: String| {
        raw.insert(k.into(), v);
    };
    set(&mut raw, "CODEVALANCHE_DESKTOP_USER_DATA_DIR", profile.to_string_lossy().into());
    set(&mut raw, "CODEVALANCHE_MANAGED_ENGINE_PORT", need("CV_LIVE_PORT"));
    set(&mut raw, "CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT", need("CV_LIVE_LLAMA_PORT"));
    set(&mut raw, "CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE", need("CV_LIVE_MODEL_STORE"));
    // The llama-server comes from the profile's verified runtime pack, as in the app.
    set(&mut raw, "CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH", resources.to_string_lossy().into());
    set(&mut raw, "CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE", resources.join("runtime/engine-control/codevalanche-engine-control.exe").to_string_lossy().into());
    set(&mut raw, "CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE", resources.join("runtime/engine-host/codevalanche-engine-host.exe").to_string_lossy().into());

    let transport = Arc::new(NativeTransport::from_environment(&BTreeMap::new()).unwrap());
    let ctx = Context::new(profile.clone(), raw.clone(), now_ms(), transport.clone(), Arc::new(NoCustody)).unwrap();
    let mut config = ControlConfig::new(raw.clone(), profile.clone(), transport);
    config.profile = Some(ctx.clone());
    config.log = Arc::new(|line: &str| eprintln!("[engine-control starter] {line}"));
    let control = Arc::new(EngineControl::new(config));

    let tag = need("CV_LIVE_MODEL");
    let choice = ModelChoice { connection_id: "local".into(), driver_id: engine::DRIVER_ID.into(), model_id: tag.clone(), harness_id: "claude-code".into() };
    let route = launch::route_of("claude-code", engine::DRIVER_ID).expect("the managed engine route");
    eprintln!("{} admitting a Claude Code run on {tag} (engine port {})", stamp(), raw["CODEVALANCHE_MANAGED_ENGINE_PORT"]);
    let admitted = launch::environment(
        route,
        &launch::LaunchInput {
            ctx: &ctx,
            raw_env: &raw,
            choice: &choice,
            workspace_id: "ws-live",
            conversation_id: "conversation-live",
            run_id: "run-live-1",
            request: &Value::Null,
            projects: None,
            starter: control.clone(),
            cancelled: &|| false,
            connections: codevalanche_ai_connections::connections_runtime::RuntimeAuthority::shared(),
            notice: None,
            cache_authority: None,
        },
    );
    let outcome = match admitted {
        Err(error) => Err(format!("admission refused: {} — {}", error.code, error.message)),
        Ok((env, hold)) => {
            let hold = hold.expect("a managed-engine run holds the engine");
            eprintln!(
                "{} admitted: binding engineGeneration={} modelGeneration={} contextWindowTokens={} tag={}",
                stamp(),
                hold.binding.engine_generation,
                hold.binding.model_generation,
                hold.binding.context_window_tokens,
                hold.tag
            );
            let mut keys: Vec<_> = env.keys().filter(|k| k.starts_with("ANTHROPIC") || k.starts_with("CLAUDE")).cloned().collect();
            keys.sort();
            eprintln!("{} run env keys (values not shown): {keys:?}", stamp());
            eprintln!("{} ANTHROPIC_BASE_URL={}", stamp(), env.get("ANTHROPIC_BASE_URL").cloned().unwrap_or_default());
            let claude = need("CV_LIVE_CLAUDE");
            let output = std::process::Command::new(&claude)
                .env_clear()
                .envs(&env)
                .current_dir(&profile)
                .args(["-p", "Reply with one short sentence: what is 2 + 3?", "--model", &tag])
                .output();
            drop(hold);
            eprintln!("{} round released", stamp());
            match output {
                Err(error) => Err(format!("claude did not start: {error}")),
                Ok(out) => {
                    let answer = String::from_utf8_lossy(&out.stdout).trim().to_owned();
                    eprintln!("{} claude exit={:?}", stamp(), out.status.code());
                    eprintln!("{} ANSWER: {answer}", stamp());
                    let err = String::from_utf8_lossy(&out.stderr);
                    if !err.trim().is_empty() {
                        eprintln!("{} claude stderr: {}", stamp(), err.trim().chars().take(600).collect::<String>());
                    }
                    if out.status.success() && !answer.is_empty() { Ok(answer) } else { Err("no answer".into()) }
                }
            }
        }
    };
    eprintln!("{} stopping the engine this test started", stamp());
    control.shutdown();
    eprintln!("{} stopped", stamp());
    outcome.expect("the local model answered");
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64
}
