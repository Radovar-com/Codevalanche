//! The setup probes of the dedicated native agents: OpenCode over its loopback
//! HTTP API and Pi over its RPC (`probeCodevalancheDedicatedAgentLaunch`), and
//! Muse over MSP (`probeCodevalancheMuseLaunch`). Setup-only: the agent starts in
//! its private home, the setup half of its client observes it, and the process
//! is stopped. Nothing is prompted and nothing is run for the person.
//!
//! The clients are the run clients (`opencode::client`, `pi::client`,
//! `muse::client`); this module is only the pump that gives them a child and a
//! socket. A `cvconn_` credential binding answers `acp_key_binding_unqualified`
//! (`acp_muse_key_binding_unqualified`) until the lease authority exists.
use super::kimi_login::OpenAuthenticationUrl;
use super::probe::redact;
use crate::{
    acp_connections::{environment, levels},
    muse::client as msp,
    opencode::{
        client::{self as oc, Call, Config, Out as HttpOut},
        endpoint::{Outcome, Watcher, TIMEOUT_MS as ENDPOINT_TIMEOUT_MS},
        http::{self, Msg, Sockets},
    },
    pi::{self, client as pic},
};
use codevalanche_process_supervisor::bounded_exchange::OwnedProcess;
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, HashMap},
    io::{Read, Write},
    path::Path,
    sync::{atomic::AtomicBool, mpsc},
    time::{Duration, Instant},
};

pub type Env = BTreeMap<String, String>;

pub struct Input<'a> {
    pub home: &'a Path,
    pub source: &'a Env,
    /// `{ agentId, methodId }` of the OpenCode sign-in the person asked for.
    pub authentication: Option<(&'a str, &'a str)>,
    pub cancelled: &'a AtomicBool,
    pub open_authentication_url: Option<OpenAuthenticationUrl<'a>>,
    /// Whether Muse opens a session (`checkSession`).
    pub check_session: bool,
}

const OTHER: &str = "acp_initialize_failed";
const CLOSED: &str = "acp_probe_process_closed";

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
fn is_cancelled(flag: &AtomicBool) -> bool {
    flag.load(std::sync::atomic::Ordering::Acquire)
}
/// `text(value, max)`: the probe's string rule (trimmed, no control characters).
fn text(value: &Value, max: usize) -> Option<&str> {
    value.as_str().filter(|s| oc::text(s, max))
}
/// Errors that are not a client's own are shown only when they have a vendor-code shape.
fn coded(message: &str) -> String {
    let shape = regex::Regex::new(r"^(?:acp|pi|opencode|dedicated_agent)_[a-z0-9_]+$").unwrap();
    if shape.is_match(message) {
        message.to_owned()
    } else {
        OTHER.to_owned()
    }
}
/// The values `secretValues` finds in an environment.
fn secrets(env: &Env) -> Vec<String> {
    env.iter()
        .filter(|(name, _)| {
            let upper = name.to_uppercase();
            !matches!(upper.as_str(), "TBH_CREDENTIAL_BACKEND" | "AGENT_CLI_CREDENTIAL_STORE")
                && ["KEY", "TOKEN", "SECRET", "PASSWORD", "CREDENTIAL"].iter().any(|w| upper.contains(w))
        })
        .map(|(_, v)| v.clone())
        .collect()
}
fn private_directory(path: &Path) -> Result<(), String> {
    crate::pi::bridge::private_directory(path).map_err(|_| OTHER.to_owned())
}

// ------------------------------------------------------------------ the child

struct Child {
    process: OwnedProcess,
    stdin: Option<std::process::ChildStdin>,
    output: mpsc::Receiver<Option<Vec<u8>>>,
    threads: Vec<std::thread::JoinHandle<()>>,
}
enum Heard {
    Bytes(Vec<u8>),
    Closed,
    Quiet,
}
impl Child {
    /// `startCodevalancheAcpSetupProcess`: the command in the private home, piped, contained.
    fn start(command: &str, args: &[String], home: &Path, env: &Env) -> Option<Child> {
        let mut spawn = std::process::Command::new(command);
        spawn.args(args).current_dir(home).env_clear().envs(env);
        let mut process = OwnedProcess::spawn(&mut spawn).ok()?;
        let (stdin, stdout, stderr) = (process.take_stdin(), process.take_stdout(), process.take_stderr());
        let (sender, output) = super::probe::output_channel();
        let mut threads = Vec::new();
        if let Some(mut stdout) = stdout {
            threads.push(std::thread::spawn(move || {
                let mut buffer = [0u8; 8192];
                loop {
                    match stdout.read(&mut buffer) {
                        Ok(0) | Err(_) => {
                            let _ = sender.send(None);
                            break;
                        }
                        Ok(n) => {
                            if sender.send(Some(buffer[..n].to_vec())).is_err() {
                                break;
                            }
                        }
                    }
                }
            }));
        }
        if let Some(mut stderr) = stderr {
            // `process.child.stderr.resume()`: vendor diagnostics are drained, never kept.
            threads.push(std::thread::spawn(move || {
                let mut sink = [0u8; 8192];
                while matches!(stderr.read(&mut sink), Ok(n) if n > 0) {}
            }));
        }
        Some(Child { process, stdin, output, threads })
    }
    fn write(&mut self, line: &str) -> bool {
        match self.stdin.as_mut() {
            Some(stdin) => stdin.write_all(line.as_bytes()).and_then(|_| stdin.flush()).is_ok(),
            None => false,
        }
    }
    fn hear(&mut self, wait: Duration) -> Heard {
        match self.output.recv_timeout(wait) {
            Ok(Some(bytes)) => Heard::Bytes(bytes),
            Ok(None) | Err(mpsc::RecvTimeoutError::Disconnected) => Heard::Closed,
            Err(mpsc::RecvTimeoutError::Timeout) => Heard::Quiet,
        }
    }
    /// `process.stop()`: the input ends, the tree is ended; true when it is gone.
    fn stop(mut self) -> bool {
        drop(self.output);
        drop(self.stdin.take());
        self.process.terminate();
        for thread in self.threads.drain(..) {
            let _ = thread.join();
        }
        true
    }
}

// ------------------------------------------------------------------- OpenCode

/// The client's calls, one at a time, over the sockets it asks for.
struct Http<'a> {
    client: oc::Client,
    sockets: Sockets,
    tx: http::ReplySender,
    rx: http::ReplyReceiver,
    addr: std::net::SocketAddr,
    headers: Vec<(String, String)>,
    timers: HashMap<u64, Instant>,
    settled: HashMap<u64, Result<Value, oc::HttpError>>,
    child: &'a mut Child,
    child_closed: bool,
    cancelled: &'a AtomicBool,
}
impl Http<'_> {
    fn apply(&mut self, outs: Vec<HttpOut>) {
        for out in outs {
            match out {
                HttpOut::Http { req, method, path, body, stream, timeout_ms } => http::spawn(
                    self.addr,
                    http::Call { req, method, path, body: body.map(|b| b.to_string().into_bytes()), stream, timeout: Duration::from_millis(timeout_ms), headers: self.headers.clone() },
                    &self.sockets,
                    self.tx.clone(),
                ),
                HttpOut::AbortHttp(req) => self.sockets.abort(req),
                HttpOut::SetTimer { id, ms } => {
                    self.timers.insert(id, Instant::now() + Duration::from_millis(ms));
                }
                HttpOut::ClearTimer(id) => {
                    self.timers.remove(&id);
                }
                HttpOut::Settled { op, result } => {
                    self.settled.insert(op, result);
                }
                // A setup never prompts: nothing else is expected.
                _ => {}
            }
        }
    }
    fn call(&mut self, call: Call) -> Result<Value, String> {
        let (op, outs) = self.client.call(call);
        self.apply(outs);
        loop {
            if let Some(result) = self.settled.remove(&op) {
                return result.map_err(|e| e.code);
            }
            if is_cancelled(self.cancelled) {
                let outs = self.client.abort();
                self.apply(outs);
                return Err(CLOSED.to_owned());
            }
            let due: Vec<u64> = self.timers.iter().filter(|(_, at)| **at <= Instant::now()).map(|(id, _)| *id).collect();
            for id in due {
                self.timers.remove(&id);
                let outs = self.client.timer(id);
                self.apply(outs);
            }
            match self.rx.recv_timeout(Duration::from_millis(5)) {
                Ok(Msg::Reply(req, reply)) => {
                    let outs = self.client.http_reply(req, reply);
                    self.apply(outs);
                }
                Ok(Msg::Chunk(req, bytes)) => {
                    let outs = self.client.stream_chunk(req, &bytes);
                    self.apply(outs);
                }
                Ok(Msg::End(req)) => {
                    let outs = self.client.stream_end(req);
                    self.apply(outs);
                }
                Ok(Msg::Error(req)) => {
                    let outs = self.client.stream_error(req);
                    self.apply(outs);
                }
                Err(_) => {}
            }
            // The server's output is only drained; its end is noticed, not acted on until the call is over.
            if !self.child_closed {
                if let Heard::Closed = self.child.hear(Duration::ZERO) {
                    self.child_closed = true;
                }
            }
        }
    }
    fn check(&self) -> Result<(), String> {
        if is_cancelled(self.cancelled) || self.child_closed {
            return Err(CLOSED.into());
        }
        Ok(())
    }
}

fn wait_for_endpoint(child: &mut Child, cancelled: &AtomicBool) -> Result<String, String> {
    let mut watcher = Watcher::new();
    let deadline = Instant::now() + Duration::from_millis(ENDPOINT_TIMEOUT_MS);
    loop {
        let settled = if is_cancelled(cancelled) {
            watcher.abort()
        } else if Instant::now() >= deadline {
            watcher.timeout()
        } else {
            match child.hear(Duration::from_millis(10)) {
                Heard::Bytes(bytes) => watcher.data(&bytes),
                // The process 'close' aborts the setup before the endpoint wait sees it end.
                Heard::Closed => watcher.abort(),
                Heard::Quiet => None,
            }
        };
        match settled {
            Some(Outcome::Endpoint(url)) => return Ok(url),
            Some(Outcome::Failed(code)) => return Err(code.to_owned()),
            None => {}
        }
    }
}

fn probe_opencode(launch: &Value, provider: &str, input: &Input, mut env: Env) -> Result<Value, String> {
    let password: String = (0..32).map(|_| format!("{:02x}", rand::random::<u8>())).collect();
    env.insert("OPENCODE_SERVER_PASSWORD".into(), password.clone());
    let secrets = secrets(&env);
    let model_id = |value: &Value| text(value, 512).is_some_and(|v| !secrets.iter().any(|s| !s.is_empty() && v.contains(s.as_str())));
    let dirs = ["TEMP", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "OPENCODE_CONFIG_DIR", "OPENCODE_TEST_MANAGED_CONFIG_DIR"];
    let args = launch["args"].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(str::to_owned)).collect::<Vec<_>>();
    let command = launch["command"].as_str().unwrap_or_default();

    let mut child: Option<Child> = None;
    let outcome = (|| -> Result<Value, String> {
        if is_cancelled(input.cancelled) {
            return Err(CLOSED.into());
        }
        private_directory(input.home)?;
        for name in dirs {
            private_directory(Path::new(env.get(name).ok_or_else(|| OTHER.to_owned())?))?;
        }
        if is_cancelled(input.cancelled) {
            return Err(CLOSED.into());
        }
        child = Child::start(command, &args, input.home, &env);
        let running = child.as_mut().ok_or("opencode_process_failed")?;
        let endpoint = wait_for_endpoint(running, input.cancelled)?;
        if is_cancelled(input.cancelled) {
            return Err(CLOSED.into());
        }
        let client = oc::Client::new(Config { base_url: endpoint.clone(), server_password: password.clone(), workspace_root: input.home.to_string_lossy().into_owned(), provider_id: provider.to_owned() })
            .map_err(|e| e.code)?;
        let (tx, rx) = http::reply_channel();
        let headers = client.headers();
        let addr = http::address(&endpoint).ok_or("opencode_transport_invalid")?;
        let mut pump = Http { client, sockets: Sockets::default(), tx, rx, addr, headers, timers: HashMap::new(), settled: HashMap::new(), child: running, child_closed: false, cancelled: input.cancelled };

        let health = pump.call(Call::Health)?;
        pump.check()?;
        let mut providers = pump.call(Call::Providers)?;
        if !providers.is_object() {
            providers = json!({});
        }
        pump.check()?;
        let methods = pump.call(Call::ListAuthMethods)?;
        pump.check()?;
        let offered: Vec<Value> = if provider == "openai" || provider == "github-copilot" {
            methods
                .as_array()
                .into_iter()
                .flatten()
                .filter(|m| {
                    m["type"] == "oauth"
                        && m["index"].as_i64().is_some_and(|i| (0..32).contains(&i))
                        && text(&m["label"], 256).is_some()
                })
                .take(8)
                .cloned()
                .collect()
        } else {
            vec![]
        };
        let auth_methods: Vec<Value> = offered
            .iter()
            .map(|m| json!({"id": format!("opencode:oauth:{provider}:{}", m["index"]), "name": m["label"], "type": "oauth"}))
            .collect();
        if let Some((agent, method_id)) = input.authentication {
            if launch["credentialConnectionId"].is_string() || agent != "dedicated:opencode" {
                return Err("opencode_auth_method_forbidden".into());
            }
            let method = offered
                .iter()
                .find(|m| format!("opencode:oauth:{provider}:{}", m["index"]) == method_id)
                .ok_or("opencode_auth_method_forbidden")?;
            let show = input.open_authentication_url.ok_or("opencode_authentication_ui_unavailable")?;
            let index = method["index"].as_i64().unwrap_or(0);
            let authorization = pump.call(Call::Authorize { method: index, inputs: None })?;
            pump.check()?;
            if authorization["method"] != "auto" {
                return Err("opencode_authentication_manual_code_required".into());
            }
            show(authorization["url"].as_str().unwrap_or_default(), authorization["instructions"].as_str(), false).map_err(|e| coded(&e))?;
            pump.check()?;
            pump.call(Call::Callback { method: index, code: None })?;
            pump.check()?;
            providers = pump.call(Call::Providers)?;
            if !providers.is_object() {
                providers = json!({});
            }
            pump.check()?;
        }
        let connected = providers["connected"].as_array().is_some_and(|c| c.iter().any(|p| p == provider));
        if input.authentication.is_some() && !connected {
            return Err("opencode_authentication_unconfirmed".into());
        }
        let selected: Vec<&Value> = providers["all"].as_array().into_iter().flatten().filter(|row| row["id"] == provider).collect();
        let dictionary = if selected.len() == 1 { selected[0]["models"].as_object() } else { None };
        let mut native_models = Vec::new();
        let mut thought_levels = Map::new();
        for (id, descriptor) in dictionary.into_iter().flatten().take(4096) {
            let row = descriptor.as_object();
            if !model_id(&Value::from(id.as_str()))
                || row.is_none()
                || row.is_some_and(|r| r.get("id").is_some_and(|v| v != id.as_str()) || r.get("providerID").is_some_and(|v| v != provider))
            {
                continue;
            }
            let name = descriptor.get("name").unwrap_or(&Value::Null);
            let label = text(name, 256).map(str::to_owned).or_else(|| text(&Value::from(id.as_str()), 256).map(str::to_owned));
            if let Some(label) = label {
                native_models.push(json!({"id": id, "label": label}));
                if let Some(levels) = levels::from_variants(&descriptor["variants"]).filter(|_| thought_levels.len() < 512) {
                    thought_levels.insert(id.clone(), levels);
                }
            }
        }
        let session = pump.call(Call::Create { title: None })?;
        pump.check()?;
        let read = pump.call(Call::Read(session["id"].as_str().unwrap_or_default().to_owned()))?;
        pump.check()?;
        let session_model = read["model"].as_object().map(|_| &read["model"]);
        let default = &providers["default"][provider];
        let actual = match session_model {
            Some(m) if m["providerID"] == provider && model_id(&m["id"]) => m["id"].clone(),
            _ if model_id(default) => default.clone(),
            _ => Value::Null,
        };
        let mut observed = Map::new();
        observed.insert("protocolVersion".into(), Value::Null);
        observed.insert("protocol".into(), json!("opencode_http"));
        observed.insert("agentInfo".into(), json!({"version": health["version"]}));
        observed.insert("agentCapabilities".into(), json!({}));
        observed.insert("authMethods".into(), Value::Array(auth_methods));
        observed.insert("observedAt".into(), json!(now_ms()));
        observed.insert("sessionCreated".into(), json!(true));
        observed.insert("nativeAuthenticated".into(), json!(connected));
        observed.insert("nativeProviderId".into(), json!(provider));
        observed.insert("nativeModels".into(), Value::Array(native_models));
        observed.insert("effectiveModelId".into(), actual);
        observed.insert(levels::KEY.into(), Value::Object(thought_levels));
        if let (Some((_, method)), true) = (input.authentication, connected) {
            observed.insert("authenticatedMethodId".into(), json!(method));
        }
        pump.check()?;
        pump.sockets.abort_all();
        Ok(Value::Object(observed))
    })();
    let mut result = outcome.map_err(|code| coded(&code));
    if let Some(child) = child {
        if !child.stop() {
            result = Err("acp_process_cleanup_unconfirmed".into());
        }
    }
    let observed = result?;
    Ok(redact(observed, &secrets))
}

// ------------------------------------------------------------------------- Pi

fn probe_pi(launch: &Value, provider: &str, input: &Input, env: Env) -> Result<Value, String> {
    let secrets = secrets(&env);
    let model_id = |value: &Value| text(value, 512).is_some_and(|v| !secrets.iter().any(|s| !s.is_empty() && v.contains(s.as_str())));
    let dirs = ["TEMP", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"];
    let mut args: Vec<String> = launch["args"].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(str::to_owned)).collect();
    args.extend(["--no-tools", "--no-session", "--provider"].map(str::to_owned));
    args.push(provider.to_owned());
    let command = launch["command"].as_str().unwrap_or_default();

    let mut child: Option<Child> = None;
    let outcome = (|| -> Result<Value, String> {
        if is_cancelled(input.cancelled) {
            return Err(CLOSED.into());
        }
        pi::bridge::prepare_profile(input.home).map_err(str::to_owned)?;
        private_directory(input.home)?;
        for name in dirs {
            private_directory(Path::new(env.get(name).ok_or_else(|| OTHER.to_owned())?))?;
        }
        if is_cancelled(input.cancelled) {
            return Err(CLOSED.into());
        }
        child = Child::start(command, &args, input.home, &env);
        let run_id = format!("setup-{}", uuid());
        let mut client = pic::Client::new(pic::Context { run_id, connection_id: "setup-owned-profile".into() }, false).map_err(|e| e.code)?;
        let Some(running) = child.as_mut() else {
            client.close("pi_transport_closed");
            let sent = client.get_state(Instant::now());
            return Err(sent.err().map(|e| e.code).unwrap_or_else(|| "pi_transport_closed".into()));
        };
        let mut call = |client: &mut pic::Client, sent: Result<(String, String), pic::PiError>| -> Result<Value, String> {
            let (id, line) = sent.map_err(|e| e.code)?;
            if !running.write(&line) {
                client.write_failed();
            }
            let mut answers: HashMap<String, Result<Value, pic::PiError>> = HashMap::new();
            loop {
                for out in client.take_out() {
                    match out {
                        pic::Out::Response { id, result } => {
                            answers.insert(id, result);
                        }
                        pic::Out::Write(line) => {
                            if !running.write(&line) {
                                client.write_failed();
                            }
                        }
                        _ => {}
                    }
                }
                if let Some(result) = answers.remove(&id) {
                    return result.map_err(|e| e.code);
                }
                if client.is_closed() {
                    return Err(client.close_code().unwrap_or("pi_transport_closed").to_owned());
                }
                if is_cancelled(input.cancelled) {
                    client.context_abort(Instant::now());
                    client.close("pi_cancelled");
                    return Err(CLOSED.into());
                }
                client.expire(Instant::now());
                match running.hear(Duration::from_millis(10)) {
                    Heard::Bytes(bytes) => client.accept(&bytes, Instant::now()),
                    Heard::Closed => {
                        client.context_abort(Instant::now());
                        client.close("pi_transport_closed");
                    }
                    Heard::Quiet => {}
                }
            }
        };
        let sent = client.get_state(Instant::now());
        let value = call(&mut client, sent)?;
        let state = client.got_state(&value).map_err(|e| e.code)?;
        if is_cancelled(input.cancelled) {
            return Err(CLOSED.into());
        }
        let sent = client.get_available_models(Instant::now());
        let value = call(&mut client, sent)?;
        let models = client.got_models(&value).map_err(|e| e.code)?;
        if is_cancelled(input.cancelled) {
            return Err(CLOSED.into());
        }
        let own: Vec<&Value> = models.iter().filter(|m| m["provider"] == provider && model_id(&m["id"])).take(4096).collect();
        let native_models: Vec<Value> = own
            .iter()
            .filter_map(|m| {
                let label = text(&m["name"], 256).or_else(|| text(&m["id"], 256))?;
                Some(json!({"id": m["id"], "label": label}))
            })
            .collect();
        let current = state
            .model()
            .filter(|m| m["provider"] == provider && model_id(&m["id"]) && m["id"].as_str().is_some_and(|id| id.to_lowercase() != "unknown"))
            .map(|m| m["id"].clone());
        let version = text(&state.value["version"], 128).map(str::to_owned);
        let authenticated = launch["credentialConnectionId"].is_string()
            && current.as_ref().is_some_and(|c| native_models.iter().any(|m| m["id"] == *c));
        let mut observed = Map::new();
        observed.insert("protocolVersion".into(), Value::Null);
        observed.insert("protocol".into(), json!("pi_rpc"));
        observed.insert("agentInfo".into(), version.map_or(Value::Null, |v| json!({"version": v})));
        observed.insert("agentCapabilities".into(), json!({}));
        observed.insert("authMethods".into(), json!([]));
        observed.insert("observedAt".into(), json!(now_ms()));
        observed.insert("sessionCreated".into(), json!(text(&state.value["sessionId"], 512).is_some()));
        observed.insert("nativeAuthenticated".into(), json!(authenticated));
        observed.insert("nativeProviderId".into(), json!(provider));
        observed.insert("nativeModels".into(), Value::Array(native_models));
        observed.insert("effectiveModelId".into(), current.unwrap_or(Value::Null));
        if is_cancelled(input.cancelled) {
            return Err(CLOSED.into());
        }
        Ok(Value::Object(observed))
    })();
    let mut result = outcome.map_err(|code| coded(&code));
    if let Some(child) = child {
        if !child.stop() {
            result = Err("acp_process_cleanup_unconfirmed".into());
        }
    }
    let observed = result?;
    Ok(redact(observed, &secrets))
}

// ----------------------------------------------------------------------- Muse

fn owns_home(home: &Path, value: &Value) -> bool {
    let Some(path) = value.as_str().filter(|p| crate::acp_connections::node_is_absolute(p)) else { return false };
    crate::acp_connections::admission::lexical(path).starts_with(crate::acp_connections::admission::lexical(&home.to_string_lossy()))
}
fn default_model<'a>(session: &Value, models: &'a [Value]) -> Option<&'a Value> {
    let known = |v: &Value| v.as_str().is_some_and(|s| !s.is_empty() && s != "unknown");
    if !known(&session["modelId"]) || !known(&session["providerId"]) {
        return None;
    }
    let mut matches = models.iter().filter(|m| m["modelId"] == session["modelId"] && m["providerId"] == session["providerId"] && m.get("profileId").is_none_or(Value::is_null));
    let first = matches.next()?;
    matches.next().is_none().then_some(first)
}

fn probe_muse(launch: &Value, input: &Input, env: Env) -> Result<Value, String> {
    let secrets = secrets(&env);
    let command = launch["command"].as_str().unwrap_or_default();
    let args: Vec<String> = launch["args"].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(str::to_owned)).collect();
    private_directory(input.home).map_err(|_| OTHER.to_owned())?;
    if is_cancelled(input.cancelled) {
        return Err("acp_muse_cancelled".into());
    }
    let name = input.home.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mut child = Child::start(command, &args, input.home, &env);
    let mut client = msp::Client::new(msp::Context { run_id: "muse-setup".into(), connection_id: name }).map_err(|e| e.code)?;
    let mut observed: Option<Map<String, Value>> = None;
    let mut failure: Option<String> = None;
    if child.is_none() {
        client.close("msp_process_failed");
    }
    let mut body = || -> Result<(), String> {
        let mut running = child.as_mut();
        let call = |client: &mut msp::Client, running: &mut Option<&mut Child>, sent: Result<(String, String), msp::MspError>| -> Result<Value, String> {
            let (id, line) = sent.map_err(|e| e.code)?;
            let mut answers: HashMap<String, Result<Value, msp::MspError>> = HashMap::new();
            let mut lines = vec![line];
            loop {
                for line in lines.drain(..) {
                    if !running.as_mut().is_some_and(|c| c.write(&line)) {
                        client.write_failed();
                    }
                }
                for out in client.take_out() {
                    match out {
                        msp::Out::Response { id, result } => {
                            answers.insert(id, result);
                        }
                        msp::Out::Write(line) => lines.push(line),
                        _ => {}
                    }
                }
                if !lines.is_empty() {
                    continue;
                }
                if let Some(result) = answers.remove(&id) {
                    return result.map_err(|e| e.code);
                }
                if client.is_closed() {
                    return Err(client.close_code().unwrap_or("msp_transport_closed").to_owned());
                }
                if is_cancelled(input.cancelled) {
                    client.close("msp_cancelled");
                    continue;
                }
                client.expire(Instant::now());
                match running.as_mut() {
                    Some(c) => match c.hear(Duration::from_millis(10)) {
                        Heard::Bytes(bytes) => client.accept(&bytes, Instant::now()),
                        Heard::Closed => client.close("msp_process_closed"),
                        Heard::Quiet => {}
                    },
                    None => client.close("msp_process_failed"),
                }
            }
        };
        let sent = client.initialize(Instant::now());
        let answered = call(&mut client, &mut running, sent);
        let handshake = client.initialized(match answered {
            Ok(value) => Ok(value),
            Err(code) => return Err(code),
        })
        .map_err(|e| e.code)?;
        let mut record = Map::new();
        record.insert("protocol".into(), json!("muse_msp"));
        record.insert("protocolVersion".into(), Value::Null);
        record.insert("agentInfo".into(), if handshake["serverInfo"].is_object() { handshake["serverInfo"].clone() } else { json!({}) });
        let mut capabilities = Map::new();
        for key in ["schema", "grantedCapabilities", "experimentalApi", "sessionDurability", "sandboxAvailability", "sandboxUnavailableReason", "platformFamily", "platformOs"] {
            if let Some(value) = handshake.get(key) {
                capabilities.insert(key.into(), value.clone());
            }
        }
        record.insert("agentCapabilities".into(), Value::Object(capabilities));
        record.insert("authMethods".into(), json!([]));
        record.insert("sessionCreated".into(), json!(false));
        record.insert("nativeAuthenticated".into(), json!(false));
        record.insert("nativeModels".into(), json!([]));
        record.insert("effectiveModelId".into(), Value::Null);
        record.insert("observedAt".into(), json!(now_ms()));
        let has_key = false;
        if !owns_home(input.home, &handshake["museHome"]) {
            record.insert("sessionError".into(), json!("acp_muse_profile_binding_changed"));
        } else if handshake["sandboxAvailability"] != "available" {
            record.insert("sessionError".into(), json!("acp_muse_sandbox_unavailable"));
        } else if !has_key {
            record.insert("sessionError".into(), json!("acp_muse_key_required"));
        } else if input.check_session {
            let home = input.home.to_string_lossy().into_owned();
            let unverified = |record: &mut Map<String, Value>| record.insert("sessionError".into(), json!("acp_muse_session_unverified"));
            let sent = client.start_session(&home, Instant::now());
            match call(&mut client, &mut running, sent).and_then(|v| client.session_started(Ok(v)).map_err(|e| e.code)) {
                Err(_) => {
                    unverified(&mut record);
                }
                Ok(opened) => {
                    let session = if opened["session"].is_object() { opened["session"].clone() } else { json!({}) };
                    record.insert("sessionCreated".into(), json!(true));
                    record.insert("effectiveModelId".into(), if session["modelId"].is_string() { session["modelId"].clone() } else { Value::Null });
                    if session["providerId"].is_string() {
                        record.insert("nativeProviderId".into(), session["providerId"].clone());
                    }
                    let session_id = session["sessionId"].as_str().unwrap_or_default().to_owned();
                    let sent = client.list_models(Instant::now());
                    match call(&mut client, &mut running, sent).and_then(|v| client.models_listed(&session_id, Ok(v)).map_err(|e| e.code)) {
                        Err(_) => {
                            unverified(&mut record);
                        }
                        Ok(models) => {
                            let native: Vec<Value> = models
                                .iter()
                                .filter(|m| m["modelId"].is_string() && m["providerId"] == session["providerId"] && m.get("profileId").is_none_or(Value::is_null))
                                .map(|m| {
                                    let label = m["displayLabel"].as_str().filter(|l| !l.is_empty()).unwrap_or_else(|| m["modelId"].as_str().unwrap_or_default());
                                    json!({"id": m["modelId"], "label": utf16_prefix(label, 256)})
                                })
                                .collect();
                            record.insert("nativeModels".into(), Value::Array(native));
                            if default_model(&session, &models).is_none() {
                                record.insert("sessionError".into(), json!("acp_muse_model_unverified"));
                            } else {
                                record.insert("nativeAuthenticated".into(), json!(true));
                            }
                        }
                    }
                }
            }
        }
        observed = Some(record);
        Ok(())
    };
    if let Err(code) = body() {
        failure = Some(code);
    }
    client.close("msp_transport_closed");
    let cleaned = child.map_or(true, Child::stop);
    if !cleaned {
        return Err("acp_muse_cleanup_unconfirmed".into());
    }
    if let Some(code) = failure {
        return Err(code);
    }
    if is_cancelled(input.cancelled) {
        return Err("acp_muse_cancelled".into());
    }
    Ok(redact(Value::Object(observed.ok_or("acp_muse_key_binding_changed")?), &secrets))
}
/// `slice(0, limit)` in UTF-16 units.
fn utf16_prefix(value: &str, limit: usize) -> String {
    let mut count = 0;
    value
        .chars()
        .take_while(|c| {
            count += c.len_utf16();
            count <= limit
        })
        .collect()
}

// ---------------------------------------------------------------------- entry

fn uuid() -> String {
    let mut bytes: [u8; 16] = rand::random();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}
/// `probeCodevalancheDedicatedAgentLaunch` for `opencode_http` and `pi_rpc`;
/// `probeCodevalancheMuseLaunch` for `muse_msp`.
pub fn probe(launch: &Value, input: &Input) -> Result<Value, String> {
    let command = launch["command"].as_str().unwrap_or_default();
    let is_file = || std::fs::metadata(command).map(|m| m.is_file()).unwrap_or(false);
    let absolute = |p: &str| crate::acp_connections::node_is_absolute(p);
    if launch["protocol"] == "muse_msp" {
        if is_cancelled(input.cancelled) {
            return Err("acp_muse_cancelled".into());
        }
        if !absolute(&input.home.to_string_lossy()) || !absolute(command) || !is_file() || launch["dedicatedAgent"] != "muse" {
            return Err("acp_muse_launch_invalid".into());
        }
        if launch["credentialConnectionId"].is_string() {
            return Err("acp_muse_key_binding_unqualified".into());
        }
        let env = environment::dedicated_environment("muse", input.home, input.source, None).map_err(str::to_owned)?;
        return probe_muse(launch, input, env);
    }
    let agent = launch["dedicatedAgent"].as_str().unwrap_or_default();
    let provider = launch["nativeProviderId"].as_str().unwrap_or_default();
    let valid = absolute(command)
        && is_file()
        && absolute(&input.home.to_string_lossy())
        && oc::text(provider, 128)
        && regex::Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]*$").unwrap().is_match(provider)
        && launch["environment"].as_object().is_none_or(|e| e.is_empty())
        && (agent == "opencode" && launch["protocol"] == "opencode_http" || agent == "pi" && launch["protocol"] == "pi_rpc");
    if !valid {
        return Err("acp_probe_launch_invalid".into());
    }
    if input.authentication.is_some() && agent != "opencode" {
        return Err("opencode_auth_method_forbidden".into());
    }
    if launch["credentialConnectionId"].is_string() {
        // A bound key is read through the connection lease; without it the binding cannot be honoured.
        let bound = launch["credentialProviderId"].as_str().and_then(native_provider);
        if bound.as_deref() != Some(provider) {
            return Err("dedicated_agent_provider_binding_changed".into());
        }
        return Err("acp_key_binding_unqualified".into());
    }
    if agent == "opencode" && launch["args"] != json!(["serve", "--hostname", "127.0.0.1", "--port", "0"]) {
        return Err("acp_probe_launch_invalid".into());
    }
    let env = environment::dedicated_environment(agent, input.home, input.source, Some(provider)).map_err(str::to_owned)?;
    if agent == "opencode" {
        probe_opencode(launch, provider, input, env)
    } else {
        probe_pi(launch, provider, input, env)
    }
}
/// `codevalancheDedicatedNativeProviderId`: the native provider a credential provider maps to.
fn native_provider(credential_provider: &str) -> Option<String> {
    let id = match credential_provider {
        "anthropic" => "anthropic",
        "openai" => "openai",
        "gemini" => "google",
        "deepseek" => "deepseek",
        "grok" => "xai",
        "zai" => "zai",
        "moonshot" => "moonshotai",
        "meta" => "meta",
        _ => return None,
    };
    Some(id.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_projection_preserves_synthetic_keys_and_markers() {
        let known = ["p24-fixture-atom".to_owned()];
        let observed = json!({
            "z-order": 17,
            "p24-fixture-atom": ["prefix p24-fixture-atom suffix", false, null],
            "a-order": {"marker": "[REDACTED]"},
        });
        let projected = redact(observed.clone(), &known);
        assert_eq!(
            projected.as_object().unwrap().keys().collect::<Vec<_>>(),
            observed.as_object().unwrap().keys().collect::<Vec<_>>(),
        );
        assert_eq!(projected["z-order"], observed["z-order"]);
        assert_eq!(projected["a-order"], observed["a-order"]);
        assert_eq!(projected["p24-fixture-atom"], json!(["prefix [REDACTED] suffix", false, null]));
        assert_eq!(
            codevalanche_agent_process::redaction::diagnostic(r#"{"token":"p24-fixture-atom","stage":"ready"}"#),
            r#"{"token":"[REDACTED]","stage":"ready"}"#,
        );
    }
}
