//! A local HTTP origin the tests fully control, including how it MISBEHAVES.
//!
//! Every negative case in this lane is served from here. Nothing in this suite
//! touches the network, and no multi-gigabyte artifact is downloaded to prove a
//! hash check: the properties under test are about bytes and offsets, and they
//! are identical at 300 KiB and at 30 GiB.
//!
//! Binds 127.0.0.1:0 and reports the assigned port, so tests never collide on a
//! fixed port and never depend on one being free.

#![allow(dead_code)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

/// How the origin should misbehave, if at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    /// Serve the artifact honestly, honouring Range.
    None,
    /// Declare the full length, then send `sent` bytes of body and hang up
    /// GRACEFULLY (FIN). This is a dropped connection, not a short file:
    /// exactly the shape that must be a typed refusal AND must stay resumable.
    TruncateAfter { sent: usize },
    /// Serve every byte, with `index` flipped. Length and Content-Range are
    /// impeccable — only the CONTENT is wrong, so nothing but the digest can
    /// catch it.
    CorruptByteAt { index: usize },
    /// Ignore Range entirely and always answer 200 with the whole artifact.
    IgnoreRange,
    /// Answer 206 with a Content-Range that lies about where the body starts.
    LyingContentRange,
    /// Declare the true length but send `extra` bytes more than that.
    OversizeBy { extra: usize },
    /// Answer with a chunked body, which this downloader must refuse.
    Chunked,
    /// Answer 500.
    ServerError,
}

pub struct Origin {
    pub port: u16,
    /// Number of requests the origin has accepted. Lets a test prove a resume
    /// really was a second request and not a silent restart.
    requests: Arc<AtomicUsize>,
    shutdown: Arc<AtomicUsize>,
    handle: Option<JoinHandle<()>>,
}

impl Origin {
    /// Serve `body` at any path, with `fault` applied.
    pub fn start(body: Vec<u8>, fault: Fault) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind 127.0.0.1:0");
        let port = listener.local_addr().expect("local_addr").port();
        listener.set_nonblocking(false).expect("blocking listener");

        let requests = Arc::new(AtomicUsize::new(0));
        let shutdown = Arc::new(AtomicUsize::new(0));
        let thread_requests = Arc::clone(&requests);
        let thread_shutdown = Arc::clone(&shutdown);

        let handle = thread::spawn(move || {
            for stream in listener.incoming() {
                if thread_shutdown.load(Ordering::SeqCst) != 0 {
                    return;
                }
                let Ok(stream) = stream else { return };
                thread_requests.fetch_add(1, Ordering::SeqCst);
                let body = body.clone();
                // Serve inline: these tests issue one request at a time, and a
                // serial origin makes request counting unambiguous.
                serve(stream, &body, fault);
            }
        });

        Self {
            port,
            requests,
            shutdown,
            handle: Some(handle),
        }
    }

    pub fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{path}", self.port)
    }

    pub fn request_count(&self) -> usize {
        self.requests.load(Ordering::SeqCst)
    }
}

impl Drop for Origin {
    fn drop(&mut self) {
        self.shutdown.store(1, Ordering::SeqCst);
        // Unblock `incoming()` with one throwaway connection, then join with a
        // bounded wait. A test origin that can hang the runner is worse than a
        // leaked thread — so if the join is not immediate we detach.
        let _ = TcpStream::connect(("127.0.0.1", self.port));
        if let Some(handle) = self.handle.take() {
            let done = Arc::new(AtomicUsize::new(0));
            let flag = Arc::clone(&done);
            let joiner = thread::spawn(move || {
                let _ = handle.join();
                flag.store(1, Ordering::SeqCst);
            });
            for _ in 0..100 {
                if done.load(Ordering::SeqCst) == 1 {
                    break;
                }
                thread::sleep(Duration::from_millis(10));
            }
            drop(joiner);
        }
    }
}

fn serve(mut stream: TcpStream, body: &[u8], fault: Fault) {
    stream.set_read_timeout(Some(Duration::from_secs(5))).ok();
    let mut reader = BufReader::new(stream.try_clone().expect("clone stream"));

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() || request_line.is_empty() {
        return;
    }

    let mut range_start: Option<u64> = None;
    loop {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => return,
            Ok(_) => {}
            Err(_) => return,
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some(value) = trimmed.strip_prefix("Range:") {
            if let Some(spec) = value.trim().strip_prefix("bytes=") {
                if let Some((start, _)) = spec.split_once('-') {
                    range_start = start.trim().parse::<u64>().ok();
                }
            }
        }
    }

    let total = body.len() as u64;

    if fault == Fault::ServerError {
        let _ = stream.write_all(
            b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        return;
    }

    if fault == Fault::Chunked {
        let _ = stream.write_all(
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        return;
    }

    let honour_range = fault != Fault::IgnoreRange;
    let start = if honour_range {
        range_start.unwrap_or(0)
    } else {
        0
    };

    let mut payload = body[start.min(total) as usize..].to_vec();
    if let Fault::CorruptByteAt { index } = fault {
        // The corruption is applied to the ARTIFACT, so it is present whether
        // this request is the first one or a resumed tail covering that index.
        if index >= start as usize && index < body.len() {
            payload[index - start as usize] ^= 0xff;
        }
    }
    if let Fault::OversizeBy { extra } = fault {
        // Declared length stays honest; the body is longer than declared.
        let declared = payload.len();
        payload.extend(std::iter::repeat_n(0x5au8, extra));
        write_head(
            &mut stream,
            start,
            total,
            declared as u64,
            range_start.is_some() && honour_range,
        );
        let _ = stream.write_all(&payload);
        let _ = stream.flush();
        return;
    }

    if fault == Fault::LyingContentRange && range_start.is_some() {
        let head = format!(
            "HTTP/1.1 206 Partial Content\r\n\
             Content-Length: {len}\r\n\
             Content-Range: bytes {lie}-{end}/{total}\r\n\
             Connection: close\r\n\r\n",
            len = payload.len(),
            lie = start.saturating_sub(1),
            end = total.saturating_sub(1),
            total = total,
        );
        let _ = stream.write_all(head.as_bytes());
        let _ = stream.write_all(&payload);
        let _ = stream.flush();
        return;
    }

    let partial = range_start.is_some() && honour_range;
    write_head(&mut stream, start, total, payload.len() as u64, partial);

    match fault {
        Fault::TruncateAfter { sent } => {
            let cut = sent.min(payload.len());
            let _ = stream.write_all(&payload[..cut]);
            let _ = stream.flush();
            // Hang up mid-body. The declared Content-Length is never satisfied.
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
        _ => {
            let _ = stream.write_all(&payload);
            let _ = stream.flush();
            // Everything is sent, not yet received: a socket closed now can take the rest with
            // it on a slow machine. The end is said, then the reader hangs up when it has it all.
            let _ = stream.shutdown(std::net::Shutdown::Write);
            stream.set_read_timeout(Some(Duration::from_secs(60))).ok();
            let _ = std::io::copy(&mut reader, &mut std::io::sink());
        }
    }
}

fn write_head(stream: &mut TcpStream, start: u64, total: u64, length: u64, partial: bool) {
    let head = if partial {
        format!(
            "HTTP/1.1 206 Partial Content\r\n\
             Content-Length: {length}\r\n\
             Content-Range: bytes {start}-{end}/{total}\r\n\
             Connection: close\r\n\r\n",
            end = total.saturating_sub(1),
        )
    } else {
        format!(
            "HTTP/1.1 200 OK\r\n\
             Content-Length: {length}\r\n\
             Accept-Ranges: bytes\r\n\
             Connection: close\r\n\r\n"
        )
    };
    let _ = stream.write_all(head.as_bytes());
}

/// Deterministic pseudo-random artifact bytes. Deterministic so a failure is
/// reproducible; non-uniform so a copy/offset bug cannot accidentally pass.
pub fn artifact_bytes(len: usize) -> Vec<u8> {
    let mut state: u64 = 0x2545_F491_4F6C_DD1D;
    let mut out = Vec::with_capacity(len);
    for _ in 0..len {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        out.push((state & 0xff) as u8);
    }
    out
}

/// Read a whole file, or panic with the path — tests should fail loudly.
pub fn read_file(path: &std::path::Path) -> Vec<u8> {
    let mut file = std::fs::File::open(path)
        .unwrap_or_else(|error| panic!("open {}: {error}", path.display()));
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
    bytes
}
