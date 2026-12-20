//! `codevalancheKimiTerminalAuthentication.ts`: Kimi Code's terminal sign-in
//! (`acp --login`) on the person's own install, and the `authentication_url`
//! event the sign-in stream tells the person's window (`codevalancheAcpAuthenticationStream.ts`).
//!
//! The CLI opens its own browser and prints its device-login challenge on
//! stderr; this reads only those two lines, hands the first-party URL on, and
//! waits for the CLI to finish. The agent's private home keeps the sign-in.
use codevalanche_process_supervisor::bounded_exchange::OwnedProcess;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::Read,
    path::Path,
    sync::{atomic::AtomicBool, mpsc},
    time::{Duration, Instant},
};

const URL_PREFIX: &str = "Opening browser for Kimi device login: ";
const CODE_PREFIX: &str = "If the browser did not open, paste the URL above and enter code: ";
const FAILED: &str = "acp_kimi_authentication_failed";
const CANCELLED: &str = "acp_kimi_authentication_cancelled";
const TIMEOUT: &str = "acp_kimi_authentication_timeout";
pub const DEFAULT_TIMEOUT: Duration = Duration::from_millis(180_000);

/// `(url, instructions, already_opened)`: the host shows the challenge; `Err` fails the sign-in.
pub type OpenAuthenticationUrl<'a> = &'a dyn Fn(&str, Option<&str>, bool) -> Result<(), String>;

pub struct Input<'a> {
    pub home: &'a Path,
    /// The agent's owned environment (`KIMI_CODE_HOME` inside `home`).
    pub env: &'a BTreeMap<String, String>,
    pub cancelled: &'a AtomicBool,
    pub open_authentication_url: Option<OpenAuthenticationUrl<'a>>,
    pub timeout: Duration,
}

fn within(root: &Path, target: &Path) -> bool {
    target.strip_prefix(root).is_ok_and(|rest| !rest.components().any(|c| matches!(c, std::path::Component::ParentDir)))
}
/// `challengeUrl`: an https device-login URL on Kimi's own hosts, nothing else.
pub fn challenge_url(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.len() > 2048 || raw.trim() != raw || raw.chars().any(|c| (c as u32) <= 32) {
        return None;
    }
    let url = url::Url::parse(raw).ok()?;
    (url.scheme() == "https"
        && url.host_str().is_some_and(|host| ["auth.kimi.com", "auth.kimi.ai"].contains(&host))
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none())
    .then(|| url.to_string())
}

/// The sign-in stream's `authentication_url` event (`createCodevalancheAcpAuthenticationResponse`).
pub fn authentication_event(url: &str, instructions: Option<&str>, already_opened: bool) -> Result<Value, &'static str> {
    let target = url::Url::parse(url).map_err(|_| "acp_auth_method_forbidden")?;
    if target.scheme() != "https"
        || !target.username().is_empty()
        || target.password().is_some()
        || !target.host_str().is_some_and(|host| ["auth.openai.com", "github.com", "auth.kimi.com", "auth.kimi.ai", "accounts.google.com"].contains(&host))
    {
        return Err("acp_auth_method_forbidden");
    }
    let mut event = json!({"type": "authentication_url", "url": target.as_str()});
    if already_opened {
        event["openBrowser"] = json!(false);
    }
    if let Some(text) = instructions.filter(|t| !t.is_empty()) {
        // `slice(0, 8192)` counts UTF-16 units.
        let mut units = 0;
        let kept: String = text.chars().take_while(|c| {
            units += c.len_utf16();
            units <= 8192
        }).collect();
        event["instructions"] = json!(kept);
    }
    Ok(event)
}

/// What the lines read so far have decided.
#[derive(Default)]
struct Reader {
    buffer: String,
    url: Option<String>,
    instruction: Option<String>,
    reason: Option<&'static str>,
    opened: bool,
}
impl Reader {
    fn line(&mut self, mut line: &str, input: &Input) {
        if self.reason.is_some() {
            return;
        }
        if let Some(stripped) = line.strip_suffix('\r') {
            line = stripped;
        }
        if let Some(raw) = line.strip_prefix(URL_PREFIX) {
            match challenge_url(raw) {
                Some(url) if self.url.as_ref().is_none_or(|known| *known == url) => self.url = Some(url),
                _ => self.reason = Some(FAILED),
            }
        } else if let (Some(code), Some(url)) = (line.strip_prefix(CODE_PREFIX), self.url.clone()) {
            let bad = code.is_empty() || code.len() > 256 || code.chars().any(|c| (c as u32) < 32 || (c as u32) > 126) || self.instruction.as_ref().is_some_and(|known| known != line);
            if bad {
                self.reason = Some(FAILED);
                return;
            }
            self.instruction = Some(line.to_owned());
            if !self.opened {
                self.opened = true;
                // The CLI already tried its own browser opener; the host shows only this challenge.
                if !input.cancelled.load(std::sync::atomic::Ordering::Acquire) {
                    if let Some(open) = input.open_authentication_url {
                        if open(&url, Some(line), true).is_err() {
                            self.reason = Some(FAILED);
                        }
                    }
                }
            }
        }
    }
    /// `onStderr`: whole lines out of the chunk; a line over 4096 bytes without an end fails.
    fn chunk(&mut self, text: &str, input: &Input) {
        self.buffer.push_str(text);
        while let Some(end) = self.buffer.find('\n') {
            let line: String = self.buffer.drain(..=end).collect();
            self.line(&line[..line.len() - 1], input);
            if self.reason.is_some() {
                return;
            }
        }
        if self.buffer.chars().count() > 4096 {
            self.reason = Some(FAILED);
        }
    }
}

const STDERR_CHUNK_BYTES: usize = 4096;
const STDERR_QUEUE_CAPACITY: usize = 16;

fn spawn_stderr_reader(
    pipe: Option<impl Read + Send + 'static>,
) -> (mpsc::Receiver<Option<Vec<u8>>>, Option<std::thread::JoinHandle<()>>) {
    let (sender, stderr) = mpsc::sync_channel(STDERR_QUEUE_CAPACITY);
    let reader = pipe.map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buffer = [0u8; STDERR_CHUNK_BYTES];
            loop {
                match pipe.read(&mut buffer) {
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
        })
    });
    (stderr, reader)
}

/// `runCodevalancheKimiTerminalAuthentication`. `launch` is the agent's stored launch
/// record: its installed `command`, exactly `["acp"]` as `args`, the `kimi-code` agent.
pub fn run(launch: &Value, input: &Input) -> Result<(), String> {
    use std::sync::atomic::Ordering;
    if input.cancelled.load(Ordering::Acquire) {
        return Err(CANCELLED.into());
    }
    let launch_command = launch["command"].as_str().unwrap_or_default();
    let kimi_home = input.env.get("KIMI_CODE_HOME").map(Path::new);
    if !input.home.is_absolute()
        || !Path::new(launch_command).is_absolute()
        || launch["dedicatedAgent"] != "kimi-code"
        || launch["args"] != json!(["acp"])
        || !kimi_home.is_some_and(|home| home.is_absolute() && within(input.home, home))
        || input.timeout.is_zero()
        || input.timeout > DEFAULT_TIMEOUT
    {
        return Err("acp_kimi_authentication_invalid".into());
    }
    let mut spawn = std::process::Command::new(launch_command);
    spawn.args(["acp", "--login"]).current_dir(input.home).env_clear().envs(input.env);
    let mut process = OwnedProcess::spawn(&mut spawn).map_err(|_| FAILED.to_owned())?;
    // Standard input ends at once; standard output is read and dropped.
    drop(process.take_stdin());
    let drain = process.take_stdout().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut sink = [0u8; 8192];
            while matches!(pipe.read(&mut sink), Ok(n) if n > 0) {}
        })
    });
    let (stderr, reader) = spawn_stderr_reader(process.take_stderr());
    let deadline = Instant::now() + input.timeout;
    let mut state = Reader::default();
    let mut stderr_bytes = 0usize;
    let mut text_tail: Vec<u8> = Vec::new();
    let mut exit: Option<Option<i32>> = None;
    let mut closed = false;
    loop {
        if state.reason.is_some() {
            break;
        }
        if input.cancelled.load(Ordering::Acquire) {
            state.reason = Some(CANCELLED);
            break;
        }
        if Instant::now() >= deadline {
            state.reason = Some(TIMEOUT);
            break;
        }
        if !closed {
            match stderr.recv_timeout(Duration::from_millis(10)) {
                Ok(Some(bytes)) => {
                    stderr_bytes += bytes.len();
                    if stderr_bytes > 65_536 {
                        state.reason = Some(FAILED);
                        break;
                    }
                    text_tail.extend_from_slice(&bytes);
                    // A character split across two reads waits for its rest, as Node's decoder does.
                    let mut text = String::new();
                    loop {
                        match std::str::from_utf8(&text_tail) {
                            Ok(whole) => {
                                text.push_str(whole);
                                text_tail.clear();
                                break;
                            }
                            Err(error) => {
                                let valid = error.valid_up_to();
                                text.push_str(&String::from_utf8_lossy(&text_tail[..valid]));
                                match error.error_len() {
                                    Some(bad) => {
                                        text.push('\u{FFFD}');
                                        text_tail.drain(..valid + bad);
                                    }
                                    None => {
                                        text_tail.drain(..valid);
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    state.chunk(&text, input);
                }
                Ok(None) | Err(mpsc::RecvTimeoutError::Disconnected) => closed = true,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        } else {
            std::thread::sleep(Duration::from_millis(10));
        }
        if let Ok(Some(status)) = process.try_wait() {
            exit = Some(status.code());
            // The pipes drain to their end once the process is gone.
            if closed {
                break;
            }
        }
    }
    // The last line may end without a newline.
    if state.reason.is_none() && exit.is_some() {
        let rest = std::mem::take(&mut state.buffer);
        if !rest.is_empty() {
            state.line(&rest, input);
        }
    }
    let waited = exit.is_some() || matches!(process.try_wait(), Ok(Some(_)));
    // A reader blocked on a full queue must be released before we join it.
    drop(stderr);
    process.terminate();
    if let Some(reader) = reader {
        let _ = reader.join();
    }
    if let Some(drain) = drain {
        let _ = drain.join();
    }
    let _ = waited;
    let success = state.reason.is_none() && exit == Some(Some(0)) && !input.cancelled.load(Ordering::Acquire);
    if success {
        return Ok(());
    }
    Err(state.reason.map(str::to_owned).unwrap_or_else(|| if input.cancelled.load(Ordering::Acquire) { CANCELLED.into() } else { FAILED.into() }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io, io::Cursor};

    #[test]
    fn bounded_stderr_keeps_fragments_and_eof_in_order() {
        let chunks = STDERR_QUEUE_CAPACITY + 2;
        let bytes: Vec<u8> = (0..chunks)
            .flat_map(|i| std::iter::repeat_n(i as u8, STDERR_CHUNK_BYTES))
            .collect();
        let (stderr, reader) = spawn_stderr_reader(Some(Cursor::new(bytes)));
        let wait = Duration::from_secs(2);
        for i in 0..chunks {
            assert_eq!(
                stderr.recv_timeout(wait).unwrap(),
                Some(vec![i as u8; STDERR_CHUNK_BYTES])
            );
        }
        assert_eq!(stderr.recv_timeout(wait), Ok(None));
        reader.unwrap().join().unwrap();
    }

    #[test]
    fn bounded_stderr_disconnect_releases_the_saturated_reader() {
        struct ObservedStderr {
            next: u8,
            observed: mpsc::SyncSender<u8>,
        }
        impl Read for ObservedStderr {
            fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
                if self.observed.send(self.next).is_err() {
                    return Ok(0);
                }
                bytes[0] = self.next;
                self.next += 1;
                Ok(1)
            }
        }

        let (observed, progress) = mpsc::sync_channel(0);
        let source = ObservedStderr { next: 0, observed };
        let (stderr, reader) = spawn_stderr_reader(Some(source));
        let wait = Duration::from_secs(2);
        for i in 0..=STDERR_QUEUE_CAPACITY {
            assert_eq!(progress.recv_timeout(wait), Ok(i as u8));
        }
        assert_eq!(
            progress.recv_timeout(Duration::from_millis(100)),
            Err(mpsc::RecvTimeoutError::Timeout)
        );
        drop(stderr);
        assert_eq!(progress.recv_timeout(wait), Err(mpsc::RecvTimeoutError::Disconnected));
        reader.unwrap().join().unwrap();
    }
    #[test]
    fn the_challenge_url_is_kimis_own_https_page_and_nothing_else() {
        assert_eq!(challenge_url("https://auth.kimi.com/device?user_code=AB-12").as_deref(), Some("https://auth.kimi.com/device?user_code=AB-12"));
        assert!(challenge_url("https://auth.kimi.ai/x").is_some());
        for bad in ["http://auth.kimi.com/x", "https://evil.example/x", "https://auth.kimi.com:8443/x", "https://u:p@auth.kimi.com/x", " https://auth.kimi.com/x", "https://auth.kimi.com/a b", ""] {
            assert!(challenge_url(bad).is_none(), "{bad}");
        }
    }
    #[test]
    fn the_stream_event_carries_the_url_and_the_instruction_and_whether_the_browser_is_already_open() {
        let event = authentication_event("https://auth.kimi.com/device?c=1", Some("enter code AB-12"), true).unwrap();
        assert_eq!(event, json!({"type": "authentication_url", "url": "https://auth.kimi.com/device?c=1", "openBrowser": false, "instructions": "enter code AB-12"}));
        assert_eq!(authentication_event("https://github.com/login/device", None, false).unwrap(), json!({"type": "authentication_url", "url": "https://github.com/login/device"}));
        assert_eq!(authentication_event("https://example.com/", None, false).unwrap_err(), "acp_auth_method_forbidden");
    }
}
