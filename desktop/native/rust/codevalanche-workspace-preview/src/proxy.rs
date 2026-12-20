//! Owned loopback proxy. Credentials never cross into workspace code.
use codevalanche_workspace_web_core::process::ConnectedPeerProof;
use std::{
    collections::{BTreeMap, HashMap},
    io::{self, BufRead, BufReader, Read, Write},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
const MAX_HEAD: usize = 64 * 1024;
struct State {
    stop: AtomicBool,
    sockets: Mutex<HashMap<u64, TcpStream>>,
    next: AtomicU64,
    port: u16,
    target: SocketAddr,
    timeout: Duration,
    origins: Vec<String>,
    owned_upstream: OnceLock<ConnectedPeerProof>,
}
pub struct PreviewProxy {
    state: Arc<State>,
    worker: Option<JoinHandle<()>>,
    // The runtime, not the accept worker, owns the reusable port.
    reservation: Option<Arc<TcpListener>>,
}
impl PreviewProxy {
    pub fn start(target: u16, timeout: Duration, origins: Vec<String>) -> io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        Self::from_listener(listener, target, timeout, origins)
    }
    pub(crate) fn from_listener(
        listener: TcpListener,
        target: u16,
        timeout: Duration,
        origins: Vec<String>,
    ) -> io::Result<Self> {
        Self::from_listener_target(
            listener,
            SocketAddr::from((Ipv4Addr::LOCALHOST, target)),
            timeout,
            origins,
            None,
        )
    }
    pub(crate) fn from_listener_target(
        listener: TcpListener,
        target: SocketAddr,
        timeout: Duration,
        origins: Vec<String>,
        proof: Option<ConnectedPeerProof>,
    ) -> io::Result<Self> {
        if target.ip() != IpAddr::V4(Ipv4Addr::LOCALHOST)
            && target.ip() != IpAddr::V6(Ipv6Addr::LOCALHOST)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "preview target must be a loopback address",
            ));
        }
        listener.set_nonblocking(true)?;
        // On Windows a duplicated listener can be inherited by a child launched
        // for another workspace. Share the original non-inheritable socket.
        let listener = Arc::new(listener);
        let reservation = Arc::clone(&listener);
        let state = Arc::new(State {
            stop: AtomicBool::new(false),
            sockets: Mutex::new(HashMap::new()),
            next: AtomicU64::new(0),
            port: listener.local_addr()?.port(),
            target,
            timeout,
            origins,
            owned_upstream: proof.map(OnceLock::from).unwrap_or_default(),
        });
        let copy = state.clone();
        let worker = thread::Builder::new()
            .name("preview-proxy".into())
            .spawn(move || {
                let mut workers: Vec<JoinHandle<()>> = vec![];
                while !copy.stop.load(Ordering::Acquire) {
                    let mut i = 0;
                    while i < workers.len() {
                        if workers[i].is_finished() {
                            let _ = workers.swap_remove(i).join();
                        } else {
                            i += 1
                        }
                    }
                    if copy.sockets.lock().unwrap().len() >= 128 {
                        thread::sleep(Duration::from_millis(5));
                        continue;
                    }
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let state = copy.clone();
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_read_timeout(Some(Duration::from_millis(100)));
                            let _ = stream.set_write_timeout(Some(Duration::from_millis(100)));
                            let id = state.next.fetch_add(1, Ordering::Relaxed);
                            if let Ok(dup) = stream.try_clone() {
                                state.sockets.lock().unwrap().insert(id, dup);
                            }
                            if let Ok(worker) = thread::Builder::new()
                                .name("preview-proxy-client".into())
                                .spawn(move || {
                                    let _ = serve(stream, &state);
                                    if let Some(s) = state.sockets.lock().unwrap().remove(&id) {
                                        let _ = s.shutdown(Shutdown::Both);
                                    }
                                })
                            {
                                workers.push(worker)
                            }
                        }
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(5))
                        }
                        Err(_) => break,
                    }
                }
                drop(listener);
                for s in copy.sockets.lock().unwrap().values() {
                    let _ = s.shutdown(Shutdown::Both);
                }
                for w in workers {
                    let _ = w.join();
                }
            })?;
        Ok(Self {
            state,
            worker: Some(worker),
            reservation: Some(reservation),
        })
    }
    pub fn port(&self) -> u16 {
        self.state.port
    }
    pub fn alive(&self) -> bool {
        self.worker.as_ref().is_some_and(|w| !w.is_finished())
            && !self.state.stop.load(Ordering::Acquire)
    }
    /// Arm the guard before a launch can mint an unattended browser proof.
    /// If the initial owner cannot be established, leave ordinary Preview
    /// available through its existing consent policy.
    pub(crate) fn arm_owned_upstream(&self, proof: ConnectedPeerProof) -> bool {
        let Ok(socket) = TcpStream::connect_timeout(&self.state.target, Duration::from_millis(250)) else {
            return false;
        };
        if proof.matches(&socket) {
            let _ = self.state.owned_upstream.set(proof);
        }
        self.has_owned_upstream()
    }
    pub(crate) fn has_owned_upstream(&self) -> bool {
        self.state.owned_upstream.get().is_some()
    }
    pub fn shutdown(&mut self) {
        self.state.stop.store(true, Ordering::Release);
        for s in self.state.sockets.lock().unwrap().values() {
            let _ = s.shutdown(Shutdown::Both);
        }
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
        self.reservation.take();
    }
}
impl Drop for PreviewProxy {
    fn drop(&mut self) {
        self.shutdown()
    }
}
pub fn security_headers(origins: &[String]) -> BTreeMap<String, String> {
    let mut origins: Vec<_> = origins
        .iter()
        .filter_map(|s| url::Url::parse(s).ok())
        .filter(|u| matches!(u.scheme(), "http" | "https"))
        .map(|u| u.origin().ascii_serialization())
        .collect();
    origins.sort();
    origins.dedup();
    let extra = if origins.is_empty() {
        String::new()
    } else {
        format!(" {}", origins.join(" "))
    };
    BTreeMap::from([("content-security-policy".into(),format!("default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'{extra}; worker-src 'self' blob:; media-src 'self' data: blob:; manifest-src 'self'; form-action 'none'; base-uri 'self'; object-src 'none'; frame-src 'none'")),("cross-origin-resource-policy".into(),"cross-origin".into()),("permissions-policy".into(),"camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()".into()),("referrer-policy".into(),"no-referrer".into()),("x-content-type-options".into(),"nosniff".into())])
}
struct PollStream {
    socket: TcpStream,
    state: Arc<State>,
    deadline: Option<Instant>,
}
impl Read for PollStream {
    fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
        loop {
            if self.state.stop.load(Ordering::Acquire) {
                // io::copy retries Interrupted forever; owned shutdown is final.
                return Err(io::ErrorKind::ConnectionAborted.into());
            }
            if self.deadline.is_some_and(|d| Instant::now() >= d) {
                return Err(io::ErrorKind::TimedOut.into());
            }
            match self.socket.read(b) {
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) =>
                {
                    continue
                }
                result => return result,
            }
        }
    }
}
impl Write for PollStream {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        loop {
            if self.state.stop.load(Ordering::Acquire) {
                return Err(io::ErrorKind::ConnectionAborted.into());
            }
            if self.deadline.is_some_and(|d| Instant::now() >= d) {
                return Err(io::ErrorKind::TimedOut.into());
            }
            match self.socket.write(b) {
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) =>
                {
                    continue
                }
                result => return result,
            }
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        self.socket.flush()
    }
}
fn read_head(reader: &mut impl BufRead) -> io::Result<(String, Vec<(String, String)>)> {
    let first = head_line(reader, MAX_HEAD)?;
    let mut size = first.len();
    let mut headers = vec![];
    loop {
        let line = head_line(reader, MAX_HEAD.saturating_sub(size))?;
        let n = line.len();
        size += n;
        if size > MAX_HEAD || n == 0 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        if line == "\r\n" {
            break;
        }
        if line.starts_with([' ', '\t']) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let (k, v) = line
            .trim_end_matches(['\r', '\n'])
            .split_once(':')
            .ok_or(io::ErrorKind::InvalidData)?;
        if k.is_empty()
            || !k
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
            || v.bytes().any(|b| b < 32 && b != 9 || b == 127)
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        headers.push((k.to_ascii_lowercase(), v.trim().to_string()));
    }
    Ok((first.trim_end().to_string(), headers))
}
fn head_line(reader: &mut impl BufRead, max: usize) -> io::Result<String> {
    let mut line = Vec::new();
    loop {
        let data = reader.fill_buf()?;
        if data.is_empty() {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        let n = data
            .iter()
            .position(|b| *b == b'\n')
            .map(|i| i + 1)
            .unwrap_or(data.len());
        if line.len() + n > max {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let end = data[n - 1] == b'\n';
        line.extend_from_slice(&data[..n]);
        reader.consume(n);
        if end {
            break;
        }
    }
    String::from_utf8(line).map_err(|_| io::ErrorKind::InvalidData.into())
}
fn header<'a>(headers: &'a [(String, String)], key: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.as_str())
}
fn credential(k: &str) -> bool {
    matches!(k, "cookie" | "authorization" | "proxy-authorization")
        || k.starts_with("x-codevalanche-")
}
fn hop(k: &str) -> bool {
    matches!(
        k,
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}
fn response_strip(k: &str) -> bool {
    hop(k)
        || matches!(
            k,
            "authentication-info"
                | "clear-site-data"
                | "content-security-policy"
                | "content-security-policy-report-only"
                | "proxy-authentication-info"
                | "set-cookie"
                | "set-cookie2"
                | "www-authenticate"
                | "x-frame-options"
                | "referrer-policy"
                | "cross-origin-resource-policy"
                | "permissions-policy"
                | "x-content-type-options"
        )
}
fn upgrade_strip(k: &str) -> bool {
    matches!(
        k,
        "authentication-info"
            | "clear-site-data"
            | "proxy-authenticate"
            | "proxy-authentication-info"
            | "set-cookie"
            | "set-cookie2"
            | "www-authenticate"
    )
}
fn write_head(out: &mut impl Write, status: &str, headers: &[(String, String)]) -> io::Result<()> {
    write!(out, "{status}\r\n")?;
    for (k, v) in headers {
        write!(out, "{k}: {v}\r\n")?
    }
    write!(out, "\r\n")
}
fn fail(
    out: &mut impl Write,
    state: &State,
    status: u16,
    message: &str,
    origin: Option<&str>,
) -> io::Result<()> {
    let mut h: Vec<_> = security_headers(&state.origins).into_iter().collect();
    h.push(("content-length".into(), message.len().to_string()));
    h.push(("connection".into(), "close".into()));
    if origin == Some("null") {
        h.push(("access-control-allow-origin".into(), "null".into()));
        h.push(("vary".into(), "Origin".into()))
    }
    write_head(out, &format!("HTTP/1.1 {status} Preview"), &h)?;
    out.write_all(message.as_bytes())
}
fn serve(stream: TcpStream, state: &Arc<State>) -> io::Result<()> {
    let mut client = BufReader::new(PollStream {
        socket: stream,
        state: state.clone(),
        deadline: Some(Instant::now() + Duration::from_secs(5)),
    });
    let (line, headers) = read_head(&mut client)?;
    let mut words = line.split(' ');
    let method = words.next().unwrap_or("");
    let path = words.next().unwrap_or("");
    let version = words.next().unwrap_or("");
    if !matches!(version, "HTTP/1.0" | "HTTP/1.1")
        || words.next().is_some()
        || !path.starts_with('/')
        || path.bytes().any(|b| b <= 32 || b == 127)
    {
        return fail(client.get_mut(), state, 400, "Bad request", None);
    }
    let authority = header(&headers, "host").unwrap_or("").to_ascii_lowercase();
    if ![
        "127.0.0.1".into(),
        "localhost".into(),
        "[::1]".into(),
        format!("127.0.0.1:{}", state.port),
        format!("localhost:{}", state.port),
        format!("[::1]:{}", state.port),
    ]
    .contains(&authority)
    {
        return fail(client.get_mut(), state, 421, "Misdirected Request", None);
    }
    let origin = header(&headers, "origin");
    let upgrade = header(&headers, "upgrade").is_some();
    if !matches!(method, "GET" | "HEAD" | "OPTIONS")
        && !(method == "POST" && path == "/__nextjs_original-stack-frames" && !upgrade)
    {
        return fail(
            client.get_mut(),
            state,
            405,
            "Preview proxy method not allowed.",
            origin,
        );
    }
    let content_lengths: Vec<_> = headers
        .iter()
        .filter(|(k, _)| k == "content-length")
        .collect();
    if content_lengths.len() > 1 || header(&headers, "transfer-encoding").is_some() {
        return fail(client.get_mut(), state, 400, "Bad request", origin);
    }
    let length = match header(&headers, "content-length") {
        None => 0,
        Some(s) => match s.parse::<u64>() {
            Ok(n) if n <= 1024 * 1024 => n,
            _ => {
                return fail(
                    client.get_mut(),
                    state,
                    413,
                    "Preview request too large.",
                    origin,
                )
            }
        },
    };
    let socket = match TcpStream::connect_timeout(&state.target, state.timeout) {
        Ok(s) => s,
        Err(_) => {
            return fail(
                client.get_mut(),
                state,
                502,
                "Preview proxy failed.",
                origin,
            )
        }
    };
    if state.owned_upstream.get().is_some_and(|proof| !proof.matches(&socket)) {
        return fail(client.get_mut(), state, 502, "Preview proxy failed.", origin);
    }
    socket.set_read_timeout(Some(Duration::from_millis(100)))?;
    socket.set_write_timeout(Some(Duration::from_millis(100)))?;
    let id = state.next.fetch_add(1, Ordering::Relaxed);
    state
        .sockets
        .lock()
        .unwrap()
        .insert(id, socket.try_clone()?);
    let result = (|| {
        let mut target = BufReader::new(PollStream {
            socket,
            state: state.clone(),
            deadline: Some(Instant::now() + state.timeout),
        });
        let mut outgoing: Vec<_> = headers
            .iter()
            .filter(|(k, _)| {
                !credential(k)
                    && k != "host"
                    && k != "accept-encoding"
                    && (!hop(k) || (upgrade && matches!(k.as_str(), "connection" | "upgrade")))
            })
            .cloned()
            .collect();
        outgoing.push(("host".into(), state.target.to_string()));
        if !upgrade {
            outgoing.push(("connection".into(), "close".into()))
        }
        write_head(
            target.get_mut(),
            &format!("{method} {path} {version}"),
            &outgoing,
        )?;
        io::copy(&mut client.by_ref().take(length), target.get_mut())?;
        let (head, response) = match read_head(&mut target) {
            Ok(v) => v,
            Err(error) => {
                return fail(
                    client.get_mut(),
                    state,
                    502,
                    if error.kind() == io::ErrorKind::TimedOut {
                        "Preview proxy timed out."
                    } else {
                        "Preview proxy failed."
                    },
                    origin,
                )
            }
        };
        let code = regex::Regex::new(r"^HTTP/1\.[01] ([1-5][0-9]{2})(?: [\x20-\x7e]*)?$")
            .unwrap()
            .captures(&head)
            .and_then(|c| c[1].parse::<u16>().ok());
        let Some(code) = code else {
            return fail(
                client.get_mut(),
                state,
                502,
                "Preview proxy failed.",
                origin,
            );
        };
        let mut safe: Vec<_> = response
            .iter()
            .filter(|(k, _)| {
                if upgrade {
                    !upgrade_strip(k)
                } else {
                    !response_strip(k)
                }
            })
            .cloned()
            .collect();
        target.get_mut().deadline = None;
        client.get_mut().deadline = None;
        if upgrade && code == 101 {
            write_head(client.get_mut(), &head, &safe)?;
            // Flush any bytes buffered after either handshake before switching direction.
            target.get_mut().write_all(client.buffer())?;
            client.consume(client.buffer().len());
            client.get_mut().write_all(target.buffer())?;
            target.consume(target.buffer().len());
            let mut toward = PollStream {
                socket: target.get_ref().socket.try_clone()?,
                state: state.clone(),
                deadline: None,
            };
            let mut from = PollStream {
                socket: client.get_ref().socket.try_clone()?,
                state: state.clone(),
                deadline: None,
            };
            thread::scope(|scope| {
                scope.spawn(|| {
                    let _ = io::copy(&mut from, &mut toward);
                    let _ = toward.socket.shutdown(Shutdown::Both);
                });
                let _ = io::copy(&mut target, client.get_mut());
                let _ = client.get_ref().socket.shutdown(Shutdown::Both);
            });
            return Ok(());
        }
        for (k, v) in &mut safe {
            if k == "location" {
                if let Ok(u) = url::Url::parse("http://127.0.0.1").unwrap().join(v) {
                    if !matches!(u.scheme(), "http" | "https")
                        || !matches!(
                            u.host_str(),
                            Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
                        )
                    {
                        v.clear()
                    } else if u.scheme() == "http"
                        && u.port_or_known_default() == Some(state.target.port())
                    {
                        *v = format!(
                            "{}{}{}",
                            if u.path().starts_with("//") {
                                format!("/.{}", u.path())
                            } else {
                                u.path().into()
                            },
                            u.query().map(|q| format!("?{q}")).unwrap_or_default(),
                            u.fragment().map(|q| format!("#{q}")).unwrap_or_default()
                        )
                    }
                } else {
                    v.clear()
                }
            }
        }
        safe.retain(|(k, v)| k != "location" || !v.is_empty());
        let html = method != "HEAD"
            && !matches!(code, 204 | 304)
            && header(&response, "content-type")
                .is_some_and(|v| v.to_ascii_lowercase().contains("text/html"));
        let encoding = header(&response, "content-encoding")
            .unwrap_or("identity")
            .to_ascii_lowercase();
        let inject = html && matches!(encoding.as_str(), "identity" | "gzip" | "br" | "deflate");
        if inject {
            safe.retain(|(k, _)| {
                !matches!(
                    k.as_str(),
                    "content-length" | "content-encoding" | "etag" | "content-md5" | "digest"
                )
            });
        }
        safe.extend(security_headers(&state.origins));
        safe.push(("connection".into(), "close".into()));
        if origin == Some("null") {
            safe.retain(|(k, _)| k != "access-control-allow-origin");
            safe.push(("access-control-allow-origin".into(), "null".into()));
            safe.push(("vary".into(), "Origin".into()))
        }
        write_head(client.get_mut(), &head, &safe)?;
        if method == "HEAD" || matches!(code, 204 | 304) {
            return Ok(());
        }
        let body = Body {
            reader: target,
            chunked: header(&response, "transfer-encoding")
                .is_some_and(|s| s.eq_ignore_ascii_case("chunked")),
            remaining: header(&response, "content-length").and_then(|s| s.parse().ok()),
            chunk_remaining: 0,
            done: false,
        };
        if inject {
            let mut decoded: Box<dyn Read> = match encoding.as_str() {
                "gzip" => Box::new(flate2::read::GzDecoder::new(body)),
                "deflate" => Box::new(flate2::read::ZlibDecoder::new(body)),
                "br" => Box::new(brotli::Decompressor::new(body, 8192)),
                _ => Box::new(body),
            };
            inject_html(&mut decoded, client.get_mut())?;
        } else {
            io::copy(&mut { body }, client.get_mut())?;
        }
        Ok(())
    })();
    state.sockets.lock().unwrap().remove(&id);
    result
}
struct Body<R> {
    reader: R,
    chunked: bool,
    remaining: Option<u64>,
    chunk_remaining: usize,
    done: bool,
}
impl<R: BufRead> Read for Body<R> {
    fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
        if self.done || self.remaining == Some(0) {
            return Ok(0);
        }
        if self.chunked {
            if self.chunk_remaining == 0 {
                let line = head_line(&mut self.reader, MAX_HEAD)?;
                let size = usize::from_str_radix(line.trim().split(';').next().unwrap_or(""), 16)
                    .map_err(|_| io::ErrorKind::InvalidData)?;
                if size == 0 {
                    self.done = true;
                    return Ok(0);
                }
                self.chunk_remaining = size;
            }
            let len = b.len().min(self.chunk_remaining);
            let n = self.reader.read(&mut b[..len])?;
            if n == 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            self.chunk_remaining -= n;
            if self.chunk_remaining == 0 {
                let mut tail = [0; 2];
                self.reader.read_exact(&mut tail)?;
                if tail != *b"\r\n" {
                    return Err(io::ErrorKind::InvalidData.into());
                }
            }
            Ok(n)
        } else {
            let len = self
                .remaining
                .map(|n| n.min(b.len() as u64) as usize)
                .unwrap_or(b.len());
            let n = self.reader.read(&mut b[..len])?;
            if let Some(r) = &mut self.remaining {
                *r -= n as u64
            }
            Ok(n)
        }
    }
}

// Cache only the static page script, never request or session data.
fn inspector_tag() -> io::Result<Vec<u8>> {
    static TAG: OnceLock<Result<Vec<u8>, io::ErrorKind>> = OnceLock::new();
    TAG.get_or_init(build_inspector_tag)
        .clone()
        .map_err(io::Error::from)
}

fn build_inspector_tag() -> Result<Vec<u8>, io::ErrorKind> {
    let mut tag = b"<script data-codevalanchev2-preview-inspector>".to_vec();
    const DIAGNOSTICS_RUNTIME: &str = include_str!("diagnostic_runtime.cjs");
    let diagnostics = DIAGNOSTICS_RUNTIME
        .trim_end()
        .strip_prefix("module.exports = String.raw`")
        .and_then(|source| source.strip_suffix("`;"))
        .ok_or(io::ErrorKind::InvalidData)?;
    let runtime = format!("const installConsoleDiagnostics = ({diagnostics})(post, sanitizeText);");
    let inspector = include_str!("inspector.js")
        .replacen(
            "/* @preview-capture */",
            include_str!("inspector_capture.js"),
            1,
        )
        .replacen(
            "/* @preview-details */",
            include_str!("inspector_details.js"),
            1,
        )
        .replacen("/* @preview-diagnostics-runtime */", &runtime, 1);
    tag.extend(inspector.replace("</script", "<\\/script").as_bytes());
    tag.extend_from_slice(b"</script>");
    Ok(tag)
}

/// The token stream emits the inspector at the first safe active boundary.
/// Long raw-text heads stream immediately; no document-sized prefix is held.
fn inject_html(input: &mut impl Read, output: &mut impl Write) -> io::Result<()> {
    let mut transform = crate::html::ClassicScripts::with_inspector(inspector_tag()?);
    let mut chunk = [0; 8192];
    loop {
        let n = input.read(&mut chunk)?;
        output.write_all(&transform.write(&chunk[..n], n == 0))?;
        if n == 0 {
            break;
        }
    }
    Ok(())
}
pub(crate) fn probe(port: u16, path: &str, content: Option<&str>, timeout: Duration) -> bool {
    probe_target(
        SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
        path,
        content,
        timeout,
    )
}
pub(crate) fn probe_target(
    target: SocketAddr,
    path: &str,
    content: Option<&str>,
    timeout: Duration,
) -> bool {
    let Ok(mut s) = TcpStream::connect_timeout(&target, timeout) else {
        return false;
    };
    let _ = s.set_read_timeout(Some(timeout));
    let _ = s.set_write_timeout(Some(timeout));
    if write!(
        s,
        "GET {path} HTTP/1.1\r\nHost: {target}\r\nConnection: close\r\n\r\n"
    )
    .is_err()
    {
        return false;
    }
    let mut reader = BufReader::new(s);
    let Ok((head, h)) = read_head(&mut reader) else {
        return false;
    };
    let code = head
        .split(' ')
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    if !(200..300).contains(&code) {
        return false;
    }
    if let Some(expected) = content {
        let mut body = Body {
            reader,
            chunked: header(&h, "transfer-encoding") == Some("chunked"),
            remaining: header(&h, "content-length").and_then(|s| s.parse().ok()),
            chunk_remaining: 0,
            done: false,
        };
        let mut bytes = Vec::new();
        body.by_ref().take(4096).read_to_end(&mut bytes).is_ok() && bytes == expected.as_bytes()
    } else {
        header(&h, "content-type").is_some_and(|s| s.contains("text/html"))
    }
}

#[test]
fn assembled_inspector_includes_capture_once() {
    for _ in 0..2 {
        let mut html = b"<html><head></head><body></body></html>".as_slice();
        let mut output = Vec::new();
        inject_html(&mut html, &mut output).unwrap();
        let script = String::from_utf8(output).unwrap();
        for marker in [
            "function capturePin(",
            "function openNoteCard(",
            "const installConsoleDiagnostics =",
            "wrapper.style.display = \"flow-root\"",
        ] {
            assert_eq!(script.matches(marker).count(), 1, "{marker}");
        }
        assert!(!script.contains("/* @preview-"));
    }
}

#[cfg(test)]
mod owned_port_tests {
    use super::*;

    #[test]
    fn unexpected_proxy_worker_exit_does_not_release_the_owned_port() {
        let mut proxy = PreviewProxy::start(1, Duration::from_millis(10), vec![]).unwrap();
        let port = proxy.port();
        proxy.state.stop.store(true, Ordering::Release);
        proxy.worker.take().unwrap().join().unwrap();
        assert!(!proxy.alive());
        assert!(
            TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_err(),
            "only the Preview owner may release its proxy reservation"
        );
        proxy.shutdown();
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_ok());
    }
}
