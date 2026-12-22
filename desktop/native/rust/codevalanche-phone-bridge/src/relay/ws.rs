//! A small RFC 6455 WebSocket client over tokio-rustls (text frames, ping/pong,
//! close, fragmentation, client masking). The relay speaks only JSON text
//! frames and the literal `ping`/`pong` texts, so a full library is not needed
//! and no new crate enters the lock files. No `Origin` header is sent (the
//! relay admits native clients without one).
//!
//! The server side (`accept`) exists for local fakes in tests.

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use rand::RngCore;
use sha1::{Digest, Sha1};
use std::io::{Error, ErrorKind};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadHalf, WriteHalf};

const GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/// Largest reassembled message accepted (the relay caps opaque frames far lower).
pub const MAX_MESSAGE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsMessage {
    Text(String),
    Binary(Vec<u8>),
    Ping(Vec<u8>),
    Pong(Vec<u8>),
}

fn bad(message: &'static str) -> Error {
    Error::new(ErrorKind::InvalidData, message)
}

pub fn accept_key(key: &str) -> String {
    STANDARD.encode(Sha1::digest(format!("{key}{GUID}").as_bytes()))
}

async fn read_head<S: AsyncRead + Unpin>(stream: &mut S) -> std::io::Result<String> {
    let mut head = Vec::with_capacity(512);
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() > 16 * 1024 {
            return Err(bad("ws_head_too_large"));
        }
        if stream.read(&mut byte).await? == 0 {
            return Err(Error::new(ErrorKind::UnexpectedEof, "ws_head_eof"));
        }
        head.push(byte[0]);
    }
    String::from_utf8(head).map_err(|_| bad("ws_head_invalid"))
}

fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.split("\r\n").skip(1).find_map(|line| {
        let (k, v) = line.split_once(':')?;
        k.trim().eq_ignore_ascii_case(name).then_some(v.trim())
    })
}

pub struct WsReader<R> {
    inner: R,
    expect_masked: bool,
    close_code: Option<u16>,
}

pub struct WsWriter<W> {
    inner: W,
    mask: bool,
}

pub type WsPair<S> = (WsReader<ReadHalf<S>>, WsWriter<WriteHalf<S>>);

/// Client handshake on an already connected stream.
pub async fn client_handshake<S: AsyncRead + AsyncWrite + Unpin>(mut stream: S, host: &str, path: &str) -> std::io::Result<WsPair<S>> {
    let mut nonce = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut nonce);
    let key = STANDARD.encode(nonce);
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nUser-Agent: codevalanche-phone-bridge\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).await?;
    stream.flush().await?;
    let head = read_head(&mut stream).await?;
    let status = head.split("\r\n").next().unwrap_or("");
    if status.split(' ').nth(1) != Some("101") {
        let code = status.split(' ').nth(1).unwrap_or("").to_string();
        return Err(Error::new(ErrorKind::ConnectionRefused, format!("ws_upgrade_refused_{code}")));
    }
    if header(&head, "sec-websocket-accept") != Some(accept_key(&key).as_str())
        || !header(&head, "upgrade").is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
    {
        return Err(bad("ws_accept_invalid"));
    }
    let (r, w) = tokio::io::split(stream);
    Ok((WsReader { inner: r, expect_masked: false, close_code: None }, WsWriter { inner: w, mask: true }))
}

/// Server handshake (local fakes). Returns the request path too.
pub async fn accept<S: AsyncRead + AsyncWrite + Unpin>(mut stream: S) -> std::io::Result<(String, String, WsPair<S>)> {
    let head = read_head(&mut stream).await?;
    let path = head.split(' ').nth(1).unwrap_or("").to_string();
    let key = header(&head, "sec-websocket-key").ok_or_else(|| bad("ws_key_missing"))?.to_string();
    let response = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
        accept_key(&key)
    );
    stream.write_all(response.as_bytes()).await?;
    stream.flush().await?;
    let (r, w) = tokio::io::split(stream);
    Ok((path, head, (WsReader { inner: r, expect_masked: true, close_code: None }, WsWriter { inner: w, mask: false })))
}

impl<R> WsReader<R> {
    /// The status code of the close frame that ended the stream, if any.
    pub fn close_code(&self) -> Option<u16> {
        self.close_code
    }
}

impl<R: AsyncRead + Unpin> WsReader<R> {
    /// The next whole message; `Ok(None)` on a close frame or clean EOF.
    pub async fn next(&mut self) -> std::io::Result<Option<WsMessage>> {
        let mut assembled: Option<(u8, Vec<u8>)> = None;
        loop {
            let mut h = [0u8; 2];
            match self.inner.read_exact(&mut h).await {
                Ok(_) => {}
                Err(e) if e.kind() == ErrorKind::UnexpectedEof => return Ok(None),
                Err(e) => return Err(e),
            }
            let fin = h[0] & 0x80 != 0;
            if h[0] & 0x70 != 0 {
                return Err(bad("ws_reserved_bits"));
            }
            let opcode = h[0] & 0x0f;
            let masked = h[1] & 0x80 != 0;
            if masked != self.expect_masked {
                return Err(bad("ws_mask_invalid"));
            }
            let mut len = (h[1] & 0x7f) as u64;
            if len == 126 {
                let mut b = [0u8; 2];
                self.inner.read_exact(&mut b).await?;
                len = u16::from_be_bytes(b) as u64;
            } else if len == 127 {
                let mut b = [0u8; 8];
                self.inner.read_exact(&mut b).await?;
                len = u64::from_be_bytes(b);
            }
            if len > MAX_MESSAGE_BYTES as u64 {
                return Err(bad("ws_message_too_large"));
            }
            let mut key = [0u8; 4];
            if masked {
                self.inner.read_exact(&mut key).await?;
            }
            let mut payload = vec![0u8; len as usize];
            self.inner.read_exact(&mut payload).await?;
            if masked {
                for (i, b) in payload.iter_mut().enumerate() {
                    *b ^= key[i % 4];
                }
            }
            match opcode {
                0x8 => {
                    // The peer's status code, when it sent one (4001 = the relay
                    // replaced or revoked this device's socket).
                    self.close_code = (payload.len() >= 2).then(|| u16::from_be_bytes([payload[0], payload[1]]));
                    return Ok(None);
                }
                0x9 | 0xA => {
                    if !fin || payload.len() > 125 {
                        return Err(bad("ws_control_invalid"));
                    }
                    return Ok(Some(if opcode == 0x9 { WsMessage::Ping(payload) } else { WsMessage::Pong(payload) }));
                }
                0x0 => {
                    let Some((_, buffer)) = assembled.as_mut() else { return Err(bad("ws_continuation_unexpected")) };
                    buffer.extend_from_slice(&payload);
                    if buffer.len() > MAX_MESSAGE_BYTES {
                        return Err(bad("ws_message_too_large"));
                    }
                }
                0x1 | 0x2 => {
                    if assembled.is_some() {
                        return Err(bad("ws_fragment_interleaved"));
                    }
                    assembled = Some((opcode, payload));
                }
                _ => return Err(bad("ws_opcode_invalid")),
            }
            if fin {
                let (kind, data) = assembled.take().unwrap();
                return Ok(Some(if kind == 0x1 {
                    WsMessage::Text(String::from_utf8(data).map_err(|_| bad("ws_text_invalid"))?)
                } else {
                    WsMessage::Binary(data)
                }));
            }
        }
    }
}

impl<W: AsyncWrite + Unpin> WsWriter<W> {
    async fn frame(&mut self, opcode: u8, payload: &[u8]) -> std::io::Result<()> {
        let mut out = Vec::with_capacity(payload.len() + 14);
        out.push(0x80 | opcode);
        let mask_bit = if self.mask { 0x80 } else { 0 };
        match payload.len() {
            n if n < 126 => out.push(mask_bit | n as u8),
            n if n <= u16::MAX as usize => {
                out.push(mask_bit | 126);
                out.extend_from_slice(&(n as u16).to_be_bytes());
            }
            n => {
                out.push(mask_bit | 127);
                out.extend_from_slice(&(n as u64).to_be_bytes());
            }
        }
        if self.mask {
            let mut key = [0u8; 4];
            rand::rngs::OsRng.fill_bytes(&mut key);
            out.extend_from_slice(&key);
            out.extend(payload.iter().enumerate().map(|(i, b)| b ^ key[i % 4]));
        } else {
            out.extend_from_slice(payload);
        }
        self.inner.write_all(&out).await?;
        self.inner.flush().await
    }
    pub async fn send_text(&mut self, text: &str) -> std::io::Result<()> {
        self.frame(0x1, text.as_bytes()).await
    }
    pub async fn send_pong(&mut self, payload: &[u8]) -> std::io::Result<()> {
        self.frame(0xA, payload).await
    }
    pub async fn close(&mut self) -> std::io::Result<()> {
        self.close_with(1000, "").await
    }
    /// Close with a status code and a short reason (local fakes of the relay).
    pub async fn close_with(&mut self, code: u16, reason: &str) -> std::io::Result<()> {
        let mut payload = code.to_be_bytes().to_vec();
        payload.extend_from_slice(&reason.as_bytes()[..reason.len().min(123)]);
        let _ = self.frame(0x8, &payload).await;
        self.inner.shutdown().await
    }
}

/// Boxed duplex stream so plain TCP (local fakes) and TLS share one type.
pub trait Duplex: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Duplex for T {}
pub type BoxStream = Box<dyn Duplex>;

fn tls_config() -> Arc<rustls::ClientConfig> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let mut config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .expect("ring supports the default protocol versions")
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Arc::new(config)
}

/// Open `wss://` (public roots) or `ws://` to loopback only (local fakes).
pub async fn connect(url: &str, timeout: Duration) -> std::io::Result<WsPair<BoxStream>> {
    let parsed = url::Url::parse(url).map_err(|_| bad("ws_url_invalid"))?;
    let host = parsed.host_str().ok_or_else(|| bad("ws_url_invalid"))?.to_string();
    let port = parsed.port_or_known_default().ok_or_else(|| bad("ws_url_invalid"))?;
    let mut path = parsed.path().to_string();
    if let Some(q) = parsed.query() {
        path = format!("{path}?{q}");
    }
    let host_header = match parsed.port() {
        Some(p) => format!("{host}:{p}"),
        None => host.clone(),
    };
    let work = async {
        // `[::1]` is the URL's spelling; the socket wants the bare address.
        let dial_host = host.strip_prefix('[').and_then(|inner| inner.strip_suffix(']')).unwrap_or(&host).to_owned();
        let tcp = tokio::net::TcpStream::connect((dial_host.as_str(), port)).await?;
        tcp.set_nodelay(true)?;
        let stream: BoxStream = match parsed.scheme() {
            "wss" => {
                let name = rustls::pki_types::ServerName::try_from(dial_host.clone()).map_err(|_| bad("ws_host_invalid"))?;
                Box::new(tokio_rustls::TlsConnector::from(tls_config()).connect(name, tcp).await?)
            }
            "ws" if crate::listener::bind::is_loopback_host(&host) => Box::new(tcp),
            _ => return Err(bad("ws_scheme_refused")),
        };
        client_handshake(stream, &host_header, &path).await
    };
    tokio::time::timeout(timeout, work).await.map_err(|_| Error::new(ErrorKind::TimedOut, "ws_connect_timeout"))?
}

#[cfg(test)]
mod close_code_tests {
    use super::*;

    #[tokio::test]
    async fn a_reader_keeps_the_close_code_the_peer_sent() {
        let (client, server) = tokio::io::duplex(4096);
        let (_, mut server_writer) = tokio::io::split(server);
        let mut writer = WsWriter { inner: &mut server_writer, mask: false };
        writer.close_with(4001, "replaced_or_revoked").await.unwrap();
        let (client_read, _) = tokio::io::split(client);
        let mut reader = WsReader { inner: client_read, expect_masked: false, close_code: None };
        assert_eq!(reader.next().await.unwrap(), None);
        assert_eq!(reader.close_code(), Some(4001));
    }
}
