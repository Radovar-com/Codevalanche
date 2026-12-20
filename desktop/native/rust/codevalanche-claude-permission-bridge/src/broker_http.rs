//! `config.type === 'http'`: the broker as a stdio MCP server in front of
//! the remote one, as the incumbent composes the MCP SDK 1.32.1
//! `StdioServerTransport`, `StreamableHTTPClientTransport` and, after a
//! 404/405 to `initialize`, `SSEClientTransport`, over a `fetch` that refuses
//! redirects, gives up on a response that has not started in 120 s, and
//! bounds a body (or one SSE event) to 4 MiB.
use super::*;
use std::io::BufRead;

/// `JSONRPCMessageSchema.parse`: the SDK's validation of a message, with
/// zod's output (schema keys first, unknown keys of a loose object after,
/// unknown keys of a plain object dropped).
pub fn jsonrpc_message(value: &Value) -> Option<Value> {
    let object = value.as_object()?;
    request(object).or_else(|| notification(object)).or_else(|| result_response(object)).or_else(|| error_response(object))
}
fn only(object: &Map<String, Value>, allowed: &[&str]) -> bool {
    object.keys().all(|key| allowed.contains(&key.as_str())) && object.get("jsonrpc") == Some(&Value::String("2.0".into()))
}
fn safe_integer(value: &Value) -> bool {
    value.as_f64().is_some_and(|f| f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_991.0)
}
fn request_id(value: &Value) -> bool {
    value.is_string() || value.is_number() && safe_integer(value)
}
/// `RequestMetaSchema`: `progressToken`, the related-task `{taskId}`, then the rest.
fn meta(value: &Value) -> Option<Value> {
    let object = value.as_object()?;
    let mut out = Map::new();
    if let Some(token) = object.get("progressToken") {
        if !request_id(token) {
            return None;
        }
        out.insert("progressToken".into(), token.clone());
    }
    const RELATED: &str = "io.modelcontextprotocol/related-task";
    if let Some(related) = object.get(RELATED) {
        let task = related.as_object()?.get("taskId")?.as_str()?;
        out.insert(RELATED.into(), serde_json::json!({ "taskId": task }));
    }
    for (key, value) in object {
        if key != "progressToken" && key != RELATED {
            out.insert(key.clone(), value.clone());
        }
    }
    Some(Value::Object(out))
}
/// A loose object whose only schema key is `_meta`.
fn with_meta(value: &Value) -> Option<Value> {
    let object = value.as_object()?;
    let mut out = Map::new();
    if let Some(m) = object.get("_meta") {
        out.insert("_meta".into(), meta(m)?);
    }
    for (key, value) in object {
        if key != "_meta" {
            out.insert(key.clone(), value.clone());
        }
    }
    Some(Value::Object(out))
}
fn request(object: &Map<String, Value>) -> Option<Value> {
    if !only(object, &["jsonrpc", "id", "method", "params"]) {
        return None;
    }
    let id = object.get("id").filter(|id| request_id(id))?;
    let method = object.get("method").filter(|m| m.is_string())?;
    let mut out = Map::new();
    out.insert("jsonrpc".into(), "2.0".into());
    out.insert("id".into(), id.clone());
    out.insert("method".into(), method.clone());
    if let Some(params) = object.get("params") {
        out.insert("params".into(), with_meta(params)?);
    }
    Some(Value::Object(out))
}
fn notification(object: &Map<String, Value>) -> Option<Value> {
    if !only(object, &["jsonrpc", "method", "params"]) {
        return None;
    }
    let method = object.get("method").filter(|m| m.is_string())?;
    let mut out = Map::new();
    out.insert("jsonrpc".into(), "2.0".into());
    out.insert("method".into(), method.clone());
    if let Some(params) = object.get("params") {
        out.insert("params".into(), with_meta(params)?);
    }
    Some(Value::Object(out))
}
fn result_response(object: &Map<String, Value>) -> Option<Value> {
    if !only(object, &["jsonrpc", "id", "result"]) {
        return None;
    }
    let id = object.get("id").filter(|id| request_id(id))?;
    let result = with_meta(object.get("result")?)?;
    Some(serde_json::json!({"jsonrpc":"2.0","id":id,"result":result}))
}
fn error_response(object: &Map<String, Value>) -> Option<Value> {
    if !only(object, &["jsonrpc", "id", "error"]) {
        return None;
    }
    let mut out = Map::new();
    out.insert("jsonrpc".into(), "2.0".into());
    if let Some(id) = object.get("id") {
        if !request_id(id) {
            return None;
        }
        out.insert("id".into(), id.clone());
    }
    let error = object.get("error")?.as_object()?;
    let code = error.get("code").filter(|c| c.is_number() && safe_integer(c))?;
    let message = error.get("message").filter(|m| m.is_string())?;
    let mut inner = Map::new();
    inner.insert("code".into(), code.clone());
    inner.insert("message".into(), message.clone());
    if let Some(data) = error.get("data") {
        inner.insert("data".into(), data.clone());
    }
    out.insert("error".into(), Value::Object(inner));
    Some(Value::Object(out))
}
fn is_result_response(message: &Value) -> bool {
    message.as_object().is_some_and(|o| o.contains_key("result") && o.contains_key("id") && !o.contains_key("method"))
}
fn is_initialized_notification(message: &Value) -> bool {
    message["method"] == "notifications/initialized"
}
fn has_request(message: &Value) -> bool {
    message.as_object().is_some_and(|o| o.contains_key("method") && o.contains_key("id"))
}

/// What a POST failed with: the SDK's `StreamableHTTPError.code`, or none.
#[derive(Debug)]
enum Failure {
    Status(u16),
    Other,
}

/// `fetch` with the broker's bounds: no redirect (`redirect:'error'`), 120 s
/// to the response's start.
struct Fetched {
    status: u16,
    content_type: Option<String>,
    session: Option<String>,
    body: Box<dyn Read + Send>,
}

struct Upstream {
    broker: Arc<Broker>,
    url: url::Url,
    headers: Vec<(String, String)>,
    agent: ureq::Agent,
    session: Mutex<Option<String>>,
    retry_ms: Mutex<Option<u64>>,
    legacy: AtomicBool,
    endpoint: Mutex<Option<url::Url>>,
    switching: Mutex<()>,
}

impl Upstream {
    fn fetch(&self, method: &str, url: &url::Url, headers: &[(String, String)], body: Option<&[u8]>) -> Result<Fetched, Failure> {
        let mut request = self.agent.request_url(method, url);
        // undici's own request headers, then the caller's.
        let mut all: Vec<(String, String)> = vec![
            ("accept".into(), "*/*".into()),
            ("accept-language".into(), "*".into()),
            ("sec-fetch-mode".into(), "cors".into()),
            ("user-agent".into(), "node".into()),
        ];
        all.extend(headers.iter().cloned());
        let mut merged: Vec<(String, String)> = Vec::new();
        for (name, value) in all {
            let name = name.to_ascii_lowercase();
            if name.contains(['\r', '\n']) || value.contains(['\r', '\n']) {
                return Err(Failure::Other);
            }
            merged.retain(|(n, _)| *n != name);
            merged.push((name, value));
        }
        for (name, value) in &merged {
            request = request.set(name, value);
        }
        let response = match body {
            Some(bytes) => request.send_bytes(bytes),
            None => request.call(),
        };
        let response = match response {
            Ok(response) => response,
            Err(ureq::Error::Status(_, response)) => response,
            Err(ureq::Error::Transport(_)) => return Err(Failure::Other),
        };
        let status = response.status();
        if matches!(status, 301 | 302 | 303 | 307 | 308) && response.header("location").is_some() {
            return Err(Failure::Other);
        }
        Ok(Fetched {
            status,
            content_type: response.header("content-type").map(str::to_owned),
            session: response.header("mcp-session-id").map(str::to_owned),
            body: response.into_reader(),
        })
    }
    fn common_headers(&self, session: bool) -> Vec<(String, String)> {
        let mut headers = Vec::new();
        if session {
            if let Some(id) = self.session.lock().unwrap_or_else(|e| e.into_inner()).clone() {
                headers.push(("mcp-session-id".to_owned(), id));
            }
        }
        headers.extend(self.headers.iter().cloned());
        headers
    }
    /// `boundedFetch`'s body: 4 MiB, or 4 MiB per event of an event stream.
    fn read_body(&self, fetched: Fetched) -> Result<Vec<u8>, Failure> {
        let mut body = Vec::new();
        let mut limited = fetched.body.take(MAXIMUM_BODY as u64 + 1);
        limited.read_to_end(&mut body).map_err(|_| Failure::Other)?;
        if body.len() > MAXIMUM_BODY {
            self.broker.fail();
            return Err(Failure::Other);
        }
        Ok(body)
    }

    /// `StreamableHTTPClientTransport.send`.
    fn send_streamable(self: &Arc<Self>, message: &Value) -> Result<(), Failure> {
        let mut headers = self.common_headers(true);
        headers.push(("content-type".into(), "application/json".into()));
        headers.push(("accept".into(), "application/json, text/event-stream".into()));
        let fetched = self.fetch("POST", &self.url, &headers, Some(js_stringify(message).as_bytes()))?;
        if let Some(session) = fetched.session.clone().filter(|s| !s.is_empty()) {
            *self.session.lock().unwrap_or_else(|e| e.into_inner()) = Some(session);
        }
        if !(200..300).contains(&fetched.status) {
            return Err(Failure::Status(fetched.status));
        }
        if fetched.status == 202 {
            if is_initialized_notification(message) {
                let upstream = self.clone();
                std::thread::spawn(move || {
                    let _ = upstream.open_stream(None, 0);
                });
            }
            return Ok(());
        }
        if !has_request(message) {
            return Ok(());
        }
        match media_type(fetched.content_type.as_deref()).as_deref() {
            Some("text/event-stream") => {
                let upstream = self.clone();
                std::thread::spawn(move || upstream.read_stream(fetched, false));
                Ok(())
            }
            Some("application/json") => {
                let body = self.read_body(fetched)?;
                let data: Value = serde_json::from_slice(&body).map_err(|_| Failure::Other)?;
                let messages = match &data {
                    Value::Array(items) => items.iter().map(jsonrpc_message).collect::<Option<Vec<_>>>(),
                    other => jsonrpc_message(other).map(|m| vec![m]),
                }
                .ok_or(Failure::Other)?;
                for message in messages {
                    self.deliver(message);
                }
                Ok(())
            }
            _ => Err(Failure::Other),
        }
    }

    /// `_startOrAuthSse`: the GET stream (after the initialized notification
    /// is accepted, and its reconnections).
    fn open_stream(self: &Arc<Self>, resumption: Option<String>, _attempt: u32) -> Result<(), Failure> {
        let mut headers = self.common_headers(true);
        headers.push(("accept".into(), "text/event-stream".into()));
        if let Some(token) = resumption {
            headers.push(("last-event-id".into(), token));
        }
        let fetched = self.fetch("GET", &self.url, &headers, None)?;
        if !(200..300).contains(&fetched.status) {
            if fetched.status == 405 {
                return Ok(());
            }
            return Err(Failure::Status(fetched.status));
        }
        self.read_stream(fetched, true);
        Ok(())
    }
    fn schedule_reconnection(self: &Arc<Self>, resumption: Option<String>, attempt: u32) {
        if attempt >= 2 || self.broker.stopping.load(Ordering::SeqCst) {
            return;
        }
        let delay = self
            .retry_ms
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .unwrap_or_else(|| (1000.0 * 1.5f64.powi(attempt as i32)).min(30000.0) as u64);
        let upstream = self.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(delay));
            if upstream.broker.stopping.load(Ordering::SeqCst) {
                return;
            }
            if upstream.open_stream(resumption.clone(), attempt).is_err() {
                upstream.schedule_reconnection(resumption, attempt + 1);
            }
        });
    }
    /// `_handleSseStream`.
    fn read_stream(self: &Arc<Self>, fetched: Fetched, reconnectable: bool) {
        let bounded = bounded_sse(fetched.content_type.as_deref());
        let mut last_event_id: Option<String> = None;
        let mut priming = false;
        let mut received = false;
        let mut parser = EventParser::default();
        let mut on_event = |event: SseEvent, upstream: &Arc<Upstream>| {
            if let Some(id) = event.id.as_ref().filter(|id| !id.is_empty()) {
                last_event_id = Some(id.clone());
                priming = true;
            }
            if event.data.is_empty() {
                return;
            }
            if event.event.as_deref().is_none_or(|e| e == "message") {
                if let Some(message) = serde_json::from_str::<Value>(&event.data).ok().as_ref().and_then(jsonrpc_message) {
                    if is_result_response(&message) {
                        received = true;
                    }
                    upstream.deliver(message);
                }
            }
        };
        let outcome = pump(fetched.body, bounded, &mut parser, |event, retry| {
            if let Some(retry) = retry {
                *self.retry_ms.lock().unwrap_or_else(|e| e.into_inner()) = Some(retry);
            }
            if let Some(event) = event {
                on_event(event, self);
            }
        });
        if outcome == Pump::TooLarge {
            self.broker.fail();
            return;
        }
        if (reconnectable || priming) && !received && !self.broker.stopping.load(Ordering::SeqCst) {
            self.schedule_reconnection(last_event_id, 0);
        }
    }

    /// `SSEClientTransport.start`: the endpoint event, then messages, with
    /// the `eventsource` package's reconnection (3 s, or the stream's
    /// `retry`) until a response is refused outright.
    fn start_legacy(self: &Arc<Self>) -> Result<(), Failure> {
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), ()>>();
        let upstream = self.clone();
        std::thread::spawn(move || {
            let mut ready = Some(ready_tx);
            let mut interval = 3000u64;
            loop {
                if upstream.broker.stopping.load(Ordering::SeqCst) {
                    return;
                }
                let mut headers = upstream.headers.clone();
                headers.push(("accept".into(), "text/event-stream".into()));
                let fetched = match upstream.fetch("GET", &upstream.url, &headers, None) {
                    Ok(fetched) => fetched,
                    Err(_) => {
                        // A network error: `scheduleReconnect`.
                        if let Some(ready) = ready.take() {
                            let _ = ready.send(Err(()));
                        }
                        std::thread::sleep(Duration::from_millis(interval));
                        continue;
                    }
                };
                if fetched.status != 200 || !fetched.content_type.as_deref().unwrap_or("").starts_with("text/event-stream") {
                    // `failConnection`: no reconnection.
                    if let Some(ready) = ready.take() {
                        let _ = ready.send(Err(()));
                    }
                    return;
                }
                let bounded = bounded_sse(fetched.content_type.as_deref());
                let mut parser = EventParser::default();
                let outcome = pump(fetched.body, bounded, &mut parser, |event, retry| {
                    if let Some(retry) = retry {
                        interval = retry;
                    }
                    let Some(event) = event else { return };
                    match event.event.as_deref() {
                        Some("endpoint") => match upstream.url.join(&event.data) {
                            Ok(endpoint) if endpoint.origin() == upstream.url.origin() => {
                                *upstream.endpoint.lock().unwrap_or_else(|e| e.into_inner()) = Some(endpoint);
                                if let Some(ready) = ready.take() {
                                    let _ = ready.send(Ok(()));
                                }
                            }
                            _ => {
                                // reject, and `close()` stops the broker.
                                if let Some(ready) = ready.take() {
                                    let _ = ready.send(Err(()));
                                }
                                upstream.broker.stop();
                            }
                        },
                        None | Some("message") => {
                            if let Some(message) = serde_json::from_str::<Value>(&event.data).ok().as_ref().and_then(jsonrpc_message) {
                                upstream.deliver(message);
                            }
                        }
                        _ => {}
                    }
                });
                if outcome == Pump::TooLarge {
                    upstream.broker.fail();
                    return;
                }
                // The stream ended (or broke): an error event, then reconnect.
                if let Some(ready) = ready.take() {
                    let _ = ready.send(Err(()));
                }
                std::thread::sleep(Duration::from_millis(interval));
            }
        });
        match ready_rx.recv() {
            Ok(Ok(())) => Ok(()),
            _ => Err(Failure::Other),
        }
    }
    /// `SSEClientTransport.send`.
    fn send_legacy(&self, message: &Value) -> Result<(), Failure> {
        let endpoint = self.endpoint.lock().unwrap_or_else(|e| e.into_inner()).clone().ok_or(Failure::Other)?;
        let mut headers = self.headers.clone();
        headers.push(("content-type".into(), "application/json".into()));
        let fetched = self.fetch("POST", &endpoint, &headers, Some(js_stringify(message).as_bytes()))?;
        if !(200..300).contains(&fetched.status) {
            return Err(Failure::Status(fetched.status));
        }
        Ok(())
    }

    /// `upstream.onmessage`: inspected, then to the harness; a refused one fails.
    fn deliver(&self, message: Value) {
        match self.broker.inspect(message) {
            Ok(message) => self.broker.write_line(&message),
            Err(()) => self.broker.fail(),
        }
    }

    /// `local.onmessage`.
    fn handle(self: &Arc<Self>, message: Value) {
        let tracked = self.broker.request(&message);
        let sent = match tracked {
            Err(()) => Err(Failure::Other),
            Ok(()) => {
                if self.legacy.load(Ordering::SeqCst) {
                    self.send_legacy(&message)
                } else {
                    self.send_streamable(&message)
                }
            }
        };
        let Err(failure) = sent else { return };
        let initialize = message["method"] == "initialize";
        if tracked.is_ok() && initialize && matches!(failure, Failure::Status(404 | 405)) {
            let _switch = self.switching.lock().unwrap_or_else(|e| e.into_inner());
            if !self.legacy.swap(true, Ordering::SeqCst) {
                if self.start_legacy().is_err() || self.send_legacy(&message).is_err() {
                    self.broker.fail();
                }
                return;
            }
        }
        if let Some(id) = message.get("id") {
            self.broker.settle(id);
            self.broker.unavailable(id);
        }
    }
}

/// `mediaTypeEssence`.
fn media_type(header: Option<&str>) -> Option<String> {
    let essence = header?.split(';').next()?.trim().to_ascii_lowercase();
    (!essence.is_empty()).then_some(essence)
}
/// `boundedFetch`'s own event-stream test.
fn bounded_sse(header: Option<&str>) -> bool {
    header.and_then(|h| h.split(';').next()).map(str::trim) == Some("text/event-stream")
}

#[derive(Default)]
struct SseEvent {
    id: Option<String>,
    event: Option<String>,
    data: String,
}
/// `eventsource-parser` 3.1.1.
#[derive(Default)]
struct EventParser {
    id: Option<String>,
    event: Option<String>,
    data: String,
    data_lines: usize,
}
impl EventParser {
    /// One line; returns a dispatched event and a `retry`.
    fn line(&mut self, line: &str) -> (Option<SseEvent>, Option<u64>) {
        if line.is_empty() {
            let event = (self.data_lines > 0).then(|| SseEvent { id: self.id.clone(), event: self.event.clone(), data: std::mem::take(&mut self.data) });
            self.id = None;
            self.data.clear();
            self.data_lines = 0;
            self.event = None;
            return (event, None);
        }
        if line.starts_with(':') {
            return (None, None);
        }
        let (field, value) = match line.find(':') {
            Some(at) => {
                let value = &line[at + 1..];
                (&line[..at], value.strip_prefix(' ').unwrap_or(value))
            }
            None => (line, ""),
        };
        match field {
            "data" => {
                if self.data_lines == 0 {
                    self.data = value.to_owned();
                } else {
                    self.data.push('\n');
                    self.data.push_str(value);
                }
                self.data_lines += 1;
            }
            "event" => self.event = (!value.is_empty()).then(|| value.to_owned()),
            "id" => {
                if !value.contains('\0') {
                    self.id = Some(value.to_owned());
                }
            }
            "retry" => {
                if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) {
                    return (None, value.parse().ok());
                }
            }
            _ => {}
        }
        (None, None)
    }
}

#[derive(PartialEq)]
enum Pump {
    Ended,
    TooLarge,
}
/// Reads an event stream: lines split at CR, LF or CRLF (UTF-8, a leading
/// BOM dropped), each fed to the parser; `boundedFetch`'s per-event 4 MiB.
fn pump(body: Box<dyn Read + Send>, bounded: bool, parser: &mut EventParser, mut each: impl FnMut(Option<SseEvent>, Option<u64>)) -> Pump {
    let mut reader = io::BufReader::new(body);
    let mut line: Vec<u8> = Vec::new();
    let (mut size, mut line_size, mut carriage) = (0usize, 0usize, false);
    let mut skip_lf = false;
    let mut first = true;
    loop {
        let chunk = match reader.fill_buf() {
            Ok([]) | Err(_) => return Pump::Ended,
            Ok(chunk) => chunk.to_vec(),
        };
        reader.consume(chunk.len());
        let mut bytes: &[u8] = &chunk;
        if first {
            first = false;
            if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
                bytes = &bytes[3..];
            }
        }
        for &byte in bytes {
            if bounded {
                size += 1;
                if size > MAXIMUM_BODY {
                    return Pump::TooLarge;
                }
                if carriage && byte == b'\n' {
                    carriage = false;
                } else if byte == b'\n' || byte == b'\r' {
                    if line_size == 0 {
                        size = 0;
                    }
                    line_size = 0;
                    carriage = byte == b'\r';
                } else {
                    carriage = false;
                    line_size += 1;
                }
            }
            if skip_lf {
                skip_lf = false;
                if byte == b'\n' {
                    continue;
                }
            }
            if byte == b'\n' || byte == b'\r' {
                skip_lf = byte == b'\r';
                let text = String::from_utf8_lossy(&line).into_owned();
                line.clear();
                let (event, retry) = parser.line(&text);
                if event.is_some() || retry.is_some() {
                    each(event, retry);
                }
            } else {
                line.push(byte);
            }
        }
    }
}

/// Runs the HTTP broker; returns the exit code.
pub fn run(broker: Arc<Broker>, config: &Value, events: Receiver<Event>) -> i32 {
    let Some(url) = config["url"].as_str().and_then(|u| url::Url::parse(u).ok()) else {
        broker.fail();
        return exit_now(&broker);
    };
    let headers: Vec<(String, String)> = config["headers"]
        .as_object()
        .map(|h| h.iter().map(|(k, v)| (k.clone(), v.as_str().map(str::to_owned).unwrap_or_else(|| js_stringify(v)))).collect())
        .unwrap_or_default();
    let tls = match native_tls::TlsConnector::new() {
        Ok(tls) => Arc::new(tls),
        Err(_) => {
            broker.fail();
            return exit_now(&broker);
        }
    };
    let agent = ureq::AgentBuilder::new().redirects(0).try_proxy_from_env(false).timeout_connect(PENDING_TIMEOUT).tls_connector(tls).build();
    let upstream = Arc::new(Upstream {
        broker: broker.clone(),
        url,
        headers,
        agent,
        session: Mutex::new(None),
        retry_ms: Mutex::new(None),
        legacy: AtomicBool::new(false),
        endpoint: Mutex::new(None),
        switching: Mutex::new(()),
    });
    // The harness's side: `StdioServerTransport` over stdin.
    {
        let broker = broker.clone();
        std::thread::spawn(move || {
            let mut stdin = io::stdin().lock();
            let mut buffer: Vec<u8> = Vec::new();
            let mut chunk = vec![0u8; 65536];
            loop {
                let read = match stdin.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => read,
                };
                if buffer.len() + read > LOCAL_BUFFER {
                    broker.fail();
                    return;
                }
                buffer.extend_from_slice(&chunk[..read]);
                while let Some(index) = buffer.iter().position(|b| *b == b'\n') {
                    let raw: Vec<u8> = buffer.drain(..=index).collect();
                    let text = String::from_utf8_lossy(&raw[..index]).into_owned();
                    let text = text.strip_suffix('\r').unwrap_or(&text);
                    let Some(message) = serde_json::from_str::<Value>(text).ok().as_ref().and_then(jsonrpc_message) else {
                        broker.fail();
                        return;
                    };
                    let upstream = upstream.clone();
                    std::thread::spawn(move || upstream.handle(message));
                }
            }
            broker.stop();
        });
    }
    let _ = events.recv();
    broker.stopping.store(true, Ordering::SeqCst);
    exit_now(&broker)
}

