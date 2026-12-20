//! Metadata-only official Codex app-server exchanges, owned by process-supervisor.
use crate::Context;
use codevalanche_platform::bounded_exchange::OwnedProcess;
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    path::Path,
    process::Command,
    sync::mpsc,
    time::{Duration, Instant},
};

fn metadata_method(method: &str) -> bool {
    matches!(
        method,
        "account/rateLimits/read"
            | "model/list"
            | "account/read"
            | "skills/list"
            | "permissionProfile/list"
    )
}
fn current(ctx: &Context) -> bool {
    if !ctx.secret_authority_current() {
        return false;
    }
    match (
        ctx.env("CODEVALANCHE_NATIVE_CODEX_SOURCE_AUTH_PATH"),
        ctx.env("CODEVALANCHE_NATIVE_CODEX_SOURCE_AUTH_FINGERPRINT"),
    ) {
        (None, None) => true,
        (Some(path), Some(expected)) => {
            #[cfg(feature = "accounts")]
            {
                crate::accounts::claude::fingerprint(Path::new(path)).as_deref() == Some(expected)
            }
            #[cfg(not(feature = "accounts"))]
            {
                let _ = (path, expected);
                false
            }
        }
        _ => false,
    }
}
fn client_version() -> String {
    crate::json_compat::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../package.json"
    )))
    .ok()
    .and_then(|value| value["version"].as_str().map(str::to_owned))
    .unwrap_or_else(|| "0.0.0-unknown".into())
}
enum Output {
    Chunk(bool, Vec<u8>),
    Closed(bool),
    Io,
}
pub struct MetadataSession<'a> {
    ctx: &'a Context,
    process: OwnedProcess,
    input: Option<mpsc::SyncSender<Vec<u8>>>,
    output: Option<mpsc::Receiver<Output>>,
    workers: Vec<std::thread::JoinHandle<()>>,
    buffered: Vec<u8>,
    next_id: u64,
    deadline: Instant,
    initialized: Value,
    last_error_code: Option<i64>,
}
impl<'a> MetadataSession<'a> {
    pub fn start(
        ctx: &'a Context,
        executable: &Path,
        home: &Path,
        timeout_ms: u64,
    ) -> Result<Self, String> {
        if !current(ctx) {
            return Err("codevalanche_desktop_secret_authority_stale".into());
        }
        if !executable.is_absolute() || !home.is_absolute() {
            return Err("codex_metadata_input_invalid".into());
        }
        let mut command = Command::new(executable);
        command
            .args(["app-server", "--stdio"])
            .env_clear()
            .current_dir(&ctx.user_data);
        for key in [
            "NODE_ENV",
            "PATH",
            "HOME",
            "TMPDIR",
            "LANG",
            "SystemRoot",
            "WINDIR",
            "TEMP",
            "TMP",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "NO_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
            "no_proxy",
            "NODE_EXTRA_CA_CERTS",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
            "REQUESTS_CA_BUNDLE",
            "CURL_CA_BUNDLE",
            "CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED",
            "CODEX_EXEC_SERVER_URL",
            "CODEX_REFRESH_TOKEN_URL_OVERRIDE",
            "GIT_CEILING_DIRECTORIES",
            "GIT_DISCOVERY_ACROSS_FILESYSTEM",
        ] {
            if let Some(value) = ctx.env(key) {
                command.env(key, value);
            }
        }
        command.env("CODEX_HOME", home);
        #[cfg(test)]
        for (key, value) in &ctx.env {
            if key.starts_with("FN2_") {
                command.env(key, value);
            }
        }
        let mut process =
            OwnedProcess::spawn(&mut command).map_err(|_| "codex_metadata_spawn_failed")?;
        let mut stdin = process.take_stdin().ok_or("codex_metadata_pipe_failed")?;
        let stdout = process.take_stdout().ok_or("codex_metadata_pipe_failed")?;
        let stderr = process.take_stderr().ok_or("codex_metadata_pipe_failed")?;
        let (input_sender, input_receiver) = mpsc::sync_channel::<Vec<u8>>(4);
        let (output_sender, output_receiver) = mpsc::sync_channel(4);
        let writer_error = output_sender.clone();
        let writer = std::thread::spawn(move || {
            while let Ok(mut bytes) = input_receiver.recv() {
                let result = stdin.write_all(&bytes).and_then(|_| stdin.flush());
                bytes.fill(0);
                if result.is_err() {
                    let _ = writer_error.send(Output::Io);
                    break;
                }
            }
        });
        fn read_pipe<R: Read + Send + 'static>(
            mut pipe: R,
            is_stderr: bool,
            sender: mpsc::SyncSender<Output>,
        ) -> std::thread::JoinHandle<()> {
            std::thread::spawn(move || {
                let mut buffer = [0u8; 4096];
                loop {
                    match pipe.read(&mut buffer) {
                        Ok(0) => {
                            let _ = sender.send(Output::Closed(is_stderr));
                            break;
                        }
                        Ok(count) => {
                            if sender
                                .send(Output::Chunk(is_stderr, buffer[..count].to_vec()))
                                .is_err()
                            {
                                break;
                            }
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => {
                            let _ = sender.send(Output::Io);
                            break;
                        }
                    }
                }
            })
        }
        let out = read_pipe(stdout, false, output_sender.clone());
        let err = read_pipe(stderr, true, output_sender);
        let mut session = Self {
            ctx,
            process,
            input: Some(input_sender),
            output: Some(output_receiver),
            workers: vec![writer, out, err],
            buffered: Vec::new(),
            next_id: 1,
            deadline: Instant::now() + Duration::from_millis(timeout_ms),
            initialized: Value::Null,
            last_error_code: None,
        };
        let initialized=session.call("initialize",json!({"clientInfo":{"name":"codevalanche","title":"Codevalanche","version":client_version()},"capabilities":{"experimentalApi":true,"requestAttestation":false}}))?;
        if !initialized.is_object() {
            return Err("codex_metadata_protocol_invalid".into());
        }
        session.initialized = initialized;
        session.send(json!({"method":"initialized"}))?;
        Ok(session)
    }
    fn send(&self, value: Value) -> Result<(), String> {
        if !current(self.ctx) {
            return Err("codevalanche_desktop_secret_authority_stale".into());
        }
        let mut bytes =
            serde_json::to_vec(&value).map_err(|_| "codex_metadata_protocol_invalid")?;
        bytes.push(b'\n');
        self.input
            .as_ref()
            .ok_or("codex_metadata_closed")?
            .try_send(bytes)
            .map_err(|_| "codex_metadata_write_failed".into())
    }
    pub fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        if !metadata_method(method) {
            return Err("codex_metadata_method_invalid".into());
        }
        self.call(method, params)
    }
    pub fn initialize_result(&self) -> &Value {
        &self.initialized
    }
    pub fn last_protocol_error_code(&self) -> Option<i64> {
        self.last_error_code
    }
    fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.last_error_code = None;
        let id = self.next_id;
        self.next_id += 1;
        self.send(json!({"id":id,"method":method,"params":params}))?;
        loop {
            if !current(self.ctx) {
                return Err("codevalanche_desktop_secret_authority_stale".into());
            }
            if Instant::now() >= self.deadline {
                return Err("codex_metadata_timeout".into());
            }
            while let Some(newline) = self.buffered.iter().position(|byte| *byte == b'\n') {
                if newline > 8 * 1024 * 1024 {
                    return Err("codex_metadata_output_too_large".into());
                }
                let bytes = self.buffered.drain(..=newline).collect::<Vec<_>>();
                if bytes.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                let frame: Value = crate::json_compat::from_slice(&bytes)
                    .map_err(|_| "codex_metadata_protocol_invalid")?;
                if frame["id"].as_u64() == Some(id) {
                    if let Some(error) = frame.get("error") {
                        self.last_error_code = error["code"].as_i64();
                        return Err("codex_metadata_request_failed".into());
                    }
                    if !current(self.ctx) {
                        return Err("codevalanche_desktop_secret_authority_stale".into());
                    }
                    return frame
                        .get("result")
                        .cloned()
                        .ok_or_else(|| "codex_metadata_protocol_invalid".into());
                }
            }
            if self.buffered.len() > 8 * 1024 * 1024 {
                return Err("codex_metadata_output_too_large".into());
            }
            let remaining = self
                .deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(10));
            match self
                .output
                .as_ref()
                .ok_or("codex_metadata_closed")?
                .recv_timeout(remaining)
            {
                Ok(Output::Chunk(false, bytes)) => self.buffered.extend(bytes),
                Ok(Output::Chunk(true, _)) | Ok(Output::Closed(true)) => {}
                Ok(Output::Closed(false)) => return Err("codex_metadata_closed".into()),
                Ok(Output::Io) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("codex_metadata_io_failed".into())
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
    }
}
impl Drop for MetadataSession<'_> {
    fn drop(&mut self) {
        drop(self.input.take());
        self.process.terminate();
        drop(self.output.take());
        for worker in self.workers.drain(..) {
            let _ = worker.join();
        }
        self.buffered.fill(0);
    }
}
pub fn request(
    ctx: &Context,
    executable: &Path,
    home: &Path,
    method: &str,
    params: Value,
    timeout_ms: u64,
) -> Result<Value, String> {
    if !metadata_method(method) {
        return Err("codex_metadata_method_invalid".into());
    }
    MetadataSession::start(ctx, executable, home, timeout_ms)?.request(method, params)
}
/// The one account change made through this channel, and only on a person's
/// own click (owner, 8 Nov 2026): using one saved Codex reset. It is not a
/// metadata method, so `request` keeps refusing it. The same idempotency key
/// is sent again on a retry, so a retry never spends a second reset.
pub fn consume_reset_credit(
    ctx: &Context,
    executable: &Path,
    home: &Path,
    credit_id: &str,
    idempotency_key: &str,
    timeout_ms: u64,
) -> Result<Value, String> {
    MetadataSession::start(ctx, executable, home, timeout_ms)?.call(
        "account/rateLimitResetCredit/consume",
        json!({"idempotencyKey":idempotency_key,"creditId":credit_id}),
    )
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/limits/fn2-codex-metadata.rs"
    ));
}
