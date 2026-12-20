//! The sockets under [`super::client::Client`]: a minimal HTTP/1.1 client for the
//! one loopback address OpenCode printed. It dials nothing else (the client has
//! already refused any base URL that is not the IPv4 or IPv6 loopback), follows no
//! redirect, sends `Connection: close`, and reads a JSON answer whole (8 MiB at
//! most) or the event feed as it arrives. Each request runs on its own thread and
//! reports through one bounded channel, so the actor never blocks on a socket.
use super::client::{Body, Method, Reply, MAX_BODY};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpStream},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Condvar, Mutex,
    },
    time::{Duration, Instant},
};

/// What a socket thread reports.
#[derive(Debug)]
pub enum Msg {
    Reply(u64, Reply),
    Chunk(u64, Vec<u8>),
    End(u64),
    Error(u64),
}

pub(crate) const REPLY_CAPACITY: usize = 32;

#[derive(Default)]
struct ReplyFlow {
    state: Mutex<ReplyState>,
    room: Condvar,
}

#[derive(Default)]
struct ReplyState {
    #[cfg(test)]
    on_wait: Option<mpsc::Sender<()>>,
    closed: bool,
    bytes: usize,
}

impl Msg {
    fn payload_bytes(&self) -> usize {
        match self {
            Msg::Reply(_, Reply::Response { body: Body::Bytes(data), .. })
            | Msg::Chunk(_, data) => data.len(),
            _ => 0,
        }
    }
}

#[derive(Clone)]
pub struct ReplySender {
    inner: mpsc::SyncSender<Msg>,
    flow: Arc<ReplyFlow>,
}

pub(crate) struct ReplyReceiver {
    inner: mpsc::Receiver<Msg>,
    flow: Arc<ReplyFlow>,
}

pub(crate) fn reply_channel() -> (ReplySender, ReplyReceiver) {
    let (send, receive) = mpsc::sync_channel(REPLY_CAPACITY);
    let flow = Arc::new(ReplyFlow::default());
    (
        ReplySender { inner: send, flow: flow.clone() },
        ReplyReceiver { inner: receive, flow },
    )
}

impl ReplyReceiver {
    fn release_room(&self, msg: &Msg) {
        let mut state = self.flow.state.lock().unwrap_or_else(|e| e.into_inner());
        state.bytes -= msg.payload_bytes();
        self.flow.room.notify_all();
    }

    pub(crate) fn try_recv(&self) -> Result<Msg, mpsc::TryRecvError> {
        let msg = self.inner.try_recv()?;
        self.release_room(&msg);
        Ok(msg)
    }

    pub(crate) fn recv_timeout(&self, timeout: Duration) -> Result<Msg, mpsc::RecvTimeoutError> {
        let msg = self.inner.recv_timeout(timeout)?;
        self.release_room(&msg);
        Ok(msg)
    }
}

impl Drop for ReplyReceiver {
    fn drop(&mut self) {
        let mut state = self.flow.state.lock().unwrap_or_else(|e| e.into_inner());
        state.closed = true;
        self.flow.room.notify_all();
    }
}

struct Request {
    sender: ReplySender,
    cancelled: AtomicBool,
    socket: Mutex<Option<TcpStream>>,
}

impl Request {
    fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    fn send(&self, mut msg: Msg) -> Result<(), ()> {
        // The socket reader owns at most one waiting frame. Stop can wake it
        // even while the actor retains the inbox for a later conversation turn.
        let bytes = msg.payload_bytes();
        if bytes > MAX_BODY {
            return Err(());
        }
        let mut state = self.sender.flow.state.lock().unwrap_or_else(|e| e.into_inner());
        while !state.closed && !self.cancelled() {
            if state.bytes <= MAX_BODY - bytes {
                match self.sender.inner.try_send(msg) {
                    Ok(()) => {
                        state.bytes += bytes;
                        return Ok(());
                    }
                    Err(mpsc::TrySendError::Disconnected(_)) => return Err(()),
                    Err(mpsc::TrySendError::Full(pending)) => msg = pending,
                }
            }
            #[cfg(test)]
            if let Some(waiting) = state.on_wait.take() {
                let _ = waiting.send(());
            }
            state = self.sender.flow.room.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        Err(())
    }

    fn attach_socket(&self, stream: &TcpStream) -> Result<(), ()> {
        let mut socket = self.socket.lock().unwrap_or_else(|e| e.into_inner());
        if self.cancelled() {
            return Err(());
        }
        *socket = Some(stream.try_clone().map_err(|_| ())?);
        Ok(())
    }

    fn take_socket(&self) -> Option<TcpStream> {
        self.socket.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    fn abort(&self) {
        {
            let _closed = self.sender.flow.state.lock().unwrap_or_else(|e| e.into_inner());
            self.cancelled.store(true, Ordering::Release);
            self.sender.flow.room.notify_all();
        }
        if let Some(stream) = self.take_socket() {
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
    }
}

#[derive(Clone, Default)]
pub struct Sockets {
    open: Arc<Mutex<HashMap<u64, Arc<Request>>>>,
}
impl Sockets {
    fn begin(&self, req: u64, sender: ReplySender) -> Arc<Request> {
        let request = Arc::new(Request {
            sender,
            cancelled: AtomicBool::new(false),
            socket: Mutex::new(None),
        });
        let previous = self.open.lock().unwrap_or_else(|e| e.into_inner()).insert(req, request.clone());
        if let Some(previous) = previous {
            previous.abort();
        }
        request
    }

    fn finish(&self, req: u64, request: &Arc<Request>) {
        let mut open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        if open.get(&req).is_some_and(|active| Arc::ptr_eq(active, request)) {
            open.remove(&req);
        }
    }

    /// Cancel either the blocked socket read or the blocked delivery of a reply.
    pub fn abort(&self, req: u64) {
        let request = self.open.lock().unwrap_or_else(|e| e.into_inner()).remove(&req);
        if let Some(request) = request {
            request.abort();
        }
    }
    pub fn abort_all(&self) {
        let requests = std::mem::take(&mut *self.open.lock().unwrap_or_else(|e| e.into_inner()));
        for request in requests.into_values() {
            request.abort();
        }
    }
}

pub struct Call {
    pub req: u64,
    pub method: Method,
    pub path: String,
    pub body: Option<Vec<u8>>,
    pub stream: bool,
    pub timeout: Duration,
    pub headers: Vec<(String, String)>,
}

/// The address a base URL names, if it is a loopback `http://host:port`.
pub fn address(base: &str) -> Option<SocketAddr> {
    let url = url::Url::parse(base).ok()?;
    let ip: std::net::IpAddr = match url.host()? {
        url::Host::Ipv4(ip) => ip.into(),
        url::Host::Ipv6(ip) => ip.into(),
        url::Host::Domain(_) => return None,
    };
    let port = url.port_or_known_default()?;
    ip.is_loopback().then(|| SocketAddr::new(ip, port))
}

pub fn spawn(addr: SocketAddr, call: Call, sockets: &Sockets, tx: ReplySender) {
    spawn_traced(addr, call, sockets, tx, None);
}

pub(crate) fn spawn_traced(addr: SocketAddr, call: Call, sockets: &Sockets, tx: ReplySender, mut stop: Option<crate::actors::stop_id::Trace>) {
    let req = call.req;
    let request = sockets.begin(req, tx);
    let sockets = sockets.clone();
    std::thread::spawn(move || {
        let outcome = run(addr, call, &request, &mut stop);
        if let Some(trace) = stop {
            trace.written("opencode", "POST /session/{id}/abort", false);
        }
        drop(request.take_socket());
        if let Err(()) = outcome {
            let _ = request.send(Msg::Reply(req, Reply::Failed));
        }
        sockets.finish(req, &request);
    });
}

fn run(addr: SocketAddr, call: Call, request: &Request, stop: &mut Option<crate::actors::stop_id::Trace>) -> Result<(), ()> {
    if request.cancelled() {
        return Err(());
    }
    let deadline = Instant::now() + call.timeout;
    let left = |deadline: Instant| deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
    let mut socket = TcpStream::connect_timeout(&addr, left(deadline)).map_err(|_| ())?;
    let _ = socket.set_nodelay(true);
    request.attach_socket(&socket)?;
    let mut head = format!("{} {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n", call.method.as_str(), call.path, addr);
    for (name, value) in &call.headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    if call.body.is_some() {
        head.push_str("content-type: application/json\r\n");
    }
    if call.stream {
        head.push_str("accept: text/event-stream\r\n");
    }
    if let Some(body) = &call.body {
        head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    } else if call.method != Method::Get {
        head.push_str("Content-Length: 0\r\n");
    }
    head.push_str("\r\n");
    socket.set_write_timeout(Some(left(deadline))).map_err(|_| ())?;
    socket.write_all(head.as_bytes()).map_err(|_| ())?;
    if let Some(body) = &call.body {
        socket.write_all(body).map_err(|_| ())?;
    }
    let sent = stop.take();
    if let Some(trace) = &sent {
        trace.written("opencode", "POST /session/{id}/abort", true);
    }
    let mut reader = BufReader::new(socket);
    reader.get_ref().set_read_timeout(Some(left(deadline))).map_err(|_| ())?;
    let (status, headers) = read_head(&mut reader)?;
    let nobody = matches!(status, 204 | 205 | 304);
    let chunked = headers.get("transfer-encoding").is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));
    let length = headers.get("content-length").and_then(|v| v.trim().parse::<usize>().ok());
    if call.stream {
        let event_stream = headers.get("content-type").is_some_and(|v| v.starts_with("text/event-stream"));
        request.send(Msg::Reply(call.req, Reply::Stream { status, has_body: !nobody, event_stream }))?;
        if nobody || !(200..300).contains(&status) || !event_stream {
            return Ok(());
        }
        // The feed has no deadline: it lives as long as the turn.
        let _ = reader.get_ref().set_read_timeout(None);
        let mut body = BodyReader::new(reader, chunked, length);
        let mut buffer = [0u8; 8192];
        loop {
            match body.read(&mut buffer) {
                Ok(0) => {
                    let _ = request.send(Msg::End(call.req));
                    return Ok(());
                }
                Ok(n) => {
                    if request.send(Msg::Chunk(call.req, buffer[..n].to_vec())).is_err() {
                        return Ok(());
                    }
                }
                Err(_) => {
                    let _ = request.send(Msg::Error(call.req));
                    return Ok(());
                }
            }
        }
    }
    let body = if nobody {
        Body::None
    } else {
        let mut body = BodyReader::new(reader, chunked, length);
        let mut bytes = Vec::new();
        let mut buffer = [0u8; 16 * 1024];
        loop {
            let _ = body.inner_socket().set_read_timeout(Some(left(deadline)));
            match body.read(&mut buffer) {
                Ok(0) => break Body::Bytes(bytes.into_boxed_slice().into_vec()),
                Ok(n) => {
                    if bytes.len() > MAX_BODY - n {
                        break Body::TooLarge;
                    }
                    bytes.extend_from_slice(&buffer[..n]);
                }
                Err(_) => break Body::ReadFailed,
            }
        }
    };
    // OpenCode only confirms an abort with a successful HTTP response
    // containing JSON true. Never copy the response, URL or headers to the log.
    let outcome = sent.as_ref().and_then(|_| match &body {
        // Explicit access refusal takes precedence over any response body.
        // A timeout or server error still leaves the effect unknown.
        _ if matches!(status, 401 | 403) => Some("refused"),
        Body::Bytes(bytes) if (200..300).contains(&status) => match bytes.trim_ascii() {
            b"true" | b"false" if Instant::now() >= deadline => Some("late"),
            b"true" => Some("accepted"),
            b"false" => Some("refused"),
            _ => None,
        },
        _ => None,
    });
    let delivered = request.send(Msg::Reply(call.req, Reply::Response { status, body }));
    if let (Some(trace), Some(outcome)) = (sent, outcome) {
        trace.reply("opencode", "POST /session/{id}/abort", outcome);
    }
    delivered
}

const HTTP_METADATA_BYTES: usize = 64 * 1024;

// Limit before allocating, even when the peer never sends a newline.
fn metadata_line(reader: &mut BufReader<TcpStream>, remaining: &mut usize) -> std::io::Result<String> {
    let mut line = String::new();
    let n = reader.take(*remaining as u64).read_line(&mut line)?;
    if !line.ends_with('\n') {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    *remaining -= n;
    Ok(line)
}

fn read_head(reader: &mut BufReader<TcpStream>) -> Result<(u16, HashMap<String, String>), ()> {
    let mut remaining = HTTP_METADATA_BYTES;
    // Interim responses share the budget and never recurse.
    for _ in 0..16 {
        let line = metadata_line(reader, &mut remaining).map_err(|_| ())?;
        let status = line.split_whitespace().nth(1).and_then(|s| s.parse::<u16>().ok()).ok_or(())?;
        let mut headers = HashMap::new();
        loop {
            let header = metadata_line(reader, &mut remaining).map_err(|_| ())?;
            let header = header.trim_end_matches(['\r', '\n']);
            if header.is_empty() {
                break;
            }
            if let Some((name, value)) = header.split_once(':') {
                headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_owned());
            }
        }
        if !(100..200).contains(&status) || status == 101 {
            return Ok((status, headers));
        }
    }
    Err(())
}

/// The body under `Content-Length`, `chunked`, or until the server closes.
struct BodyReader {
    inner: BufReader<TcpStream>,
    mode: Mode,
}
enum Mode {
    Length(usize),
    Chunked { left: usize, done: bool },
    Close,
}
impl BodyReader {
    fn new(inner: BufReader<TcpStream>, chunked: bool, length: Option<usize>) -> Self {
        let mode = if chunked {
            Mode::Chunked { left: 0, done: false }
        } else if let Some(length) = length {
            Mode::Length(length)
        } else {
            Mode::Close
        };
        Self { inner, mode }
    }
    fn inner_socket(&self) -> &TcpStream {
        self.inner.get_ref()
    }
}
impl Read for BodyReader {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        match &mut self.mode {
            Mode::Close => self.inner.read(out),
            Mode::Length(left) => {
                if *left == 0 {
                    return Ok(0);
                }
                let take = out.len().min(*left);
                let n = self.inner.read(&mut out[..take])?;
                if n == 0 {
                    return Err(std::io::ErrorKind::UnexpectedEof.into());
                }
                *left -= n;
                Ok(n)
            }
            Mode::Chunked { left, done } => {
                if *done {
                    return Ok(0);
                }
                if *left == 0 {
                    let mut remaining = HTTP_METADATA_BYTES;
                    let size = metadata_line(&mut self.inner, &mut remaining)?;
                    let size = size.trim().split(';').next().unwrap_or("");
                    let n = usize::from_str_radix(size, 16).map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidData))?;
                    if n == 0 {
                        // Trailers, then the blank line.
                        loop {
                            if metadata_line(&mut self.inner, &mut remaining)?.trim().is_empty() {
                                break;
                            }
                        }
                        *done = true;
                        return Ok(0);
                    }
                    *left = n;
                }
                let take = out.len().min(*left);
                let n = self.inner.read(&mut out[..take])?;
                if n == 0 {
                    return Err(std::io::ErrorKind::UnexpectedEof.into());
                }
                *left -= n;
                if *left == 0 {
                    let mut crlf = [0u8; 2];
                    self.inner.read_exact(&mut crlf)?;
                }
                Ok(n)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::Write, net::TcpListener, sync::mpsc};

    fn serve(response: &'static [u8]) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut buffer = [0u8; 4096];
            let _ = socket.read(&mut buffer);
            let _ = socket.write_all(response);
        });
        addr
    }
    fn ask(addr: SocketAddr, stream: bool) -> Vec<Msg> {
        let (tx, rx) = reply_channel();
        spawn(addr, Call { req: 1, method: Method::Get, path: "/x".into(), body: None, stream, timeout: Duration::from_secs(5), headers: vec![] }, &Sockets::default(), tx);
        let mut seen = vec![];
        while let Ok(msg) = rx.recv_timeout(Duration::from_secs(5)) {
            let last = matches!(msg, Msg::End(_) | Msg::Error(_)) || matches!(msg, Msg::Reply(_, Reply::Response { .. } | Reply::Failed));
            seen.push(msg);
            if last {
                break;
            }
        }
        seen
    }

    fn fill_replies(request: &Request) {
        for index in 0..REPLY_CAPACITY {
            request.send(Msg::Chunk(1, vec![index as u8])).unwrap();
        }
    }

    #[test]
    fn bounded_replies_hold_fifo_and_deliver_the_terminal_after_saturation() {
        let (tx, rx) = reply_channel();
        let sockets = Sockets::default();
        let request = sockets.begin(1, tx.clone());
        fill_replies(&request);
        assert!(matches!(
            tx.inner.try_send(Msg::End(1)),
            Err(mpsc::TrySendError::Full(_))
        ));

        let (sent, delivered) = mpsc::sync_channel(1);
        let worker = std::thread::spawn(move || sent.send(request.send(Msg::Error(1))).unwrap());
        for index in 0..REPLY_CAPACITY {
            assert!(matches!(
                rx.recv_timeout(Duration::from_secs(2)),
                Ok(Msg::Chunk(1, bytes)) if bytes.as_slice() == [index as u8]
            ));
        }
        assert!(matches!(rx.recv_timeout(Duration::from_secs(2)), Ok(Msg::Error(1))));
        assert_eq!(delivered.recv_timeout(Duration::from_secs(2)).unwrap(), Ok(()));
        worker.join().unwrap();
    }

    #[test]
    fn bounded_replies_stop_unblocks_a_full_sender_without_draining_the_inbox() {
        let (tx, rx) = reply_channel();
        let sockets = Sockets::default();
        let request = sockets.begin(1, tx);
        fill_replies(&request);
        let (started, waiting) = mpsc::sync_channel(1);
        let (sent, delivered) = mpsc::sync_channel(1);
        let worker = std::thread::spawn(move || {
            started.send(()).unwrap();
            sent.send(request.send(Msg::End(1))).unwrap();
        });
        waiting.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(matches!(
            delivered.recv_timeout(Duration::from_millis(50)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ));
        sockets.abort(1);
        assert_eq!(delivered.recv_timeout(Duration::from_secs(2)).unwrap(), Err(()));
        assert!(matches!(rx.try_recv(), Ok(Msg::Chunk(1, bytes)) if bytes.as_slice() == [0]));
        worker.join().unwrap();
    }

    #[test]
    fn bounded_replies_receiver_drop_releases_a_sender_and_stop_covers_pre_reply() {
        let (tx, rx) = reply_channel();
        let sockets = Sockets::default();
        let pending = sockets.begin(2, tx.clone());
        sockets.abort(2);
        assert_eq!(pending.send(Msg::Reply(2, Reply::Failed)), Err(()));
        assert!(matches!(rx.try_recv(), Err(mpsc::TryRecvError::Empty)));

        let request = sockets.begin(1, tx);
        fill_replies(&request);
        let (sent, delivered) = mpsc::sync_channel(1);
        let worker = std::thread::spawn(move || sent.send(request.send(Msg::End(1))).unwrap());
        drop(rx);
        assert_eq!(delivered.recv_timeout(Duration::from_secs(2)).unwrap(), Err(()));
        worker.join().unwrap();
    }

    #[test]
    fn a_json_answer_with_a_length_or_chunks() {
        let a = ask(serve(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}"), false);
        assert!(matches!(&a[0], Msg::Reply(1, Reply::Response { status: 200, body: Body::Bytes(b) }) if b == b"{}"));
        let b = ask(serve(b"HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n1\r\n{\r\n1\r\n}\r\n0\r\n\r\n"), false);
        assert!(matches!(&b[0], Msg::Reply(1, Reply::Response { status: 200, body: Body::Bytes(b) }) if b == b"{}"));
        let c = ask(serve(b"HTTP/1.1 204 No Content\r\n\r\n"), false);
        assert!(matches!(&c[0], Msg::Reply(1, Reply::Response { status: 204, body: Body::None })));
    }
    #[test]
    fn the_feed_arrives_in_pieces() {
        let seen = ask(serve(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\ndata: a\n\ndata: b\n\n"), true);
        assert!(matches!(&seen[0], Msg::Reply(1, Reply::Stream { status: 200, has_body: true, event_stream: true })));
        let bytes: Vec<u8> = seen.iter().filter_map(|m| if let Msg::Chunk(_, b) = m { Some(b.clone()) } else { None }).flatten().collect();
        assert_eq!(bytes, b"data: a\n\ndata: b\n\n");
        assert!(matches!(seen.last(), Some(Msg::End(1))));
    }
    #[test]
    fn a_short_body_and_a_dead_port_fail() {
        let short = ask(serve(b"HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\n{}"), false);
        assert!(matches!(&short[0], Msg::Reply(1, Reply::Response { body: Body::ReadFailed, .. })));
        let dead = {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap()
        };
        assert!(matches!(&ask(dead, false)[0], Msg::Reply(1, Reply::Failed)));
    }
    #[test]
    fn only_loopback_is_dialled() {
        assert!(address("http://127.0.0.1:4096").is_some());
        assert!(address("http://[::1]:4096").is_some());
        assert!(address("http://10.0.0.5:4096").is_none());
        assert!(address("http://localhost:4096").is_none());
    }
}

#[cfg(test)]
#[path = "http_pressure_tests.rs"]
mod http_pressure_tests;
