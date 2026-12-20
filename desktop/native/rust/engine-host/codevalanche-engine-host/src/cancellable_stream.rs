//! HTTP/1.1 streaming to the owned loopback engine with an interruptible socket.
//! A cloned socket is shut down on cancel; no receive timeout is resumed.
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, Instant};
use std::sync::{Arc, atomic::{AtomicBool, Ordering}};

/// Wait for incoming bytes without delaying a ready socket by the whole poll
/// interval. Keep the existing bounded cancellation check on every platform.
fn wait_for_input(stream: &TcpStream) {
    #[cfg(windows)]
    {
        use std::os::windows::io::{AsRawSocket, RawSocket};
        #[repr(C)]
        struct PollFd { socket: RawSocket, events: i16, revents: i16 }
        #[link(name = "ws2_32")]
        extern "system" { fn WSAPoll(fds: *mut PollFd, count: u32, timeout: i32) -> i32; }
        // Winsock POLLRDNORM; error/closure events are returned automatically.
        let mut fd = PollFd { socket: stream.as_raw_socket(), events: 0x0100, revents: 0 };
        // SAFETY: repr(C) matches WSAPOLLFD; one live, borrowed socket and one
        // writable stack entry remain valid throughout this bounded call.
        if unsafe { WSAPoll(&mut fd, 1, 10) } >= 0 { return; }
    }
    // Preserve the existing fallback, including on a Winsock wait error.
    let _ = stream;
    std::thread::sleep(Duration::from_millis(10));
}

struct Socket {
    stream: TcpStream,
    cancelled: Arc<AtomicBool>,
}
impl Read for Socket {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        if output.is_empty() { return Ok(0); }
        loop {
            if self.cancelled.load(Ordering::Acquire) { return Err(io::ErrorKind::ConnectionAborted.into()); }
            match self.stream.read(output) {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => wait_for_input(&self.stream),
                result => return result,
            }
        }
    }
}
impl Write for Socket {
    fn write(&mut self, input: &[u8]) -> io::Result<usize> {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            if self.cancelled.load(Ordering::Acquire) { return Err(io::ErrorKind::ConnectionAborted.into()); }
            match self.stream.write(input) {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
                result => return result,
            }
        }
    }
    fn flush(&mut self) -> io::Result<()> { self.stream.flush() }
}
struct Body {
    reader: BufReader<Socket>,
    chunked: bool,
    remaining: Option<u64>,
    chunk_remaining: u64,
    chunk_end: bool,
    done: bool,
}
fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}
fn line(reader: &mut BufReader<Socket>) -> io::Result<String> {
    let mut bytes = Vec::new();
    reader.take(8193).read_until(b'\n', &mut bytes)?;
    if bytes.is_empty() || bytes.len() > 8192 || !bytes.ends_with(b"\r\n") {
        return Err(invalid("invalid upstream HTTP line"));
    }
    String::from_utf8(bytes).map_err(|_| invalid("invalid upstream HTTP header"))
}
impl Read for Body {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        if output.is_empty() || self.done { return Ok(0); }
        if self.chunked {
            if self.chunk_remaining == 0 {
                if self.chunk_end {
                    let mut end = [0; 2];
                    self.reader.read_exact(&mut end)?;
                    if end != *b"\r\n" { return Err(invalid("invalid upstream chunk terminator")); }
                }
                let header = line(&mut self.reader)?;
                self.chunk_remaining = u64::from_str_radix(header.trim().split(';').next().unwrap_or("").trim(), 16)
                    .map_err(|_| invalid("invalid upstream chunk size"))?;
                if self.chunk_remaining == 0 {
                    for _ in 0..128 {
                        if line(&mut self.reader)? == "\r\n" { self.done = true; return Ok(0); }
                    }
                    return Err(invalid("too many upstream trailers"));
                }
            }
            let count = self.chunk_remaining.min(output.len() as u64) as usize;
            let read = self.reader.read(&mut output[..count])?;
            if read == 0 { return Err(io::ErrorKind::UnexpectedEof.into()); }
            self.chunk_remaining -= read as u64;
            self.chunk_end = self.chunk_remaining == 0;
            return Ok(read);
        }
        let count = self.remaining.unwrap_or(u64::MAX).min(output.len() as u64) as usize;
        if count == 0 { self.done = true; return Ok(0); }
        let read = self.reader.read(&mut output[..count])?;
        if let Some(remaining) = &mut self.remaining {
            if read == 0 && *remaining != 0 { return Err(io::ErrorKind::UnexpectedEof.into()); }
            *remaining -= read as u64;
        }
        Ok(read)
    }
}

/// Only the owned loopback HTTP engine uses this transport; external proxy
/// URLs retain ureq's existing transport. The body decoder preserves bytes.
pub(super) fn post(
    url: &str, auth: Option<&str>, json: &serde_json::Value,
    cancelled: Arc<AtomicBool>, attach: impl FnOnce(TcpStream),
) -> Option<Result<Box<dyn Read + Send + Sync>, ureq::Error>> {
    let tail = url.strip_prefix("http://")?;
    let (authority, path) = tail.split_once('/')?;
    let address: SocketAddr = authority.parse().ok()?;
    if !address.ip().is_loopback() { return None; }
    Some((|| -> Result<Box<dyn Read + Send + Sync>, ureq::Error> {
        let stream = TcpStream::connect_timeout(&address, Duration::from_secs(10))?;
        stream.set_nonblocking(true)?;
        attach(stream.try_clone()?);
        let mut stream = Socket { stream, cancelled };
        let body = json.to_string();
        write!(stream, "POST /{path} HTTP/1.1\r\nHost: {authority}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n", body.len())?;
        if let Some(auth) = auth { write!(stream, "Authorization: {auth}\r\n")?; }
        stream.write_all(b"\r\n")?;
        stream.write_all(body.as_bytes())?;
        let mut reader = BufReader::new(stream);
        let (status, chunked, remaining) = loop {
        let status_line = line(&mut reader)?;
        let status = status_line.split_whitespace().nth(1).and_then(|s| s.parse::<u16>().ok())
            .filter(|code| (100..=599).contains(code)).ok_or_else(|| invalid("invalid upstream status"))?;
        let mut chunked = false;
        let mut remaining = None;
        let mut ended = false;
        for _ in 0..128 {
            let header = line(&mut reader)?;
            if header == "\r\n" { ended = true; break; }
            let (name, value) = header.split_once(':').ok_or_else(|| invalid("invalid upstream header"))?;
            if name.eq_ignore_ascii_case("transfer-encoding") {
                if !value.trim().eq_ignore_ascii_case("chunked") { return Err(invalid("unsupported upstream transfer encoding").into()); }
                chunked = true;
            }
            if name.eq_ignore_ascii_case("content-length") {
                let size = value.trim().parse::<u64>().map_err(|_| invalid("invalid upstream length"))?;
                if remaining.is_some_and(|previous| previous != size) { return Err(invalid("ambiguous upstream length").into()); }
                remaining = Some(size);
            }
        }
        if !ended { return Err(invalid("too many upstream headers").into()); }
        if (100..200).contains(&status) && status != 101 { continue; }
        break (status, chunked, remaining);
        };
        let mut body = Body { reader, chunked, remaining, chunk_remaining: 0, chunk_end: false, done: false };
        if status >= 400 {
            let mut detail = String::new();
            body.by_ref().take(16 * 1024 * 1024).read_to_string(&mut detail)?;
            return Err(ureq::Error::Status(status, ureq::Response::new(status, "Upstream error", &detail)?));
        }
        Ok(Box::new(body))
    })())
}
