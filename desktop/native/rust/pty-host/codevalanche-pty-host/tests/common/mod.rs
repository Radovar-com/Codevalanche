//! Test harness: drives the real host binary over its real protocol.
//!
//! Two rules this harness exists to enforce:
//!   1. NOTHING waits without a deadline. A hanging test is not a red — it is
//!      an absence of information that costs everyone ten minutes.
//!   2. Process-survival claims are made with a MARKER query, never with a PID
//!      query. PIDs are recycled; a PID-based "no survivors" can be a lie in
//!      both directions.

#![allow(dead_code)]

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use serde_json::{json, Value};

pub const HOST_BIN: &str = env!("CARGO_BIN_EXE_codevalanche-pty-host");

/// A token unique to one test run, embedded in a child's command line so that
/// survivors can be identified by WHAT they are rather than by a recyclable id.
pub fn unique_token(label: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .expect("clock before epoch")
        .as_nanos();
    format!("CPTY{}{}{:x}", label, std::process::id(), nanos)
}

pub struct HostClient {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: Receiver<String>,
    paused: Arc<AtomicBool>,
    pid: u32,
}

impl HostClient {
    pub fn start() -> Self {
        let mut child = Command::new(HOST_BIN)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("the host binary is built by cargo before integration tests run");
        let pid = child.id();
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");

        let (sender, lines) = channel::<String>();
        let paused = Arc::new(AtomicBool::new(false));
        let reader_paused = Arc::clone(&paused);
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                // A paused client stops calling read: the OS pipe fills, and
                // the backpressure lands on the host exactly as it would with
                // a stalled UI. This is how the bound is exercised for real
                // rather than simulated.
                while reader_paused.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(20));
                }
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        if sender.send(line).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });

        Self {
            child,
            stdin: Some(stdin),
            lines,
            paused,
            pid,
        }
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn pause_reading(&self) {
        self.paused.store(true, Ordering::SeqCst);
    }

    pub fn resume_reading(&self) {
        self.paused.store(false, Ordering::SeqCst);
    }

    pub fn send(&mut self, message: Value) {
        let stdin = self.stdin.as_mut().expect("stdin still open");
        writeln!(stdin, "{message}").expect("host stdin accepts frames");
        stdin.flush().expect("host stdin flushes");
    }

    /// Closes the host's stdin — the protocol's "my client is gone" signal.
    pub fn drop_stdin(&mut self) {
        self.stdin = None;
    }

    pub fn recv(&self, timeout: Duration) -> Option<Value> {
        match self.lines.recv_timeout(timeout) {
            Ok(line) => Some(serde_json::from_str(line.trim()).unwrap_or_else(|error| {
                panic!("host emitted a non-JSON frame: {error}: {line:?}")
            })),
            Err(RecvTimeoutError::Timeout) | Err(RecvTimeoutError::Disconnected) => None,
        }
    }

    /// Waits for the first frame matching `predicate`, collecting everything
    /// seen along the way so a failure can quote what DID arrive.
    pub fn wait_for(
        &self,
        timeout: Duration,
        predicate: impl Fn(&Value) -> bool,
    ) -> Result<Value, Vec<Value>> {
        let deadline = Instant::now() + timeout;
        let mut seen = Vec::new();
        while Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            match self.recv(remaining.min(Duration::from_millis(500))) {
                Some(frame) => {
                    if predicate(&frame) {
                        return Ok(frame);
                    }
                    if seen.len() < 40 {
                        seen.push(frame);
                    }
                }
                None => continue,
            }
        }
        Err(seen)
    }

    pub fn expect_type(&self, message_type: &str, timeout: Duration) -> Value {
        let wanted = message_type.to_string();
        self.wait_for(timeout, move |frame| frame["type"] == wanted.as_str())
            .unwrap_or_else(|seen| panic!("timed out waiting for {message_type}; saw {seen:#?}"))
    }

    /// Handshake at the current protocol version; returns the HelloAck.
    pub fn handshake(&mut self) -> Value {
        self.send(json!({
            "type": "hello",
            "protocolVersion": codevalanche_pty_protocol::PTY_PROTOCOL_VERSION,
            "client": "codevalanche-pty-host-tests",
        }));
        self.expect_type("hello_ack", Duration::from_secs(10))
    }

    pub fn open(&mut self, id: u64, command: &str, args: &[&str], cols: u16, rows: u16) -> Value {
        // The protocol's `env` is EXACT: absent/empty means an EMPTY child
        // environment, never an inherited one. This harness therefore models
        // what the product client does — declare an allow-list — because a
        // shell with no PATH/SystemRoot cannot launch the grandchildren the
        // containment tests are about.
        let baseline = baseline_child_env();
        self.open_with_env(id, command, args, cols, rows, &baseline)
    }

    /// `open` with an explicit environment declaration, for the tests whose
    /// subject IS the environment.
    pub fn open_with_env(
        &mut self,
        id: u64,
        command: &str,
        args: &[&str],
        cols: u16,
        rows: u16,
        env: &[(String, String)],
    ) -> Value {
        let frame = self.open_raw(id, command, args, cols, rows, env);
        assert_eq!(frame["type"], "opened", "open was refused: {frame}");
        frame
    }

    /// `open` that returns whatever the host answered — `opened` OR `error` —
    /// so a refusal can be asserted rather than panicked over.
    pub fn open_raw(
        &mut self,
        id: u64,
        command: &str,
        args: &[&str],
        cols: u16,
        rows: u16,
        env: &[(String, String)],
    ) -> Value {
        self.send(json!({
            "type": "open",
            "id": id,
            "command": command,
            "args": args,
            "cols": cols,
            "rows": rows,
            "env": env,
        }));
        self.wait_for(Duration::from_secs(20), |frame| {
            frame["type"] == "opened" || frame["type"] == "error"
        })
        .unwrap_or_else(|seen| panic!("open never resolved; saw {seen:#?}"))
    }

    pub fn write_text(&mut self, id: u64, session_id: &str, text: &str) {
        self.send(json!({
            "type": "write",
            "id": id,
            "sessionId": session_id,
            "dataBase64": codevalanche_pty_protocol::base64::encode(text.as_bytes()),
        }));
    }

    /// Collects decoded PTY output for `window`, ANSI-stripped, so that a test
    /// can look for a value rather than for a rendering.
    pub fn collect_output(&self, session_id: &str, window: Duration) -> String {
        let deadline = Instant::now() + window;
        let mut text = String::new();
        while Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let Some(frame) = self.recv(remaining.min(Duration::from_millis(250))) else {
                continue;
            };
            if frame["type"] == "output" && frame["sessionId"] == session_id {
                let encoded = frame["dataBase64"].as_str().unwrap_or_default();
                let bytes = codevalanche_pty_protocol::base64::decode(encoded)
                    .expect("the host must emit strict base64");
                text.push_str(&String::from_utf8_lossy(&bytes));
            }
        }
        strip_ansi(&text)
    }

    /// Waits until the ANSI-stripped output contains `needle`, or gives up.
    pub fn wait_for_output(
        &self,
        session_id: &str,
        needle: &str,
        timeout: Duration,
    ) -> Result<String, String> {
        let deadline = Instant::now() + timeout;
        let mut text = String::new();
        while Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if let Some(frame) = self.recv(remaining.min(Duration::from_millis(250))) {
                if frame["type"] == "output" && frame["sessionId"] == session_id {
                    let encoded = frame["dataBase64"].as_str().unwrap_or_default();
                    let bytes = codevalanche_pty_protocol::base64::decode(encoded)
                        .expect("the host must emit strict base64");
                    text.push_str(&String::from_utf8_lossy(&bytes));
                    if strip_ansi(&text).contains(needle) {
                        return Ok(strip_ansi(&text));
                    }
                }
            }
        }
        Err(strip_ansi(&text))
    }

    pub fn kill_violently(&mut self) {
        // `taskkill /F` on the HOST ONLY. Deliberately no `/T`: a tree kill
        // would collect the children by itself and prove nothing about the
        // host's own containment.
        let status = Command::new("taskkill")
            .args(["/F", "/PID", &self.pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("taskkill is present on Windows");
        assert!(status.success(), "taskkill failed to kill the host");
        let _ = self.child.wait();
    }

    /// Waits for the host to exit and returns its code. Bounded: a host that
    /// refuses to die is a finding, not a reason to hang the runner.
    pub fn wait_exit(&mut self, timeout: Duration) -> Option<i32> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            match self.child.try_wait() {
                Ok(Some(status)) => return status.code(),
                Ok(None) => std::thread::sleep(Duration::from_millis(50)),
                Err(_) => return None,
            }
        }
        None
    }

    pub fn working_set_bytes(&self) -> Option<u64> {
        let script = format!(
            "(Get-Process -Id {} -ErrorAction SilentlyContinue).WorkingSet64",
            self.pid
        );
        let output = powershell(&script);
        output.trim().parse::<u64>().ok()
    }
}

impl Drop for HostClient {
    fn drop(&mut self) {
        // Never leave a host behind, whatever the test did.
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// The names a Windows shell needs to function, forwarded from the test
/// process when present. Mirrors the shape (not the exact list) of the product
/// allow-list in `desktop/src-tauri/src/commands/authorities/pty_env.rs`: enough to run
/// PowerShell and launch children, and nothing credential-shaped.
pub fn baseline_child_env() -> Vec<(String, String)> {
    const NAMES: &[&str] = &[
        "PATH",
        "PATHEXT",
        "SYSTEMROOT",
        "SYSTEMDRIVE",
        "WINDIR",
        "COMSPEC",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "USERNAME",
        "PUBLIC",
        "PROGRAMDATA",
        "PROGRAMFILES",
        "LOCALAPPDATA",
        "APPDATA",
        "PSMODULEPATH",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
    ];
    std::env::vars()
        .filter(|(name, _)| NAMES.contains(&name.to_uppercase().as_str()))
        .collect()
}

pub fn powershell(script: &str) -> String {
    let output = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .stderr(Stdio::null())
        .output()
        .expect("powershell.exe is present on Windows");
    String::from_utf8_lossy(&output.stdout).to_string()
}

/// The survivor sweep.
///
/// Two anti-false-positive measures, both load-bearing:
///   - the searcher excludes ITSELF by pid;
///   - the token is reassembled from two halves inside the script, so the
///     searcher's OWN command line does not contain the literal token and
///     therefore cannot match itself.
///
/// Returns (count, detail lines).
pub fn survivors(token: &str) -> (usize, String) {
    let split = token.len() / 2;
    let (head, tail) = token.split_at(split);
    let script = format!(
        "$t = '{head}' + '{tail}'; \
         $hits = @(Get-CimInstance Win32_Process | Where-Object {{ $_.ProcessId -ne $PID -and $_.CommandLine -like \"*$t*\" }}); \
         Write-Output ('SURVIVORS=' + $hits.Count); \
         $hits | ForEach-Object {{ Write-Output ('HIT pid=' + $_.ProcessId + ' name=' + $_.Name + ' cmd=' + $_.CommandLine) }}"
    );
    let output = powershell(&script);
    let count = output
        .lines()
        .find_map(|line| line.trim().strip_prefix("SURVIVORS="))
        .and_then(|value| value.trim().parse::<usize>().ok())
        .unwrap_or_else(|| panic!("survivor sweep produced no count; output was:\n{output}"));
    (count, output.trim().to_string())
}

/// Polls until at least `wanted` processes carry the token, so a test never
/// declares "no survivors" about a child that was never actually running.
pub fn wait_for_survivors(token: &str, wanted: usize, timeout: Duration) -> (usize, String) {
    let deadline = Instant::now() + timeout;
    let mut last = (0usize, String::new());
    while Instant::now() < deadline {
        last = survivors(token);
        if last.0 >= wanted {
            return last;
        }
        std::thread::sleep(Duration::from_millis(400));
    }
    last
}

pub fn wait_until_no_survivors(token: &str, timeout: Duration) -> (usize, String) {
    let deadline = Instant::now() + timeout;
    let mut last = survivors(token);
    while Instant::now() < deadline {
        if last.0 == 0 {
            return last;
        }
        std::thread::sleep(Duration::from_millis(400));
        last = survivors(token);
    }
    last
}

/// Removes ANSI escape sequences. A ConPTY always emits them (cursor
/// positioning, colour, window-title OSC), and parsing numbers out of raw PTY
/// bytes without stripping first is how a test reads `[1;1H100` as garbage.
pub fn strip_ansi(input: &str) -> String {
    let bytes: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] != '\x1b' {
            out.push(bytes[index]);
            index += 1;
            continue;
        }
        index += 1;
        match bytes.get(index) {
            // CSI: ESC [ params... final-byte in @..~
            Some('[') => {
                index += 1;
                while index < bytes.len() && !('\x40'..='\x7e').contains(&bytes[index]) {
                    index += 1;
                }
                index += 1;
            }
            // OSC: ESC ] ... BEL or ST
            Some(']') => {
                index += 1;
                while index < bytes.len() {
                    if bytes[index] == '\x07' {
                        index += 1;
                        break;
                    }
                    if bytes[index] == '\x1b' && bytes.get(index + 1) == Some(&'\\') {
                        index += 2;
                        break;
                    }
                    index += 1;
                }
            }
            Some(_) => index += 1,
            None => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_csi_and_osc_but_keeps_the_payload() {
        assert_eq!(strip_ansi("\x1b[2J\x1b[1;1Hhello"), "hello");
        assert_eq!(strip_ansi("\x1b]0;title\x07value"), "value");
        assert_eq!(strip_ansi("W=100;H=30"), "W=100;H=30");
    }
}
