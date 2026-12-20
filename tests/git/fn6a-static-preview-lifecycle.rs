use codevalanche_static_preview::StaticPreviewServer;
use std::fs;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

static NEXT_FIXTURE: AtomicU64 = AtomicU64::new(0);

fn fixture() -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fn6a-static-preview-rust-{}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
        NEXT_FIXTURE.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir(&path).unwrap();
    fs::write(path.join("index.html"), b"synthetic lifecycle fixture").unwrap();
    // This task explicitly forbids deletion. Only these small synthetic fixture
    // files are retained; the library itself never creates or changes files.
    path
}

fn connect(port: u16) -> TcpStream {
    let stream = TcpStream::connect(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    stream
}

fn get(port: u16, path: &str) -> Vec<u8> {
    let mut stream = connect(port);
    write!(
        stream,
        "GET {path} HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    let mut response = Vec::new();
    stream.read_to_end(&mut response).unwrap();
    response
}

#[test]
fn validates_existing_directory_without_creating_missing_roots() {
    let root = fixture();
    let missing = root.join("absent");
    assert!(
        matches!(StaticPreviewServer::start(&missing, 0, "fixture"), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
    );
    assert!(!missing.exists());
    assert!(
        matches!(StaticPreviewServer::start(root.join("index.html"), 0, "fixture"), Err(error) if error.kind() == std::io::ErrorKind::NotADirectory)
    );
}

#[test]
fn exposes_actual_port_and_javascript_encoded_readiness() {
    let root = fixture();
    let before = std::env::current_dir().unwrap();
    let server = StaticPreviewServer::start(&root, 0, "space +é!()'/*").unwrap();
    assert_ne!(server.port(), 0);
    assert_eq!(
        server.readiness_path(),
        "/__codevalanche-static-preview-readiness/space%20%2B%C3%A9!()'%2F*.txt"
    );
    let response = get(server.port(), server.readiness_path());
    assert!(response.starts_with(b"HTTP/1.1 200 OK\r\n"));
    assert!(response.ends_with("creator-preview:space +é!()'/*".as_bytes()));
    assert_eq!(std::env::current_dir().unwrap(), before);
    assert_eq!(
        fs::read(root.join("index.html")).unwrap(),
        b"synthetic lifecycle fixture"
    );
}

#[test]
fn bind_conflict_does_not_disrupt_the_current_owner() {
    let root = fixture();
    let owner = StaticPreviewServer::start(&root, 0, "owner").unwrap();
    assert!(
        matches!(StaticPreviewServer::start(&root, owner.port(), "other"), Err(error) if error.kind() == std::io::ErrorKind::AddrInUse)
    );
    assert!(get(owner.port(), "/").ends_with(b"synthetic lifecycle fixture"));
}

#[test]
fn explicit_shutdown_is_idempotent_and_releases_the_listener() {
    let root = fixture();
    let mut server = StaticPreviewServer::start(&root, 0, "fixture").unwrap();
    let port = server.port();
    server.shutdown().unwrap();
    server.shutdown().unwrap();
    assert!(TcpStream::connect(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)).is_err());
    let replacement = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)).unwrap();
    drop(replacement);
}

#[test]
fn shutdown_interrupts_incomplete_headers_and_joins_owned_clients() {
    let root = fixture();
    let mut server = StaticPreviewServer::start(&root, 0, "fixture").unwrap();
    let mut client = connect(server.port());
    client.write_all(b"GET / HTTP/1.1\r\nHost:").unwrap();
    // A second completed request proves the listener is running before shutdown.
    assert!(get(server.port(), "/").ends_with(b"synthetic lifecycle fixture"));
    let began = Instant::now();
    server.shutdown().unwrap();
    assert!(began.elapsed() < Duration::from_secs(2));
    let mut byte = [0];
    match client.read(&mut byte) {
        Ok(0) => {}
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted
            ) => {}
        other => panic!("shutdown must close incomplete client: {other:?}"),
    }
}

#[test]
fn accepted_client_can_send_headers_after_another_request_finishes() {
    let root = fixture();
    let server = StaticPreviewServer::start(&root, 0, "fixture").unwrap();
    let mut delayed = connect(server.port());
    // Complete a later connection first, proving the earlier socket was accepted
    // without assuming that TCP connect and the HTTP write happen together.
    assert!(get(server.port(), "/").ends_with(b"synthetic lifecycle fixture"));
    write!(
        delayed,
        "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    let mut response = Vec::new();
    delayed.read_to_end(&mut response).unwrap();
    assert!(response.ends_with(b"synthetic lifecycle fixture"));
}

#[test]
fn drop_releases_the_listener_and_servers_have_independent_lifetimes() {
    let root = fixture();
    let first = StaticPreviewServer::start(&root, 0, "first").unwrap();
    let second = StaticPreviewServer::start(&root, 0, "second").unwrap();
    let port = first.port();
    drop(first);
    assert!(TcpStream::connect(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)).is_err());
    assert!(get(second.port(), second.readiness_path()).ends_with(b"creator-preview:second"));
}

#[test]
fn queued_client_survives_temporary_worker_saturation() {
    let root = fixture();
    let server = StaticPreviewServer::start(&root, 0, "fixture").unwrap();
    let mut held = Vec::new();
    for _ in 0..80 {
        held.push(connect(server.port()));
        std::thread::sleep(Duration::from_millis(10));
    }
    let mut queued = connect(server.port());
    queued
        .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .unwrap();
    std::thread::sleep(Duration::from_millis(50));
    drop(held);
    let mut response = Vec::new();
    queued.read_to_end(&mut response).unwrap();
    assert!(response.ends_with(b"synthetic lifecycle fixture"));
}

#[cfg(unix)]
#[test]
fn root_with_parent_components_serves_the_resolved_directory() {
    let root = fixture();
    fs::create_dir(root.join("child")).unwrap();
    let server = StaticPreviewServer::start(root.join("child/.."), 0, "fixture").unwrap();
    assert!(get(server.port(), "/").ends_with(b"synthetic lifecycle fixture"));
}

#[cfg(unix)]
#[test]
fn root_symlink_then_parent_resolves_physically_before_normalization() {
    let root = fixture();
    let physical = root.join("physical");
    fs::create_dir_all(physical.join("nested")).unwrap();
    fs::write(physical.join("index.html"), b"synthetic physical parent").unwrap();
    std::os::unix::fs::symlink(physical.join("nested"), root.join("alias")).unwrap();
    let server = StaticPreviewServer::start(root.join("alias/.."), 0, "fixture").unwrap();
    assert!(get(server.port(), "/").ends_with(b"synthetic physical parent"));
}
