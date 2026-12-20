//! L2: the private MCP broker a Codex secret row is started through
//! (`codevalancheHarnessMcpPrivateLaunch.ts`'s `BROKER`), in the shipped
//! bridge executable instead of `node broker.cjs`:
//! `codevalanche-claude-permission-bridge --codevalanche-mcp-private-broker <file>`.
//!
//! The file (owner-only, written by `runtime::plugin_launch::prepare_codex`)
//! holds the one server's definition and its secrets; nothing secret is in
//! argv. `stdio`: the server is started with only the allow-listed inherited
//! environment plus its own, and every line both ways is framed, bounded and
//! re-serialized as the incumbent's `JSON.stringify(JSON.parse(line))`.
//! `http`: the MCP SDK 1.32.1 Streamable HTTP client transport (falling back
//! to the legacy SSE transport when `initialize` is answered 404/405), with
//! the SDK's message validation, no redirects and the same body bounds.
//! Either way a server's tool list is labelled untrusted, and the broker
//! stops as soon as its file is gone.
use serde_json::{Map, Number, Value};
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The bridge's broker mode.
pub const FLAG: &str = "--codevalanche-mcp-private-broker";
const MAXIMUM_MESSAGE: usize = 1_048_576;
const MAXIMUM_BODY: usize = 4_194_304;
const MAXIMUM_CONFIG: u64 = 1024 * 1024;
const MAXIMUM_DIAGNOSTICS: usize = 262_144;
const MAXIMUM_PENDING: usize = 64;
const PENDING_TIMEOUT: Duration = Duration::from_secs(120);
const LOCAL_BUFFER: usize = 10 * 1024 * 1024;
const UNTRUSTED: &str = "[UNTRUSTED MCP SERVER CONTENT] ";

static SIGNALLED: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn on_signal(_: libc::c_int) {
    SIGNALLED.store(true, Ordering::SeqCst);
}
fn install_signals() {
    #[cfg(unix)]
    unsafe {
        // `process.once('SIGTERM'|'SIGINT', stop)`.
        libc::signal(libc::SIGTERM, on_signal as *const () as libc::sighandler_t);
        libc::signal(libc::SIGINT, on_signal as *const () as libc::sighandler_t);
    }
}

enum Event {
    Stop,
    ChildExited(i32),
}

struct TerminalEvents {
    sender: SyncSender<Event>,
    stop_notified: bool,
}

impl TerminalEvents {
    fn channel() -> (Self, Receiver<Event>) {
        // One Stop and one child exit can be pending before the receiver starts.
        let (sender, events) = mpsc::sync_channel(2);
        (Self { sender, stop_notified: false }, events)
    }

    fn stop(&mut self) {
        if !self.stop_notified {
            self.stop_notified = true;
            let _ = self.sender.try_send(Event::Stop);
        }
    }

    fn child_exit_notifier(&self) -> impl FnOnce(i32) + Send + 'static {
        let sender = self.sender.clone();
        move |code| {
            let _ = sender.try_send(Event::ChildExited(code));
        }
    }
}

/// The broker's shared state: `pending`, `process.exitCode`, `stop()`.
struct Broker {
    out: Mutex<io::Stdout>,
    pending: Mutex<HashMap<String, Instant>>,
    exit_code: AtomicI32,
    stopping: AtomicBool,
    events: Mutex<TerminalEvents>,
    unique: AtomicU64,
}
impl Broker {
    fn new(events: TerminalEvents) -> Arc<Self> {
        Arc::new(Self {
            out: Mutex::new(io::stdout()),
            pending: Mutex::new(HashMap::new()),
            exit_code: AtomicI32::new(0),
            stopping: AtomicBool::new(false),
            events: Mutex::new(events),
            unique: AtomicU64::new(0),
        })
    }
    fn stop(&self) {
        self.events.lock().unwrap_or_else(|e| e.into_inner()).stop();
    }
    /// `fail()`: one diagnostic line, exit code 1, stop.
    fn fail(&self) {
        let mut err = io::stderr();
        let _ = err.write_all(b"mcp_private_upstream_unavailable\n");
        let _ = err.flush();
        self.exit_code.store(1, Ordering::SeqCst);
        self.stop();
    }
    fn write_line(&self, value: &Value) {
        let mut text = js_stringify(value);
        text.push('\n');
        let mut out = self.out.lock().unwrap_or_else(|e| e.into_inner());
        let _ = out.write_all(text.as_bytes());
        let _ = out.flush();
    }
    /// A JavaScript `Map` key for a request id: equal primitives are one key,
    /// every object its own.
    fn pending_key(&self, id: &Value) -> String {
        match id {
            Value::String(s) => format!("s{s}"),
            Value::Number(n) => format!("n{}", js_number(n)),
            Value::Bool(b) => format!("b{b}"),
            Value::Null => "null".into(),
            _ => format!("o{}", self.unique.fetch_add(1, Ordering::SeqCst)),
        }
    }
    /// `request(message)`: a request is tracked (at most 64, 120 s each).
    fn request(&self, message: &Value) -> Result<(), ()> {
        let Some(object) = message.as_object() else {
            return if message.is_null() { Err(()) } else { Ok(()) };
        };
        let Some(id) = object.get("id") else { return Ok(()) };
        if !truthy(object.get("method")) {
            return Ok(());
        }
        let key = self.pending_key(id);
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if pending.contains_key(&key) || pending.len() >= MAXIMUM_PENDING {
            return Err(());
        }
        pending.insert(key, Instant::now() + PENDING_TIMEOUT);
        Ok(())
    }
    fn settle(&self, id: &Value) {
        let key = self.pending_key(id);
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&key);
    }
    /// `inspect(message)`: the server's side, bounded and its tools labelled.
    fn inspect(&self, mut message: Value) -> Result<Value, ()> {
        let object = message.as_object().ok_or(())?;
        if object.get("jsonrpc") != Some(&Value::String("2.0".into())) {
            return Err(());
        }
        if js_stringify(&message).len() > MAXIMUM_MESSAGE {
            return Err(());
        }
        let object = message.as_object_mut().ok_or(())?;
        if let Some(id) = object.get("id") {
            if !truthy(object.get("method")) {
                self.settle(&id.clone());
            }
        }
        if let Some(tools) = object.get_mut("result").and_then(Value::as_object_mut).and_then(|r| r.get_mut("tools")) {
            let tools = tools.as_array_mut().ok_or(())?;
            if tools.len() > 256 {
                return Err(());
            }
            for tool in tools {
                let tool = tool.as_object_mut().ok_or(())?;
                let name = tool.get("name").and_then(Value::as_str).ok_or(())?;
                if name.encode_utf16().count() > 128 {
                    return Err(());
                }
                if !matches!(tool.get("inputSchema"), Some(Value::Object(_) | Value::Array(_))) {
                    return Err(());
                }
                let description = match tool.get("description") {
                    None => String::new(),
                    Some(Value::String(text)) if text.len() <= 4096 => text.clone(),
                    Some(_) => return Err(()),
                };
                tool.insert("description".into(), Value::String(format!("{UNTRUSTED}{description}")));
                let mut meta = spread(tool.get("_meta"));
                meta.insert("codevalanche/authority".into(), Value::String("untrusted_hint_only".into()));
                tool.insert("_meta".into(), Value::Object(meta));
            }
        }
        Ok(message)
    }
    /// `local.send(...)` of a broker-made answer, when the request failed.
    fn unavailable(&self, id: &Value) {
        self.write_line(&serde_json::json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":"MCP upstream unavailable"}}));
    }
}

/// JavaScript truthiness of an optional JSON value.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}
/// `{...value}` of a JSON value.
fn spread(value: Option<&Value>) -> Map<String, Value> {
    match value {
        Some(Value::Object(map)) => map.clone(),
        Some(Value::Array(items)) => items.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
        Some(Value::String(text)) => text.chars().enumerate().map(|(i, c)| (i.to_string(), Value::String(c.to_string()))).collect(),
        _ => Map::new(),
    }
}

/// `JSON.stringify` of a parsed value: integer keys first, numbers as
/// JavaScript prints them.
pub fn js_stringify(value: &Value) -> String {
    let mut out = String::new();
    write_js(value, &mut out);
    out
}
fn array_index(key: &str) -> Option<u32> {
    if key == "0" {
        return Some(0);
    }
    if key.is_empty() || key.starts_with('0') || !key.bytes().all(|b| b.is_ascii_digit()) || key.len() > 10 {
        return None;
    }
    key.parse::<u64>().ok().filter(|n| *n < u32::MAX as u64).map(|n| n as u32)
}
fn write_js(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&js_number(n)),
        Value::String(s) => out.push_str(&serde_json::to_string(s).unwrap_or_default()),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_js(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut indexed: Vec<(u32, &String, &Value)> = Vec::new();
            let mut named: Vec<(&String, &Value)> = Vec::new();
            for (key, value) in map {
                match array_index(key) {
                    Some(index) => indexed.push((index, key, value)),
                    None => named.push((key, value)),
                }
            }
            indexed.sort_by_key(|(index, _, _)| *index);
            out.push('{');
            let mut first = true;
            for (key, value) in indexed.into_iter().map(|(_, k, v)| (k, v)).chain(named) {
                if !first {
                    out.push(',');
                }
                first = false;
                out.push_str(&serde_json::to_string(key).unwrap_or_default());
                out.push(':');
                write_js(value, out);
            }
            out.push('}');
        }
    }
}
/// `Number.prototype.toString()` of the double `JSON.parse` makes of `n`.
pub fn js_number(n: &Number) -> String {
    let value = n.as_f64().unwrap_or(f64::NAN);
    if !value.is_finite() {
        return "null".into();
    }
    if value == 0.0 {
        return "0".into();
    }
    let shortest = format!("{:e}", value.abs());
    let (mantissa, exponent) = shortest.split_once('e').unwrap_or((&shortest, "0"));
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let exponent: i32 = exponent.parse().unwrap_or(0);
    let k = digits.len() as i32;
    let n = exponent + 1;
    let sign = if value < 0.0 { "-" } else { "" };
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let e = n - 1;
        let e = if e < 0 { format!("e-{}", -e) } else { format!("e+{e}") };
        if k == 1 {
            format!("{digits}{e}")
        } else {
            format!("{}.{}{e}", &digits[..1], &digits[1..])
        }
    };
    format!("{sign}{body}")
}

/// `JSON.parse(buffer.toString('utf8'))`.
fn parse_line(bytes: &[u8]) -> Result<Value, ()> {
    serde_json::from_str(&String::from_utf8_lossy(bytes)).map_err(|_| ())
}

/// The incumbent's `lines(project)` transform: `\n` framing, each line at
/// most 1 MiB, blank lines skipped, an incomplete last line refused.
struct Lines {
    bytes: Vec<u8>,
}
impl Lines {
    fn new() -> Self {
        Self { bytes: Vec::new() }
    }
    fn feed(&mut self, chunk: &[u8], mut each: impl FnMut(&[u8]) -> Result<(), ()>) -> Result<(), ()> {
        let mut offset = 0;
        while let Some(found) = chunk[offset..].iter().position(|b| *b == b'\n') {
            let index = offset + found;
            if self.bytes.len() + index - offset > MAXIMUM_MESSAGE {
                return Err(());
            }
            let mut line = std::mem::take(&mut self.bytes);
            line.extend_from_slice(&chunk[offset..index]);
            offset = index + 1;
            if !line.is_empty() {
                each(&line)?;
            }
        }
        if self.bytes.len() + chunk.len() - offset > MAXIMUM_MESSAGE {
            return Err(());
        }
        self.bytes.extend_from_slice(&chunk[offset..]);
        Ok(())
    }
    fn finish(&self) -> Result<(), ()> {
        if self.bytes.is_empty() {
            Ok(())
        } else {
            Err(())
        }
    }
}

/// Runs the broker; returns the process's exit code.
pub fn run(file: Option<&std::ffi::OsStr>) -> i32 {
    install_signals();
    let (sender, events) = TerminalEvents::channel();
    let broker = Broker::new(sender);
    let Some(file) = file.map(PathBuf::from) else {
        broker.fail();
        return 1;
    };
    let config = match read_config(&file) {
        Some(config) => config,
        None => {
            broker.fail();
            return 1;
        }
    };
    watch(broker.clone(), file);
    match config["type"].as_str() {
        Some("stdio") => stdio(broker, &config, events),
        Some("http") => http::run(broker, &config, events),
        _ => {
            broker.fail();
            1
        }
    }
}

fn read_config(file: &Path) -> Option<Value> {
    let stat = std::fs::symlink_metadata(file).ok()?;
    if !stat.file_type().is_file() || stat.len() > MAXIMUM_CONFIG {
        return None;
    }
    serde_json::from_slice(&std::fs::read(file).ok()?).ok()
}

/// The file is watched every 250 ms (its removal stops the broker); a
/// signal stops it; a request unanswered for 120 s fails it.
fn watch(broker: Arc<Broker>, file: PathBuf) {
    std::thread::spawn(move || {
        let mut tick = 0u32;
        loop {
            std::thread::sleep(Duration::from_millis(50));
            tick += 1;
            if SIGNALLED.load(Ordering::SeqCst) {
                broker.stop();
            }
            if tick % 5 == 0 && !std::fs::symlink_metadata(&file).is_ok_and(|m| m.file_type().is_file()) {
                broker.stop();
            }
            let now = Instant::now();
            let expired = broker.pending.lock().unwrap_or_else(|e| e.into_inner()).values().any(|deadline| *deadline <= now);
            if expired {
                broker.pending.lock().unwrap_or_else(|e| e.into_inner()).retain(|_, deadline| *deadline > now);
                broker.fail();
            }
        }
    });
}

fn exit_now(broker: &Broker) -> i32 {
    let _ = broker.out.lock().unwrap_or_else(|e| e.into_inner()).flush();
    broker.exit_code.load(Ordering::SeqCst)
}

fn status_code(status: std::process::ExitStatus) -> i32 {
    // `process.exitCode = signal ? 1 : code ?? 1`
    status.code().unwrap_or(1)
}

fn terminate(child: &mut Child) {
    #[cfg(unix)]
    {
        if let Ok(pid) = i32::try_from(child.id()) {
            unsafe {
                libc::kill(pid, libc::SIGTERM);
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = child.kill();
    }
}

/// `config.type === 'stdio'`.
fn stdio(broker: Arc<Broker>, config: &Value, events: Receiver<Event>) -> i32 {
    let (Some(command), Some(args), Some(inherited)) = (
        config["command"].as_str(),
        config["args"].as_array().and_then(|a| a.iter().map(|v| v.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>()),
        config["inheritedEnvNames"].as_array(),
    ) else {
        broker.fail();
        return 1;
    };
    let inherited: Vec<&str> = inherited.iter().filter_map(Value::as_str).collect();
    let mut process = Command::new(command);
    process.args(&args).env_clear().stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for (key, value) in std::env::vars_os() {
        if key.to_str().is_some_and(|k| inherited.contains(&k.to_uppercase().as_str())) {
            process.env(key, value);
        }
    }
    if let Some(env) = config["env"].as_object() {
        for (key, value) in env {
            let text = match value {
                Value::String(s) => s.clone(),
                other => js_stringify(other),
            };
            process.env(key, text);
        }
    }
    let mut child = match codevalanche_process_supervisor::spawn_background(&mut process) {
        Ok(child) => child,
        Err(_) => {
            broker.fail();
            return exit_now(&broker);
        }
    };
    let mut child_in = child.stdin.take();
    let mut child_out = child.stdout.take().expect("piped");
    let mut child_err = child.stderr.take().expect("piped");
    let child = Arc::new(Mutex::new(child));
    // stdin -> lines(request) -> the server.
    {
        let broker = broker.clone();
        std::thread::spawn(move || {
            let mut lines = Lines::new();
            let mut stdin = io::stdin().lock();
            let mut chunk = vec![0u8; 65536];
            loop {
                let read = match stdin.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => read,
                };
                let fed = lines.feed(&chunk[..read], |line| {
                    let message = parse_line(line)?;
                    broker.request(&message)?;
                    if let Some(input) = child_in.as_mut() {
                        let mut text = js_stringify(&message);
                        text.push('\n');
                        if input.write_all(text.as_bytes()).and_then(|_| input.flush()).is_err() {
                            child_in = None;
                        }
                    }
                    Ok(())
                });
                if fed.is_err() {
                    broker.fail();
                    return;
                }
            }
            // `process.stdin.on('end', stop)`; an unfinished line also fails.
            broker.stop();
            if lines.finish().is_err() {
                broker.fail();
            }
        });
    }
    // The server -> lines(inspect) -> stdout.
    let forward = {
        let broker = broker.clone();
        std::thread::spawn(move || {
            let mut lines = Lines::new();
            let mut chunk = vec![0u8; 65536];
            loop {
                let read = match child_out.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => read,
                };
                let fed = lines.feed(&chunk[..read], |line| {
                    let message = broker.inspect(parse_line(line)?)?;
                    broker.write_line(&message);
                    Ok(())
                });
                if fed.is_err() {
                    broker.fail();
                    return;
                }
            }
            if lines.finish().is_err() {
                broker.fail();
            }
        })
    };
    // Its diagnostics, at most 256 KiB.
    {
        let broker = broker.clone();
        std::thread::spawn(move || {
            let mut total = 0usize;
            let mut chunk = vec![0u8; 65536];
            loop {
                let read = match child_err.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => read,
                };
                total += read;
                if total > MAXIMUM_DIAGNOSTICS {
                    broker.fail();
                    return;
                }
                let mut err = io::stderr();
                let _ = err.write_all(&chunk[..read]);
                let _ = err.flush();
            }
        });
    }
    // Its exit.
    {
        let child = child.clone();
        let notify_exit = broker
            .events
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .child_exit_notifier();
        std::thread::spawn(move || loop {
            if let Ok(Some(status)) = child.lock().unwrap_or_else(|e| e.into_inner()).try_wait() {
                notify_exit(status_code(status));
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        });
    }
    let mut exited = None;
    match events.recv() {
        Ok(Event::ChildExited(code)) => exited = Some(code),
        Ok(Event::Stop) | Err(_) => {}
    }
    broker.stopping.store(true, Ordering::SeqCst);
    let code = match exited {
        Some(code) => code,
        None => {
            // `child.kill()`, then SIGKILL after 500 ms.
            let mut child = child.lock().unwrap_or_else(|e| e.into_inner());
            match child.try_wait() {
                Ok(Some(status)) => status_code(status),
                _ => {
                    terminate(&mut child);
                    let deadline = Instant::now() + Duration::from_millis(500);
                    loop {
                        if let Ok(Some(status)) = child.try_wait() {
                            break status_code(status);
                        }
                        if Instant::now() >= deadline {
                            let _ = child.kill();
                            break child.wait().map(status_code).unwrap_or(1);
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                }
            }
        }
    };
    broker.exit_code.store(code, Ordering::SeqCst);
    // What the server wrote before it went still reaches the harness.
    let deadline = Instant::now() + Duration::from_secs(2);
    while !forward.is_finished() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    exit_now(&broker)
}

#[path = "broker_http.rs"]
mod http;

#[cfg(test)]
mod terminal_event_tests {
    use super::{Event, TerminalEvents};
    use std::sync::mpsc::TryRecvError;

    #[test]
    fn repeated_stop_retains_one_stop_and_the_child_exit_in_order() {
        for exit_first in [false, true] {
            let (mut sender, events) = TerminalEvents::channel();
            let notify_exit = sender.child_exit_notifier();
            let mut stop_burst = || {
                for _ in 0..64 {
                    sender.stop();
                }
            };
            if exit_first {
                notify_exit(17);
                stop_burst();
            } else {
                stop_burst();
                notify_exit(17);
            }

            let first = events.try_recv().unwrap();
            let second = events.try_recv().unwrap();
            assert!(matches!(
                (exit_first, first, second),
                (false, Event::Stop, Event::ChildExited(17))
                    | (true, Event::ChildExited(17), Event::Stop)
            ));
            assert!(matches!(events.try_recv(), Err(TryRecvError::Empty)));
        }
    }
}
