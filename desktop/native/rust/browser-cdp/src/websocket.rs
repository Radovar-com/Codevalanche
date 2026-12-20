//! Bounded RFC 6455 client for the browser's loopback CDP endpoint.
use crate::{Cancellation, Error, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use rand::RngCore;
use sha1::{Digest, Sha1};
use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    time::{Duration, Instant},
};

// Match the source WebSocket transport maxPayload; full-page captures may
// legitimately exceed the initial 64MiB prototype bound.
const MAX_MESSAGE: usize = 256 * 1024 * 1024;
pub(crate) struct WebSocket {
    stream: TcpStream,
    buffer: Vec<u8>,
    fragments: Vec<u8>,
}
impl WebSocket {
    pub fn connect_with_cancel(
        port: u16,
        path: &str,
        deadline: Instant,
        cancel: &Cancellation,
    ) -> Result<Self> {
        cancel.check()?;
        if !path.starts_with("/devtools/") || path.contains(['\r', '\n']) {
            return Err(Error::new("browser_endpoint_invalid"));
        }
        let mut stream = loop {
            cancel.check()?;
            if Instant::now() >= deadline {
                return Err(Error::new("browser_websocket_upgrade_failed"));
            }
            match TcpStream::connect_timeout(
                &SocketAddr::from(([127, 0, 0, 1], port)),
                Duration::from_millis(50),
            ) {
                Ok(stream) => break stream,
                Err(e) if retryable(&e) => {}
                Err(e) => return Err(e.into()),
            }
        };
        stream.set_read_timeout(Some(Duration::from_millis(50)))?;
        stream.set_write_timeout(Some(Duration::from_secs(2)))?;
        stream.set_nodelay(true)?;
        let mut nonce = [0; 16];
        rand::thread_rng().fill_bytes(&mut nonce);
        let key = STANDARD.encode(nonce);
        write!(stream,"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n")?;
        let mut buffer = Vec::new();
        let mut chunk = [0; 4096];
        let end = loop {
            cancel.check()?;
            if let Some(end) = buffer.windows(4).position(|p| p == b"\r\n\r\n") {
                break end + 4;
            }
            if buffer.len() > 16384 || Instant::now() >= deadline {
                return Err(Error::new("browser_websocket_upgrade_failed"));
            }
            match stream.read(&mut chunk) {
                Ok(0) => return Err(Error::new("browser_disconnected")),
                Ok(n) => buffer.extend_from_slice(&chunk[..n]),
                Err(e) if retryable(&e) => {}
                Err(e) => return Err(e.into()),
            }
        };
        let header = std::str::from_utf8(&buffer[..end])
            .map_err(|_| Error::new("browser_websocket_upgrade_failed"))?;
        let expected = STANDARD.encode(Sha1::digest(
            format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11").as_bytes(),
        ));
        if !header.starts_with("HTTP/1.1 101 ")
            || !header.lines().any(|line| {
                line.split_once(':').is_some_and(|(k, v)| {
                    k.eq_ignore_ascii_case("sec-websocket-accept") && v.trim() == expected
                })
            })
        {
            return Err(Error::new("browser_websocket_upgrade_failed"));
        }
        buffer.drain(..end);
        Ok(Self {
            stream,
            buffer,
            fragments: Vec::new(),
        })
    }
    pub fn send(&mut self, data: &[u8]) -> Result<()> {
        self.frame(1, data)
    }
    fn frame(&mut self, opcode: u8, data: &[u8]) -> Result<()> {
        if data.len() > MAX_MESSAGE {
            return Err(Error::new("browser_message_too_large"));
        }
        let mut frame = Vec::with_capacity(data.len() + 14);
        frame.push(0x80 | opcode);
        if data.len() < 126 {
            frame.push(0x80 | data.len() as u8);
        } else if data.len() <= 65535 {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(data.len() as u16).to_be_bytes());
        } else {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(data.len() as u64).to_be_bytes());
        }
        let mut mask = [0; 4];
        rand::thread_rng().fill_bytes(&mut mask);
        frame.extend_from_slice(&mask);
        frame.extend(data.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
        self.stream.write_all(&frame)?;
        Ok(())
    }
    pub fn read(&mut self, deadline: Instant, cancel: &Cancellation) -> Result<Vec<u8>> {
        loop {
            cancel.check()?;
            if Instant::now() >= deadline {
                return Err(Error::new("browser_timeout"));
            }
            if let Some((opcode, fin, payload, used)) = parse(&self.buffer)? {
                self.buffer.drain(..used);
                match opcode {
                    8 => return Err(Error::new("browser_disconnected")),
                    9 => {
                        self.frame(10, &payload)?;
                        continue;
                    }
                    10 => continue,
                    1 | 0 => {
                        if self.fragments.len() + payload.len() > MAX_MESSAGE {
                            return Err(Error::new("browser_message_too_large"));
                        }
                        self.fragments.extend(payload);
                        if fin {
                            return Ok(std::mem::take(&mut self.fragments));
                        }
                    }
                    _ => return Err(Error::new("browser_websocket_frame_invalid")),
                }
                continue;
            }
            let mut chunk = [0; 65536];
            match self.stream.read(&mut chunk) {
                Ok(0) => return Err(Error::new("browser_disconnected")),
                Ok(n) => self.buffer.extend_from_slice(&chunk[..n]),
                Err(e) if retryable(&e) => {}
                Err(e) => return Err(e.into()),
            }
        }
    }
}
fn retryable(e: &std::io::Error) -> bool {
    matches!(
        e.kind(),
        std::io::ErrorKind::WouldBlock
            | std::io::ErrorKind::TimedOut
            | std::io::ErrorKind::Interrupted
    )
}
type Frame = (u8, bool, Vec<u8>, usize);
fn parse(bytes: &[u8]) -> Result<Option<Frame>> {
    if bytes.len() < 2 {
        return Ok(None);
    }
    if bytes[0] & 0x70 != 0 || bytes[1] & 0x80 != 0 {
        return Err(Error::new("browser_websocket_frame_invalid"));
    }
    let mut offset = 2;
    let length = match bytes[1] & 127 {
        126 => {
            if bytes.len() < 4 {
                return Ok(None);
            }
            offset = 4;
            u16::from_be_bytes([bytes[2], bytes[3]]) as u64
        }
        127 => {
            if bytes.len() < 10 {
                return Ok(None);
            }
            offset = 10;
            u64::from_be_bytes(bytes[2..10].try_into().unwrap())
        }
        n => n as u64,
    };
    if length > MAX_MESSAGE as u64 {
        return Err(Error::new("browser_message_too_large"));
    }
    let end = offset + length as usize;
    if bytes.len() < end {
        return Ok(None);
    }
    Ok(Some((
        bytes[0] & 15,
        bytes[0] & 128 != 0,
        bytes[offset..end].to_vec(),
        end,
    )))
}
