use super::*;
pub(super) use codevalanche_engine_control::diagnostic::redact_long_secret_runs;

pub(super) fn bounded_redacted_diagnostic(raw: &str, secret: Option<&str>) -> String {
    let raw = codevalanche_engine_control::diagnostic::strip_ansi_csi(raw);
    let mut diagnostic = match secret.filter(|secret| !secret.is_empty()) {
        Some(secret) => raw.replace(secret, "[redacted]"),
        None => raw,
    };
    if diagnostic.is_empty() {
        diagnostic = "backing_engine_start_failed".to_string();
    }
    if diagnostic.len() > MAX_FAILURE_DIAGNOSTIC_BYTES {
        let mut boundary = MAX_FAILURE_DIAGNOSTIC_BYTES;
        while !diagnostic.is_char_boundary(boundary) {
            boundary -= 1;
        }
        diagnostic.truncate(boundary);
    }
    diagnostic
}

/// How long to let the stderr reader drain after the child is gone. The pipe
/// outlives the process by a moment; without this the tail is often empty for
/// exactly the failures it exists to explain.
pub(super) const BACKING_STDERR_SETTLE: Duration = Duration::from_millis(120);

pub(super) const BACKING_STDERR_TAIL_LINES: usize = 400;
pub(super) const BACKING_STDERR_TAIL_BYTES: usize = 64 * 1024;

/// An absolute file the backing engine's stderr tail is appended to, set by
/// whoever started this host (the control plane knows where the profile is;
/// this host deliberately does not). Unset means no file is written — the tail
/// still reaches the refusal and the typed document.
pub(crate) const BACKING_LOG_PATH_ENV: &str = "CODEVALANCHE_ENGINE_HOST_BACKING_LOG_PATH";

/// The last thing a backing engine said, bounded and redacted.
///
/// WHY THIS EXISTS. This host used to spawn the engine with
/// `.stderr(Stdio::null())`, so when llama-server refused to start the only
/// thing recorded anywhere was `backing_engine_exited_before_ready: exit code:
/// 1`. On 2026-09-20 that hid a one-word defect — a reviewed profile carried a
/// device DISPLAY LABEL where `--device` wants a selector, and the vendor said
/// so precisely: `error while handling argument "--device": invalid device:
/// Vulkan0 (AMD Radeon RX 7800 XT)`. That sentence was thrown away, and the
/// launch failure took a separate investigation to explain.
///
/// The reader runs on its own thread because a pipe nobody drains fills its
/// buffer and blocks the writer: a child that printed more than the pipe holds
/// would hang instead of exiting, turning a fast failure into a ready-timeout.
pub(super) struct BackingStderr {
    pub(super) lines: Arc<Mutex<VecDeque<String>>>,
    /// Every byte the engine has written to stderr/stdout, filtered or not.
    bytes: Arc<std::sync::atomic::AtomicU64>,
    /// Once ready, runtime stderr/stdout lines keep appending to backing-engine.log
    /// so OOM, Vulkan device-lost, and mid-run crashes are never lost.
    stream_to_log: Arc<std::sync::atomic::AtomicBool>,
}

struct CountingRead<R> {
    inner: R,
    seen: Arc<std::sync::atomic::AtomicU64>,
}

impl<R: std::io::Read> std::io::Read for CountingRead<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.seen.fetch_add(n as u64, std::sync::atomic::Ordering::Relaxed);
        Ok(n)
    }
}

fn spawn_pipe_reader<R: std::io::Read + Send + 'static>(
    pipe: R,
    label: &'static str,
    lines: Arc<Mutex<VecDeque<String>>>,
    bytes: Arc<std::sync::atomic::AtomicU64>,
    stream_to_log: Arc<std::sync::atomic::AtomicBool>,
    log_path: Option<std::path::PathBuf>,
    secret: Option<String>,
) {
    std::thread::spawn(move || {
        let reader = BufReader::new(CountingRead { inner: pipe, seen: bytes });
        bounded_lines(reader, |line| {
            if stderr_line_may_carry_user_text(&line) {
                return;
            }
            let redacted = redact_secret_material(&line, secret.as_deref());
            let formatted = if label == "stdout" {
                format!("[stdout] {redacted}")
            } else {
                redacted
            };
            if stream_to_log.load(std::sync::atomic::Ordering::Acquire) {
                if let Some(path) = log_path.as_deref() {
                    append_runtime_line(path, &formatted);
                }
            }
            let Ok(mut held) = lines.lock() else { return };
            held.push_back(formatted);
            while held.len() > BACKING_STDERR_TAIL_LINES
                || held.iter().map(|line| line.len() + 1).sum::<usize>()
                    > BACKING_STDERR_TAIL_BYTES
            {
                if held.pop_front().is_none() {
                    break;
                }
            }
        });
    });
}

fn append_runtime_line(path: &std::path::Path, line: &str) {
    use std::io::Write;
    static LOG_WRITE_LOCK: std::sync::OnceLock<Mutex<()>> = std::sync::OnceLock::new();
    let _guard = LOG_WRITE_LOCK.get_or_init(|| Mutex::new(())).lock();
    rotate_if_large(path, BACKING_LOG_MAX_BYTES);
    if let Ok(mut file) = codevalanche_fs_journal::atomic::open_append(path) {
        let _ = writeln!(file, "{line}");
    }
}

impl BackingStderr {
    #[allow(dead_code)]
    pub(super) fn capture(stderr: std::process::ChildStderr, secret: Option<String>) -> Self {
        Self::capture_streams(Some(stderr), None, secret)
    }

    pub(super) fn capture_streams(
        stderr: Option<std::process::ChildStderr>,
        stdout: Option<std::process::ChildStdout>,
        secret: Option<String>,
    ) -> Self {
        let lines: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let bytes = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let stream_to_log = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let log_path = std::env::var(BACKING_LOG_PATH_ENV)
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(std::path::PathBuf::from);
        if let Some(pipe) = stderr {
            spawn_pipe_reader(
                pipe,
                "stderr",
                Arc::clone(&lines),
                Arc::clone(&bytes),
                Arc::clone(&stream_to_log),
                log_path.clone(),
                secret.clone(),
            );
        }
        if let Some(pipe) = stdout {
            spawn_pipe_reader(
                pipe,
                "stdout",
                Arc::clone(&lines),
                Arc::clone(&bytes),
                Arc::clone(&stream_to_log),
                log_path,
                secret,
            );
        }
        Self { lines, bytes, stream_to_log }
    }

    pub(super) fn enable_runtime_log(&self) {
        self.stream_to_log.store(true, std::sync::atomic::Ordering::Release);
    }

    pub(super) fn bytes_seen(&self) -> u64 {
        self.bytes.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub(super) fn tail(&self) -> String {
        self.lines
            .lock()
            .map(|held| held.iter().cloned().collect::<Vec<_>>().join("\n"))
            .unwrap_or_default()
    }

    /// The tail as a suffix for a refusal, or nothing when the engine was
    /// silent. An empty suffix is deliberate: `…exit code: 1 (no stderr)` reads
    /// as a measurement, which is what it is.
    pub(super) fn refusal_suffix(&self) -> String {
        let tail = self.tail();
        if tail.is_empty() {
            " (backing engine printed nothing on stderr)".to_string()
        } else {
            format!("; backing engine stderr tail:\n{tail}")
        }
    }
}

/// Remove anything that looks like credential material from one log line.
///
/// The known secret is replaced by value. Everything else is shape-based and
/// deliberately over-eager: a log that leaks a key is worse than a log that
/// redacts a hash. llama-server does not print its key today, which is exactly
/// why this must not depend on it continuing not to.
/// S8: whether a backing-engine stderr line may carry what the user typed, and
/// so must stay out of the bounded tail that refusals repeat.
///
/// Request/response dumps, quoted prompt dumps and per-token traces can carry
/// user text. Chat-template diagnostics cannot: a broken template is a common
/// launch refusal, and the template SOURCE excerpt such an error quotes names
/// `message` and `content` without containing anything a user wrote. Those must
/// survive; the old blanket word filter dropped every one of them.
pub(super) fn stderr_line_may_carry_user_text(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    let compact: String = lower.chars().filter(|c| !c.is_whitespace()).collect();
    const USER_KEYS: [&str; 10] = [
        "\"content\":",
        "\"messages\":",
        "\"message\":",
        "\"prompt\":",
        "\"input\":",
        "\"text\":",
        "\"arguments\":",
        "\"reasoning_content\":",
        "\"tool_calls\":",
        "\"system\":",
    ];
    const DUMPS: [&str; 6] = [
        "request:",
        "response:",
        "token=",
        "piece=",
        "formatted_chat",
        "tokens:[",
    ];
    if USER_KEYS
        .iter()
        .chain(DUMPS.iter())
        .any(|marker| compact.contains(marker))
    {
        return true;
    }
    let quoted_prompt = compact.match_indices("prompt").any(|(at, word)| {
        let rest = &compact[at + word.len()..];
        [":'", ":\"", "='", "=\""]
            .iter()
            .any(|open| rest.starts_with(open))
    });
    if quoted_prompt {
        return true;
    }
    let template_diagnostic = lower.contains("template")
        || lower.contains("jinja")
        || ["{%", "%}", "{{", "}}"]
            .iter()
            .any(|delimiter| line.contains(delimiter));
    let llama_metric_line = lower.contains("prompt eval time")
        || lower.contains("n_prompt_tokens")
        || lower.contains("load_tensors")
        || lower.contains("offloaded")
        || lower.contains("kv buffer")
        || lower.contains("vulkan");
    !template_diagnostic
        && !llama_metric_line
        && ["prompt", "content", "message"]
            .iter()
            .any(|word| lower.contains(word))
}

pub(super) fn redact_secret_material(line: &str, secret: Option<&str>) -> String {
    let mut out = match secret.filter(|secret| !secret.is_empty()) {
        Some(secret) => line.replace(secret, "[redacted]"),
        None => line.to_string(),
    };
    // `Authorization: Bearer <token>`, `api_key=<token>`, `LLAMA_API_KEY=<token>`.
    for marker in [
        "Bearer ",
        "api_key=",
        "api-key=",
        "LLAMA_API_KEY=",
        "Authorization: ",
    ] {
        // Every occurrence on the whole line. An earlier version returned the
        // head untouched after the first hit, so a secret before a later
        // marker (and the long-run pass over it) was skipped.
        let mut search = 0;
        while let Some(found) = out[search..].find(marker) {
            let mut from = search + found + marker.len();
            if marker == "Authorization: " {
                // `Authorization: Basic <credential>`: the credential follows the scheme.
                let word = out[from..]
                    .find(|c: char| !c.is_ascii_alphabetic())
                    .unwrap_or(out.len() - from);
                if word > 0
                    && out[from + word..].starts_with(' ')
                    && out[from + word + 1..].starts_with(|c: char| !c.is_whitespace())
                {
                    from += word + 1;
                }
            }
            let to = out[from..]
                .find(|c: char| c.is_whitespace() || c == '"' || c == '\'' || c == ',')
                .map_or(out.len(), |offset| from + offset);
            search = if to > from {
                out.replace_range(from..to, "[redacted]");
                from + "[redacted]".len()
            } else {
                from
            };
        }
    }
    // Any long run of hex or base64url is treated as a token.
    redact_long_secret_runs(&out)
}

/// Append one failed launch's stderr tail to the configured log, best effort.
///
/// Best effort on purpose: a host that fails to START an engine must not also
/// fail because it could not write about it. Every failure here is swallowed,
/// and the tail still travels in the refusal.
pub(super) fn append_backing_log(launch_id: &str, argv: &[String], reason: &str, tail: &str) {
    let Ok(path) = std::env::var(BACKING_LOG_PATH_ENV) else {
        return;
    };
    if path.is_empty() || !std::path::Path::new(&path).is_absolute() {
        return;
    }
    if let Some(parent) = std::path::Path::new(&path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    rotate_if_large(std::path::Path::new(&path), BACKING_LOG_MAX_BYTES);
    // The argv never carries the credential (`assert_argv_doors` refuses one),
    // so it is safe to record and is the other half of what a reader needs.
    let entry = format!(
        "--- launch {launch_id} at {}\nreason: {reason}\nargv: {}\nstderr tail:\n{}\n",
        epoch_seconds(),
        argv.join(" "),
        if tail.is_empty() { "(nothing)" } else { tail },
    );
    if let Ok(mut file) = codevalanche_fs_journal::atomic::open_append(std::path::Path::new(&path)) {
        let _ = file.write_all(entry.as_bytes());
    }
}

/// 6 Dec 2026 (1.1.79.2): every start is logged now, not only failed ones, so
/// the file keeps one previous generation (`.1`) and starts over past this.
pub(super) const BACKING_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;

/// Moves `path` to `path.1` (replacing the older one) once it reaches `limit`.
pub(super) fn rotate_if_large(path: &std::path::Path, limit: u64) {
    if std::fs::metadata(path).is_ok_and(|meta| meta.len() >= limit) {
        let mut older = path.as_os_str().to_owned();
        older.push(".1");
        // A locked source must leave both generations available.
        let _ = codevalanche_fs_journal::atomic::move_entry(path, std::path::Path::new(&older));
    }
}

#[cfg(test)]
mod rotation_tests {
    #[test]
    fn failed_rotation_preserves_both_generations() {
        use std::fs;
        let root = std::env::temp_dir().join(format!("log-busy-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let log = root.join("backing-engine.log");
        let older = root.join("backing-engine.log.1");
        fs::write(&log, b"current").unwrap();
        fs::write(&older, b"previous").unwrap();
        let lock = codevalanche_platform_core::read_without_delete(&log).unwrap();
        super::rotate_if_large(&log, 1);
        if codevalanche_platform_core::WINDOWS {
            assert_eq!(fs::read(&log).unwrap(), b"current");
            assert_eq!(fs::read(&older).unwrap(), b"previous");
            drop(lock);
            super::rotate_if_large(&log, 1);
        } else {
            // Unix keeps the old inode readable across a successful rotation.
            assert_eq!(lock.metadata().unwrap().len(), 7);
        }
        assert_eq!(fs::read(&older).unwrap(), b"current");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_backing_log_keeps_one_older_generation_past_its_limit() {
        let dir = std::env::temp_dir().join(format!("cv-backing-log-rotation-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("backing-engine.log");
        std::fs::write(&log, vec![b'x'; 10]).unwrap();
        super::rotate_if_large(&log, 100);
        assert!(log.exists(), "below the limit nothing moves");
        super::rotate_if_large(&log, 10);
        assert!(!log.exists());
        assert_eq!(std::fs::read(dir.join("backing-engine.log.1")).unwrap().len(), 10);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

const MAX_LOG_LINE: usize = 4096;

/// Feed `sink` every line the reader produces, one at a time. A line longer
/// than the bound is cut at the bound and the rest of it is discarded, so a
/// vendor process that never prints a newline cannot grow this host's memory.
fn bounded_lines<R: BufRead>(mut reader: R, mut sink: impl FnMut(String)) {
    let mut line: Vec<u8> = Vec::new();
    loop {
        let mut chunk = Vec::new();
        match reader.by_ref().take(MAX_LOG_LINE as u64 + 1).read_until(b'\n', &mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let ended = chunk.last() == Some(&b'\n');
        line.extend_from_slice(&chunk);
        if ended || line.len() > MAX_LOG_LINE {
            if !ended {
                // Discard the remainder of an over-long line.
                let mut rest = Vec::new();
                loop {
                    rest.clear();
                    match reader.by_ref().take(MAX_LOG_LINE as u64).read_until(b'\n', &mut rest) {
                        Ok(0) | Err(_) => break,
                        Ok(_) if rest.last() == Some(&b'\n') => break,
                        Ok(_) => {}
                    }
                }
            }
            line.truncate(MAX_LOG_LINE);
            if let Ok(text) = String::from_utf8(std::mem::take(&mut line)) {
                sink(text.trim_end_matches(['\r', '\n']).to_string());
            } else {
                line.clear();
            }
        }
    }
}
