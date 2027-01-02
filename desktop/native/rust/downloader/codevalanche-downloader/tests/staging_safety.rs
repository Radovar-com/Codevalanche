#![cfg(unix)]

use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use codevalanche_download_protocol::{DownloadRequest, DOWNLOAD_PROTOCOL_VERSION};
use codevalanche_downloader::{run_download, DownloadJob, DownloadOutcome};

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        /// Two tests that start in the same tick of the clock must not share, and remove, one folder.
        static FIXTURES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "codevalanche-staging-safety-{}-{nonce}-{}",
            std::process::id(),
            FIXTURES.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        fs::create_dir(&root).expect("create fixture");
        Self(root)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn assert_staging_swap_during_http_is_refused(resume: bool) {
    let fixture = Fixture::new();
    let outside = fixture.0.join("outside.txt");
    fs::write(&outside, b"ORIGINAL OUTSIDE DATA").expect("outside file");
    let body = b"verified artifact bytes";
    let listener = TcpListener::bind("127.0.0.1:0").expect("local origin");
    listener.set_nonblocking(true).expect("bounded accept");
    let job = DownloadJob::from_request(&DownloadRequest {
        protocol_version: DOWNLOAD_PROTOCOL_VERSION,
        url: format!("http://{}/artifact", listener.local_addr().unwrap()),
        expected_sha256: codevalanche_sha256::sha256_hex(body),
        expected_size_bytes: body.len() as u64,
        staging_dir: fixture.0.join("staging").to_string_lossy().into_owned(),
        destination_path: fixture
            .0
            .join("published.bin")
            .to_string_lossy()
            .into_owned(),
    })
    .expect("valid job");
    let offset = if resume { 5 } else { 0 };
    if resume {
        fs::create_dir_all(&job.staging_dir).expect("staging directory");
        fs::write(job.staging_path(), &body[..offset]).expect("resumable prefix");
    }

    let staging_path = job.staging_path();
    let link_target = outside.clone();
    let server = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(error)
                    if error.kind() == std::io::ErrorKind::WouldBlock
                        && Instant::now() < deadline =>
                {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(error) => panic!("download did not connect in time: {error}"),
            }
        };
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream
            .set_write_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut head = Vec::new();
        let mut byte = [0];
        while !head.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).expect("request head");
            head.extend_from_slice(&byte);
        }
        // Receiving the GET proves run_download already inspected the staging
        // path. Replace it before releasing the HTTP response and destructive open.
        if resume {
            fs::remove_file(&staging_path).expect("remove original prefix");
        }
        std::os::unix::fs::symlink(&link_target, &staging_path).expect("plant staging symlink");
        let response_head = if resume {
            format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {offset}-{}/{}\r\nConnection: close\r\n\r\n",
                body.len() - offset,
                body.len() - 1,
                body.len()
            )
        } else {
            format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            )
        };
        let mut response = response_head.into_bytes();
        response.extend_from_slice(&body[offset..]);
        let _ = stream.write_all(&response);
    });

    let outcome = run_download(&job, &mut |_, _| {});
    server.join().expect("origin completes");
    assert_eq!(
        fs::read(&outside).expect("outside file remains"),
        b"ORIGINAL OUTSIDE DATA",
        "a staging symlink planted during HTTP must not modify outside bytes"
    );
    assert!(
        matches!(outcome, DownloadOutcome::Refused { .. }),
        "{outcome:?}"
    );
    assert!(!job.destination_path.exists());
}

#[test]
fn a_fresh_download_refuses_a_staging_symlink_planted_during_http() {
    assert_staging_swap_during_http_is_refused(false);
}

#[test]
fn a_resumed_download_refuses_a_staging_symlink_planted_during_http() {
    assert_staging_swap_during_http_is_refused(true);
}
