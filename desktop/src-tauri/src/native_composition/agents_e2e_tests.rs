//! FN-3 end to end: Studio-shaped runs through the production run runtime
//! (`live_owners` -> `compose_runtime`, the real `UpdateAuthorityImpl`, FN-1's
//! registry, FN-2's AI owner, FN-4's conversations) and the real agent
//! ingress, streams included. The provider is a fake Claude Code CLI (a POSIX
//! shell script speaking `stream-json`) launched through the real process
//! helper; its home holds only a synthetic credential, never a real login.
//!
//! The runtime binds process-wide seams (the run host, the journal) that bind
//! once, so every scenario runs inside the one test below. It needs the built
//! process helper: `FN3_AGENT_HELPER` = the absolute path of
//! `codevalanche-agent-process-host` from `desktop/native/rust`, with
//! `codevalanche-process-supervisor` built beside it; without it the test says
//! so and checks nothing else.
use super::*;
use crate::commands::authorities::update::{UpdateAuthorityImpl, UpdateConfig};
use crate::native_route_extensions::agents::AgentIngress;
use crate::proxy::http_ingress::{
    extensions::{ExtensionHandler, ExtensionRequest, StreamFrame},
    session::{AdmittedSession, SessionSource},
};
use codevalanche_projects::registry;
use serde_json::json;
use std::{
    path::Path,
    time::{Duration, Instant},
};

#[cfg(unix)]
#[path = "agents_e2e_default_tests.rs"]
mod default_run;

const ANTHROPIC_ENV_SAMPLE: &str = concat!("sk-ant-", "fixture-not-a-key");
const ANTHROPIC_MANAGED_SAMPLE: &str = concat!("sk-ant-", "managed-not-a-key");
const TENANT: &str = "local-dev";
const USER: &str = "local-user";
const RUNS: &str = "/api/codevalanche-desktop/agent/runs";

/// The fake `claude`: `--version`/`--help` answers, then one `stream-json`
/// turn per user frame. `mode` beside the script picks the turn: `answer`
/// (init, one assistant message, result), `hang` (init, then nothing until
/// the process is stopped), `fail` (a stderr line and exit 3), `gone` (the
/// CLI no longer has the resumed session) or `ratelimit` (init, then the
/// API's 429 as an error result); `engine_dies` and `engine_refuses` are the
/// managed engine's transport retries (L5c). A `--mcp-config` that names a file is
/// captured by launch and argument position; `init-extra` is spliced into the init frame (its
/// `mcp_servers`).
const FAKE_CLAUDE: &str = r#"#!/bin/sh
dir=${0%/*}
case "$1" in
  --version|-v) echo "2.1.200 (Claude Code)"; exit 0 ;;
  --help|-h) echo "Usage: claude [options]"; echo "  --replay-user-messages  Re-emit user messages"; exit 0 ;;
  auth) [ -f "$dir/auth-status.json" ] && cat "$dir/auth-status.json"; exit 0 ;;
esac
# Inventory probes and interactive launches can interleave. Only a user frame
# attributes this launch to a turn. Keep the original argument boundaries.
launch=$(mktemp -d "$dir/launch.XXXXXX") || exit 1
printf '%s\0' "$@" > "$launch/argv"
echo $$ > "$launch/pid"
session=22222222-2222-4222-8222-222222222222
model=fixture-model
mcp=
configs=0
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id|--resume) session=$2; shift ;;
    --model) model=$2; shift ;;
    --mcp-config)
      mcp=$2
      configs=$((configs + 1))
      [ -f "$2" ] && cp "$2" "$launch/mcp-$configs.json"
      shift ;;
  esac
  shift
done
# L5a: the launch environment the CLI was given (synthetic values only).
env | sort > "$launch/env"
turn=0
while IFS= read -r line; do
  case "$line" in
    *'"type":"control_request"'*)
      rest=${line#*\"request_id\":\"}
      id=${rest%%\"*}
      printf '%s\n' "$line" >> "$dir/controls"
      case "$line" in
        *'"subtype":"get_settings"'*)
          settings='{}'
          [ -f "$CLAUDE_CONFIG_DIR/settings.json" ] && settings=$(cat "$CLAUDE_CONFIG_DIR/settings.json")
          printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s","response":{"effective":%s}}}\n' "$id" "$settings"
          continue ;;
      esac
      printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s","response":{}}}\n' "$id"
      ;;
    *'"type":"user"'*)
      turn=$((turn + 1))
      mode=answer
      [ -f "$dir/mode" ] && IFS= read -r mode < "$dir/mode"
      printf '%s\n' "$line" >> "$dir/inputs"
      printf '%s %s %s\n' "$launch" "$turn" "$mode" >> "$dir/turns"
      case "$mode" in
        fail) echo "fixture provider failure" >&2; exit 3 ;;
        gone) echo "No conversation found with session ID: $session" >&2; exit 1 ;;
      esac
      extra=
      [ -f "$dir/init-extra" ] && IFS= read -r extra < "$dir/init-extra"
      printf '{"type":"system","subtype":"init","session_id":"%s","model":"%s"%s}\n' "$session" "$model" "$extra"
      [ "$mode" = hang ] && continue
      # L5c: the managed engine stops answering (once `go` exists), or refuses for good.
      if [ "$mode" = engine_dies ]; then
        while [ ! -f "$dir/go" ]; do sleep 0.05; done
        printf '{"type":"system","subtype":"api_retry","attempt":2,"error":"connection refused","session_id":"%s"}\n' "$session"
        continue
      fi
      if [ "$mode" = engine_refuses ]; then
        printf '{"type":"system","subtype":"api_retry","attempt":1,"error_status":400,"error":"context too long","session_id":"%s"}\n' "$session"
        continue
      fi
      if [ "$mode" = ratelimit ]; then
        printf '{"type":"result","subtype":"success","is_error":true,"result":"API Error: 429 Rate limit reached for requests","session_id":"%s","num_turns":1}\n' "$session"
        continue
      fi
      case "$mode" in edit*) printf 'edit %s' "$turn" > note.txt ;; esac
      # A background command of the agent's: it writes after the answer, once `go` exists.
      if [ "$mode" = edit_background ]; then
        printf '{"type":"system","subtype":"task_started","session_id":"%s","task_id":"bash_1","tool_use_id":"toolu_1","description":"build","task_type":"local_bash","is_backgrounded":true}\n' "$session"
        ( while [ ! -f "$dir/go" ]; do sleep 0.05; done; printf background > note.txt; sleep 30 ) </dev/null >/dev/null 2>&1 &
      fi
      if [ "$mode" = peer ]; then
        IFS= read -r node < "$dir/node"
        "$node" "$dir/peer-client.mjs" "$mcp" "$dir" > "$dir/peer-client.log" 2>&1
      fi
      if [ "$mode" = write_tool ]; then
        printf '{"type":"assistant","session_id":"%s","message":{"id":"fixture-write-%s","model":"%s","content":[{"type":"tool_use","id":"toolu_%s","name":"Write","input":{"file_path":"kept.txt","content":"changed"}}]}}\n' "$session" "$turn" "$model" "$turn"
        echo changed > kept.txt
        printf '{"type":"user","session_id":"%s","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_%s","content":"done"}]}}\n' "$session" "$turn"
      fi
      if [ "$mode" = command ]; then
        # A command that changes files itself: no Write or Edit tool names them.
        printf '{"type":"assistant","session_id":"%s","message":{"id":"fixture-command-%s","model":"%s","content":[{"type":"tool_use","id":"toolu_%s","name":"Bash","input":{"command":"sh generate.sh"}}]}}\n' "$session" "$turn" "$model" "$turn"
        n=0
        while [ $n -lt 20 ]; do n=$((n + 1)); echo "generated $n" > "made-$n.txt"; done
        echo changed > kept.txt
        printf '{"type":"user","session_id":"%s","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_%s","content":"done"}]}}\n' "$session" "$turn"
      fi
      printf '{"type":"assistant","session_id":"%s","message":{"id":"fixture-message-%s","model":"%s","content":[{"type":"text","text":"Fixture answer %s"}]}}\n' "$session" "$turn" "$model" "$turn"
      printf '{"type":"result","subtype":"success","is_error":false,"result":"Fixture answer %s","session_id":"%s","num_turns":1,"usage":{"input_tokens":1,"output_tokens":2}}\n' "$turn" "$session"
      ;;
  esac
done
"#;

/// The fake CLI's MCP client for `peer` mode: it starts the server the run's
/// `--mcp-config` names (the bridge, with its own environment), speaks MCP
/// to it over stdio as Claude Code does (initialize, tools/list, tools/call
/// `codevalanche_send_message` to the conversation in `peer-target`), and
/// writes what it got to `peer-result.json`.
const PEER_CLIENT: &str = r#"import { spawn } from "node:child_process"
import fs from "node:fs"
const [config, dir] = process.argv.slice(2)
const servers = JSON.parse(fs.readFileSync(config, "utf8")).mcpServers
const [name, server] = Object.entries(servers)[0]
const child = spawn(server.command, server.args ?? [], { env: { ...process.env, ...server.env }, stdio: ["pipe", "pipe", "inherit"] })
const target = fs.readFileSync(`${dir}/peer-target`, "utf8").trim()
const waiting = new Map()
let buffered = ""
child.stdout.on("data", chunk => {
  buffered += chunk
  let at
  while ((at = buffered.indexOf("\n")) >= 0) {
    const line = buffered.slice(0, at); buffered = buffered.slice(at + 1)
    if (!line.trim()) continue
    const message = JSON.parse(line)
    waiting.get(message.id)?.(message); waiting.delete(message.id)
  }
})
const ask = (id, method, params) => new Promise(resolve => { waiting.set(id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n") })
const timer = setTimeout(() => { fs.writeFileSync(`${dir}/peer-result.json`, JSON.stringify({ error: "timeout" })); process.exit(2) }, 30000)
await ask(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } })
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n")
const list = await ask(2, "tools/list", {})
const call = await ask(3, "tools/call", { name: "codevalanche_send_message", arguments: { conversationId: `codevalanche://conversation/${target}`, message: "Use the new token." } })
fs.writeFileSync(`${dir}/peer-result.json`, JSON.stringify({ server: name, list, call }))
clearTimeout(timer)
child.stdin.end()
child.kill()
"#;

fn now_iso() -> String {
    iso_now()
}

/// The helper beside the test executable, where `helper_path` looks for it.
fn install_helper() -> Option<()> {
    let built = PathBuf::from(std::env::var_os("FN3_AGENT_HELPER")?);
    let target = agents_owners_plans_helper();
    if std::fs::read(&target).ok() != std::fs::read(&built).ok() {
        std::fs::copy(&built, &target).expect("helper beside the test executable");
    }
    // The turn supervisor is built into the same target directory.
    let supervisor = built.with_file_name(if cfg!(windows) {
        "codevalanche-process-supervisor.exe"
    } else {
        "codevalanche-process-supervisor"
    });
    assert!(supervisor.is_file(), "build codevalanche-process-supervisor beside the helper");
    let _ = crate::commands::authorities::update::agent_turn_custody_control::TEST_TURN_GUARDIAN.set(supervisor);
    Some(())
}
fn agents_owners_plans_helper() -> PathBuf {
    super::super::agents_owners_plans::helper_path()
}

struct World {
    _temp: tempfile::TempDir,
    values: BTreeMap<String, String>,
    fake_dir: PathBuf,
    journal: PathBuf,
    ingress: AgentIngress,
    /// The runtime, unless it was published as the process's composed one
    /// (`composed_runtime()`, which our own tools call back into).
    composed: Option<ComposedRuntime>,
    workspace: String,
    root: PathBuf,
    /// The Anthropic API-key route's model choice.
    choice: Value,
    /// The DeepSeek gateway route's (Claude Code over DeepSeek's endpoint).
    gateway_choice: Value,
    /// The LM Studio route's (Claude Code over a loopback server).
    local_choice: Value,
    /// The fake loopback server's port, and every request line it has answered.
    local_port: u16,
    local_requests: Arc<std::sync::Mutex<Vec<String>>>,
    /// FN-2's owner, told when the person changes Settings.
    connections: Arc<codevalanche_ai_connections::domain::AiConnections>,
    /// L5c: the managed engine's route (`creator-local`), and the fake engine.
    engine_choice: Value,
    engine: FakeEngine,
}

/// Claude Code is refused on a window too small for its own prompt and tools (39,936 here).
const ENGINE_WINDOW: u64 = 65_536;
const ENGINE_TOKEN: &str = "synthetic-engine-token-e2e";
const ENGINE_IDENTITY_KEY: &str = "synthetic-identity-key-for-the-e2e-engine-001";
const ENGINE_LEASE: &str = "synthetic-lease-token-e2e";
const ENGINE_TAG: &str = "deepseek-r1:14b";

/// L5c: a managed engine on a loopback port, as engine-control serves it: the
/// lock's owner (its authenticated health matches the lock, so the shell's
/// starter adopts it), the served tags, the runtime status with the model
/// loaded, and the round RPC. While `alive` is false it answers nothing.
#[derive(Clone)]
struct FakeEngine {
    port: u16,
    alive: Arc<std::sync::atomic::AtomicBool>,
    requests: Arc<std::sync::Mutex<Vec<String>>>,
}
impl FakeEngine {
    fn seen(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }
    fn set_alive(&self, alive: bool) {
        self.alive.store(alive, std::sync::atomic::Ordering::SeqCst);
    }
}
fn fake_engine(engine_root: &Path) -> FakeEngine {
    use std::io::{BufRead, BufReader, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let lock = json!({"pid": 4242, "port": port, "token": ENGINE_TOKEN, "startedAt": now_iso(), "engineName": "node-llama-cpp",
        "script": "engine-control", "generation": 3, "processStartedAtMs": 1_700_000_000_000u64, "executable": "/synthetic/engine-control",
        "executableIdentity": "100:200"});
    std::fs::create_dir_all(engine_root).unwrap();
    std::fs::write(engine_root.join("engine.lock"), serde_json::to_vec(&lock).unwrap()).unwrap();
    codevalanche_loopback_http::proof::register_key(port, ENGINE_IDENTITY_KEY);
    let engine = FakeEngine { port, alive: Arc::new(std::sync::atomic::AtomicBool::new(true)), requests: Arc::default() };
    let serving = engine.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let engine = serving.clone();
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    return;
                }
                let (mut length, mut authed, mut challenge) = (0usize, false, None::<String>);
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
                        break;
                    }
                    let lower = header.to_ascii_lowercase();
                    if let Some(value) = lower.strip_prefix("content-length:") {
                        length = value.trim().parse().unwrap_or(0);
                    }
                    if let Some(value) = lower.strip_prefix("x-codevalanche-engine-token:") {
                        authed = value.trim() == ENGINE_TOKEN;
                    }
                    if let Some(value) = lower.strip_prefix("x-codevalanche-engine-health-challenge:") {
                        challenge = Some(value.trim().to_owned());
                    }
                }
                // A live engine answers an identity challenge with its proof (not one of the run's requests).
                if let (Some(challenge), true) = (&challenge, engine.alive.load(std::sync::atomic::Ordering::SeqCst)) {
                    codevalanche_loopback_http::proof::register_key(engine.port, ENGINE_IDENTITY_KEY);
                    let proof = codevalanche_loopback_http::proof::proof(ENGINE_IDENTITY_KEY, challenge);
                    let body = r#"{"error":"engine_unauthorized"}"#;
                    let mut stream = stream;
                    let _ = write!(stream, "HTTP/1.1 401 X\r\nContent-Type: application/json\r\nx-codevalanche-engine-health-proof: {proof}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                    return;
                }
                let mut body = vec![0u8; length];
                let _ = reader.read_exact(&mut body);
                let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                let request = line.split(' ').take(2).collect::<Vec<_>>().join(" ");
                engine.requests.lock().unwrap().push(request.clone());
                if !engine.alive.load(std::sync::atomic::Ordering::SeqCst) {
                    return;
                }
                let binding = json!({"engineGeneration": 3, "modelGeneration": 7, "planVersion": "a".repeat(64), "contextWindowTokens": ENGINE_WINDOW});
                let (status, answer) = match request.as_str() {
                    "GET /api/tags" => (200, json!({"models": [{"name": ENGINE_TAG}]})),
                    "GET /api/health" if !authed => (401, json!({"error": "engine_unauthorized"})),
                    "GET /api/health" => (200, json!({"ok": true, "engineName": "node-llama-cpp", "pid": 4242, "generation": 3,
                        "processStartedAtMs": 1_700_000_000_000u64, "executable": "/synthetic/engine-control", "executableIdentity": "100:200"})),
                    _ if !authed => (401, json!({"error": "engine_unauthorized"})),
                    "GET /api/runtime/status" => (200, json!({"runtime": {"status": "ready", "tag": ENGINE_TAG, "modelReady": true, "generation": 3,
                        "modelGeneration": 7, "planVersion": "a".repeat(64), "contextWindowTokens": ENGINE_WINDOW, "planInputsCurrent": true}})),
                    "POST /api/runtime/round/acquire" => (200, json!({"ok": true, "acquisitionId": body["acquisitionId"], "leaseToken": ENGINE_LEASE,
                        "instanceBinding": binding, "modelId": ENGINE_TAG, "artifactSha256": "c".repeat(64)})),
                    "POST /api/runtime/round/release" => (200, json!({"ok": true, "acquisitionId": body["acquisitionId"], "released": true})),
                    _ => (404, json!({})),
                };
                let answer = answer.to_string();
                let mut stream = stream;
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                    answer.len()
                );
            });
        }
    });
    engine
}

/// A loopback OpenAI-compatible server that lists one loaded model and refuses
/// the protocol probes the way a server that implements them does (an invalid
/// `model` is a 400 `invalid_request_error`). It answers until the process ends.
fn fake_local_server() -> (u16, Arc<std::sync::Mutex<Vec<String>>>) {
    use std::io::{BufRead, BufReader, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = Arc::clone(&requests);
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let seen = Arc::clone(&seen);
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    return;
                }
                let mut length = 0usize;
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
                        break;
                    }
                    if let Some(value) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = value.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0u8; length];
                let _ = reader.read_exact(&mut body);
                let request = line.trim().to_owned();
                seen.lock().unwrap().push(request.clone());
                let (status, answer) = match request.split(' ').take(2).collect::<Vec<_>>().as_slice() {
                    ["GET", path] if path.ends_with("/v1/models") => {
                        (200, r#"{"data":[{"id":"local-model","loaded_context_length":8192,"load_id":"load-1"}]}"#)
                    }
                    ["POST", path] if path.ends_with("/v1/messages") || path.ends_with("/v1/responses") => {
                        (400, r#"{"error":{"type":"invalid_request_error","message":"model must be a string"}}"#)
                    }
                    _ => (404, "{}"),
                };
                let mut stream = stream;
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                    answer.len()
                );
            });
        }
    });
    (port, requests)
}

fn set_mode(world: &World, mode: &str) {
    std::fs::write(world.fake_dir.join("mode"), format!("{mode}\n")).unwrap();
}

#[cfg(unix)]
fn write_fake_claude(dir: &Path) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(dir).unwrap();
    let path = dir.join("claude");
    std::fs::write(&path, FAKE_CLAUDE).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

/// A synthetic Claude credential and FN-2's verification record for it, as a
/// completed sign-in leaves them: no token in it is real.
fn synthetic_claude_sign_in(context: &codevalanche_ai_connections::Context, home: &Path) {
    let claude_home = home.join(".claude");
    std::fs::create_dir_all(&claude_home).unwrap();
    let credential = claude_home.join(".credentials.json");
    std::fs::write(
        &credential,
        r#"{"claudeAiOauth":{"accessToken":"fixture-not-a-token","refreshToken":"fixture-not-a-token","expiresAt":4102444800000,"scopes":["user:inference"]}}"#,
    )
    .unwrap();
    let fingerprint = codevalanche_ai_connections::accounts::claude::fingerprint(&credential).expect("fingerprint");
    let marker = codevalanche_ai_connections::accounts::claude::marker_path(context, &claude_home);
    std::fs::create_dir_all(marker.parent().unwrap()).unwrap();
    std::fs::write(
        &marker,
        serde_json::to_vec(&json!({
            "version": 2,
            "authorityEpoch": null,
            "credentialPath": credential.to_str().unwrap(),
            "credentialFingerprint": fingerprint,
            "checkedAt": now_iso(),
            "state": "verified",
        }))
        .unwrap(),
    )
    .unwrap();
}

impl World {
    fn runtime(&self) -> Arc<NativeRuntime> {
        self.composed.as_ref().map(|c| c.runtime.clone()).or_else(composed_runtime).expect("a runtime")
    }
}

fn world() -> World {
    world_with(false)
}

/// `publish`: the runtime becomes the process's composed one, as at boot,
/// so a run is offered our own tools (messaging, wake-ups).
fn world_with(publish: bool) -> World {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let (profile, workspaces, home) = (base.join("profile"), base.join("workspaces"), base.join("home"));
    for dir in [&profile, &workspaces, &home] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let fake_dir = base.join("fake-cli");
    let fake = write_fake_claude(&fake_dir);
    let journal = profile.join("agent-events-v2");
    let text = |p: &Path| p.to_string_lossy().into_owned();
    // FN-3 is held on Node in release builds; the test sets it as a developer would.
    let defaults = crate::native_defaults::ENABLED.iter().chain(crate::native_defaults::HELD);
    let mut values: BTreeMap<String, String> =
        defaults.map(|flag| ((*flag).into(), "1".into())).collect();
    for (key, value) in [
        ("CODEVALANCHE_IDENTITY_ADAPTER", "desktop-cookie".to_owned()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", text(&profile)),
        ("CODEVALANCHE_WORKSPACE_ROOT", text(&workspaces)),
        ("CODEVALANCHE_NATIVE_FN4_HOME_DIR", text(&home)),
        ("HOME", text(&home)),
        ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", "fn3-e2e-launch-token".into()),
        ("CODEVALANCHE_DESKTOP_ADMISSION_SECRET", "fn3-e2e-admission-secret".into()),
        ("CODEVALANCHE_DESKTOP_CURRENT_VERSION", "1.1.0".into()),
        ("CODEVALANCHE_NATIVE_IMPORT_SYNC_OWNER", "rust".into()),
        ("NODE_ENV", "production".into()),
        ("CODEVALANCHE_NATIVE_FN4_WORKING_DIRECTORY", text(&home)),
        ("CODEVALANCHE_AGENT_EVENT_LOG_ROOT", text(&journal)),
        ("CODEVALANCHE_CLAUDE_CLI_PATH", text(&fake)),
        // A synthetic key for the API-key route; the fake CLI never sends it.
        ("ANTHROPIC_API_KEY", ANTHROPIC_ENV_SAMPLE.into()),
        // L5a: a synthetic DeepSeek key for the gateway route, and the person's
        // own variables a gateway child must still carry (their terminal's).
        ("DEEPSEEK_API_KEY", "sk-ds-fixture-not-a-key".into()),
        ("OPENAI_API_KEY", "sk-oai-person-not-a-key".into()),
        ("MY_OWN_VARIABLE", "mine".into()),
        // L5g: the person's own ZCode install and its Coding Plan sign-in (scenario 12).
        ("CODEVALANCHE_ZCODE_CLI_PATH", text(&base.join("zcode-app/resources/glm/zcode.cjs"))),
        ("CODEVALANCHE_ZCODE_PROVIDER_CONFIG_PATH", text(&base.join("zcode-home/config.json"))),
        // The shell's declaration of the keys the app loaded (R05): a gateway
        // child never carries those the launch did not select.
        (
            "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA",
            r#"{"v":1,"added":["ANTHROPIC_API_KEY","DEEPSEEK_API_KEY"],"original":{}}"#.into(),
        ),
    ] {
        values.insert(key.into(), value);
    }
    // L5a: the person's own LM Studio, on a loopback port.
    let (local_port, local_requests) = fake_local_server();
    // L5c: the managed engine, already running; the models route lists its tags.
    let engine = fake_engine(&profile.join("codevalanche-engine"));
    values.insert("CODEVALANCHE_MANAGED_ENGINE_PORT".into(), engine.port.to_string());
    values.insert("CODEVALANCHE_DESKTOP_LOCAL_AI_BASE_URL".into(), format!("http://127.0.0.1:{}", engine.port));
    // The Anthropic API-key provider switched on in the person's settings.
    let mut settings = codevalanche_ai_connections::json_compat::to_host(&codevalanche_ai_connections::defaults::desktop_settings());
    for provider in settings["providers"].as_array_mut().unwrap() {
        for (id, secret) in [("anthropic", "ANTHROPIC_API_KEY"), ("deepseek", "DEEPSEEK_API_KEY")] {
            if provider["providerId"] == id {
                provider["enabled"] = json!(true);
                provider["activation"] = json!("enabled");
                provider["secretRef"] = json!({"secretName": secret});
            }
        }
        if provider["providerId"] == "lmstudio" {
            provider["baseUrlOverride"] = json!(format!("http://127.0.0.1:{local_port}"));
        }
    }
    std::fs::write(profile.join("settings.json"), serde_json::to_vec(&settings).unwrap()).unwrap();
    // FN-2's owner, as the runtime's `ai` slot reads it.
    let (connections, context) = super::super::agents_owners_ai::connections(&values).expect("FN-2 owner");
    let context = super::super::agents_owners_ai::explicit_homes(context).unwrap();
    synthetic_claude_sign_in(&context, &home);
    let models = connections
        .handle(
            &context,
            &codevalanche_ai_connections::Request::new(
                "GET",
                "/api/codevalanche-desktop/models",
                codevalanche_ai_connections::json_compat::from_host(&Value::Null),
            ),
        )
        .expect("models route");
    let models: Value = serde_json::from_slice(&models.body).unwrap();
    // The answer carries the configured-connection inventory, never its failure marker.
    assert!(models.get("configuredConnectionInventoryError").is_none(), "{}", models["configuredConnectionInventoryError"]);
    assert_eq!(models["configuredConnectionInventory"]["schemaVersion"], 1);
    let offered = |driver: &str| {
        models["models"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|row| row["modelChoice"]["harnessId"] == "claude-code" && row["modelChoice"]["driverId"] == driver)
            .map(|row| row["modelChoice"].clone())
            .unwrap_or_else(|| panic!("a Claude Code model over {driver} is offered: {}", models["connections"]))
    };
    // The subscription route (`anthropic-cli`) refuses at plan time until its
    // credential scope is ported (`agents_owners_plans`), so the run goes over
    // the API-key route.
    let choice = offered("anthropic");
    let gateway_choice = offered("deepseek");
    let local_choice = offered("lmstudio");
    let engine_choice = offered("creator-local");

    let owners = live_owners(&values);
    assert_eq!(owners.missing(), Vec::<&str>::new());
    let composed = compose_runtime(owners).expect("the run runtime composes");
    // `register_all`'s half: the one update authority, bound to the journal.
    super::super::agents_owners_host::bind_store(composed.runtime.store.clone());
    let update = Arc::new(UpdateAuthorityImpl::new(UpdateConfig {
        proxy_origin: String::new(),
        user_data_path: profile.clone(),
        current_version: "1.1.0".into(),
        handoff: None,
    }));
    update.set_activity_for_test(json!({"activeTaskCount":0,"claims":[],"kinds":[],"owners":[]}));
    assert_eq!(update.register_backend_generation("4c2a7e8e-2b65-4f0b-9a55-5d1a9d0f6e21")["ok"], true);
    assert!(super::super::agents_owners_host::bind_update_authority(&update));

    let ctx = ProjectsContext {
        storage_root: workspaces.clone(),
        profile_dir: profile.clone(),
        home_dir: home.clone(),
        tenant_id: TENANT.into(),
        owner_id: USER.into(),
        now: now_iso(),
        authorization: None,
    };
    let made = registry::handle(&ctx, "POST", None, &BTreeMap::new(), &json!({"name":"FN-3 end to end"})).unwrap();
    let workspace = made["workspace"]["id"].as_str().unwrap().to_owned();
    let root = PathBuf::from(made["workspace"]["rootDir"].as_str().unwrap());
    let ingress = AgentIngress::new(
        ProjectsContext { tenant_id: String::new(), owner_id: String::new(), now: String::new(), ..ctx },
        Arc::new(runtime_tier(&composed)),
    );
    let composed = if publish {
        assert!(super::publish_composed_for_test(composed), "first publish in this process");
        None
    } else {
        Some(composed)
    };
    World { _temp: temp, values, fake_dir, journal, ingress, composed, workspace, root, choice, gateway_choice, local_choice, local_port, local_requests, connections, engine_choice, engine }
}

struct Reply {
    status: u16,
    body: Value,
    /// The streamed body, for an event stream.
    frames: String,
}

fn session() -> AdmittedSession {
    AdmittedSession {
        tenant_id: TENANT.into(),
        user_id: USER.into(),
        provider: "local-dev".into(),
        source: SessionSource::LocalDev,
        jti: "fn3-e2e-jti".into(),
        issued_at_ms: 0,
        expires_at_ms: i64::MAX,
        source_version: None,
        account_subject: None,
    }
}

/// One request through the ingress as the proxy sends it: the stream entry
/// first, then the plain one. A stream is read to its end (or `limit`).
fn call(world: &World, method: &str, target: &str, body: Option<Value>, limit: Duration) -> Reply {
    let method = ::http::Method::from_bytes(method.as_bytes()).unwrap();
    let uri: ::http::Uri = target.parse().unwrap();
    let mut headers = ::http::HeaderMap::new();
    headers.insert("content-type", "application/json".parse().unwrap());
    let bytes = body.map(|body| serde_json::to_vec(&body).unwrap()).unwrap_or_default();
    let session = session();
    assert!(world.ingress.matches(uri.path()), "{target} is answered natively");
    let request = ExtensionRequest { method: &method, uri: &uri, headers: &headers, action: "", session: &session, body: &bytes };
    let (response, stream) = match world.ingress.serve_stream(&request) {
        Some(streamed) => streamed.unwrap_or_else(|reason| panic!("{target} relayed: {reason}")),
        None => (world.ingress.serve(&request).unwrap_or_else(|reason| panic!("{target} relayed: {reason}")), None),
    };
    let mut frames = String::new();
    if let Some(mut stream) = stream {
        let deadline = Instant::now() + limit;
        loop {
            match stream.next_frame(Duration::from_millis(100)) {
                StreamFrame::Data(bytes) => frames.push_str(&String::from_utf8(bytes).unwrap()),
                StreamFrame::Pending if Instant::now() < deadline => {}
                StreamFrame::Pending => panic!("{target}: the stream did not end within {limit:?}:\n{frames}"),
                StreamFrame::End => break,
            }
        }
    }
    let body = if response.body.is_empty() { Value::Null } else { serde_json::from_slice(&response.body).unwrap() };
    Reply { status: response.status, body, frames }
}
fn post(world: &World, target: &str, body: Value) -> Reply {
    call(world, "POST", target, Some(body), Duration::from_secs(60))
}
fn get(world: &World, target: &str) -> Reply {
    call(world, "GET", target, None, Duration::from_secs(60))
}

/// The SSE frames of a stream, as (event, data).
fn events(frames: &str) -> Vec<(String, Value)> {
    frames
        .split("\n\n")
        .filter_map(|frame| {
            let mut event = "message".to_owned();
            let mut data = String::new();
            for line in frame.lines() {
                if let Some(value) = line.strip_prefix("event: ") {
                    event = value.to_owned();
                } else if let Some(value) = line.strip_prefix("data: ") {
                    data.push_str(value);
                }
            }
            (!data.is_empty()).then(|| (event, serde_json::from_str(&data).unwrap_or(Value::String(data))))
        })
        .collect()
}

/// `POST /runs` then `POST /runs/{id}/input` (`external_agent.run`), as the
/// Studio's chat does before it opens the run stream.
fn start(world: &World, conversation: Option<&str>, key: &str, prompt: &str) -> (String, String) {
    start_with(world, conversation, key, prompt, json!({}))
}
/// `start` with more `external_agent.run` input (attachments, folders).
fn start_with(world: &World, conversation: Option<&str>, key: &str, prompt: &str, extra: Value) -> (String, String) {
    start_on(world, &world.choice, conversation, key, prompt, extra)
}
/// `start_with` over a given model choice (a route of its own).
fn start_on(world: &World, choice: &Value, conversation: Option<&str>, key: &str, prompt: &str, extra: Value) -> (String, String) {
    let mut workspace = json!({"id": world.workspace, "rootRef": format!("local:{}", world.root.display())});
    if let Some(conversation) = conversation {
        workspace["conversationId"] = json!(conversation);
    }
    let selected = format!(
        "{}:{}",
        choice["harnessId"].as_str().unwrap_or("claude-code"),
        choice["modelId"].as_str().unwrap_or("codevalanche-harness-default")
    );
    let started = post(
        world,
        RUNS,
        json!({
            "id": format!("req_{key}"),
            "admissionKey": key,
            "acceptedPrompt": prompt,
            "goal": prompt,
            "workspace": workspace,
            "engine": {"selectedModelId": selected, "source": "manual", "modelChoice": choice},
        }),
    );
    assert_eq!(started.status, 200, "start: {}", started.body);
    assert_eq!(started.body["ok"], true, "start: {}", started.body);
    let run = started.body["runId"].as_str().unwrap().to_owned();
    let conversation = started.body["state"]["workspace"]["conversationId"].as_str().unwrap().to_owned();
    let mut tool_input = json!({
        "workspaceRoot": world.root.to_str().unwrap(),
        "selectedModelId": selected,
        "prompt": prompt,
        "displayPrompt": prompt,
        "modelChoice": choice,
    });
    for (k, v) in extra.as_object().into_iter().flatten() {
        tool_input[k] = v.clone();
    }
    let input = post(
        world,
        &format!("{RUNS}/{run}/input"),
        json!({
            "id": format!("req_tool_{key}"),
            "capabilityId": "external_agent.run",
            "providerId": "external-agent",
            "toolCallId": format!("tool_{key}"),
            "toolInput": tool_input,
        }),
    );
    assert_eq!(input.status, 200, "input: {}", input.body);
    assert_eq!(input.body["ok"], true, "input: {}", input.body);
    (run, conversation)
}

fn state(world: &World, run: &str) -> Value {
    let reply = get(world, &format!("{RUNS}/{run}"));
    assert_eq!(reply.status, 200, "state: {}", reply.body);
    reply.body["state"].clone()
}

fn fn4(world: &World) -> codevalanche_conversations::Context {
    codevalanche_conversations::Context::new(ProjectsContext {
        storage_root: PathBuf::from(&world.values["CODEVALANCHE_WORKSPACE_ROOT"]),
        profile_dir: PathBuf::from(&world.values["CODEVALANCHE_DESKTOP_USER_DATA_DIR"]),
        home_dir: PathBuf::from(&world.values["HOME"]),
        tenant_id: TENANT.into(),
        owner_id: USER.into(),
        now: now_iso(),
        authorization: Some(Arc::new(super::super::projects_owners::LocalDevWorkspaceAuthorization)),
    })
}

/// One accepted user frame, even when the process lives across turns.
struct CliTurn {
    launch: PathBuf,
    number: usize,
    args: Vec<String>,
}

impl CliTurn {
    fn values(&self, flag: &str) -> Vec<&str> {
        self.args.iter().enumerate().filter(|(_, arg)| *arg == flag).map(|(i, _)| self.args[i + 1].as_str()).collect()
    }

    fn option(&self, flag: &str) -> &str {
        let values = self.values(flag);
        assert_eq!(values.len(), 1, "expected exactly one {flag}");
        assert!(!values[0].is_empty());
        values[0]
    }

    fn session(&self) -> &str {
        if self.args.iter().any(|arg| arg == "--resume") {
            assert!(self.values("--session-id").is_empty());
            self.option("--resume")
        } else {
            self.option("--session-id")
        }
    }

    fn env(&self) -> BTreeMap<String, String> {
        std::fs::read_to_string(self.launch.join("env")).unwrap().lines()
            .filter_map(|line| line.split_once('=')).map(|(k, v)| (k.to_owned(), v.to_owned())).collect()
    }
}

fn turn_count(dir: &Path) -> usize {
    match std::fs::read_to_string(dir.join("turns")) {
        Ok(log) => log.lines().count(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
        Err(e) => panic!("read CLI turns: {e}"),
    }
}

fn only_turn(world: &World, before: usize, mode: &str) -> CliTurn {
    let log = std::fs::read_to_string(world.fake_dir.join("turns")).unwrap();
    assert_eq!(log.lines().count(), before + 1, "expected exactly one new user frame");
    let mut fields = log.lines().last().unwrap().rsplitn(3, ' ');
    assert_eq!(fields.next(), Some(mode));
    let number = fields.next().unwrap().parse().unwrap();
    let launch = PathBuf::from(fields.next().unwrap());
    assert_eq!(launch.parent(), Some(world.fake_dir.as_path()));
    let argv = std::fs::read_to_string(launch.join("argv")).unwrap();
    let args = argv.split_terminator('\0').map(str::to_owned).collect();
    CliTurn { launch, number, args }
}

fn stream_turn(world: &World, run: &str, mode: &str) -> (Value, CliTurn) {
    let before = turn_count(&world.fake_dir);
    let response = post(world, &format!("{RUNS}/{run}/run/stream"), json!({}));
    assert_eq!(response.status, 200);
    let finished = settle(world, run, terminal);
    (finished, only_turn(world, before, mode))
}

/// Retire the idle process through the same owner as conversation close.
/// The stored session must survive for the next process to resume.
fn close_idle_agent(world: &World, conversation: &str) {
    let context = codevalanche_agent_runtime::AgentContext {
        projects: fn4(world).projects,
        request_id: format!("conversation-closed-{conversation}"),
        now: now_iso(),
    };
    assert_eq!(world.runtime().cancel_conversation_runs(&context, &world.workspace, conversation, "user"), 0);
}

/// The user frames the fake CLI received, in order.
fn cli_inputs(world: &World) -> Vec<Value> {
    std::fs::read_to_string(world.fake_dir.join("inputs"))
        .unwrap_or_default()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn messages(world: &World, conversation: &str) -> Vec<Value> {
    let ctx = codevalanche_conversations::Context::new(ProjectsContext {
        storage_root: PathBuf::from(&world.values["CODEVALANCHE_WORKSPACE_ROOT"]),
        profile_dir: PathBuf::from(&world.values["CODEVALANCHE_DESKTOP_USER_DATA_DIR"]),
        home_dir: PathBuf::from(&world.values["HOME"]),
        tenant_id: TENANT.into(),
        owner_id: USER.into(),
        now: now_iso(),
        authorization: Some(Arc::new(super::super::projects_owners::LocalDevWorkspaceAuthorization)),
    });
    codevalanche_conversations::messages::list(&ctx, &world.workspace, conversation)
        .unwrap()
        .into_iter()
        .map(|message| serde_json::to_value(message).unwrap())
        .collect()
}

/// Waits until the run's state satisfies `done`.
fn settle(world: &World, run: &str, done: impl Fn(&Value) -> bool) -> Value {
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let current = state(world, run);
        if done(&current) {
            return current;
        }
        assert!(Instant::now() < deadline, "run {run} did not settle: {current}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn terminal(state: &Value) -> bool {
    matches!(state["status"].as_str(), Some("finished" | "failed" | "cancelled" | "interrupted"))
}

/// A shared journal can contain many runs. The id and the evidence must
/// belong to the same event. Secret checks still cover every journal file.
fn journal_contains(dir: &Path, matches: &impl Fn(&str) -> bool) -> bool {
    std::fs::read_dir(dir).unwrap().any(|entry| {
        let path = entry.unwrap().path();
        if path.is_dir() {
            return journal_contains(&path, matches);
        }
        let bytes = std::fs::read(path).unwrap();
        matches(&String::from_utf8_lossy(&bytes))
    })
}

fn journal_mentions(world: &World, run: &str, needle: &str) -> bool {
    journal_contains(&world.journal, &|text| {
        text.lines().any(|line| {
            line.contains(needle) && serde_json::from_str::<Value>(line).is_ok_and(|event| event["runId"] == run)
        })
    })
}

fn assert_not_logged(world: &World, secret: &str) {
    assert!(!journal_contains(&world.journal, &|text| text.contains(secret)), "a credential reached the journal");
}

const CHILD: &str = "FN3_E2E_CHILD";

#[cfg(unix)]
#[test]
fn a_studio_run_goes_end_to_end_through_the_production_owners() {
    if install_helper().is_none() {
        eprintln!("FN3_AGENT_HELPER is not set: build codevalanche-agent-process-host and set it to run the FN-3 end-to-end test");
        return;
    }
    // The run host, journal and turn guardian bind process-wide (first bind
    // wins), so the run goes in a child test process and leaves this one's
    // owners unbound for the tests that expect them so.
    if std::env::var_os(CHILD).is_none() {
        let name = "native_composition::agents::e2e_tests::a_studio_run_goes_end_to_end_through_the_production_owners";
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture", "--test-threads=1"])
            .env(CHILD, "1")
            .status()
            .expect("child test process");
        assert!(status.success(), "the end-to-end run failed in its child process");
        return;
    }
    let world = world();

    // 1. A first prompt: a new conversation, the run streamed to completion.
    set_mode(&world, "answer");
    let (run, conversation) = start(&world, None, "e2e-first", "Say hello");
    let streamed = post(&world, &format!("{RUNS}/{run}/run/stream"), json!({"id":"req_stream_first"}));
    assert_eq!(streamed.status, 200, "stream: {}", streamed.body);
    let frames = events(&streamed.frames);
    let last = frames.last().unwrap_or_else(|| panic!("no frames: {}", streamed.frames));
    assert_eq!(last.0, "final_response", "{}", streamed.frames);
    let finished = settle(&world, &run, terminal);
    assert_eq!(finished["status"], "finished", "{finished}");
    let transcript = messages(&world, &conversation);
    assert!(
        transcript.iter().any(|m| m["role"] == "assistant" && m.to_string().contains("Fixture answer 1")),
        "the answer lands in the conversation: {transcript:?}"
    );
    assert!(journal_mentions(&world, &run, "run.completed") || journal_mentions(&world, &run, "completed"));
    // F-9: the ratified binding is remembered for the models route.
    let profile = PathBuf::from(&world.values["CODEVALANCHE_DESKTOP_USER_DATA_DIR"]);
    let remembered: Value = serde_json::from_str(&std::fs::read_to_string(profile.join("harness-choices.json")).unwrap()).unwrap();
    assert_eq!(remembered["choices"][0]["driverId"], world.choice["driverId"], "{remembered}");
    assert_eq!(remembered["choices"][0]["harnessId"], "claude-code", "{remembered}");
    // The queue is free: nothing occupies the conversation any more.
    let running = get(&world, "/api/codevalanche-desktop/agent/running");
    assert_eq!(running.status, 200, "{}", running.body);
    assert!(!running.body.to_string().contains(&run), "{}", running.body);

    // A watcher of the finished run gets its events and the stream ends.
    let watched = get(&world, &format!("{RUNS}/{run}/events/stream?afterSeq=0"));
    assert_eq!(watched.status, 200, "{}", watched.body);
    assert!(!events(&watched.frames).is_empty(), "{}", watched.frames);

    // 2. A second prompt in the same conversation.
    let (second, same) = start(&world, Some(&conversation), "e2e-second", "Say hello again");
    assert_eq!(same, conversation);
    let streamed = post(&world, &format!("{RUNS}/{second}/run/stream"), json!({}));
    assert_eq!(streamed.status, 200);
    let finished = settle(&world, &second, terminal);
    assert_eq!(finished["status"], "finished", "{finished}");
    assert!(messages(&world, &conversation)
        .iter()
        .any(|m| m["role"] == "assistant" && m.to_string().contains("Fixture answer")));

    // 3. Cancel mid-run: the provider never answers; the run ends cancelled.
    set_mode(&world, "hang");
    let (hung, _) = start(&world, Some(&conversation), "e2e-cancel", "Wait forever");
    let before_cancel = turn_count(&world.fake_dir);
    let watcher = {
        let target = format!("{RUNS}/{hung}/run/stream");
        let world = &world;
        std::thread::scope(|scope| {
            let streamed = scope.spawn(move || post(world, &target, json!({})));
            settle(world, &hung, |s| s["status"] == "running" && s["toolCalls"].to_string().contains("running"));
            settle(world, &hung, |_| turn_count(&world.fake_dir) > before_cancel);
            let cancelled = post(world, &format!("{RUNS}/{hung}/cancel"), json!({"reason":"user_cancelled"}));
            assert!(cancelled.status < 300, "cancel: {}", cancelled.body);
            streamed.join().unwrap()
        })
    };
    assert_eq!(watcher.status, 200);
    let finished = settle(&world, &hung, terminal);
    assert_eq!(finished["status"], "cancelled", "{finished}");

    let cancelled_turn = only_turn(&world, before_cancel, "hang");

    // 4. Exit before the next init on a reused, already bound session.
    set_mode(&world, "fail");
    let (failing, _) = start(&world, Some(&conversation), "e2e-fail", "Fail please");
    let begun = Instant::now();
    let (finished, reused) = stream_turn(&world, &failing, "fail");
    assert!(begun.elapsed() < Duration::from_secs(30));
    assert_eq!(reused.launch, cancelled_turn.launch);
    assert_eq!(reused.number, cancelled_turn.number + 1);
    assert_eq!(finished["status"], "failed", "{finished}");
    assert_eq!(finished["failedReason"], "claude_cli_external_agent_failed", "{finished}");
    assert!(journal_mentions(&world, &failing, "claude_cli_external_agent_failed"));

    // L1b: the same exit before the first init must still refuse missing identity.
    let (fresh_run, _) = start(&world, None, "e2e-fresh-fail", "Fail before binding");
    let begun = Instant::now();
    let (finished, fresh) = stream_turn(&world, &fresh_run, "fail");
    assert!(begun.elapsed() < Duration::from_secs(30));
    assert_ne!(fresh.launch, reused.launch);
    assert_eq!(fresh.number, 1);
    assert_ne!(fresh.session(), reused.session());
    assert_eq!(finished["status"], "failed", "{finished}");
    assert_eq!(finished["failedReason"], "claude_cli_stream_identity_required", "{finished}");
    assert!(journal_mentions(&world, &fresh_run, "claude_cli_stream_identity_required"));
    // N1-02: a resumed session the CLI no longer has is named so.
    set_mode(&world, "gone");
    let (gone, _) = start(&world, Some(&conversation), "e2e-gone", "Session gone");
    post(&world, &format!("{RUNS}/{gone}/run/stream"), json!({}));
    let finished = settle(&world, &gone, terminal);
    assert_eq!(finished["failedReason"], "claude_cli_session_not_found", "{finished}");
    assert!(finished.to_string().contains("No conversation found with session ID"), "{finished}");

    // 4b. Q83: the API key's provider kept refusing with 429: one sentence that
    // names it (`claude_cli_provider_rate_limited`), not the generic failure.
    set_mode(&world, "ratelimit");
    let (limited, _) = start(&world, Some(&conversation), "e2e-ratelimit", "Rate limit please");
    post(&world, &format!("{RUNS}/{limited}/run/stream"), json!({}));
    let finished = settle(&world, &limited, terminal);
    assert_eq!(finished["failedReason"], "claude_cli_provider_rate_limited", "{finished}");
    assert!(finished.to_string().contains("Anthropic is limiting requests, so the run stopped."), "{finished}");

    // 5. After all of it, the conversation still takes a new run.
    set_mode(&world, "answer");
    let (last, _) = start(&world, Some(&conversation), "e2e-after", "Once more");
    post(&world, &format!("{RUNS}/{last}/run/stream"), json!({}));
    assert_eq!(settle(&world, &last, terminal)["status"], "finished");

    // 6. #140: a long paste reaches the CLI as words of the turn, after the
    // typed words, and leaves the files; the paste is consumed for the run.
    use base64::Engine;
    let upload = |name: &str, mime: &str, text: &str| {
        codevalanche_conversations::attachments::upload(
            &fn4(&world),
            &world.workspace,
            &json!({"batchId":"cab_paste","fileName":name,"mimeType":mime,"contentBase64":base64::engine::general_purpose::STANDARD.encode(text)}),
        )
        .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let pasted = upload("pasted-context-20261012-101500.md", "text/markdown", "PASTED BODY\nline two");
    let _ = std::fs::remove_file(world.fake_dir.join("inputs"));
    let (paste_run, _) = start_with(
        &world,
        Some(&conversation),
        "e2e-paste",
        "Read this",
        json!({"attachmentBatchId":"cab_paste","attachmentIds":[pasted]}),
    );
    post(&world, &format!("{RUNS}/{paste_run}/run/stream"), json!({}));
    let finished = settle(&world, &paste_run, terminal);
    assert_eq!(finished["status"], "finished", "{finished}");
    let inputs = cli_inputs(&world);
    let content = inputs.last().map(|frame| frame["message"]["content"].to_string()).unwrap_or_default();
    assert!(content.contains("Read this\\n\\nPASTED BODY\\nline two"), "the paste is words of the turn: {content}");
    assert!(!content.contains("pasted-context-"), "no file reference: {content}");
    let ledger = std::fs::read_to_string(fn4(&world).creator_root(&world.workspace, "workspace.read").unwrap().join("chat-attachments/index.json")).unwrap();
    let ledger: Value = serde_json::from_str(&ledger).unwrap();
    let row = ledger["attachments"].as_array().unwrap().iter().find(|row| row["id"] == pasted.as_str()).unwrap();
    assert_eq!(row["runId"], paste_run.as_str(), "the paste is consumed for its run: {row}");

    // 7. #183: a fork's first turn says on its own run what it carried (the
    // `codevalanche.native_fork.v1` receipt); the source conversation's
    // turns, which hold their own session, announce nothing.
    let owner = codevalanche_conversations::projection_sources::NativeConversationSources::new(None, None);
    let forked = codevalanche_conversations::projection::fork(&fn4(&world), &world.workspace, &conversation, &json!({}), &owner).unwrap();
    let fork_id = forked["id"].as_str().unwrap_or_else(|| panic!("fork: {forked}")).to_owned();
    let (fork_run, same) = start(&world, Some(&fork_id), "e2e-fork", "Continue here");
    assert_eq!(same, fork_id);
    post(&world, &format!("{RUNS}/{fork_run}/run/stream"), json!({}));
    assert_eq!(settle(&world, &fork_run, terminal)["status"], "finished");
    assert!(journal_mentions(&world, &fork_run, "codevalanche.native_fork.v1"), "the fork's receipt is on its run");
    // Only the run's own events count: the fork's receipt names its source run.
    let receipts = |run: &str| {
        world.runtime().store.read_run(run).unwrap().into_iter()
            .filter(|e| e["kind"] == "evidence.added" && e["payload"]["kind"] == "artifact")
            .filter_map(|e| serde_json::from_str::<Value>(e["payload"]["content"].as_str()?).ok())
            .filter(|r| r["format"] == "codevalanche.native_fork.v1")
            .collect::<Vec<_>>()
    };
    let fork_receipts = receipts(&fork_run);
    assert_eq!(fork_receipts.len(), 1, "one receipt on the fork's run: {fork_receipts:?}");
    assert_eq!(fork_receipts[0]["harnessId"], "claude-code", "{fork_receipts:?}");
    assert!(receipts(&last).is_empty(), "a turn with its own session announces nothing");

    // 8. L2: the person's plugin registry reaches the CLI as the incumbent
    // hands it (`--mcp-config` of an owner-only per-run file in the profile's
    // `harness-private`, gone with the run), and a server the init frame
    // reports as failed is said once on the run.
    let registry = json!({"format":"codevalanche.plugin-registry/1","entries":[
        {"id":"mcp:user:docs","kind":"mcp","name":"Docs","origin":"user","enabled":true,
         "mcp":{"type":"stdio","command":"/opt/fixture/mcp","args":["--serve"],"env":{"DOCS_TOKEN":"synthetic-secret-l2-e2e"}}},
        {"id":"mcp:user:off","kind":"mcp","name":"Off","origin":"user","enabled":false,
         "mcp":{"type":"http","url":"https://mcp.example.test/off","headers":{}}},
    ]});
    std::fs::write(profile.join("plugins-registry.json"), serde_json::to_vec(&registry).unwrap()).unwrap();
    std::fs::write(world.fake_dir.join("init-extra"), r#","mcp_servers":[{"name":"Docs","status":"failed"}]"#).unwrap();
    let (plugin_run, _) = start(&world, None, "e2e-plugins", "Use the docs");
    let (finished, plugin) = stream_turn(&world, &plugin_run, "answer");
    assert_eq!(finished["status"], "finished", "{finished}");
    let configs = plugin.values("--mcp-config");
    assert_eq!(configs.len(), 2, "one Docs file and one permission bridge");
    assert_ne!(configs[0], configs[1]);
    let mut docs = None;
    let mut permission = None;
    for (i, path) in configs.iter().enumerate() {
        let path = Path::new(path);
        assert_eq!(path.parent().unwrap().parent().unwrap(), profile.join("harness-private"));
        let bytes = std::fs::read(plugin.launch.join(format!("mcp-{}.json", i + 1))).unwrap();
        let config: Value = serde_json::from_slice(&bytes).unwrap();
        let servers = config["mcpServers"].as_object().unwrap();
        assert_eq!(servers.len(), 1);
        assert!(!servers.contains_key("Off"));
        if servers.contains_key("Docs") {
            assert_eq!(config, json!({"mcpServers":{"Docs":{"command":"/opt/fixture/mcp","args":["--serve"],"env":{"DOCS_TOKEN":"synthetic-secret-l2-e2e"}}}}));
            assert!(docs.replace(path).is_none());
        } else {
            assert!(servers["codevalanche_permission"].is_object());
            assert!(permission.replace(path).is_none());
        }
    }
    assert!(permission.is_some());
    assert!(!docs.unwrap().try_exists().unwrap(), "the run's Docs file goes with the run");
    assert!(journal_mentions(&world, &plugin_run, "did not start, so the agent cannot use it in this run"));
    assert_not_logged(&world, "synthetic-secret-l2-e2e");
    // The next sections run without the plugin registry and the failing-server frame.
    std::fs::remove_file(profile.join("plugins-registry.json")).unwrap();
    std::fs::remove_file(world.fake_dir.join("init-extra")).unwrap();

    // 9. L5a: Claude Code over a vendor's gateway (DeepSeek). The child runs in
    // the conversation's own isolated config directory against the vendor's
    // endpoint with the vendor's key as its only grant, the app's other keys
    // withheld and the person's own variables kept; its session is bound to the
    // vendor, endpoint and key digest, and a second turn resumes it.
    set_mode(&world, "answer");
    let (gateway_run, gateway_conversation) = start_on(&world, &world.gateway_choice, None, "e2e-gateway", "Say hello over DeepSeek", json!({}));
    let (finished, gateway_turn) = stream_turn(&world, &gateway_run, "answer");
    assert_eq!(finished["status"], "finished", "{finished}");
    assert!(
        messages(&world, &gateway_conversation).iter().any(|m| m["role"] == "assistant" && m.to_string().contains("Fixture answer")),
        "the answer lands in the conversation"
    );
    let launched = gateway_turn.env();
    let profile_text = world.values["CODEVALANCHE_DESKTOP_USER_DATA_DIR"].clone();
    assert_eq!(launched["ANTHROPIC_BASE_URL"], "https://api.deepseek.com/anthropic");
    assert_eq!(launched["ANTHROPIC_API_KEY"], "sk-ds-fixture-not-a-key");
    assert_eq!(launched["ANTHROPIC_AUTH_TOKEN"], "sk-ds-fixture-not-a-key");
    assert_eq!(launched["CLAUDE_CODE_MAX_RETRIES"], "5");
    assert!(launched["CLAUDE_CONFIG_DIR"].starts_with(&format!("{profile_text}/claude-local-sessions/")), "{launched:?}");
    let selected = world.gateway_choice["modelId"].as_str().unwrap();
    assert!(!selected.is_empty());
    let wire = match selected {
        "deepseek-chat" | "deepseek-reasoner" => "deepseek-flash",
        other => other,
    };
    assert_eq!(launched["ANTHROPIC_MODEL"], wire, "the selected model reaches the gateway");
    for pin in ["ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"] {
        assert_eq!(launched[pin], launched["ANTHROPIC_MODEL"], "{pin}");
    }
    assert_eq!(
        gateway_turn.option("--model"),
        launched["ANTHROPIC_MODEL"],
        "--model names the vendor's wire id"
    );
    // Withheld: Codevalanche's own variables and the app's other loaded keys.
    assert!(!launched.contains_key("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN"), "{launched:?}");
    assert!(!launched.contains_key("CODEVALANCHE_DESKTOP_ADMISSION_SECRET"));
    assert!(!launched.contains_key("DEEPSEEK_API_KEY"), "the vendor key travels as the grant only");
    // Kept: the person's own variables, as their terminal has them.
    assert_eq!(launched["OPENAI_API_KEY"], "sk-oai-person-not-a-key");
    assert_eq!(launched["MY_OWN_VARIABLE"], "mine");
    assert!(launched["NO_PROXY"].contains("127.0.0.1"), "{launched:?}");
    // The session is recorded under the vendor binding, never the key itself.
    let threads = std::fs::read_to_string(PathBuf::from(&profile_text).join("claude-threads.json")).unwrap();
    let fingerprint = codevalanche_agent_runtime::provider_routes::claude_home::gateway_fingerprint(
        "deepseek",
        "https://api.deepseek.com/anthropic",
        "sk-ds-fixture-not-a-key",
    );
    assert!(threads.contains(&fingerprint), "the gateway binding is the session's scope: {threads}");
    assert!(!threads.contains("sk-ds-fixture-not-a-key"), "the key is never stored");
    // A second turn resumes the conversation's own session in the same home.
    let (second_gateway, again) = start_on(&world, &world.gateway_choice, Some(&gateway_conversation), "e2e-gateway-2", "And again", json!({}));
    assert_eq!(again, gateway_conversation);
    let (finished, resumed) = stream_turn(&world, &second_gateway, "answer");
    assert_eq!(finished["status"], "finished", "{finished}");
    assert_eq!(gateway_turn.session(), resumed.session(), "the same session is resumed");
    assert_eq!(gateway_turn.option("--model"), resumed.option("--model"));

    // 10. L5a: Claude Code over the person's own loopback server (LM Studio).
    // Admission asks the server for its inventory and the Messages protocol
    // first; the child then gets an isolated home pointing at it, the
    // placeholder token as its only credential, the loaded window as its
    // context budget, and none of the app's keys.
    assert_eq!(world.local_choice["modelId"], "local-model");
    let (local_run, local_conversation) = start_on(&world, &world.local_choice, None, "e2e-local", "Say hello over LM Studio", json!({}));
    let (finished, local_turn) = stream_turn(&world, &local_run, "answer");
    assert_eq!(finished["status"], "finished", "{finished}");
    assert!(
        messages(&world, &local_conversation).iter().any(|m| m["role"] == "assistant" && m.to_string().contains("Fixture answer")),
        "the answer lands in the conversation"
    );
    let launched = local_turn.env();
    // No `/v1` (Claude Code adds it), and no credential but the placeholder.
    assert_eq!(launched["ANTHROPIC_BASE_URL"], format!("http://127.0.0.1:{}", world.local_port));
    assert_eq!(launched["ANTHROPIC_API_KEY"], "codevalanche-local-no-auth");
    assert_eq!(launched["ANTHROPIC_AUTH_TOKEN"], "codevalanche-local-no-auth");
    assert_eq!(launched["CLAUDE_CODE_MAX_CONTEXT_TOKENS"], "8192", "the window the server reports for the loaded model");
    assert!(launched["CLAUDE_CONFIG_DIR"].starts_with(&format!("{profile_text}/claude-local-sessions/")), "{launched:?}");
    // The server never hears a model it does not hold: every model class names the chosen one.
    for pin in ["ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"] {
        assert_eq!(launched[pin], "local-model", "{pin}");
    }
    for absent in ["CLAUDE_CODE_MAX_RETRIES", "DEEPSEEK_API_KEY", "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN"] {
        assert!(!launched.contains_key(absent), "{absent} is not a local server's: {launched:?}");
    }
    assert_eq!(launched["MY_OWN_VARIABLE"], "mine");
    assert!(launched["NO_PROXY"].contains("127.0.0.1"), "{launched:?}");
    assert_eq!(local_turn.option("--model"), "local-model", "--model is the server's own id");
    let seen = world.local_requests.lock().unwrap().clone();
    assert!(seen.iter().any(|line| line.starts_with("GET /v1/models")), "the inventory was read: {seen:?}");
    assert!(seen.iter().any(|line| line.starts_with("POST /v1/messages")), "the protocol was confirmed: {seen:?}");
    // The session is bound to the driver and its endpoint, and resumes.
    let threads = std::fs::read_to_string(PathBuf::from(&profile_text).join("claude-threads.json")).unwrap();
    let fingerprint = codevalanche_agent_runtime::provider_routes::claude_home::local_server_fingerprint(
        "lmstudio",
        &profile_text,
        &format!("http://127.0.0.1:{}", world.local_port),
    );
    assert!(threads.contains(&fingerprint), "the endpoint is the session's scope: {threads}");
    let (second_local, again) = start_on(&world, &world.local_choice, Some(&local_conversation), "e2e-local-2", "And again", json!({}));
    assert_eq!(again, local_conversation);
    let (finished, resumed) = stream_turn(&world, &second_local, "answer");
    assert_eq!(finished["status"], "finished", "{finished}");
    assert_eq!(local_turn.session(), resumed.session(), "the same session is resumed");
    assert_eq!(local_turn.option("--model"), resumed.option("--model"));

    // 11. L5c: Claude Code over the managed engine (`creator-local`). The
    // shell's starter adopts the running engine (its health matches the lock),
    // the model is already loaded, the run holds one round for its life and the
    // child gets an isolated home pointing at the engine with its grant as the
    // key and the loaded window as its budget. Then the engine refusing for
    // good (F-7) and the engine dying mid-run end the run with Node's words.
    set_mode(&world, "answer");
    assert_eq!(world.engine_choice["modelId"], ENGINE_TAG, "{}", world.engine_choice);
    let (engine_run, engine_conversation) = start_on(&world, &world.engine_choice, None, "e2e-engine", "Say hello over the local engine", json!({}));
    let (finished, engine_turn) = stream_turn(&world, &engine_run, "answer");
    assert_eq!(finished["status"], "finished", "{finished}");
    assert!(
        messages(&world, &engine_conversation).iter().any(|m| m["role"] == "assistant" && m.to_string().contains("Fixture answer")),
        "the answer lands in the conversation"
    );
    let launched = engine_turn.env();
    assert_eq!(launched["ANTHROPIC_BASE_URL"], format!("http://127.0.0.1:{}", world.engine.port));
    assert_eq!(launched["ANTHROPIC_API_KEY"], ENGINE_TOKEN, "the engine's grant is the child's key");
    assert_eq!(launched["CLAUDE_CODE_MAX_CONTEXT_TOKENS"], ENGINE_WINDOW.to_string(), "the loaded window");
    assert!(launched["CLAUDE_CONFIG_DIR"].starts_with(&format!("{profile_text}/claude-local-sessions/")), "{launched:?}");
    assert!(!launched.values().any(|v| v.contains(ENGINE_LEASE)), "the lease token is not the child's");
    for absent in ["DEEPSEEK_API_KEY", "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", "CODEVALANCHE_DESKTOP_LOCAL_AI_BASE_URL"] {
        assert!(!launched.contains_key(absent), "{absent} is not the engine's: {launched:?}");
    }
    assert_eq!(launched["MY_OWN_VARIABLE"], "mine");
    assert_eq!(engine_turn.option("--model"), ENGINE_TAG, "--model is the served tag");
    // One round, acquired before the spawn and released when the run lets go.
    let deadline = Instant::now() + Duration::from_secs(20);
    while !world.engine.seen().iter().any(|r| r == "POST /api/runtime/round/release") {
        assert!(Instant::now() < deadline, "the round is released: {:?}", world.engine.seen());
        std::thread::sleep(Duration::from_millis(50));
    }
    let seen = world.engine.seen();
    assert_eq!(seen.iter().filter(|r| *r == "POST /api/runtime/round/acquire").count(), 1, "{seen:?}");
    assert!(seen.iter().any(|r| r == "GET /api/runtime/status"), "{seen:?}");
    assert!(!seen.iter().any(|r| r == "POST /api/runtime/start"), "a loaded model is not started again: {seen:?}");
    for secret in [ENGINE_TOKEN, ENGINE_LEASE] {
        assert_not_logged(&world, secret);
        assert!(!messages(&world, &engine_conversation).iter().any(|m| m.to_string().contains(secret)));
    }

    // F-7: a refusal the engine will repeat ends the run at once.
    set_mode(&world, "engine_refuses");
    let (refused_run, _) = start_on(&world, &world.engine_choice, None, "e2e-engine-refused", "Too long", json!({}));
    post(&world, &format!("{RUNS}/{refused_run}/run/stream"), json!({}));
    let finished = settle(&world, &refused_run, terminal);
    assert_eq!(finished["status"], "failed", "{finished}");
    assert_eq!(finished["failedReason"], "claude_cli_local_engine_refused", "{finished}");
    assert!(
        journal_mentions(&world, &refused_run, "The Codevalanche Local AI Engine refused this run and retrying cannot change that: HTTP 400 · context too long"),
        "Node's sentence: {finished}"
    );

    // The engine dies while the run executes: the next retry asks the engine,
    // which no longer answers, and the run ends with Node's death sentence.
    set_mode(&world, "engine_dies");
    let before_death = turn_count(&world.fake_dir);
    let (dying_run, _) = start_on(&world, &world.engine_choice, None, "e2e-engine-dies", "Keep going", json!({}));
    // The stream below ends with the run: the engine is stopped beside it, once
    // the CLI is running.
    let killer = {
        let (engine, fake_dir) = (world.engine.clone(), world.fake_dir.clone());
        std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(20);
            while turn_count(&fake_dir) == before_death {
                assert!(Instant::now() < deadline, "the CLI starts");
                std::thread::sleep(Duration::from_millis(20));
            }
            engine.set_alive(false);
            std::fs::write(fake_dir.join("go"), "").unwrap();
        })
    };
    post(&world, &format!("{RUNS}/{dying_run}/run/stream"), json!({}));
    killer.join().unwrap();
    assert_eq!(only_turn(&world, before_death, "engine_dies").option("--model"), ENGINE_TAG);
    let finished = settle(&world, &dying_run, terminal);
    assert_eq!(finished["status"], "failed", "{finished}");
    assert_eq!(finished["failedReason"], "local_engine_unavailable", "{finished}");
    let death = codevalanche_agent_runtime::provider_routes::engine::death_message("Claude Code", Some(2), "connection refused");
    assert!(journal_mentions(&world, &dying_run, &death), "Node's death sentence: {finished}");
    world.engine.set_alive(true);
    let _ = std::fs::remove_file(world.fake_dir.join("go"));
    set_mode(&world, "answer");

    // 12. L5a: a provider the person switched off in Settings is refused under
    // Node's code (`provider_disabled`), not as an unoffered model.
    let settings_path = PathBuf::from(&profile_text).join("settings.json");
    let mut settings: Value = serde_json::from_slice(&std::fs::read(&settings_path).unwrap()).unwrap();
    for provider in settings["providers"].as_array_mut().unwrap() {
        if provider["providerId"] == "deepseek" {
            provider["enabled"] = json!(false);
            provider["activation"] = json!("disabled");
        }
    }
    std::fs::write(&settings_path, serde_json::to_vec(&settings).unwrap()).unwrap();
    // What Settings' own save tells the models owner.
    world.connections.retire_models();
    let (disabled_run, _) = start_on(&world, &world.gateway_choice, None, "e2e-disabled", "Say hello over DeepSeek", json!({}));
    post(&world, &format!("{RUNS}/{disabled_run}/run/stream"), json!({}));
    let finished = settle(&world, &disabled_run, terminal);
    assert_eq!(finished["status"], "failed", "{finished}");
    assert!(journal_mentions(&world, &disabled_run, "provider_disabled"), "Node's code: {finished}");
    assert!(!journal_mentions(&world, &disabled_run, "model_choice_not_offered"), "{finished}");

    // 13. L5d: a run over an ACP connection from `acp-connections.json`, on the
    // person's own agent (a scripted ACP child here), resuming its session.
    if let Some(probe) = std::env::var_os("FN3_AGENT_HELPER")
        .map(PathBuf::from)
        .and_then(|helper| helper.parent().map(|dir| dir.join("examples").join(format!("fn3_acp_agent_probe{}", std::env::consts::EXE_SUFFIX))))
        .filter(|probe| probe.is_file())
    {
        let log = world.fake_dir.join("acp-frames");
        let connection = "cvconn_00000000-0000-4000-8000-0000000000e5";
        let entry = json!({
            "schemaVersion":1,"requestId":"00000000-0000-4000-9000-0000000000e5","agentId":"manual:fixture-agent","label":"Fixture agent",
            "registryRevision":null,"requestFingerprint":"a".repeat(64),"connectionId":connection,"revision":1,
            "enabledForNewRuns":true,"state":"initialized","detached":false,
            "launch":{"command":probe.to_string_lossy(),"args":[],"environment":{"FN3_FIXTURE_LOG":log.to_string_lossy()},"credentialConnectionId":null},
            "installation":null,
            "probe":{"protocolVersion":1,"agentInfo":{"name":"fixture-agent","version":"1"},"agentCapabilities":{"loadSession":true},"authMethods":[],"observedAt":1,"sessionCreated":true},
            "error":null
        });
        std::fs::write(PathBuf::from(&profile_text).join("acp-connections.json"), json!({"schemaVersion":1,"entries":[entry]}).to_string()).unwrap();
        let acp_choice = json!({"kind":"agent_default","connectionId":connection,"driverId":"acp","harnessId":"acp"});
        let (acp_run, acp_conversation) = start_on(&world, &acp_choice, None, "e2e-acp-1", "Hello over ACP", json!({}));
        post(&world, &format!("{RUNS}/{acp_run}/run/stream"), json!({}));
        let finished = settle(&world, &acp_run, terminal);
        assert_eq!(finished["status"], "finished", "{finished}");
        assert!(journal_mentions(&world, &acp_run, "answer:Hello over ACP"), "the agent's answer reached the journal: {finished}");
        let frames = |log: &Path| -> Vec<Value> { std::fs::read_to_string(log).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect() };
        let methods = |frames: &[Value]| frames.iter().filter_map(|f| f["method"].as_str().map(str::to_owned)).collect::<Vec<_>>();
        let first = frames(&log);
        assert_eq!(methods(&first), ["initialize", "session/new", "session/prompt"]);
        assert_eq!(first[0]["params"]["clientInfo"]["name"], "codevalanche");
        // A live process continues its existing session without reinitializing.
        let (again_run, again) = start_on(&world, &acp_choice, Some(&acp_conversation), "e2e-acp-2", "And again", json!({}));
        assert_eq!(again, acp_conversation);
        post(&world, &format!("{RUNS}/{again_run}/run/stream"), json!({}));
        assert_eq!(settle(&world, &again_run, terminal)["status"], "finished");
        let second = frames(&log);
        assert_eq!(methods(&second[first.len()..]), ["session/prompt"]);
        assert_eq!(second[first.len()]["params"]["sessionId"], "agent-session-1");
        assert!(journal_mentions(&world, &again_run, "answer:And again"));

        // Reopening after close must load that same stored session.
        close_idle_agent(&world, &acp_conversation);
        let (reopened, same) = start_on(&world, &acp_choice, Some(&acp_conversation), "e2e-acp-reopen", "After close", json!({}));
        assert_eq!(same, acp_conversation);
        post(&world, &format!("{RUNS}/{reopened}/run/stream"), json!({}));
        let finished = settle(&world, &reopened, terminal);
        assert_eq!(finished["status"], "finished", "{finished}");
        assert!(journal_mentions(&world, &reopened, "answer:After close"));
        let third = frames(&log);
        assert_eq!(methods(&third[second.len()..]), ["initialize", "session/load", "session/prompt"]);
        assert_eq!(third[second.len() + 1]["params"]["sessionId"], "agent-session-1");
        assert_eq!(third[second.len() + 2]["params"]["sessionId"], "agent-session-1");
        // A connection the person never made is refused under Node's code.
        let unknown = json!({"kind":"agent_default","connectionId":"cvconn_00000000-0000-4000-8000-0000000000ff","driverId":"acp","harnessId":"acp"});
        let (refused_run, _) = start_on(&world, &unknown, None, "e2e-acp-3", "Hello", json!({}));
        post(&world, &format!("{RUNS}/{refused_run}/run/stream"), json!({}));
        let refused = settle(&world, &refused_run, terminal);
        assert_eq!(refused["status"], "failed", "{refused}");
        assert!(journal_mentions(&world, &refused_run, "acp_connection_unavailable"), "{refused}");
    } else {
        eprintln!("FN3 E2E: the ACP probe (cargo build --example fn3_acp_agent_probe) is not beside the helper; the ACP scenario is skipped");
    }

    // 14. L5g: a run over the person's own ZCode (its Electron here a scripted
    // app-server), resuming the session ZCode stored for the conversation.
    if let Some(probe) = std::env::var_os("FN3_AGENT_HELPER")
        .map(PathBuf::from)
        .and_then(|helper| helper.parent().map(|dir| dir.join("examples").join(format!("fn3_zcode_probe{}", std::env::consts::EXE_SUFFIX))))
        .filter(|probe| probe.is_file())
    {
        let base = world.fake_dir.parent().unwrap().to_path_buf();
        let app = base.join("zcode-app");
        std::fs::create_dir_all(app.join("resources/glm")).unwrap();
        std::fs::create_dir_all(app.join("resources/config/provider")).unwrap();
        std::fs::create_dir_all(base.join("zcode-home")).unwrap();
        std::fs::write(app.join("resources/glm/zcode.cjs"), "// the person's bundle").unwrap();
        std::fs::write(app.join("resources/config/provider/zcode-builtin.json"), "{}").unwrap();
        let runtime = app.join(format!("zcode{}", std::env::consts::EXE_SUFFIX));
        std::fs::copy(&probe, &runtime).unwrap();
        // A synthetic Coding Plan sign-in; the scripted server never sends it anywhere.
        std::fs::write(
            base.join("zcode-home/config.json"),
            json!({"provider":{"builtin:zai-coding-plan":{"enabled":true,"kind":"anthropic","source":"custom","options":{"baseURL":"https://api.z.ai/api/anthropic","apiKeyRequired":true,"apiKey":"synthetic-zcode-e2e-key"}}}}).to_string(),
        )
        .unwrap();
        let fixture: Value = serde_json::from_str(&std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/fn3-agent-runtime/zcode-node.json")).unwrap()).unwrap();
        let fresh = fixture["runs"].as_array().unwrap().iter().find(|run| run["name"] == "fresh_success").unwrap()["script"].clone();
        let script = fresh.to_string();
        // A resumed session is read once before the turn (its history) and once after (its answer).
        let mut resumed_script = fresh.clone();
        let answer_read = fresh["replies"]["session/read"][0].clone();
        let mut history_read = answer_read.clone();
        history_read["result"]["messages"] = json!([]);
        resumed_script["replies"]["session/read"] = json!([history_read, answer_read]);
        let resumed_script = resumed_script.to_string();
        let zcode_choice = json!({"kind":"agent_default","connectionId":codevalanche_agent_runtime::zcode::admission::expected_connection_id(),"driverId":"zai-plan","harnessId":"zcode","modelId":"glm-5.2"});
        let frames = |log: &Path| -> Vec<Value> { std::fs::read_to_string(log).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect() };
        let log = app.join("fn3-zcode-frames.log");
        let (zcode_run, zcode_conversation) = start_on(&world, &zcode_choice, None, "e2e-zcode-1", "Hello over ZCode", json!({"selectedModelId":"zai-plan:glm-5.2","reasoningEffort":"low"}));
        // The scripted turn answers under this run's own input id.
        std::fs::write(app.join("fn3-zcode-script.json"), script.replace("run-fresh_success", &zcode_run)).unwrap();
        post(&world, &format!("{RUNS}/{zcode_run}/run/stream"), json!({}));
        let finished = settle(&world, &zcode_run, terminal);
        assert_eq!(finished["status"], "finished", "{finished}");
        assert!(journal_mentions(&world, &zcode_run, "All done."), "ZCode's answer reached the journal: {finished}");
        let sent = frames(&log);
        let methods: Vec<&str> = sent.iter().filter_map(|f| f["method"].as_str()).collect();
        assert_eq!(&methods[..2], ["session/create", "session/subscribe"], "{methods:?}");
        assert!(methods.contains(&"session/send"), "{methods:?}");
        assert!(!sent.iter().any(|f| f.to_string().contains("synthetic-zcode-e2e-key")), "the key never goes over the protocol");
        // The same conversation resumes the session ZCode stored after close.
        close_idle_agent(&world, &zcode_conversation);
        let (again_run, again) = start_on(&world, &zcode_choice, Some(&zcode_conversation), "e2e-zcode-2", "And again", json!({"selectedModelId":"zai-plan:glm-5.2","reasoningEffort":"low"}));
        assert_eq!(again, zcode_conversation);
        std::fs::write(app.join("fn3-zcode-script.json"), resumed_script.replace("run-fresh_success", &again_run)).unwrap();
        post(&world, &format!("{RUNS}/{again_run}/run/stream"), json!({}));
        let resumed = settle(&world, &again_run, terminal);
        assert_eq!(resumed["status"], "finished", "{resumed}");
        let all = frames(&log);
        let after = &all[sent.len()..];
        assert_eq!(after[0]["method"], "session/resume");
        assert_eq!(after[0]["params"]["sessionId"], answer_read["result"]["session"]["sessionId"]);
        let inputs: Vec<_> = after.iter().filter(|f| f["method"] == "session/send").collect();
        assert_eq!(inputs.len(), 1);
        assert_eq!(inputs[0]["params"]["inputId"], again_run);
        assert!(journal_mentions(&world, &again_run, "All done."));
        // No ZCode install at all is refused under Node's code.
        std::fs::remove_file(app.join("resources/glm/zcode.cjs")).unwrap();
        let (refused_run, _) = start_on(&world, &zcode_choice, None, "e2e-zcode-3", "Hello", json!({"selectedModelId":"zai-plan:glm-5.2","reasoningEffort":"low"}));
        post(&world, &format!("{RUNS}/{refused_run}/run/stream"), json!({}));
        let refused = settle(&world, &refused_run, terminal);
        assert_eq!(refused["status"], "failed", "{refused}");
        assert!(journal_mentions(&world, &refused_run, "zcode_native_unavailable"), "{refused}");
    } else {
        eprintln!("FN3 E2E: the ZCode probe (cargo build --example fn3_zcode_probe) is not beside the helper; the ZCode scenario is skipped");
    }

    // 15. L5e: managed API-key connections. Native publishes a snapshot (the
    // process-wide authority the sidecar mirror also feeds) and a run that
    // names a `cvconn_` id gets that connection's key, never the ambient one.
    // This goes last: from the snapshot on, every run names its connection.
    let mut settings: Value = serde_json::from_slice(&std::fs::read(&settings_path).unwrap()).unwrap();
    for provider in settings["providers"].as_array_mut().unwrap() {
        if provider["providerId"] == "deepseek" {
            provider["enabled"] = json!(true);
            provider["activation"] = json!("enabled");
        }
    }
    std::fs::write(&settings_path, serde_json::to_vec(&settings).unwrap()).unwrap();
    world.connections.retire_models();
    let authority = codevalanche_ai_connections::connections_runtime::RuntimeAuthority::shared();
    let incarnation = authority.apply(&json!({"operation": "challenge"}))["incarnationId"].as_str().unwrap().to_owned();
    let binding = |n: u32, provider: &str, key: &str| {
        let id = format!("cvconn_{n:08}-0000-4000-8000-{n:012}");
        json!({"connectionId": id, "providerId": provider, "credentialValue": key, "runConfig": {},
            "activation": {"activationId": format!("act_{n}"), "connectionId": id, "configRevision": 1, "credentialRef": {"credentialId": format!("cred_{n}"), "version": "v1"},
                "storeEpoch": "epoch_e2e", "policyId": "codevalanche-api-key", "policyRevision": 1, "enabledForNewRuns": true}})
    };
    let managed_anthropic = "cvconn_00000001-0000-4000-8000-000000000001";
    let managed_deepseek = "cvconn_00000002-0000-4000-8000-000000000002";
    let published = authority.apply(&json!({"operation": "snapshot", "incarnationId": incarnation, "storeEpoch": "epoch_e2e", "storeRevision": 1, "legacyDefaults": {},
        "connections": [binding(1, "anthropic", ANTHROPIC_MANAGED_SAMPLE), binding(2, "deepseek", "sk-ds-managed-not-a-key")]}));
    assert_eq!(published["ok"], true, "{published}");
    let managed = |choice: &Value, id: &str| {
        let mut choice = choice.clone();
        choice["connectionId"] = json!(id);
        choice
    };
    set_mode(&world, "answer");
    for (name, choice, key, id) in [
        ("anthropic", &world.choice, ANTHROPIC_MANAGED_SAMPLE, managed_anthropic),
        ("deepseek", &world.gateway_choice, "sk-ds-managed-not-a-key", managed_deepseek),
    ] {
        let (run, conversation) = start_on(&world, &managed(choice, id), None, &format!("e2e-managed-{name}"), "Say hello over a managed key", json!({}));
        let (finished, turn) = stream_turn(&world, &run, "answer");
        assert_eq!(finished["status"], "finished", "{name}: {finished}");
        assert!(messages(&world, &conversation).iter().any(|m| m["role"] == "assistant" && m.to_string().contains("Fixture answer")), "{name}");
        let launched = turn.env();
        assert_eq!(launched["ANTHROPIC_API_KEY"], key, "{name}: the connection's key is the child's key");
        assert!(launched["CLAUDE_CONFIG_DIR"].starts_with(&format!("{profile_text}/claude-local-sessions/")), "{name}: {launched:?}");
        assert!(!launched.values().any(|v| v.contains(ANTHROPIC_ENV_SAMPLE) || v.contains("sk-oai-person-not-a-key")), "{name}: no ambient key travelled");
        assert_eq!(launched["MY_OWN_VARIABLE"], "mine", "{name}");
        assert_not_logged(&world, key);
        assert!(!messages(&world, &conversation).iter().any(|m| m.to_string().contains(key)), "{name}");
    }

    // A connection native does not publish ends the run under Node's code.
    let (unknown, _) = start_on(&world, &managed(&world.choice, "cvconn_00000009-0000-4000-8000-000000000009"), None, "e2e-managed-unknown", "Nobody's key", json!({}));
    post(&world, &format!("{RUNS}/{unknown}/run/stream"), json!({}));
    let finished = settle(&world, &unknown, terminal);
    assert_eq!(finished["status"], "failed", "{finished}");
    assert!(journal_mentions(&world, &unknown, "connection_instance_missing"), "Node's code: {finished}");

    // Removing the connection while its run executes stops the run, under the
    // sentence Claude files a rotated credential with.
    set_mode(&world, "hang");
    let (hung, _) = start_on(&world, &managed(&world.choice, managed_anthropic), None, "e2e-managed-revoked", "Wait on the key", json!({}));
    let before_revocation = turn_count(&world.fake_dir);
    let stopped = {
        let target = format!("{RUNS}/{hung}/run/stream");
        let world = &world;
        let authority = &authority;
        std::thread::scope(|scope| {
            let streamed = scope.spawn(move || post(world, &target, json!({})));
            settle(world, &hung, |s| s["status"] == "running" && s["toolCalls"].to_string().contains("running"));
            settle(world, &hung, |_| turn_count(&world.fake_dir) > before_revocation);
            let fence = authority.apply(&json!({"operation": "fence", "incarnationId": incarnation, "storeEpoch": "epoch_e2e", "connectionId": managed_anthropic, "mutationId": "mut_remove", "expectedActivationId": "act_1"}));
            assert_eq!(fence["ok"], true, "{fence}");
            let removed = authority.apply(&json!({"operation": "remove", "incarnationId": incarnation, "storeEpoch": "epoch_e2e", "storeRevision": 2, "connectionId": managed_anthropic,
                "providerId": "anthropic", "mutationId": "mut_remove", "expectedActivationId": "act_1", "legacyDefault": false}));
            assert_eq!(removed["ok"], true, "{removed}");
            streamed.join().unwrap()
        })
    };
    assert_eq!(stopped.status, 200);
    let finished = settle(&world, &hung, terminal);
    assert_eq!(finished["status"], "failed", "{finished}");
    only_turn(&world, before_revocation, "hang");
    assert_eq!(finished["failedReason"], "claude_cli_credential_rotated", "{finished}");
    assert!(journal_mentions(&world, &hung, codevalanche_agent_runtime::provider_routes::managed::CLAUDE_ROTATED_MESSAGE), "Node's sentence: {finished}");

    // L5e: Automatic, the account's own CLI default (no model named).
    set_mode(&world, "answer");
    default_run::scenario(&world);
    drop(world.composed);
}

#[cfg(target_os = "linux")]
#[path = "agents_e2e_undo_tests.rs"]
mod undo_kept;

#[cfg(unix)]
#[path = "agents_automations_e2e_tests.rs"]
mod automations;

#[cfg(unix)]
#[path = "agents_reset_e2e_tests.rs"]
mod reset;

/// 23 Dec 2026: files a command changed are in the turn's snapshot like any others.
#[test]
fn a_command_s_changes_can_be_undone() {
    if install_helper().is_none() {
        eprintln!("FN3_AGENT_HELPER is not set: build codevalanche-agent-process-host and set it to run this test");
        return;
    }
    if std::env::var_os(CHILD).is_none() {
        let name = "native_composition::agents::e2e_tests::a_command_s_changes_can_be_undone";
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture", "--test-threads=1"]).env(CHILD, "1").status().expect("child test process");
        assert!(status.success(), "the command run failed in its child process");
        return;
    }
    let world = world();
    std::fs::write(world.root.join("kept.txt"), "before\n").unwrap();
    set_mode(&world, "command");
    let (run, _) = start(&world, None, "e2e-command", "Generate the files");
    let (finished, _) = stream_turn(&world, &run, "command");
    assert_eq!(finished["status"], "finished", "{finished}");
    assert!(world.root.join("made-20.txt").exists());
    let route = format!("/api/codevalanche/workspaces/{}/agent-turns", world.workspace);
    let read = get(&world, &format!("{route}?runId={run}&view=summary"));
    assert_eq!(read.body["summary"]["counts"], json!({"created":20,"modified":1,"deleted":0,"renamed":0}), "{}", read.body);
    let undone = post(&world, &route, json!({"runId":run,"action":"undo"}));
    assert_eq!(undone.status, 200, "{}", undone.body);
    assert!(!world.root.join("made-20.txt").exists());
    assert_eq!(std::fs::read_to_string(world.root.join("kept.txt")).unwrap(), "before\n");
}

/// 23 Dec 2026: the folder's snapshot was not taken in time, so there is no Undo, and
/// under the answer nothing said so. The mark of the slow folder stands for it here.
#[test]
fn a_command_without_a_snapshot_says_it_cannot_be_undone() {
    if install_helper().is_none() {
        eprintln!("FN3_AGENT_HELPER is not set: build codevalanche-agent-process-host and set it to run this test");
        return;
    }
    if std::env::var_os(CHILD).is_none() {
        let name = "native_composition::agents::e2e_tests::a_command_without_a_snapshot_says_it_cannot_be_undone";
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture", "--test-threads=1"]).env(CHILD, "1").status().expect("child test process");
        assert!(status.success(), "the command run failed in its child process");
        return;
    }
    let world = world_with(true);
    let until = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64 + 3_600_000;
    std::fs::write(
        world.journal.with_file_name("fn3-too-large-roots.json"),
        json!({"schema":"codevalanche.fn3-too-large-roots@2","roots":[{"root":world.root,"untilMs":until}]}).to_string(),
    ).unwrap();
    std::fs::write(world.root.join("kept.txt"), "before\n").unwrap();
    set_mode(&world, "command");
    let (run, _) = start(&world, None, "e2e-command", "Generate the files");
    let (finished, _) = stream_turn(&world, &run, "command");
    assert_eq!(finished["status"], "finished", "{finished}");
    let route = format!("/api/codevalanche/workspaces/{}/agent-turns", world.workspace);
    let read = get(&world, &format!("{route}?runId={run}&view=summary"));
    assert_eq!(read.body["summary"], Value::Null, "{}", read.body);
    assert_eq!(read.body["commandsWithoutUndo"], true, "{}", read.body);
}

/// 24 Dec 2026: only a command's changes were explained. An agent that wrote the files with its
/// own tool left the person without Undo and without a word.
#[test]
fn a_file_written_without_a_snapshot_says_why_it_cannot_be_undone() {
    if install_helper().is_none() {
        eprintln!("FN3_AGENT_HELPER is not set: build codevalanche-agent-process-host and set it to run this test");
        return;
    }
    if std::env::var_os(CHILD).is_none() {
        let name = "native_composition::agents::e2e_tests::a_file_written_without_a_snapshot_says_why_it_cannot_be_undone";
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture", "--test-threads=1"]).env(CHILD, "1").status().expect("child test process");
        assert!(status.success(), "the run failed in its child process");
        return;
    }
    let world = world_with(true);
    let until = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64 + 3_600_000;
    std::fs::write(
        world.journal.with_file_name("fn3-too-large-roots.json"),
        json!({"schema":"codevalanche.fn3-too-large-roots@2","roots":[{"root":world.root,"untilMs":until}]}).to_string(),
    ).unwrap();
    let message = |conversation: Option<&str>, key: &str, mode: &str| {
        set_mode(&world, mode);
        let (run, conversation) = start(&world, conversation, key, "Change the file");
        let (finished, _) = stream_turn(&world, &run, mode);
        assert_eq!(finished["status"], "finished", "{finished}");
        let read = get(&world, &format!("/api/codevalanche/workspaces/{}/agent-turns?runId={run}&view=summary", world.workspace));
        assert_eq!(read.body["summary"], Value::Null, "{}", read.body);
        (read.body["undoUnavailable"].clone(), conversation)
    };
    let (reason, conversation) = message(None, "e2e-write", "write_tool");
    assert_eq!(reason, "copy_late");
    // The next message goes to the same agent process. It asks for a snapshot of its own, and
    // the folder is still too large.
    let (reason, _) = message(Some(&conversation), "e2e-write-next", "write_tool");
    assert_eq!(reason, "copy_late");
    let (reason, _) = message(None, "e2e-words", "answer");
    assert_eq!(reason, Value::Null, "an answer in words changed nothing");
}
