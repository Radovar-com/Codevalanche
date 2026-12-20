//! The whole boot path against the real Next sidecar.
//!
//! IGNORED BY DEFAULT, AND ON PURPOSE. This test spawns Node, waits for
//! `/api/health` and then drives real HTTP through the proxy. It needs a built
//! `.next/standalone/server.js` and the pinned Node, so it cannot be part of the
//! ordinary `cargo test` run. It is the evidence that the stubbed transport tests
//! in `proxy_transport.rs` describe the same thing the real sidecar sees.
//!
//! Run it with:
//!
//! ```text
//! CODEVALANCHE_DESKTOP_TAURI_APP_ROOT=<repo root> \
//! CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR=<scratch profile> \
//! cargo test --test live_sidecar -- --ignored --nocapture
//! ```
//!
//! The user-data override matters: without it the run writes into the owner's
//! real `%APPDATA%\Codevalanche Desktop` profile, which is shared with the
//! installed application.
//!
//! No fixed port is taken. The sidecar and the proxy both bind port 0, so the
//! run cannot collide with a dev server the owner has open.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::time::Duration;

use codevalanche_desktop_shell::bootstrap;

struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Reply {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(header, _)| header.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

fn get(origin: &str, path: &str, cookie: Option<&str>) -> Reply {
    let authority = origin.trim_start_matches("http://");
    let mut stream = TcpStream::connect(authority).expect("proxy connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(30)))
        .unwrap();
    write!(
        stream,
        "GET {path} HTTP/1.1\r\nHost: {authority}\r\nAccept: text/html,*/*\r\n"
    )
    .unwrap();
    if let Some(cookie) = cookie {
        write!(stream, "Cookie: {cookie}\r\n").unwrap();
    }
    write!(stream, "Connection: close\r\n\r\n").unwrap();
    stream.flush().unwrap();

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    reader.read_line(&mut status_line).unwrap();
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .expect("status");
    let mut headers = Vec::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap() == 0 {
            break;
        }
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            headers.push((name.trim().to_owned(), value.trim().to_owned()));
        }
    }
    let mut body = Vec::new();
    let _ = reader.read_to_end(&mut body);
    Reply {
        status,
        headers,
        body,
    }
}

#[test]
#[ignore = "spawns the real Next sidecar; run explicitly with --ignored"]
fn the_real_sidecar_serves_the_authenticated_studio_through_the_proxy() {
    let scope = bootstrap::BootPreparationScope::new(std::time::Duration::from_secs(60));
    let runtime = bootstrap::start(&|stage| println!("[boot] {}", stage.status()), &scope)
    .expect("bootstrap");

    println!(
        "sidecar_pid={} session_mode={} proxy_origin={}",
        runtime.sidecar_pid(), runtime.session_mode, runtime.allowed_origin
    );

    let bootstrap_url = url::Url::parse(&runtime.startup_url).expect("bootstrap URL");
    let bootstrap_target = format!(
        "{}?{}",
        bootstrap_url.path(),
        bootstrap_url.query().expect("bootstrap query")
    );
    let bootstrap = get(&runtime.allowed_origin, &bootstrap_target, None);
    assert_eq!(bootstrap.status, 303);
    assert_eq!(bootstrap.header("location"), Some("/studio"));
    let client_cookie = bootstrap
        .header("set-cookie")
        .expect("client cookie")
        .split(';')
        .next()
        .expect("cookie pair")
        .to_owned();

    // The health endpoint is unprotected by the sidecar launch-token gate, but
    // still requires proof that the caller is this launch's Tauri webview.
    let health = get(&runtime.allowed_origin, "/api/health", Some(&client_cookie));
    println!("GET /api/health -> {}", health.status);
    assert!(
        (200..300).contains(&health.status),
        "health returned {}",
        health.status
    );

    // The Studio route is protected: it only renders because the shell supplied
    // the launch token and the signed local-owner session the browser never saw.
    let studio = get(&runtime.allowed_origin, "/studio", Some(&client_cookie));
    println!(
        "GET /studio -> {} ({} bytes, cache-control={:?})",
        studio.status,
        studio.body.len(),
        studio.header("cache-control")
    );
    assert!(
        (200..400).contains(&studio.status),
        "studio returned {}; the authenticated path is broken",
        studio.status
    );
    // Next already declares its own caching intent for `/studio`, so the shell's
    // pin correctly stands aside; what has to be true either way is that the
    // credentialed response is not storable.
    let cache_control = studio.header("cache-control").unwrap_or_default();
    assert!(
        cache_control.contains("no-store"),
        "a credentialed response must not be storable, got {cache_control:?}"
    );

    // Nothing that came back names the credential.
    for (name, value) in &studio.headers {
        assert!(
            !name.eq_ignore_ascii_case("x-codevalanche-desktop-launch-token"),
            "the launch token was echoed as a header"
        );
        assert!(
            value.len() < 64 || !value.contains("codevalanche_session="),
            "a response header carried the session cookie"
        );
    }

    let body = String::from_utf8_lossy(&studio.body);
    println!(
        "studio body starts: {}",
        body.chars().take(120).collect::<String>().replace('\n', " ")
    );
    assert!(
        body.contains("<!DOCTYPE html") || body.contains("<html"),
        "the Studio route did not return a document"
    );

    // Containment: dropping the runtime closes the Job object, and the Node tree
    // inside it goes with it. Queried by PID, never by image name — a
    // process-name query on this host would match the owner's other Node
    // processes.
    let pid = runtime.sidecar_pid();
    drop(runtime);
    std::thread::sleep(Duration::from_millis(750));
    assert!(
        !process_is_running(pid),
        "the sidecar tree survived the shell (pid {pid})"
    );
    println!("runtime dropped: proxy stopped and sidecar pid {pid} is gone");
}

#[cfg(windows)]
fn process_is_running(pid: u32) -> bool {
    let output = std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH"])
        .output()
        .expect("tasklist");
    String::from_utf8_lossy(&output.stdout).contains(&pid.to_string())
}

#[cfg(not(windows))]
fn process_is_running(pid: u32) -> bool {
    std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}
