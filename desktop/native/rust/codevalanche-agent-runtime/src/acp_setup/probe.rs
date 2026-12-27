//! `probeCodevalancheDesktopAcpLaunch`: the setup-only process. It starts the
//! agent in its private home, sends `initialize`, an allowed vendor
//! authentication, and `session/new`; it never prompts or runs the
//! application. The agent runs contained (`OwnedProcess`).
//!
//! Kimi's terminal sign-in (`kimi_login`) runs between two plain probes. The
//! OpenCode HTTP, Pi RPC and Muse MSP probes are the setup half of the
//! dedicated agents (`dedicated_probe`); a `cvconn_` credential binding answers
//! `acp_key_binding_unqualified` until the connection leases exist.
use crate::acp_connections::{environment, levels, policy};
use codevalanche_acp_client::{AcpClient, AcpEvent};
use codevalanche_process_supervisor::bounded_exchange::OwnedProcess;
use serde_json::{json, Map, Value};
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    path::Path,
    sync::mpsc,
    time::{Duration, Instant},
};

pub type Env = BTreeMap<String, String>;
const REQUEST: Duration = Duration::from_secs(30);
const AUTHENTICATION: Duration = Duration::from_secs(180);
/// Reading the reasoning levels of every model: the whole round, and one answer.
const LEVELS: Duration = Duration::from_secs(20);
const LEVEL: Duration = Duration::from_secs(5);

pub struct Input<'a> {
    pub home: &'a Path,
    pub source: &'a Env,
    pub check_session: bool,
    /// `{ agentId, methodId }` of a vendor sign-in the person asked for.
    pub authentication: Option<(&'a str, &'a str)>,
    pub cancelled: &'a std::sync::atomic::AtomicBool,
    /// Where Kimi's sign-in challenge goes (the sign-in stream's `authentication_url`).
    pub open_authentication_url: Option<super::kimi_login::OpenAuthenticationUrl<'a>>,
}

fn object(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
fn mkdir(path: &str) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path)
            .map_err(|_| "acp_probe_launch_invalid".to_owned())
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(path).map_err(|_| "acp_probe_launch_invalid".to_owned())
    }
}

type Output = Option<Vec<u8>>;

pub(super) fn output_channel() -> (mpsc::SyncSender<Output>, mpsc::Receiver<Output>) {
    mpsc::sync_channel(32)
}

fn link_channel() -> (mpsc::SyncSender<String>, mpsc::Receiver<String>) {
    mpsc::sync_channel(8)
}

struct Agent {
    process: OwnedProcess,
    stdin: std::process::ChildStdin,
    output: mpsc::Receiver<Option<Vec<u8>>>,
    client: AcpClient,
    /// Antigravity's browser sign-in links, taken out of its output before the ACP reader.
    sign_in: Option<mpsc::Receiver<String>>,
}
/// A signed-out `agy acp` asked for a browser sign-in nobody requested.
const ANTIGRAVITY_SIGNED_OUT: &str = "acp_authentication_required";

/// Splits `agy acp` output into lines and takes out the sign-in link line;
/// every other line goes on unchanged.
pub struct SignInLines {
    pending: Vec<u8>,
    passing: bool,
}
impl Default for SignInLines {
    fn default() -> Self {
        Self::new()
    }
}
impl SignInLines {
    pub fn new() -> Self {
        Self { pending: vec![], passing: false }
    }
    /// The bytes to pass on, and the links found in the complete lines read so far.
    pub fn push(&mut self, chunk: &[u8]) -> (Vec<u8>, Vec<String>) {
        // A link is at most 16 KiB plus its prefix. Once a line is too
        // long to be a challenge, stream it unchanged through its newline.
        const CANDIDATE_BYTES: usize = 32 * 1024;
        let (mut passed, mut links) = (vec![], vec![]);
        for part in chunk.split_inclusive(|b| *b == b'\n') {
            let complete = part.ends_with(b"\n");
            if self.passing || part.len() > CANDIDATE_BYTES - self.pending.len() {
                passed.append(&mut self.pending);
                passed.extend_from_slice(part);
                self.passing = !complete;
                continue;
            }
            self.pending.extend_from_slice(part);
            if complete {
                match antigravity_sign_in_link(&self.pending) {
                    Some(link) => links.push(link),
                    None => passed.extend_from_slice(&self.pending),
                }
                self.pending.clear();
            }
        }
        (passed, links)
    }
    /// What is left when the output ends.
    pub fn finish(&mut self) -> (Vec<u8>, Vec<String>) {
        self.passing = false;
        let rest = std::mem::take(&mut self.pending);
        match antigravity_sign_in_link(&rest) {
            Some(link) => (vec![], vec![link]),
            None => (rest, vec![]),
        }
    }
}
/// The Google sign-in link of an `Open the following link to authenticate the ACP server: <url>` line.
pub fn antigravity_sign_in_link(line: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(line).ok()?.trim_end_matches(['\r', '\n']);
    let raw = text.strip_prefix(policy::ANTIGRAVITY_SIGN_IN_PREFIX)?.trim();
    if raw.len() > 16_384 {
        return None;
    }
    let url = url::Url::parse(raw).ok()?;
    (url.scheme() == "https"
        && url.host_str() == Some("accounts.google.com")
        && url.username().is_empty()
        && url.password().is_none())
    .then(|| url.to_string())
}

impl Agent {
    /// One request/response exchange; other events are ignored (the probe has no
    /// application to show them to) and unknown requests are refused. A sign-in
    /// link Antigravity asks for ends the exchange as signed out.
    fn call(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
        cancelled: &std::sync::atomic::AtomicBool,
    ) -> Result<Value, String> {
        self.call_signing_in(method, params, timeout, cancelled, &mut |_| {
            Err(ANTIGRAVITY_SIGNED_OUT.to_owned())
        })
    }
    /// `call`, where `on_sign_in` receives each browser sign-in link the agent asks for.
    fn call_signing_in(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
        cancelled: &std::sync::atomic::AtomicBool,
        on_sign_in: &mut dyn FnMut(&str) -> Result<(), String>,
    ) -> Result<Value, String> {
        let frame = self
            .client
            .request_with_timeout(method, params, timeout)
            .map_err(|e| e.code)?;
        let mut bytes = serde_json::to_vec(&frame).map_err(|_| "acp_invalid_request".to_owned())?;
        bytes.push(b'\n');
        self.stdin
            .write_all(&bytes)
            .and_then(|_| self.stdin.flush())
            .map_err(|_| "acp_process_closed".to_owned())?;
        loop {
            if cancelled.load(std::sync::atomic::Ordering::Acquire) {
                return Err("acp_authentication_cancelled".into());
            }
            let mut events = self.client.expire_timeouts(Instant::now());
            let received = self.output.recv_timeout(Duration::from_millis(10));
            // The reader sends a link before any output that followed it, so a link always
            // reaches `on_sign_in` before the answer it led to.
            if let Some(links) = &self.sign_in {
                while let Ok(link) = links.try_recv() {
                    if cancelled.load(std::sync::atomic::Ordering::Acquire) {
                        return Err("acp_authentication_cancelled".into());
                    }
                    on_sign_in(&link)?;
                }
            }
            match received {
                Ok(Some(chunk)) => events.extend(self.client.feed(&chunk).map_err(|e| e.code)?),
                Ok(None) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("acp_process_closed".into())
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            for event in events {
                match event {
                    AcpEvent::Response {
                        method: got,
                        result,
                        ..
                    } if got == method => {
                        return if codevalanche_acp_client::validate_result(method, &result) {
                            Ok(result)
                        } else {
                            Err("acp_invalid_result".into())
                        };
                    }
                    AcpEvent::ErrorResponse { method: got, .. } if got == method => {
                        return Err("acp_rpc_error".into())
                    }
                    AcpEvent::RequestFailed {
                        method: got, error, ..
                    } if got == method => return Err(error.code),
                    AcpEvent::UnknownRequest { id, .. }
                    | AcpEvent::PermissionRequest { id, .. } => {
                        let refusal = json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not supported"}});
                        let mut line = serde_json::to_vec(&refusal)
                            .map_err(|_| "acp_invalid_request".to_owned())?;
                        line.push(b'\n');
                        let _ = self.stdin.write_all(&line);
                    }
                    _ => {}
                }
            }
        }
    }
}

impl Agent {
    /// Asks the setup session for the reasoning levels of each model: an agent
    /// names only those of the model in use. The session is this check's own
    /// and never gets a prompt; its model and level are put back at the end.
    fn levels(&mut self, session: &Value, cancelled: &std::sync::atomic::AtomicBool) -> Map<String, Value> {
        let end = Instant::now() + LEVELS;
        let (mut read, opened) = (Map::new(), &session["configOptions"]);
        let Some(model) = levels::selector(opened, "model") else { return read };
        let set = |agent: &mut Self, selector: &Value, value: &Value| {
            let params = json!({"sessionId":session["sessionId"],"configId":selector["id"],"value":value});
            agent.call("session/set_config_option", params, LEVEL, cancelled)
        };
        let mut keep = |id: &Value, options: &Value| {
            let levels = levels::selector(options, "thought_level").and_then(levels::from_selector);
            if let (Some(id), Some(levels)) = (id.as_str(), levels) {
                read.insert(id.to_owned(), levels);
            }
        };
        keep(&model["currentValue"], opened);
        let mut moved = false;
        for (id, _) in policy::selector_values(model, 64) {
            if id == model["currentValue"] {
                continue;
            }
            if Instant::now() >= end {
                break;
            }
            moved = true;
            match set(self, model, &id) {
                Ok(answer) => {
                    let taken = levels::selector(&answer["configOptions"], "model").is_some_and(|now| now["currentValue"] == id);
                    if taken {
                        keep(&id, &answer["configOptions"]);
                    }
                }
                // This model is not to be had now; the others may be.
                Err(code) if code == "acp_rpc_error" || code == "acp_invalid_result" => {}
                // Too slow: no more questions, but its model still goes back.
                Err(code) if code == "acp_request_timeout" => break,
                Err(_) => return read,
            }
        }
        if moved && set(self, model, &model["currentValue"]).is_ok() {
            if let Some(thought) = levels::selector(opened, "thought_level") {
                let _ = set(self, thought, &thought["currentValue"]);
            }
        }
        read
    }
}

/// `launch` is the stored launch record (`command`, `args`, `environment`, ...).
pub fn probe(launch: &Value, input: &Input) -> Result<Value, String> {
    use std::sync::atomic::Ordering;
    // OpenCode over HTTP, Pi over RPC and Muse over MSP have their own setup pumps.
    if launch["protocol"].as_str().is_some_and(|p| p != "acp") {
        return super::dedicated_probe::probe(
            launch,
            &super::dedicated_probe::Input {
                home: input.home,
                source: input.source,
                authentication: input.authentication,
                cancelled: input.cancelled,
                open_authentication_url: input.open_authentication_url,
                check_session: input.check_session,
            },
        );
    }
    if input.cancelled.load(Ordering::Acquire) {
        return Err("acp_authentication_cancelled".into());
    }
    let command = launch["command"].as_str().unwrap_or_default();
    if !crate::acp_connections::node_is_absolute(command)
        || !std::fs::metadata(command)
            .map(|m| m.is_file())
            .unwrap_or(false)
    {
        return Err("acp_probe_launch_invalid".into());
    }
    if launch["credentialConnectionId"].is_string() {
        return Err("acp_key_binding_unqualified".into());
    }
    if launch["dedicatedAgent"] == "kimi-code" {
        if let Some((agent_id, method)) = input.authentication {
            return kimi_sign_in(launch, input, agent_id, method);
        }
    }
    mkdir(&input.home.to_string_lossy())?;
    let args: Vec<String> = launch["args"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| a.as_str().map(str::to_owned))
        .collect();
    let overrides: Env = launch["environment"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_owned())))
        .collect();
    let env = match launch["dedicatedAgent"].as_str() {
        Some(agent) => environment::dedicated_environment(
            agent,
            input.home,
            input.source,
            launch["nativeProviderId"].as_str(),
        )
        .map_err(str::to_owned)?,
        None => environment::acp_environment(input.source, input.home, &overrides, false)
            .map_err(str::to_owned)?,
    };
    for name in [
        "TEMP",
        "APPDATA",
        "LOCALAPPDATA",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "GROK_HOME",
    ] {
        if let Some(folder) = env.get(name) {
            mkdir(folder)?;
        }
    }
    let mut spawn = std::process::Command::new(command);
    spawn
        .args(&args)
        .current_dir(input.home)
        .env_clear()
        .envs(&env);
    let mut process =
        OwnedProcess::spawn(&mut spawn).map_err(|_| "acp_process_failed".to_owned())?;
    let (stdin, mut stdout, mut stderr) = (
        process.take_stdin(),
        process.take_stdout(),
        process.take_stderr(),
    );
    let (Some(stdin), Some(mut stdout)) = (stdin, stdout.take()) else {
        return Err("acp_process_failed".into());
    };
    let antigravity = launch["dedicatedAgent"] == "antigravity";
    let (sender, output) = output_channel();
    let (link_sender, links) = link_channel();
    let stdout_links = link_sender.clone();
    let reader = std::thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        let mut lines = SignInLines::new();
        loop {
            match stdout.read(&mut buffer) {
                Ok(0) | Err(_) => {
                    if antigravity {
                        let (rest, found) = lines.finish();
                        found.into_iter().for_each(|l| drop(stdout_links.send(l)));
                        if !rest.is_empty() {
                            let _ = sender.send(Some(rest));
                        }
                    }
                    let _ = sender.send(None);
                    break;
                }
                Ok(n) if antigravity => {
                    let (passed, found) = lines.push(&buffer[..n]);
                    found.into_iter().for_each(|l| drop(stdout_links.send(l)));
                    if !passed.is_empty() && sender.send(Some(passed)).is_err() {
                        break;
                    }
                }
                Ok(n) => {
                    if sender.send(Some(buffer[..n].to_vec())).is_err() {
                        break;
                    }
                }
            }
        }
    });
    let drain = stderr.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut sink = [0u8; 8192];
            let mut lines = SignInLines::new();
            while let Ok(n) = pipe.read(&mut sink) {
                if n == 0 {
                    break;
                }
                if antigravity {
                    for link in lines.push(&sink[..n]).1 {
                        let _ = link_sender.send(link);
                    }
                }
            }
        })
    });
    let mut agent = Agent {
        process,
        stdin,
        output,
        client: AcpClient::new(),
        sign_in: antigravity.then_some(links),
    };
    let allowed: Vec<String> = input
        .authentication
        .map(|(agent_id, _)| policy::allowed_authentication_methods(agent_id, None))
        .unwrap_or_default();
    let mut observed: Option<Value> = None;
    // The method a session was opened with: the one asked for, or Antigravity's saved Google sign-in.
    let mut signed_in: Option<String> = input.authentication.map(|(_, m)| m.to_owned());
    let outcome = (|| -> Result<(), String> {
        let init = agent.call("initialize", json!({"protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"codevalanche","version":env!("CARGO_PKG_VERSION")}}), REQUEST, input.cancelled)?;
        if init["protocolVersion"].as_f64() != Some(1.0) {
            return Err("acp_protocol_version_unsupported".into());
        }
        let methods: Vec<Value> = init["authMethods"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|m| m.is_object())
            .cloned()
            .collect();
        let auth_methods: Vec<Value> = methods
            .iter()
            .map(|m| {
                let mut row = Map::new();
                row.insert(
                    "id".into(),
                    Value::from(
                        m["id"]
                            .as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| m["id"].to_string()),
                    ),
                );
                row.insert(
                    "name".into(),
                    m["name"].as_str().map_or(Value::Null, Value::from),
                );
                if let Some(kind) = m.get("type") {
                    row.insert(
                        "type".into(),
                        kind.as_str().map_or(Value::Null, Value::from),
                    );
                }
                Value::Object(row)
            })
            .collect();
        let mut record = Map::new();
        record.insert("protocolVersion".into(), json!(1));
        record.insert(
            "agentInfo".into(),
            if init["agentInfo"].is_object() {
                init["agentInfo"].clone()
            } else {
                Value::Null
            },
        );
        record.insert(
            "agentCapabilities".into(),
            if init["agentCapabilities"].is_object() {
                init["agentCapabilities"].clone()
            } else {
                json!({})
            },
        );
        record.insert("authMethods".into(), Value::Array(auth_methods));
        record.insert("observedAt".into(), json!(now_ms()));
        record.insert("sessionCreated".into(), json!(false));
        observed = Some(Value::Object(record));
        if let Some((_, method)) = input.authentication {
            // Only the shipped-implemented methods of an `agent` type are accepted.
            let usable = methods
                .iter()
                .any(|m| m["id"] == method && (m.get("type").is_none() || m["type"] == "agent"));
            if !allowed.iter().any(|a| a == method) || !usable {
                return Err("acp_auth_method_forbidden".into());
            }
            let mut show = |link: &str| -> Result<(), String> {
                match input.open_authentication_url {
                    Some(open) if antigravity => open(link, None, false),
                    _ => Err(ANTIGRAVITY_SIGNED_OUT.to_owned()),
                }
            };
            agent.call_signing_in(
                "authenticate",
                json!({"methodId":method}),
                AUTHENTICATION,
                input.cancelled,
                &mut show,
            )?;
        } else if antigravity {
            // `agy acp` is authenticated before every session; a Google account already
            // signed in to Antigravity on this PC answers without a browser. Signed out, no
            // session is opened and the connection offers its sign-in instead.
            let usable = methods.iter().any(|m| m["id"] == policy::ANTIGRAVITY_SIGN_IN);
            let answer = if usable {
                agent.call(
                    "authenticate",
                    json!({"methodId":policy::ANTIGRAVITY_SIGN_IN}),
                    AUTHENTICATION,
                    input.cancelled,
                )
            } else {
                Err(ANTIGRAVITY_SIGNED_OUT.to_owned())
            };
            match answer {
                Ok(_) => signed_in = Some(policy::ANTIGRAVITY_SIGN_IN.to_owned()),
                Err(code) if code == "acp_authentication_cancelled" => return Err(code),
                Err(_) => return Ok(()),
            }
        }
        if input.check_session {
            let cwd = input.home.to_string_lossy().into_owned();
            let record = observed
                .as_mut()
                .and_then(Value::as_object_mut)
                .ok_or("acp_initialize_failed")?;
            match agent.call(
                "session/new",
                json!({"cwd":cwd,"mcpServers":[]}),
                REQUEST,
                input.cancelled,
            ) {
                Ok(session) => {
                    record.insert("sessionCreated".into(), json!(true));
                    if let Some(method) = &signed_in {
                        record.insert("authenticatedMethodId".into(), json!(method));
                    }
                    if object(&session["models"]).is_some() {
                        record.insert("models".into(), session["models"].clone());
                    }
                    if object(&session["modes"]).is_some() {
                        record.insert("modes".into(), session["modes"].clone());
                    }
                    if let Some(options) = session["configOptions"]
                        .as_array()
                        .filter(|o| o.len() <= 128 && o.iter().all(Value::is_object))
                    {
                        record.insert("configOptions".into(), Value::Array(options.clone()));
                        let known = launch["dedicatedAgent"].is_string();
                        if levels::unread(&Value::Object(record.clone()), known) {
                            let read = agent.levels(&session, input.cancelled);
                            record.insert(levels::KEY.into(), Value::Object(read));
                        }
                    }
                }
                Err(code) if code == "acp_authentication_cancelled" => return Err(code),
                Err(code) => {
                    let known = [
                        "acp_rpc_error",
                        "acp_invalid_result",
                        "acp_request_timeout",
                        "acp_process_closed",
                    ];
                    record.insert(
                        "sessionError".into(),
                        json!(if known.contains(&code.as_str()) {
                            code
                        } else {
                            "acp_session_setup_failed".to_owned()
                        }),
                    );
                }
            }
        }
        Ok(())
    })();
    let known: Vec<String> = env
        .iter()
        .filter(|(name, _)| {
            !matches!(
                name.to_uppercase().as_str(),
                "TBH_CREDENTIAL_BACKEND" | "AGENT_CLI_CREDENTIAL_STORE"
            ) && ["KEY", "TOKEN", "SECRET", "PASSWORD", "CREDENTIAL"]
                .iter()
                .any(|w| name.to_uppercase().contains(w))
        })
        .map(|(_, v)| v.clone())
        .collect();
    // Release bounded writers before waiting for either reader thread.
    drop(agent.output);
    drop(agent.sign_in);
    drop(agent.stdin);
    agent.process.terminate();
    let _ = reader.join();
    if let Some(drain) = drain {
        let _ = drain.join();
    }
    // A failed initialize keeps its code; a late session error rides on the record.
    outcome.map_err(|code| {
        if observed.is_none() && !code.starts_with("acp_") {
            "acp_initialize_failed".to_owned()
        } else {
            code
        }
    })?;
    if input.cancelled.load(Ordering::Acquire) {
        return Err("acp_authentication_cancelled".into());
    }
    Ok(redact(observed.unwrap_or(Value::Null), &known))
}

/// Kimi Code 2.3.0 terminal sign-in: a plain probe, the CLI's own `acp --login`,
/// then a probe that must now create a session.
fn kimi_sign_in(launch: &Value, input: &Input, agent_id: &str, method: &str) -> Result<Value, String> {
    if agent_id != "dedicated:kimi-code" || method != "login" || launch["credentialConnectionId"].is_string() {
        return Err("acp_auth_method_forbidden".into());
    }
    let plain = |check_session: bool| {
        probe(launch, &Input { authentication: None, check_session, open_authentication_url: None, ..*input })
    };
    let login_offered = |observed: &Value| {
        let reported = policy::auth_methods(observed["authMethods"].as_array().map(Vec::as_slice).unwrap_or(&[]));
        policy::allowed_authentication_methods("dedicated:kimi-code", Some(&reported)).iter().any(|m| m == "login")
    };
    let before = plain(false)?;
    if !login_offered(&before) {
        return Err("acp_auth_method_forbidden".into());
    }
    let owned = environment::dedicated_environment("kimi-code", input.home, input.source, None).map_err(str::to_owned)?;
    super::kimi_login::run(
        launch,
        &super::kimi_login::Input {
            home: input.home,
            env: &owned,
            cancelled: input.cancelled,
            open_authentication_url: input.open_authentication_url,
            timeout: super::kimi_login::DEFAULT_TIMEOUT,
        },
    )?;
    let mut after = plain(true)?;
    if after["sessionCreated"] != true || !login_offered(&after) {
        return Err("acp_authentication_required".into());
    }
    after["authenticatedMethodId"] = json!("login");
    Ok(after)
}

/// `redactSecretLikeStructure`: secret-looking text in the observation is masked.
pub(super) fn redact(value: Value, known: &[String]) -> Value {
    match value {
        Value::String(text) => {
            Value::String(codevalanche_agent_process::redaction::owner(&text, known))
        }
        Value::Array(items) => Value::Array(items.into_iter().map(|v| redact(v, known)).collect()),
        Value::Object(map) => Value::Object(
            map.into_iter()
                .map(|(k, v)| (k, redact(v, known)))
                .collect(),
        ),
        other => other,
    }
}

#[cfg(test)]
#[path = "probe_pressure_tests.rs"]
mod pressure_tests;
