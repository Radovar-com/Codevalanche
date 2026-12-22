//! In-process, loopback-only static workspace preview.
//!
//! Application semantics mirror `workspaceStaticPreviewServerSource.ts`. HTTP
//! transport framing differs: each response closes its connection. No child
//! runtime, environment mutation, profile access, or outbound network is used.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddrV4, TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use url::Url;

const TEXT: &str = "text/plain; charset=utf-8";
const MAX_HEADERS: usize = 16 * 1024;
const MAX_CLIENTS: usize = 64;

struct Shared {
    stopping: AtomicBool,
    sockets: Mutex<HashMap<u64, TcpStream>>,
    next_client: AtomicU64,
    root: PathBuf,
    real_root: PathBuf,
    port: u16,
    readiness_path: String,
    readiness_content: String,
}

/// Owns its listener and client threads. Dropping or explicitly shutting down
/// closes active sockets, wakes incomplete requests, and joins every thread.
pub struct StaticPreviewServer {
    shared: Arc<Shared>,
    listener_thread: Option<JoinHandle<io::Result<()>>>,
    reservation: Option<Arc<TcpListener>>,
}

impl StaticPreviewServer {
    /// Bind an explicit port, or zero for an OS-assigned port, on 127.0.0.1 only.
    /// The root must already exist; it is never created or modified.
    pub fn start(
        root: impl AsRef<Path>,
        port: u16,
        launch_id: impl Into<String>,
    ) -> io::Result<Self> {
        Self::from_listener(root, TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port))?, launch_id)
    }

    /// Serve on a loopback port the caller already holds, so no other process
    /// can take it, or still hold a copy of it, between a release and a bind.
    pub fn from_listener(
        root: impl AsRef<Path>,
        listener: TcpListener,
        launch_id: impl Into<String>,
    ) -> io::Result<Self> {
        if !listener.local_addr()?.ip().is_loopback() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "preview listener must be on loopback"));
        }
        // Resolve the original input physically before any lexical cleanup:
        // `alias/..` follows the symlink target's parent on POSIX. Candidate
        // resolution and realpath checks must then share this same boundary.
        let real_root = fs::canonicalize(root)?;
        let root = real_root.clone();
        if !real_root.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::NotADirectory,
                "preview root is not a directory",
            ));
        }
        let launch_id = launch_id.into();
        let port = listener.local_addr()?.port();
        listener.set_nonblocking(true)?;
        // A duplicated listener can leak into an unrelated child on Windows.
        // Keep the original socket reserved even if the worker exits first.
        let listener = Arc::new(listener);
        let reservation = Arc::clone(&listener);
        let shared = Arc::new(Shared {
            stopping: AtomicBool::new(false),
            sockets: Mutex::new(HashMap::new()),
            next_client: AtomicU64::new(0),
            root,
            real_root,
            port,
            readiness_path: format!(
                "/__codevalanche-static-preview-readiness/{}.txt",
                encode_component(&launch_id)
            ),
            readiness_content: format!("creator-preview:{launch_id}"),
        });
        let state = Arc::clone(&shared);
        let listener_thread = thread::Builder::new()
            .name("static-preview".into())
            .spawn(move || serve(listener, state))?;
        Ok(Self {
            shared,
            listener_thread: Some(listener_thread),
            reservation: Some(reservation),
        })
    }

    pub fn port(&self) -> u16 {
        self.shared.port
    }
    pub fn alive(&self) -> bool {
        self.listener_thread.as_ref().is_some_and(|worker| !worker.is_finished())
            && !self.shared.stopping.load(Ordering::Acquire)
    }

    pub fn readiness_path(&self) -> &str {
        &self.shared.readiness_path
    }

    /// Idempotent. When this returns, the listener and all owned clients are gone.
    pub fn shutdown(&mut self) -> io::Result<()> {
        self.shared.stopping.store(true, Ordering::Release);
        for socket in self
            .shared
            .sockets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
        {
            let _ = socket.shutdown(Shutdown::Both);
        }
        let result = match self.listener_thread.take() {
            Some(thread) => thread.join().unwrap_or_else(|_| Err(io::Error::other("static preview thread panicked"))),
            None => Ok(()),
        };
        self.reservation.take();
        result
    }
}

impl Drop for StaticPreviewServer {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}

fn serve(listener: Arc<TcpListener>, state: Arc<Shared>) -> io::Result<()> {
    let mut clients: Vec<JoinHandle<()>> = Vec::new();
    let result = loop {
        if state.stopping.load(Ordering::Acquire) {
            break Ok(());
        }
        let mut index = 0;
        while index < clients.len() {
            if clients[index].is_finished() {
                let _ = clients.swap_remove(index).join();
            } else {
                index += 1;
            }
        }
        // Leave excess connections in the listener backlog until a worker is
        // available. Accepting and resetting them would change an otherwise
        // valid preview response into a transport failure under brief load.
        if state
            .sockets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
            >= MAX_CLIENTS
        {
            thread::sleep(Duration::from_millis(5));
            continue;
        }
        match listener.accept() {
            Ok((mut stream, _)) => {
                let mut sockets = state.sockets.lock().unwrap_or_else(|e| e.into_inner());
                if state.stopping.load(Ordering::Acquire) {
                    let _ = stream.shutdown(Shutdown::Both);
                    continue;
                }
                // Accepted sockets inherit nonblocking mode on Windows. A
                // worker must wait for headers rather than treating a client
                // that has only just connected as a failed request.
                let duplicate = match (|| {
                    stream.set_nonblocking(false)?;
                    stream.set_read_timeout(Some(Duration::from_millis(100)))?;
                    stream.set_write_timeout(Some(Duration::from_millis(100)))?;
                    stream.try_clone()
                })() {
                    Ok(duplicate) => duplicate,
                    Err(error) => break Err(error),
                };
                let id = state.next_client.fetch_add(1, Ordering::Relaxed);
                sockets.insert(id, duplicate);
                drop(sockets);
                let client_state = Arc::clone(&state);
                match thread::Builder::new()
                    .name("static-preview-client".into())
                    .spawn(move || {
                        let mut connection = Connection {
                            stream: &mut stream,
                            stopping: &client_state.stopping,
                        };
                        let completed = handle_client(&mut connection, &client_state).is_ok();
                        if completed && !client_state.stopping.load(Ordering::Acquire) {
                            // Deliver the response's FIN before draining a
                            // refused request body. Closing with unread inbound
                            // bytes resets TCP and can discard the 405 response.
                            let _ = connection.stream.shutdown(Shutdown::Write);
                            let _ = io::copy(&mut connection, &mut io::sink());
                        }
                        let _ = stream.shutdown(Shutdown::Both);
                        client_state
                            .sockets
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&id);
                    }) {
                    Ok(client) => clients.push(client),
                    Err(error) => {
                        state
                            .sockets
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&id);
                        break Err(error);
                    }
                }
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(5))
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => break Err(error),
        }
    };
    drop(listener);
    for stream in state
        .sockets
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
    {
        let _ = stream.shutdown(Shutdown::Both);
    }
    for client in clients {
        let _ = client.join();
    }
    result
}

struct Request {
    method: String,
    target: String,
    host: String,
}

// Windows shutdown on a duplicated socket does not reliably wake a worker's
// blocking recv. Poll with a short OS timeout and retain the five-second total
// I/O timeout, checking cancellation before retrying either reads or writes.
struct Connection<'a> {
    stream: &'a mut TcpStream,
    stopping: &'a AtomicBool,
}

impl Connection<'_> {
    fn io<T>(
        &mut self,
        mut operation: impl FnMut(&mut TcpStream) -> io::Result<T>,
    ) -> io::Result<T> {
        let began = Instant::now();
        loop {
            if self.stopping.load(Ordering::Acquire) {
                return Err(io::Error::new(
                    io::ErrorKind::ConnectionAborted,
                    "preview shutting down",
                ));
            }
            match operation(self.stream) {
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
                    ) && began.elapsed() < Duration::from_secs(5) => {}
                result => return result,
            }
        }
    }
}

impl Read for Connection<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.io(|stream| stream.read(buffer))
    }
}

impl Write for Connection<'_> {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.io(|stream| stream.write(buffer))
    }

    fn flush(&mut self) -> io::Result<()> {
        self.stream.flush()
    }
}

fn read_request(stream: &mut Connection<'_>) -> io::Result<Option<Request>> {
    let mut bytes = Vec::with_capacity(1024);
    let mut chunk = [0u8; 2048];
    let header_end = loop {
        let count = stream.read(&mut chunk)?;
        if count == 0 {
            return Ok(None);
        }
        bytes.extend_from_slice(&chunk[..count]);
        if let Some(end) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
            break end;
        }
        if bytes.len() > MAX_HEADERS {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "request headers too large",
            ));
        }
    };
    if header_end > MAX_HEADERS {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "request headers too large",
        ));
    }
    // Node's IncomingMessage exposes the HTTP bytes as Latin-1, including raw
    // non-ASCII URL bytes; URL parsing subsequently performs UTF-8 encoding.
    let header: String = bytes[..header_end]
        .iter()
        .map(|byte| char::from(*byte))
        .collect();
    let mut lines = header.split("\r\n");
    let mut first = lines.next().unwrap_or("").split(' ');
    let method = first.next().unwrap_or("");
    let target = first.next().unwrap_or("");
    let version = first.next().unwrap_or("");
    if !known_method(method)
        || target.is_empty()
        || target.bytes().any(|byte| byte <= b' ' || byte == 127)
        || !matches!(version, "HTTP/1.0" | "HTTP/1.1")
        || first.next().is_some()
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid request",
        ));
    }
    let mut host = None;
    let mut content_length = None;
    let mut transfer_encoding: Option<String> = None;
    for line in lines {
        let (name, value) = line
            .split_once(':')
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid header"))?;
        if name.is_empty()
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte))
            || value
                .bytes()
                .any(|byte| (byte < 32 && byte != b'\t') || byte == 127)
        {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid header"));
        }
        let value = value.trim_matches([' ', '\t']);
        if name.eq_ignore_ascii_case("host") && host.is_none() {
            host = Some(value.to_ascii_lowercase());
        }
        if name.eq_ignore_ascii_case("content-length") {
            if content_length.is_some()
                || value.is_empty()
                || !value.bytes().all(|byte| byte.is_ascii_digit())
                || value.parse::<u64>().is_err()
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid content length",
                ));
            }
            content_length = Some(value);
        }
        if name.eq_ignore_ascii_case("transfer-encoding") {
            let all = transfer_encoding.get_or_insert_with(String::new);
            if !all.is_empty() {
                all.push(',');
            }
            all.push_str(&value.to_ascii_lowercase());
        }
    }
    if (version == "HTTP/1.1" && host.is_none())
        || (transfer_encoding.is_some() && content_length.is_some())
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid request framing",
        ));
    }
    if let Some(encoding) = transfer_encoding {
        let encodings = encoding.split(',').map(str::trim).collect::<Vec<_>>();
        if encodings.last() != Some(&"chunked")
            || encodings
                .iter()
                .filter(|encoding| **encoding == "chunked")
                .count()
                != 1
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid transfer encoding",
            ));
        }
    }
    Ok(Some(Request {
        method: method.into(),
        target: target.into(),
        host: host.unwrap_or_default(),
    }))
}

// The Node 24 HTTP parser rejects unknown methods before invoking the handler.
fn known_method(method: &str) -> bool {
    matches!(
        method,
        "ACL"
            | "BIND"
            | "CHECKOUT"
            | "CONNECT"
            | "COPY"
            | "DELETE"
            | "GET"
            | "HEAD"
            | "LINK"
            | "LOCK"
            | "M-SEARCH"
            | "MERGE"
            | "MKACTIVITY"
            | "MKCALENDAR"
            | "MKCOL"
            | "MOVE"
            | "NOTIFY"
            | "OPTIONS"
            | "PATCH"
            | "POST"
            | "PROPFIND"
            | "PROPPATCH"
            | "PURGE"
            | "PUT"
            | "QUERY"
            | "REBIND"
            | "REPORT"
            | "SEARCH"
            | "SOURCE"
            | "SUBSCRIBE"
            | "TRACE"
            | "UNBIND"
            | "UNLINK"
            | "UNLOCK"
            | "UNSUBSCRIBE"
    )
}

fn handle_client(stream: &mut Connection<'_>, state: &Shared) -> io::Result<()> {
    let request = match read_request(stream) {
        Ok(Some(request)) => request,
        Ok(None) => return Ok(()),
        Err(error) if error.kind() == io::ErrorKind::InvalidData => {
            let status = if error.to_string() == "request headers too large" {
                431
            } else {
                400
            };
            return response(stream, status, None, None, false, &[]);
        }
        Err(error) => return Err(error),
    };
    // With no 'connect' listener, Node's HTTP server closes CONNECT before
    // invoking its application request callback, including the Host gate.
    if request.method == "CONNECT" {
        return Ok(());
    }
    let head = request.method == "HEAD";
    let port = state.port;
    if ![
        "127.0.0.1".into(),
        "localhost".into(),
        "[::1]".into(),
        format!("127.0.0.1:{port}"),
        format!("localhost:{port}"),
        format!("[::1]:{port}"),
    ]
    .contains(&request.host)
    {
        return text(stream, 421, "Misdirected Request", head);
    }
    if request.method != "GET" && !head {
        return response(stream, 405, None, Some("GET, HEAD"), false, &[]);
    }
    let base = Url::parse("http://127.0.0.1").expect("constant URL");
    let parsed = match base.join(&request.target) {
        Ok(url) => url,
        Err(_) => return text(stream, 500, "Invalid URL", head),
    };
    let pathname = parsed.path();
    if pathname == state.readiness_path {
        return text(stream, 200, &state.readiness_content, head);
    }
    let decoded = match decode_component(pathname) {
        Some(value) if !value.contains('\0') => value,
        _ => return text(stream, 400, "Bad request", head),
    };
    let decoded = if decoded.is_empty() || decoded == "/" {
        "/index.html"
    } else {
        &decoded
    };
    // Windows joins `\` as a separator too: a decoded `%5c` must not hide a
    // dot-segment or a blocked manifest from the checks below.
    let segments: Vec<_> = decoded
        .split(['/', '\\'])
        .filter(|segment| !segment.is_empty())
        .collect();
    if segments
        .iter()
        .any(|segment| segment.starts_with('.') || blocked(segment))
    {
        return text(stream, 403, "Forbidden", head);
    }
    let candidate = normalize(&state.root.join(format!(".{decoded}")));
    if !inside(&candidate, &state.root) {
        return text(stream, 403, "Forbidden", head);
    }
    let mut candidate = match canonical(&candidate, stream, head)? {
        Some(path) => path,
        None => return Ok(()),
    };
    if !inside(&candidate, &state.real_root) {
        return text(stream, 403, "Forbidden", head);
    }
    let mut metadata = match fs::metadata(&candidate) {
        Ok(value) => value,
        Err(error) => return filesystem_error(stream, &error, "stat", &candidate, head),
    };
    if metadata.is_dir() {
        candidate.push("index.html");
        if !inside(&candidate, &state.real_root) {
            return text(stream, 403, "Forbidden", head);
        }
        candidate = match canonical(&candidate, stream, head)? {
            Some(path) => path,
            None => return Ok(()),
        };
        if !inside(&candidate, &state.real_root) {
            return text(stream, 403, "Forbidden", head);
        }
        metadata = match fs::metadata(&candidate) {
            Ok(value) => value,
            Err(error) => return filesystem_error(stream, &error, "stat", &candidate, head),
        };
    }
    if !metadata.is_file() {
        return text(stream, 404, "Not found", head);
    }
    let content_type = mime(&candidate);
    if head {
        return response(stream, 200, Some(content_type), None, true, &[]);
    }
    let mut file = match File::open(&candidate) {
        Ok(file) => file,
        Err(error) => return filesystem_error(stream, &error, "open", &candidate, false),
    };
    write_headers(stream, 200, Some(content_type), None)?;
    copy_asset(&mut file, stream, metadata.len())?;
    Ok(())
}

fn copy_asset(input: &mut impl Read, output: &mut impl Write, size: u64) -> io::Result<u64> {
    // Keep serving large assets as a stream, but don't tail a growing file.
    io::copy(&mut input.take(size), output)
}

#[test]
fn preview_budget_does_not_follow_a_growing_asset() {
    let mut body = Vec::new();
    let mut growing = &b"initialappended"[..];
    let sent = copy_asset(&mut growing, &mut body, 7).unwrap();
    assert_eq!(sent, 7);
    assert_eq!(body, b"initial");
    assert_eq!(growing, b"appended");
}

fn canonical(path: &Path, stream: &mut Connection<'_>, head: bool) -> io::Result<Option<PathBuf>> {
    match fs::canonicalize(strict_fs_path(path)) {
        Ok(path) => Ok(Some(path)),
        Err(error) => {
            filesystem_error(stream, &error, "realpath", path, head)?;
            Ok(None)
        }
    }
}

#[cfg(windows)]
fn strict_fs_path(path: &Path) -> PathBuf {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    let raw: Vec<u16> = path.as_os_str().encode_wide().collect();
    let verbatim: Vec<u16> = r"\\?\".encode_utf16().collect();
    if raw.starts_with(&verbatim) {
        return path.to_path_buf();
    }
    // libuv's realpath uses extended-length Windows paths. Preserve trailing
    // dots/spaces instead of silently opening a differently named file.
    let unc: Vec<u16> = r"\\".encode_utf16().collect();
    let wide = if raw.starts_with(&unc) {
        r"\\?\UNC\"
            .encode_utf16()
            .chain(raw[2..].iter().copied())
            .collect::<Vec<_>>()
    } else {
        verbatim.into_iter().chain(raw).collect()
    };
    PathBuf::from(OsString::from_wide(&wide))
}

#[cfg(not(windows))]
fn strict_fs_path(path: &Path) -> &Path {
    path
}

fn filesystem_error(
    stream: &mut Connection<'_>,
    error: &io::Error,
    operation: &str,
    path: &Path,
    head: bool,
) -> io::Result<()> {
    if filesystem_missing(error) {
        return text(stream, 404, "Not found", head);
    }
    let (code, description) = match error.kind() {
        _ if symlink_loop(error) => ("ELOOP", "too many symbolic links encountered"),
        _ if name_too_long(error) => ("ENAMETOOLONG", "name too long"),
        io::ErrorKind::PermissionDenied => ("EACCES", "permission denied"),
        io::ErrorKind::NotADirectory => ("ENOTDIR", "not a directory"),
        _ => ("UNKNOWN", "unknown error"),
    };
    text(
        stream,
        500,
        &format!(
            "{code}: {description}, {operation} '{}'",
            display_path(path)
        ),
        head,
    )
}

fn filesystem_missing(error: &io::Error) -> bool {
    #[cfg(windows)]
    // Match libuv's Windows path refusal vocabulary, including invalid and
    // oversized names, which do not map to Rust's NotFound category.
    if matches!(error.raw_os_error(), Some(2 | 3 | 15 | 123 | 161 | 206)) {
        return true;
    }
    error.kind() == io::ErrorKind::NotFound
}

fn name_too_long(error: &io::Error) -> bool {
    #[cfg(target_os = "macos")]
    {
        error.raw_os_error() == Some(63)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        error.raw_os_error() == Some(36)
    }
    #[cfg(not(unix))]
    {
        let _ = error;
        false
    }
}

fn symlink_loop(error: &io::Error) -> bool {
    #[cfg(windows)]
    {
        error.raw_os_error() == Some(1921)
    }
    #[cfg(target_os = "macos")]
    {
        error.raw_os_error() == Some(62)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        error.raw_os_error() == Some(40)
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = error;
        false
    }
}

fn display_path(path: &Path) -> String {
    let value = path.to_string_lossy();
    #[cfg(windows)]
    {
        value.strip_prefix(r"\\?\").unwrap_or(&value).to_owned()
    }
    #[cfg(not(windows))]
    {
        value.into_owned()
    }
}

fn normalize(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            other => result.push(other.as_os_str()),
        }
    }
    result
}

fn inside(path: &Path, root: &Path) -> bool {
    #[cfg(windows)]
    {
        let path = path
            .components()
            .map(|part| part.as_os_str().to_string_lossy().to_lowercase())
            .collect::<Vec<_>>();
        let root = root
            .components()
            .map(|part| part.as_os_str().to_string_lossy().to_lowercase())
            .collect::<Vec<_>>();
        path.starts_with(&root)
            && path
                .get(root.len())
                .is_none_or(|part| !part.starts_with(".."))
    }
    #[cfg(not(windows))]
    {
        path.strip_prefix(root).is_ok_and(|relative| {
            relative
                .components()
                .next()
                .is_none_or(|part| !part.as_os_str().to_string_lossy().starts_with(".."))
        })
    }
}

fn blocked(segment: &str) -> bool {
    matches!(
        segment.to_ascii_lowercase().as_str(),
        "package.json"
            | "package-lock.json"
            | "pnpm-lock.yaml"
            | "yarn.lock"
            | "bun.lock"
            | "bun.lockb"
            | "tsconfig.json"
            | "jsconfig.json"
    )
}

fn encode_component(value: &str) -> String {
    let mut result = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            result.push(char::from(byte));
        } else {
            use std::fmt::Write;
            let _ = write!(result, "%{byte:02X}");
        }
    }
    result
}

fn decode_component(value: &str) -> Option<String> {
    let mut result = Vec::with_capacity(value.len());
    let bytes = value.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let high = char::from(*bytes.get(index + 1)?).to_digit(16)?;
            let low = char::from(*bytes.get(index + 2)?).to_digit(16)?;
            result.push((high * 16 + low) as u8);
            index += 3;
        } else {
            result.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(result).ok()
}

fn mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "map" | "json" => "application/json; charset=utf-8",
        "wasm" => "application/wasm",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "avif" => "image/avif",
        "webmanifest" => "application/manifest+json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "txt" => TEXT,
        _ => "application/octet-stream",
    }
}

fn text(stream: &mut Connection<'_>, status: u16, body: &str, head: bool) -> io::Result<()> {
    response(stream, status, Some(TEXT), None, head, body.as_bytes())
}

fn response(
    stream: &mut Connection<'_>,
    status: u16,
    content_type: Option<&str>,
    allow: Option<&str>,
    head: bool,
    body: &[u8],
) -> io::Result<()> {
    write_headers(stream, status, content_type, allow)?;
    if !head {
        stream.write_all(body)?;
    }
    Ok(())
}

fn write_headers(
    stream: &mut Connection<'_>,
    status: u16,
    content_type: Option<&str>,
    allow: Option<&str>,
) -> io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        421 => "Misdirected Request",
        431 => "Request Header Fields Too Large",
        _ => "Internal Server Error",
    };
    write!(
        stream,
        "HTTP/1.1 {status} {reason}\r\nConnection: close\r\n"
    )?;
    if let Some(content_type) = content_type {
        write!(
            stream,
            "Content-Type: {content_type}\r\nCache-Control: no-store\r\n"
        )?;
    }
    if let Some(allow) = allow {
        write!(stream, "Allow: {allow}\r\n")?;
    }
    stream.write_all(b"\r\n")
}

#[cfg(test)]
mod root_tests {
    use super::StaticPreviewServer;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn both_boundaries_are_the_canonical_physical_root() {
        let root = std::env::temp_dir().join(format!(
            "fn6a-static-preview-root-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let physical_root = fs::canonicalize(&root).unwrap();
        let server = StaticPreviewServer::start(&root, 0, "synthetic-boundary").unwrap();
        // On Windows canonicalization adds its verbatim prefix. This guards
        // consistent boundaries without adding a production inspection API.
        assert_eq!(server.shared.root, physical_root);
        assert_eq!(server.shared.real_root, physical_root);
    }
}

#[cfg(test)]
mod hidden_file_tests {
    use super::StaticPreviewServer;
    use std::io::{Read, Write};

    fn get(port: u16, target: &str) -> String {
        let mut socket = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        write!(socket, "GET {target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").unwrap();
        let mut response = String::new();
        let _ = socket.read_to_string(&mut response);
        response
    }

    /// Security audit 7 Nov 2026: the dotfile and manifest refusals split the
    /// decoded path on `/` only, while Windows joins it with `\` as a separator
    /// too, so `/%5c.env` served `<root>\.env`. Every spelling stays refused.
    #[test]
    fn an_encoded_backslash_never_reaches_a_hidden_or_blocked_file() {
        let root = tempfile_root();
        std::fs::write(root.join(".env"), "SECRET_ENV").unwrap();
        std::fs::create_dir_all(root.join("x").join(".git")).unwrap();
        std::fs::write(root.join("x").join(".git").join("config"), "SECRET_GIT").unwrap();
        std::fs::write(root.join("package.json"), "SECRET_PKG").unwrap();
        std::fs::write(root.join("index.html"), "PUBLIC_PAGE").unwrap();
        let server = StaticPreviewServer::start(&root, 0, "hidden-files").unwrap();
        let port = server.port();
        assert!(get(port, "/").contains("PUBLIC_PAGE"));
        for target in ["/.env", "/%5c.env", "/%5C.env", "/x%5c.git%5cconfig", "/x/%5c.git/config", "/%5cpackage.json", "/x%5c..%5cpackage.json"] {
            let response = get(port, target);
            assert!(!response.contains("SECRET_"), "{target} leaked: {response}");
            assert!(response.starts_with("HTTP/1.1 403") || response.starts_with("HTTP/1.1 400") || response.starts_with("HTTP/1.1 404"), "{target}: {response}");
        }
    }

    fn tempfile_root() -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!(
            "static-preview-hidden-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir(&root).unwrap();
        root
    }
}
