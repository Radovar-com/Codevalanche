//! The product's launcher for the ZCode app-server of a `zai-plan` text call:
//! `<runtime> <bundle> app-server` in the call's private workspace, spoken to
//! in newline JSON on stdio (`zcodeSubscriptionProtocolClient.ts`): requests
//! are `{id:"<n>",method,params}`, answers `{id,result|error}`. Only the two
//! text methods may be sent; anything the server asks of the client, bad JSON,
//! an unknown answer id, an oversized line or a process that closes fails the
//! whole client closed. The registry request has a 30 s budget (inference has
//! none: Cancel is what a hung child is for). The process is owned as a group
//! and ends with stdin EOF, then the group.
use super::zai_plan::{ChannelError, Spawn, ZcodeChannel, ZcodeLauncher};
use crate::Cancellation;
use codevalanche_platform::bounded_exchange::OwnedProcess;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    process::{ChildStdin, Command},
    sync::mpsc,
    time::{Duration, Instant},
};

const MAX_BUFFER_BYTES: usize = 8 * 1024 * 1024;
const MAX_REQUEST_BYTES: usize = 16 * 1024 * 1024;
const MAX_PENDING: usize = 4;
const SETUP_TIMEOUT: Duration = Duration::from_secs(30);
const GRACEFUL_STOP: Duration = Duration::from_millis(1_500);
const METHODS: [&str; 2] = ["workspace/generateText", "workspace/updateProviderRegistry"];

enum Line {
    Data(Vec<u8>),
    Closed,
}

/// The environment the app-server gets: the caller's own, as handed over, plus the two flags the bundle needs.
pub struct Process {
    environment: BTreeMap<String, String>,
}
impl Process {
    /// `environment` is the person's environment as the harness boundary leaves it
    /// (`buildCodevalancheZCodeSubscriptionSafeEnv` minus the two flags, which are added here).
    pub fn new(environment: BTreeMap<String, String>) -> Self {
        Self { environment }
    }
}
impl Process {
    /// A narrow environment from the context (the variables a Node program needs to run and reach
    /// the network); the shell hands over the person's full harness environment instead.
    pub fn from_context(context: &crate::Context) -> Self {
        const KEYS: [&str; 22] = [
            "PATH", "SystemRoot", "SYSTEMROOT", "WINDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
            "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
        ];
        Self::new(KEYS.iter().filter_map(|key| context.env(key).map(|value| ((*key).to_owned(), value.to_owned()))).collect())
    }
}
impl ZcodeLauncher for Process {
    fn start(&self, spawn: &Spawn, cancel: &Cancellation) -> Result<Box<dyn ZcodeChannel>, String> {
        if !spawn.runtime.is_absolute() || !spawn.bundle.is_absolute() || !spawn.workspace.is_absolute() {
            return Err("zcode_protocol_launch_path_invalid".into());
        }
        if cancel.is_cancelled() {
            return Err("codevalanche_desktop_cancelled_by_user".into());
        }
        let mut command = Command::new(&spawn.runtime);
        command.arg(&spawn.bundle).arg("app-server").current_dir(&spawn.workspace).env_clear().envs(&self.environment);
        command.env("ELECTRON_RUN_AS_NODE", "1").env("NO_COLOR", "1");
        let mut process = OwnedProcess::spawn(&mut command).map_err(|_| "zcode_protocol_process_spawn_failed".to_owned())?;
        let (Some(stdin), Some(mut stdout), Some(mut stderr)) = (process.take_stdin(), process.take_stdout(), process.take_stderr()) else {
            return Err("zcode_protocol_process_spawn_failed".into());
        };
        let (tx, rx) = mpsc::sync_channel::<Line>(16);
        std::thread::spawn(move || {
            let mut buffer = [0u8; 8192];
            loop {
                match stdout.read(&mut buffer) {
                    Ok(0) | Err(_) => {
                        let _ = tx.send(Line::Closed);
                        break;
                    }
                    Ok(count) => {
                        if tx.send(Line::Data(buffer[..count].to_vec())).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        // The child's stderr is drained and dropped: a full pipe must not stop it, and nothing of it is kept.
        std::thread::spawn(move || {
            let mut sink = [0u8; 4096];
            while stderr.read(&mut sink).is_ok_and(|count| count > 0) {}
        });
        Ok(Box::new(Server { process, stdin: Some(stdin), rx, buffer: Vec::new(), next: 1, failure: None, closed: false }))
    }
}

struct Server {
    process: OwnedProcess,
    stdin: Option<ChildStdin>,
    rx: mpsc::Receiver<Line>,
    buffer: Vec<u8>,
    next: u64,
    failure: Option<String>,
    closed: bool,
}
impl Server {
    fn fail(&mut self, code: &str) -> ChannelError {
        self.failure.get_or_insert_with(|| code.to_owned());
        self.process.terminate();
        ChannelError::Plain(code.to_owned())
    }
    /// The next complete line from the server, waiting up to `deadline`.
    fn line(&mut self, deadline: Option<Instant>, cancel: &Cancellation) -> Result<Option<Vec<u8>>, ChannelError> {
        loop {
            if let Some(at) = self.buffer.iter().position(|byte| *byte == b'\n') {
                let line: Vec<u8> = self.buffer.drain(..=at).collect();
                return Ok(Some(line));
            }
            if cancel.is_cancelled() {
                self.process.terminate();
                return Err(ChannelError::Aborted);
            }
            if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                return Ok(None);
            }
            match self.rx.recv_timeout(Duration::from_millis(10)) {
                Ok(Line::Data(bytes)) => {
                    if self.buffer.len() + bytes.len() > MAX_BUFFER_BYTES {
                        return Err(self.fail("zcode_protocol_output_too_large"));
                    }
                    self.buffer.extend(bytes);
                }
                Ok(Line::Closed) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    self.closed = true;
                    // Anything already buffered is still a line to read before the close is an error.
                    if self.buffer.iter().any(|byte| *byte == b'\n') {
                        continue;
                    }
                    return Err(self.fail("zcode_protocol_process_closed"));
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
    }
}
impl ZcodeChannel for Server {
    fn request(&mut self, method: &str, params: Value, cancel: &Cancellation) -> Result<Value, ChannelError> {
        if let Some(failure) = &self.failure {
            return Err(ChannelError::Plain(failure.clone()));
        }
        if self.closed {
            return Err(ChannelError::Plain("zcode_protocol_closed".into()));
        }
        if !METHODS.contains(&method) {
            return Err(ChannelError::Plain("zcode_protocol_method_forbidden".into()));
        }
        let id = self.next;
        self.next += 1;
        debug_assert!(MAX_PENDING >= 1);
        let mut line = crate::json_compat::to_vec(&json!({"id": id.to_string(), "method": method, "params": params})).map_err(|_| ChannelError::Plain("zcode_protocol_request_not_serializable".into()))?;
        line.push(b'\n');
        if line.len() > MAX_REQUEST_BYTES {
            return Err(ChannelError::Plain("zcode_protocol_request_too_large".into()));
        }
        let written = self.stdin.as_mut().is_some_and(|stdin| stdin.write_all(&line).and_then(|()| stdin.flush()).is_ok());
        line.fill(0);
        if !written {
            return Err(self.fail("zcode_protocol_write_failed"));
        }
        let deadline = (method == "workspace/updateProviderRegistry").then(|| Instant::now() + SETUP_TIMEOUT);
        loop {
            let Some(raw) = self.line(deadline, cancel)? else { return Err(self.fail("zcode_protocol_setup_timeout")) };
            let text = String::from_utf8_lossy(&raw);
            let text = text.trim();
            if text.is_empty() {
                continue;
            }
            let Ok(message) = crate::json_compat::from_str(text) else { return Err(self.fail("zcode_protocol_invalid_json")) };
            let Some(map) = message.as_object() else { continue };
            if map.contains_key("method") && map.contains_key("id") {
                return Err(self.fail("zcode_protocol_forbidden_client_request"));
            }
            let Some(answer_id) = map.get("id") else { continue };
            let text_id = match answer_id {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            let valid = !text_id.is_empty() && !text_id.starts_with('0') && text_id.bytes().all(|byte| byte.is_ascii_digit()) && text_id.parse::<u64>().is_ok_and(|value| value <= 9_007_199_254_740_991);
            if !valid {
                return Err(self.fail("zcode_protocol_invalid_response_id"));
            }
            if text_id != id.to_string() {
                // An answer to no request of ours is ignored.
                continue;
            }
            if let Some(error) = map.get("error").filter(|error| error.is_object()) {
                let code = error.get("code").and_then(Value::as_f64).filter(|code| *code != 0.0).map_or(-32000, |code| code as i64);
                let message = error.get("message").and_then(Value::as_str).unwrap_or("ZCode protocol request failed.").to_owned();
                return Err(ChannelError::Rpc { code, message, data: error.get("data").cloned().unwrap_or(Value::Null) });
            }
            let Some(result) = map.get("result") else { return Err(self.fail("zcode_protocol_invalid_response")) };
            return Ok(result.clone());
        }
    }

    fn dispose(&mut self) -> Result<(), String> {
        // stdin EOF is ZCode's own goodbye; the group is the authority.
        drop(self.stdin.take());
        let end = Instant::now() + if self.failure.is_some() { Duration::ZERO } else { GRACEFUL_STOP };
        while Instant::now() < end {
            if self.process.try_wait().ok().flatten().is_some() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        self.process.terminate();
        Ok(())
    }
}
