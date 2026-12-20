#![cfg(feature = "services")]
use codevalanche_ai_connections::{
    json::json,
    services::{ConnectorDefinition, Services},
    transport::NativeTransport,
    Context, Request, SecretCustody,
};
use std::{
    collections::BTreeMap,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{mpsc, Arc},
    time::{Duration, Instant},
};

struct NoSecrets;
impl SecretCustody for NoSecrets {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        unreachable!()
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        unreachable!()
    }
}

const META: &str = "/.well-known/oauth-protected-resource/mcp";

// This server intentionally never advertises an authorization server. The
// discovery walk must end before registration, account or browser work.
fn discovery(case: &'static str) -> Vec<(String, Instant)> {
    let dir = tempfile::tempdir().unwrap();
    let ctx = Context::new(
        dir.path().into(),
        BTreeMap::from([("NODE_ENV".into(), "test".into())]),
        1_800_000_000_000,
        Arc::new(NativeTransport::new().unwrap()),
        Arc::new(NoSecrets),
    )
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let service = Services::new().with_definitions(vec![ConnectorDefinition {
        id: "test".into(),
        name: "Test".into(),
        resource_url: format!("http://{addr}/mcp"),
        icon_id: "test".into(),
        source_label: "fixture".into(),
    }]);
    // Wake blocking accept on completion or deadline. No HTTP bytes are sent.
    let (done, finished) = mpsc::channel();
    let wake = std::thread::spawn(move || {
        let result = finished.recv_timeout(Duration::from_secs(30));
        TcpStream::connect_timeout(&addr, Duration::from_secs(2)).expect("wake discovery listener");
        result.expect("discovery did not finish in 30 seconds");
    });
    let server = std::thread::spawn(move || {
        let mut calls = Vec::new();
        let mut incomplete = Vec::new();
        loop {
            let (mut socket, _) = listener.accept().expect("accept discovery request");
            socket
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut input = BufReader::new(&socket);
            let mut line = String::new();
            if input.read_line(&mut line).unwrap() == 0 {
                break;
            }
            let mut len = 0;
            loop {
                let mut header = String::new();
                if input.read_line(&mut header).unwrap() == 0 || header.trim().is_empty() {
                    break;
                }
                assert!(!header.to_ascii_lowercase().starts_with("authorization:"));
                if let Some(size) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                    len = size.trim().parse::<usize>().unwrap();
                }
            }
            assert!(len < 1024);
            input.read_exact(&mut vec![0; len]).unwrap();
            let target = line.split_once(" HTTP/").unwrap().0.to_string();
            calls.push((target.clone(), Instant::now()));
            let status = match target.as_str() {
                "POST /mcp" if case == "probe-delay" => "502 Busy\r\nRetry-After: 120".to_owned(),
                "POST /mcp" if case == "probe-limited" => "429 Rate\r\nRetry-After: 120".to_owned(),
                "POST /mcp" => format!("401 Challenge\r\nWWW-Authenticate: Bearer resource_metadata=\"http://{addr}{META}\""),
                _ if case == "secondary-limit" => "403 Busy\r\nRetry-After: 120".to_owned(),
                _ if case == "get-limited" => "429 Rate\r\nRetry-After: 120".to_owned(),
                _ if case == "temporary" && calls.len()==2 => "503 Busy\r\nRetry-After: 1".to_owned(),
                _ => "404 Missing".to_owned(),
            };
            if case == "slow-body" && target == "POST /mcp" {
                write!(socket, "HTTP/1.1 {status}\r\nContent-Length: 8192\r\n\r\nx").unwrap();
                // The follow-up must arrive while the challenge body is still incomplete.
                incomplete.push(socket);
            } else {
                write!(
                    socket,
                    "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                )
                .unwrap();
            }
        }
        calls
    });
    let started = Instant::now();
    let response = service
        .handle(
            &ctx,
            &Request::new(
                "POST",
                "/api/codevalanche-desktop/connectors",
                json!({"action":"connect","connectorId":"test"}),
            ),
        )
        .unwrap();
    let elapsed = started.elapsed();
    done.send(()).expect("discovery exceeded its deadline");
    wake.join().unwrap();
    let calls = server.join().unwrap();
    eprintln!(
        "{case}: {} calls in {} ms, {:?}",
        calls.len(),
        elapsed.as_millis(),
        calls
            .iter()
            .map(|(target, at)| (target, at.duration_since(started).as_millis()))
            .collect::<Vec<_>>()
    );
    assert_eq!(response.status, 502);
    assert_eq!(calls[0].0, "POST /mcp");
    assert!(calls
        .iter()
        .skip(1)
        .all(|(line, _)| line.starts_with("GET /.well-known/")));
    calls
}

#[test]
fn discovery_holds_alternates_after_secondary_throttling() {
    assert_eq!(discovery("secondary-limit").len(), 2);
}

#[test]
fn discovery_holds_alternates_after_non_503_probe_delay() {
    assert_eq!(discovery("probe-delay").len(), 1);
}

#[test]
fn discovery_never_repeats_a_challenge_url_as_fallback() {
    let calls = discovery("duplicate");
    assert_eq!(calls.len(), 3);
    assert_ne!(calls[1].0, calls[2].0);
}
#[test]
fn discovery_honors_rate_limits_before_alternate_paths() {
    assert_eq!(discovery("get-limited").len(), 2);
}
#[test]
fn discovery_never_retries_a_rate_limited_probe() {
    assert_eq!(discovery("probe-limited").len(), 1);
}
#[test]
fn discovery_reads_the_challenge_without_waiting_for_a_body() {
    let calls = discovery("slow-body");
    assert!(calls[1].1.duration_since(calls[0].1) < Duration::from_millis(1500));
}
#[test]
fn discovery_observes_retry_after_on_a_temporary_failure() {
    let calls = discovery("temporary");
    assert_eq!(calls[1].0, calls[2].0);
    assert!(calls[2].1.duration_since(calls[1].1) >= Duration::from_secs(1));
}
