//! Minimal HTTP/1.1 GET client, std-only, built for byte-exact accounting.
//!
//! Deliberately narrow. Every convenience a general HTTP client offers is a
//! place where "how many bytes are really in this artifact" becomes ambiguous,
//! and ambiguity is what a resumable integrity-checked downloader cannot have.
//! So:
//!
//! - `Accept-Encoding: identity` is sent and any non-identity `Content-Encoding`
//!   in the response is REFUSED — a compressed body makes Content-Length and
//!   Range byte offsets refer to different things than the artifact's bytes.
//! - `Transfer-Encoding: chunked` is REFUSED for the same reason: a resume
//!   offset into a chunked stream is meaningless.
//! - `Content-Length` is REQUIRED. Without it "the transfer ended" and "the
//!   transfer was cut" are indistinguishable, which is precisely the truncation
//!   case this lane must detect.
//! - Redirects are NOT followed. A redirect is a change of origin; the caller
//!   decides whether the new origin is acceptable, this client does not decide
//!   for it. (The digest still protects the bytes either way — but a silent
//!   origin change is a policy decision, not a transport detail.)
//!
//! Scheme policy: `http://` only. This build ships no TLS, and it does not
//! pretend to: an `https://` URL is a typed FATAL (`SchemeUnsupported`) before
//! any socket is opened, never a silent downgrade to cleartext. See the module
//! note in `lib.rs` for why the integrity guarantee is independent of transport
//! confidentiality, and why that is still not a substitute for TLS.

use std::io::{BufReader, Read, Write};
use std::net::TcpStream;
use std::time::Duration;

/// Upper bound on the response head (status line + headers). A server that
/// sends more is refused rather than allowed to grow our memory.
const MAX_HEAD_BYTES: usize = 64 * 1024;

/// Upper bound on a single header line.
const MAX_HEADER_LINE_BYTES: usize = 8 * 1024;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const READ_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, PartialEq, Eq)]
pub enum HttpError {
    /// URL could not be parsed into scheme/host/port/path.
    MalformedUrl(&'static str),
    /// Scheme this build will not fetch (typed fatal upstream).
    UnsupportedScheme(String),
    /// Connect / read / write failure.
    Transport(String),
    /// Response head was malformed or oversized.
    MalformedResponse(&'static str),
    /// Body encoding this client refuses to account for byte-exactly.
    UnsupportedEncoding(String),
    /// Content-Length absent or unparseable.
    MissingContentLength,
}

pub struct HttpResponse {
    pub status: u16,
    pub content_length: u64,
    pub content_range: Option<String>,
    /// Body reader, positioned at the first body byte.
    pub body: BufReader<TcpStream>,
}

#[derive(Debug)]
struct ParsedUrl {
    host: String,
    authority: String,
    port: u16,
    path_and_query: String,
}

fn parse_url(url: &str) -> Result<ParsedUrl, HttpError> {
    if url.bytes().any(|byte| byte <= b' ' || byte == 0x7f) {
        return Err(HttpError::MalformedUrl(
            "download url contains whitespace or control bytes",
        ));
    }
    let rest = match url.split_once("://") {
        Some(("http", rest)) => rest,
        Some((scheme, _)) => return Err(HttpError::UnsupportedScheme(scheme.to_string())),
        None => return Err(HttpError::MalformedUrl("missing scheme")),
    };
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    if authority.contains('@') {
        // Credentials in a URL are a secret-handling hazard and this lane needs
        // none. Refused rather than parsed, so none can ever be logged.
        return Err(HttpError::MalformedUrl(
            "userinfo is not accepted in a download url",
        ));
    }
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) => (
            host,
            port.parse::<u16>()
                .map_err(|_| HttpError::MalformedUrl("port is not a u16"))?,
        ),
        None => (authority, 80u16),
    };
    if host.is_empty() {
        return Err(HttpError::MalformedUrl("empty host"));
    }
    Ok(ParsedUrl {
        host: host.to_string(),
        authority: authority.to_string(),
        port,
        path_and_query: path.to_string(),
    })
}

/// Returns the scheme of `url` without connecting, so a caller can refuse an
/// unsupported scheme before any side effect.
pub fn url_scheme(url: &str) -> Option<&str> {
    url.split_once("://").map(|(scheme, _)| scheme)
}

/// Issue `GET url`, optionally resuming from `range_start`.
pub fn get(
    url: &str,
    range_start: Option<u64>,
    if_range: Option<&str>,
) -> Result<HttpResponse, HttpError> {
    let parsed = parse_url(url)?;

    let addresses = format!("{}:{}", parsed.host, parsed.port);
    let mut last_error = HttpError::Transport("no address resolved".to_string());
    let mut stream: Option<TcpStream> = None;
    let resolved = std::net::ToSocketAddrs::to_socket_addrs(&addresses)
        .map_err(|error| HttpError::Transport(format!("resolve failed: {error}")))?;
    for address in resolved {
        match TcpStream::connect_timeout(&address, CONNECT_TIMEOUT) {
            Ok(connected) => {
                stream = Some(connected);
                break;
            }
            Err(error) => last_error = HttpError::Transport(format!("connect failed: {error}")),
        }
    }
    let mut stream = stream.ok_or(last_error)?;
    stream
        .set_read_timeout(Some(READ_TIMEOUT))
        .map_err(|error| HttpError::Transport(format!("set_read_timeout failed: {error}")))?;

    let range_header = match range_start {
        Some(start) => format!("Range: bytes={start}-\r\n"),
        None => String::new(),
    };
    let if_range_header = match (range_start, if_range) {
        (Some(_), Some(value)) => format!("If-Range: {value}\r\n"),
        _ => String::new(),
    };
    let request = format!(
        "GET {path} HTTP/1.1\r\n\
         Host: {host}\r\n\
         User-Agent: codevalanche-downloader/1\r\n\
         Accept: */*\r\n\
         Accept-Encoding: identity\r\n\
         {range}\
         {if_range}\
         Connection: close\r\n\
         \r\n",
        path = parsed.path_and_query,
        host = parsed.authority,
        range = range_header,
        if_range = if_range_header,
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|error| HttpError::Transport(format!("write failed: {error}")))?;
    stream
        .flush()
        .map_err(|error| HttpError::Transport(format!("flush failed: {error}")))?;

    let mut reader = BufReader::new(stream);
    let mut head_bytes = 0usize;

    let status_line = read_line(&mut reader, &mut head_bytes)?;
    let status = parse_status(&status_line)?;

    let mut content_length: Option<u64> = None;
    let mut content_range: Option<String> = None;
    loop {
        let line = read_line(&mut reader, &mut head_bytes)?;
        if line.is_empty() {
            break;
        }
        let (name, value) = line
            .split_once(':')
            .ok_or(HttpError::MalformedResponse("header without a colon"))?;
        let name = name.trim().to_ascii_lowercase();
        let value = value.trim().to_string();
        match name.as_str() {
            "content-length" => {
                let parsed = value
                    .parse::<u64>()
                    .map_err(|_| HttpError::MissingContentLength)?;
                if content_length.is_some_and(|existing| existing != parsed) {
                    return Err(HttpError::MalformedResponse("conflicting Content-Length"));
                }
                content_length = Some(parsed);
            }
            "content-range" => content_range = Some(value),
            // Any encoding other than identity makes byte offsets refer to
            // something that is not the artifact. Refused, never decoded.
            "transfer-encoding" | "content-encoding" if !value.eq_ignore_ascii_case("identity") => {
                return Err(HttpError::UnsupportedEncoding(format!("{name}: {value}")))
            }
            _ => {}
        }
    }

    let content_length = content_length.ok_or(HttpError::MissingContentLength)?;
    Ok(HttpResponse {
        status,
        content_length,
        content_range,
        body: reader,
    })
}

fn parse_status(line: &str) -> Result<u16, HttpError> {
    let mut parts = line.splitn(3, ' ');
    let version = parts
        .next()
        .ok_or(HttpError::MalformedResponse("empty status line"))?;
    if !version.starts_with("HTTP/1.") {
        return Err(HttpError::MalformedResponse("not an HTTP/1.x response"));
    }
    parts
        .next()
        .ok_or(HttpError::MalformedResponse("status line has no code"))?
        .parse::<u16>()
        .map_err(|_| HttpError::MalformedResponse("status code is not a number"))
}

fn read_line(
    reader: &mut BufReader<TcpStream>,
    head_bytes: &mut usize,
) -> Result<String, HttpError> {
    let mut line = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        let read = reader
            .read(&mut byte)
            .map_err(|error| HttpError::Transport(format!("read failed: {error}")))?;
        if read == 0 {
            return Err(HttpError::MalformedResponse(
                "connection closed inside the response head",
            ));
        }
        *head_bytes += 1;
        if *head_bytes > MAX_HEAD_BYTES {
            return Err(HttpError::MalformedResponse(
                "response head exceeded its bound",
            ));
        }
        if byte[0] == b'\n' {
            break;
        }
        if line.len() >= MAX_HEADER_LINE_BYTES {
            return Err(HttpError::MalformedResponse(
                "header line exceeded its bound",
            ));
        }
        line.push(byte[0]);
    }
    if line.last() == Some(&b'\r') {
        line.pop();
    }
    String::from_utf8(line).map_err(|_| HttpError::MalformedResponse("header line is not UTF-8"))
}

/// Parse a `Content-Range: bytes <start>-<end>/<total>` value.
/// Returns `(start, end, total)`. Anything else is `None` — a caller must treat
/// `None` as a refusal, never as "probably fine".
pub fn parse_content_range(value: &str) -> Option<(u64, u64, u64)> {
    let rest = value.trim().strip_prefix("bytes")?.trim_start();
    let (range, total) = rest.split_once('/')?;
    let (start, end) = range.trim().split_once('-')?;
    let start = start.trim().parse::<u64>().ok()?;
    let end = end.trim().parse::<u64>().ok()?;
    let total = total.trim().parse::<u64>().ok()?;
    Some((start, end, total))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn https_is_reported_as_an_unsupported_scheme_not_downgraded() {
        assert_eq!(url_scheme("https://example.com/a"), Some("https"));
        assert_eq!(
            parse_url("https://example.com/a").unwrap_err(),
            HttpError::UnsupportedScheme("https".to_string())
        );
    }

    #[test]
    fn urls_with_embedded_credentials_are_refused() {
        assert!(matches!(
            parse_url("http://user:pass@example.com/a"),
            Err(HttpError::MalformedUrl(_))
        ));
    }

    #[test]
    fn default_port_is_eighty_and_explicit_ports_parse() {
        let parsed = parse_url("http://example.com/a/b?c=d").expect("parses");
        assert_eq!(parsed.host, "example.com");
        assert_eq!(parsed.port, 80);
        assert_eq!(parsed.path_and_query, "/a/b?c=d");

        let parsed = parse_url("http://127.0.0.1:8931/artifact.bin").expect("parses");
        assert_eq!(parsed.port, 8931);
        assert_eq!(parsed.path_and_query, "/artifact.bin");
    }

    #[test]
    fn content_range_parses_only_a_complete_well_formed_value() {
        assert_eq!(parse_content_range("bytes 10-19/20"), Some((10, 19, 20)));
        assert_eq!(parse_content_range("bytes 0-0/1"), Some((0, 0, 1)));
        assert_eq!(parse_content_range("bytes 10-19/*"), None);
        assert_eq!(parse_content_range("items 10-19/20"), None);
        assert_eq!(parse_content_range("bytes 10/20"), None);
        assert_eq!(parse_content_range(""), None);
    }
}
