//! Give owned Android devices a bounded graceful stop before the sidecar Job closes.
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::{Duration, Instant};
const PATH: &str = "/api/codevalanche-desktop/android-device/shutdown";
const BUDGET: Duration = Duration::from_millis(1500);

/// What the stop request needs, copied out of the runtime so the caller can
/// release the runtime lock before the bounded POST runs (A4).
pub(crate) struct Target {
    origin: String,
    token: String,
    admission: String,
}

impl Target {
    pub(crate) fn of(runtime: &crate::bootstrap::BootstrapRuntime) -> Self {
        Self {
            origin: runtime.sidecar_origin.clone(),
            token: runtime.launch_token.clone(),
            admission: runtime.admission_secret.clone(),
        }
    }
}

pub(crate) fn request(target: &Target) {
    // No proxy, renderer session, retry, redirect, or credential-bearing log.
    let _ = post(&target.origin, &target.token, &target.admission, BUDGET);
}
fn remaining(deadline: Instant) -> io::Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|left| !left.is_zero())
        .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "android shutdown deadline"))
}

fn post(origin: &str, token: &str, admission: &str, budget: Duration) -> io::Result<()> {
    let invalid = || {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "android shutdown target invalid",
        )
    };
    let parsed = url::Url::parse(origin).map_err(|_| invalid())?;
    let valid_secret =
        |value: &str| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit());
    if parsed.scheme() != "http"
        || parsed.host_str() != Some("127.0.0.1")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.path() != "/"
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || !valid_secret(token)
        || !valid_secret(admission)
    {
        return Err(invalid());
    }
    let port = parsed
        .port()
        .filter(|port| *port != 0)
        .ok_or_else(invalid)?;
    let deadline = Instant::now().checked_add(budget).ok_or_else(invalid)?;
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&address, remaining(deadline)?)?;
    let request = format!(
        concat!(
            "POST {} HTTP/1.1\r\n",
            "Host: {}\r\n",
            "Connection: close\r\n",
            "Content-Type: application/json\r\n",
            "Content-Length: 2\r\n",
            "{}: {}\r\n",
            "{}: {}\r\n\r\n{{}}"
        ),
        PATH,
        address,
        crate::proxy::policy::LAUNCH_TOKEN_HEADER,
        token,
        crate::proxy::policy::ADMISSION_HEADER,
        admission
    );
    let mut sent = 0;
    while sent < request.len() {
        stream.set_write_timeout(Some(remaining(deadline)?))?;
        let written = stream.write(&request.as_bytes()[sent..])?;
        if written == 0 {
            return Err(io::Error::new(
                io::ErrorKind::WriteZero,
                "android shutdown write",
            ));
        }
        sent += written;
    }
    let mut status = [0; 128];
    for index in 0..status.len() {
        stream.set_read_timeout(Some(remaining(deadline)?))?;
        stream.read_exact(&mut status[index..index + 1])?;
        if status[index] == b'\n' {
            let line = std::str::from_utf8(&status[..=index]).map_err(|_| invalid())?;
            return if line.starts_with("HTTP/1.")
                && line
                    .split_whitespace()
                    .nth(1)
                    .and_then(|code| code.parse::<u16>().ok())
                    .is_some_and(|code| (200..300).contains(&code))
            {
                Ok(())
            } else {
                Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "android shutdown refused",
                ))
            };
        }
    }
    Err(invalid())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refuses_non_loopback_and_header_injection_before_connecting() {
        let token = "a".repeat(64);
        assert!(post("http://192.0.2.1:80", &token, &token, BUDGET).is_err());
        assert!(post("http://127.0.0.1:1", "bad\r\nheader", &token, BUDGET).is_err());
    }
    #[test]
    fn private_post_waits_for_sidecar_response() {
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(BUDGET)).unwrap();
            let mut request = Vec::new();
            let mut byte = [0];
            while !request.ends_with(b"\r\n\r\n{}") {
                stream.read_exact(&mut byte).unwrap();
                request.push(byte[0]);
                assert!(request.len() < 1024);
            }
            let request = String::from_utf8(request).unwrap();
            assert!(request.starts_with(&format!("POST {PATH} HTTP/1.1\r\n")));
            assert!(request.contains(&format!(
                "{}: {}\r\n",
                crate::proxy::policy::LAUNCH_TOKEN_HEADER,
                "a".repeat(64)
            )));
            assert!(request.contains(&format!(
                "{}: {}\r\n",
                crate::proxy::policy::ADMISSION_HEADER,
                "b".repeat(64)
            )));
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
                .unwrap();
        });
        assert!(post(&origin, &"a".repeat(64), &"b".repeat(64), BUDGET).is_ok());
        server.join().unwrap();
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            for byte in b"HTTP/1.1 200 OK\r\n" {
                if stream.write_all(&[*byte]).is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        });
        let started = Instant::now();
        assert!(post(
            &origin,
            &"a".repeat(64),
            &"b".repeat(64),
            Duration::from_millis(40)
        )
        .is_err());
        assert!(started.elapsed() < Duration::from_millis(500));
        server.join().unwrap();
    }
}
