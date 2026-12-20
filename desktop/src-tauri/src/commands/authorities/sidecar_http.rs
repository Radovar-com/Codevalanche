//! A blocking HTTP/1.1 client for the shell's OWN loopback proxy origin.
//!
//! WHY THIS EXISTS AND NOT A REAL HTTP CRATE. The authority traits are
//! synchronous (`Fn(&str, &Value) -> Value`), and driving hyper from inside a
//! sync call means either a nested tokio runtime or a blocking bridge — both of
//! which panic or deadlock depending on where Tauri happens to call from. The
//! traffic here is one JSON request to `127.0.0.1` on the shell's own proxy, so
//! a small explicit client is the honest tool. Adding a dependency would also
//! mean editing `Cargo.toml`, which is Agent A's file.
//!
//! ## Never a second door
//!
//! Every request goes to the shell's PROXY origin, not to the sidecar and never
//! to the public feed. The proxy is what attaches the runtime-scoped launch
//! token and the signed session cookie (`proxy::policy::should_inject_launch_token`),
//! exactly as it does for the webview — so this client deliberately sends NO
//! credentials of its own. A client that carried its own token would be a second
//! credentialed path to the same route, which is the thing the transport
//! boundary exists to prevent.
//!
//! Refusals rather than surprises: non-loopback hosts, non-http schemes,
//! redirects and oversized bodies are all refused. `redirect: 'error'` is what
//! `software-update.cjs` asks the Electron session fetch for; a redirect this
//! client followed could leave the origin the proxy is bound to.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

use serde_json::Value;

/// Bodies larger than this are refused. The update state envelope is a few
/// hundred bytes; anything near this cap is not the route answering.
const MAX_BODY_BYTES: usize = 1024 * 1024;
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SidecarHttpError {
    /// The configured origin is not an `http://` loopback URL.
    OriginInvalid,
    /// The socket could not be opened, or the sidecar is not listening.
    TransportFailed,
    /// The response was not readable HTTP/1.1, or the body was not JSON.
    ResponseInvalid,
    /// A redirect. Following one could leave the bound origin.
    RedirectRefused,
    Timeout,
    /// The renderer-inaccessible second factor was empty, oversized or could
    /// alter the HTTP header block.
    CredentialInvalid,
}

impl SidecarHttpError {
    pub fn code(self) -> &'static str {
        match self {
            // The same code `createCodevalancheDesktopUpdateFeedCheck` reports
            // when its session fetch throws.
            Self::OriginInvalid => "update_check_origin_invalid",
            Self::TransportFailed | Self::Timeout => "update_check_transport_failed",
            Self::ResponseInvalid => "update_check_response_invalid",
            Self::RedirectRefused => "update_check_redirect_refused",
            Self::CredentialInvalid => "account_auth_admission_secret_invalid",
        }
    }
}

#[derive(Debug, Clone)]
pub struct SidecarResponse {
    pub status: u16,
    pub body: Option<Value>,
    pub set_cookies: Vec<String>,
}

struct Target {
    addr: SocketAddr,
    authority: String,
}

/// Loopback only, `http` only, no credentials in the URL.
fn parse_origin(origin: &str) -> Result<Target, SidecarHttpError> {
    let parsed = url::Url::parse(origin).map_err(|_| SidecarHttpError::OriginInvalid)?;
    if parsed.scheme() != "http"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.path() != "/"
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(SidecarHttpError::OriginInvalid);
    }
    let ip = match parsed.host() {
        Some(url::Host::Ipv4(ip)) => std::net::IpAddr::V4(ip),
        Some(url::Host::Ipv6(ip)) => std::net::IpAddr::V6(ip),
        _ => return Err(SidecarHttpError::OriginInvalid),
    };
    if !ip.is_loopback() {
        return Err(SidecarHttpError::OriginInvalid);
    }
    let port = parsed
        .port()
        .filter(|port| *port != 0)
        .ok_or(SidecarHttpError::OriginInvalid)?;
    let addr = SocketAddr::new(ip, port);
    Ok(Target {
        addr,
        authority: addr.to_string(),
    })
}

/// One request/response against the proxy origin.
///
/// `body` present means POST with a JSON body; absent means GET.
pub fn request_json(
    origin: &str,
    path: &str,
    body: Option<&Value>,
    timeout: Option<Duration>,
) -> Result<SidecarResponse, SidecarHttpError> {
    request_json_inner(origin, path, body, None, None, None, timeout, false)
}

/// Releases one exact shell-owned lease through the same proxy/auth boundary.
pub fn request_json_delete(
    origin: &str,
    path: &str,
    body: &Value,
    timeout: Option<Duration>,
) -> Result<SidecarResponse, SidecarHttpError> {
    request_json_inner(origin, path, Some(body), None, None, None, timeout, true)
}

/// One authenticated request to a private sidecar route.
///
/// This client talks to the sidecar's private loopback origin directly. Both
/// shell-held factors are authored here, beyond the renderer-facing proxy.
pub fn request_private_json(
    origin: &str,
    path: &str,
    body: &Value,
    launch_token: &str,
    admission_secret: &str,
    session_cookie: Option<&str>,
    timeout: Option<Duration>,
) -> Result<SidecarResponse, SidecarHttpError> {
    let credential_is_valid = |value: &str| {
        (16..=256).contains(&value.len()) && value.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
    };
    if !credential_is_valid(launch_token) || !credential_is_valid(admission_secret) {
        return Err(SidecarHttpError::CredentialInvalid);
    }
    request_json_inner(
        origin,
        path,
        Some(body),
        Some(launch_token),
        Some(admission_secret),
        session_cookie,
        timeout,
        false,
    )
}

/// The same two native-held private factors for a read-only census. No body,
/// Cookie, Origin or Referer can be authored by this fixed GET entry point.
pub(crate) fn request_private_get_json(
    origin: &str,
    path: &str,
    launch_token: &str,
    admission_secret: &str,
    timeout: Option<Duration>,
) -> Result<SidecarResponse, SidecarHttpError> {
    if !matches!(path, "/api/codevalanche-desktop/update/idle" | "/api/codevalanche-desktop/node-lifecycle/idle") {
        return Err(SidecarHttpError::OriginInvalid);
    }
    let valid = |value: &str| (16..=256).contains(&value.len())
        && value.bytes().all(|byte| (0x21..=0x7e).contains(&byte));
    if !valid(launch_token) || !valid(admission_secret) {
        return Err(SidecarHttpError::CredentialInvalid);
    }
    request_json_inner(origin, path, None, Some(launch_token), Some(admission_secret), None, timeout, false)
}

/// Fixed native readiness probe. Cookie comes only from the shell's current
/// jar; both private factors are required before this call can bypass waiting
/// for the preparation which it is itself observing.
pub(crate) fn request_private_ready_json(origin: &str, launch_token: &str, admission_secret: &str,
    session_cookie: Option<&str>, timeout: Duration) -> Result<SidecarResponse, SidecarHttpError> {
    let valid = |value: &str| (16..=256).contains(&value.len())
        && value.bytes().all(|byte| (0x21..=0x7e).contains(&byte));
    if !valid(launch_token) || !valid(admission_secret) { return Err(SidecarHttpError::CredentialInvalid); }
    request_json_inner(origin, "/api/codevalanche-desktop/node-lifecycle/ready", None,
        Some(launch_token), Some(admission_secret), session_cookie, Some(timeout), false)
}

/// Bounds every underlying read/write by the same private census deadline,
/// including a partial HTTP line or body which makes continual progress.
struct CensusStream { stream: TcpStream, deadline: Option<std::time::Instant> }
impl CensusStream {
    fn remaining(&self) -> std::io::Result<Option<Duration>> {
        self.deadline.map(|deadline| deadline.checked_duration_since(std::time::Instant::now())
            .filter(|duration| !duration.is_zero()).ok_or_else(|| std::io::Error::new(std::io::ErrorKind::TimedOut,"private census deadline"))).transpose()
    }
}
impl Read for CensusStream {
    fn read(&mut self, bytes:&mut [u8])->std::io::Result<usize> {
        if let Some(remaining)=self.remaining()? { self.stream.set_read_timeout(Some(remaining))?; }
        self.stream.read(bytes)
    }
}
impl Write for CensusStream {
    fn write(&mut self, bytes:&[u8])->std::io::Result<usize> {
        if let Some(remaining)=self.remaining()? { self.stream.set_write_timeout(Some(remaining))?; }
        self.stream.write(bytes)
    }
    fn flush(&mut self)->std::io::Result<()> { self.remaining()?;self.stream.flush() }
}

fn request_json_inner(
    origin: &str,
    path: &str,
    body: Option<&Value>,
    launch_token: Option<&str>,
    admission_secret: Option<&str>,
    session_cookie: Option<&str>,
    timeout: Option<Duration>,
    delete: bool,
) -> Result<SidecarResponse, SidecarHttpError> {
    if !path.starts_with('/') {
        return Err(SidecarHttpError::OriginInvalid);
    }
    let target = parse_origin(origin)?;
    // Flag-off launches have no registered demand gate. With opt-in enabled,
    // native private calls share the proxy's single wake and retain a lease
    // until their complete bounded response has been read below.
    let _node_demand = crate::sidecar_supervisor::demand_registry::acquire_for_request(origin, path, launch_token.is_some() && admission_secret.is_some())
        .map_err(|_| SidecarHttpError::TransportFailed)?;
    if !crate::sidecar_supervisor::demand_registry::is_preparation(path, launch_token.is_some() && admission_secret.is_some())
        && session_cookie.is_some_and(|cookie| !crate::sidecar_supervisor::demand_registry::session_matches(origin, cookie)) {
        // A queued native operation belongs to the identity its caller captured.
        // Never silently retarget it after account restoration/switching.
        return Err(SidecarHttpError::TransportFailed);
    }
    let timeout = timeout.unwrap_or(DEFAULT_TIMEOUT);
    let private_census = ((matches!(path, "/api/codevalanche-desktop/update/idle" | "/api/codevalanche-desktop/node-lifecycle/idle") && session_cookie.is_none())
        || path == "/api/codevalanche-desktop/node-lifecycle/ready") && body.is_none()
        && launch_token.is_some() && admission_secret.is_some() && !delete;
    let deadline=private_census.then(||std::time::Instant::now().checked_add(timeout)).flatten();
    if private_census && deadline.is_none() { return Err(SidecarHttpError::Timeout); }
    let stream = if private_census { TcpStream::connect_timeout(&target.addr,timeout) }
        else { TcpStream::connect(target.addr) }.map_err(|_| SidecarHttpError::TransportFailed)?;
    stream
        .set_read_timeout(Some(timeout))
        .and_then(|()| stream.set_write_timeout(Some(timeout)))
        .map_err(|_| SidecarHttpError::TransportFailed)?;
    let mut stream=CensusStream {stream,deadline};

    let serialized = body.map(|value| value.to_string());
    let mut request = String::new();
    let method = if delete {
        "DELETE"
    } else if serialized.is_some() {
        "POST"
    } else {
        "GET"
    };
    request.push_str(&format!("{method} {path} HTTP/1.1\r\n"));
    request.push_str(&format!("host: {}\r\n", target.authority));
    request.push_str("accept: application/json\r\n");
    request.push_str("cache-control: no-store\r\n");
    request.push_str("connection: close\r\n");
    if let Some(capability) = crate::proxy::host_capability_for_origin(origin) {
        request.push_str(&format!(
            "{}: {capability}\r\n",
            crate::proxy::HOST_CAPABILITY_HEADER,
        ));
    }
    if let Some(token) = launch_token {
        request.push_str(crate::proxy::policy::LAUNCH_TOKEN_HEADER);
        request.push_str(": ");
        request.push_str(token);
        request.push_str("\r\n");
    }
    if let Some(secret) = admission_secret {
        request.push_str(crate::proxy::policy::ADMISSION_HEADER);
        request.push_str(": ");
        request.push_str(secret);
        request.push_str("\r\n");
    }
    if let Some(cookie) = session_cookie {
        request.push_str("cookie: codevalanche_session=");
        request.push_str(cookie);
        request.push_str("\r\n");
    }
    if let Some(payload) = &serialized {
        request.push_str("content-type: application/json\r\n");
        request.push_str(&format!("content-length: {}\r\n", payload.len()));
    }
    request.push_str("\r\n");
    if let Some(payload) = &serialized {
        request.push_str(payload);
    }
    stream
        .write_all(request.as_bytes())
        .and_then(|()| stream.flush())
        .map_err(|_| SidecarHttpError::TransportFailed)?;

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    match reader.read_line(&mut status_line) {
        Ok(0) => return Err(SidecarHttpError::TransportFailed),
        Ok(_) => {}
        // #87: Windows reports an expired read timeout as `TimedOut`, Unix as `WouldBlock`.
        Err(error) if matches!(error.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {
            return Err(SidecarHttpError::Timeout)
        }
        Err(_) => return Err(SidecarHttpError::TransportFailed),
    }
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or(SidecarHttpError::ResponseInvalid)?;
    if (300..400).contains(&status) {
        return Err(SidecarHttpError::RedirectRefused);
    }

    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    let mut set_cookies = Vec::new();
    loop {
        let mut header = String::new();
        match reader.read_line(&mut header) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => return Err(SidecarHttpError::ResponseInvalid),
        }
        let header = header.trim_end();
        if header.is_empty() {
            break;
        }
        let Some((name, value)) = header.split_once(':') else {
            continue;
        };
        let name = name.trim().to_ascii_lowercase();
        let value = value.trim();
        if name == "content-length" {
            content_length = value.parse::<usize>().ok();
        } else if name == "transfer-encoding" && value.eq_ignore_ascii_case("chunked") {
            chunked = true;
        } else if name == "set-cookie" {
            set_cookies.push(value.to_owned());
        }
    }

    let mut raw = Vec::new();
    if chunked {
        loop {
            let mut size_line = String::new();
            if reader.read_line(&mut size_line).is_err() {
                return Err(SidecarHttpError::ResponseInvalid);
            }
            let size = usize::from_str_radix(size_line.trim(), 16)
                .map_err(|_| SidecarHttpError::ResponseInvalid)?;
            if size == 0 {
                break;
            }
            if raw.len() + size > MAX_BODY_BYTES {
                return Err(SidecarHttpError::ResponseInvalid);
            }
            let mut chunk = vec![0u8; size];
            reader
                .read_exact(&mut chunk)
                .map_err(|_| SidecarHttpError::ResponseInvalid)?;
            raw.extend_from_slice(&chunk);
            let mut terminator = [0u8; 2];
            let _ = reader.read_exact(&mut terminator);
        }
    } else {
        let limit = content_length.unwrap_or(MAX_BODY_BYTES).min(MAX_BODY_BYTES);
        let mut limited = reader.take(limit as u64);
        limited
            .read_to_end(&mut raw)
            .map_err(|_| SidecarHttpError::ResponseInvalid)?;
    }

    let body = serde_json::from_slice::<Value>(&raw).ok();
    if deadline.is_some_and(|deadline| std::time::Instant::now()>=deadline) {
        return Err(SidecarHttpError::Timeout);
    }
    Ok(SidecarResponse {
        status,
        body,
        set_cookies,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    /// A one-shot server that answers with `response` and hands back what it read.
    fn serve_once(response: &'static str) -> (String, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let handle = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().expect("accept");
            let mut buffer = [0u8; 4096];
            let read = socket.read(&mut buffer).unwrap_or(0);
            let request = String::from_utf8_lossy(&buffer[..read]).into_owned();
            let _ = socket.write_all(response.as_bytes());
            let _ = socket.flush();
            request
        });
        (origin, handle)
    }

    #[test]
    fn only_http_loopback_origins_are_accepted() {
        for hostile in [
            "https://127.0.0.1:3000",
            "http://example.com:80",
            "http://10.0.0.5:3000",
            "http://localhost:3000",
            "http://user:pass@127.0.0.1:3000",
            "http://127.0.0.1:3000/path",
            "127.0.0.1:3000",
            "",
        ] {
            assert_eq!(
                request_json(hostile, "/api/x", None, Some(Duration::from_millis(50))).err(),
                Some(SidecarHttpError::OriginInvalid),
                "accepted {hostile}"
            );
        }
        // A path that is not a path cannot become one.
        assert_eq!(
            request_json(
                "http://127.0.0.1:1",
                "api/x",
                None,
                Some(Duration::from_millis(50))
            )
            .err(),
            Some(SidecarHttpError::OriginInvalid)
        );
        let randomized =
            parse_origin("http://127.42.43.44:43121").expect("randomized loopback origin");
        assert_eq!(randomized.addr, "127.42.43.44:43121".parse().unwrap());
    }

    #[test]
    fn the_client_sends_no_credentials_of_its_own() {
        let (origin, server) = serve_once(
            // 17 is the real body length. This test only reads the REQUEST, so a
            // short declared length would pass unnoticed here and mislead the
            // next person who copied the fixture.
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 17\r\n\r\n{\"ok\":true,\"a\":1}",
        );
        let _ = request_json(
            &origin,
            "/api/codevalanche-desktop/update/download",
            Some(&serde_json::json!({ "action": "check" })),
            Some(Duration::from_secs(5)),
        );
        let request = server.join().expect("server");
        let lowered = request.to_ascii_lowercase();
        // The PROXY attaches the launch token and the session cookie. A client
        // carrying its own would be a second credentialed path to the route.
        assert!(!lowered.contains("x-codevalanche-desktop-launch-token"));
        assert!(!lowered.contains("cookie:"));
        assert!(!lowered.contains("authorization:"));
        assert!(lowered.starts_with("post /api/codevalanche-desktop/update/download http/1.1"));
        assert!(lowered.contains("content-type: application/json"));
        assert!(request.contains("{\"action\":\"check\"}"));
    }

    #[test]
    fn lease_release_uses_delete_without_widening_the_proxy_boundary() {
        let (origin,server)=serve_once("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 11\r\n\r\n{\"ok\":true}");
        request_json_delete(
            &origin,
            "/api/codevalanche-desktop/providers/qualification/updates/active",
            &serde_json::json!({"cliId":"kimi","leaseId":"exact-token"}),
            Some(Duration::from_secs(5)),
        )
        .expect("delete response");
        let request = server.join().expect("server");
        let lowered = request.to_ascii_lowercase();
        assert!(lowered.starts_with(
            "delete /api/codevalanche-desktop/providers/qualification/updates/active http/1.1"
        ));
        assert!(request.contains("\"leaseId\":\"exact-token\""));
        assert!(!lowered.contains("authorization:"));
        assert!(!lowered.contains("cookie:"));
        assert_eq!(
            request_json_delete(
                "https://example.com",
                "/api/x",
                &serde_json::json!({}),
                Some(Duration::from_millis(50))
            )
            .err(),
            Some(SidecarHttpError::OriginInvalid)
        );
    }

    #[test]
    fn the_private_client_carries_only_shell_owned_credentials() {
        let (origin, server) = serve_once(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 11\r\n\r\n{\"ok\":true}",
        );
        let answer = request_private_json(
            &origin,
            "/api/codevalanche/auth/desktop/oidc",
            &serde_json::json!({ "action": "config" }),
            "launch-token-for-this-launch",
            "admission-secret-for-this-launch",
            Some("session-private"),
            Some(Duration::from_secs(5)),
        )
        .expect("private answer");
        assert_eq!(answer.status, 200);
        let request = server.join().expect("server");
        let lowered = request.to_ascii_lowercase();
        assert!(
            lowered.contains("x-codevalanche-desktop-launch-token: launch-token-for-this-launch")
        );
        assert!(
            lowered.contains("x-codevalanche-desktop-admission: admission-secret-for-this-launch")
        );
        assert!(lowered.contains("cookie: codevalanche_session=session-private"));
        assert!(!lowered.contains("authorization:"));
    }

    #[test]
    fn the_private_client_refuses_an_injectable_admission_secret() {
        assert_eq!(
            request_private_json(
                "http://127.0.0.1:1",
                "/api/codevalanche/auth/desktop/oidc",
                &serde_json::json!({ "action": "config" }),
                "launch-token-for-this-launch",
                "secret\r\nx-forged: true",
                None,
                Some(Duration::from_millis(50)),
            )
            .err(),
            Some(SidecarHttpError::CredentialInvalid)
        );
    }

    #[test]
    fn a_json_answer_is_parsed_and_a_redirect_is_refused() {
        let (origin, server) = serve_once(
            // content-length must equal the real body length (27); a short
            // declared length makes the client truncate honestly and the
            // truncated JSON correctly fails to parse.
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 27\r\n\r\n{\"ok\":true,\"state\":{\"a\":1}}",
        );
        let answer =
            request_json(&origin, "/x", None, Some(Duration::from_secs(5))).expect("answer");
        let _ = server.join();
        assert_eq!(answer.status, 200);
        assert_eq!(
            answer.body.as_ref().and_then(|body| body.get("ok")),
            Some(&Value::Bool(true))
        );

        let (origin, server) =
            serve_once("HTTP/1.1 302 Found\r\nlocation: http://elsewhere/\r\n\r\n");
        assert_eq!(
            request_json(&origin, "/x", None, Some(Duration::from_secs(5))).err(),
            Some(SidecarHttpError::RedirectRefused)
        );
        let _ = server.join();
    }

    #[test]
    fn a_non_json_body_is_reported_as_absent_rather_than_guessed_at() {
        let (origin, server) =
            serve_once("HTTP/1.1 500 Internal Server Error\r\ncontent-length: 5\r\n\r\nboom!");
        let answer =
            request_json(&origin, "/x", None, Some(Duration::from_secs(5))).expect("answer");
        let _ = server.join();
        assert_eq!(answer.status, 500);
        assert!(answer.body.is_none());
    }

    #[test]
    fn a_closed_port_is_a_transport_failure_not_a_hang() {
        // Port 1 on loopback is not listening in any sane environment.
        assert_eq!(
            request_json(
                "http://127.0.0.1:1",
                "/x",
                None,
                Some(Duration::from_millis(500))
            )
            .err(),
            Some(SidecarHttpError::TransportFailed)
        );
    }

    #[test]
    fn error_codes_match_the_vocabulary_the_electron_check_already_reports() {
        assert_eq!(
            SidecarHttpError::TransportFailed.code(),
            "update_check_transport_failed"
        );
        assert_eq!(
            SidecarHttpError::Timeout.code(),
            "update_check_transport_failed"
        );
    }
    mod update_idle_http_tests { include!("update_idle_http_tests.rs"); }
}
