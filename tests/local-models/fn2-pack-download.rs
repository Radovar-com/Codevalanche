#[test]
#[cfg(windows)]
fn codex_canary_home_binds_the_same_windows_directory_across_dos_and_verbatim_spelling() {
    let (_d, c) = fixture();
    let home = c.user_data.join("harness/codex");
    std::fs::create_dir_all(&home).unwrap();
    let canonical = home.canonicalize().unwrap();
    let dos = canonical
        .to_string_lossy()
        .strip_prefix(r"\\?\")
        .unwrap()
        .to_owned();
    assert!(runtime_packs::canary_home_matches(&dos, &canonical));
    assert!(runtime_packs::canary_home_matches(
        &canonical.to_string_lossy(),
        &home
    ));
    assert!(!runtime_packs::canary_home_matches(
        &c.user_data.to_string_lossy(),
        &canonical
    ));
}
#[test]
fn runtime_pack_failure_cleanup_stays_in_owned_work_tree_and_rejects_links() {
    let (_d, c) = fixture();
    let work = c.user_data.join("work");
    let extracted = work.join("uuid");
    std::fs::create_dir_all(&extracted).unwrap();
    std::fs::write(extracted.join("payload"), b"owned").unwrap();
    assert!(runtime_packs::discard_owned_tree(&extracted, &work));
    assert!(!extracted.exists());
    let other = c.user_data.join("elsewhere");
    std::fs::create_dir_all(&other).unwrap();
    std::fs::write(other.join("keep"), b"keep").unwrap();
    assert!(!runtime_packs::discard_owned_tree(&other, &work));
    assert!(other.join("keep").exists());
    std::fs::create_dir_all(&extracted).unwrap();
    std::fs::hard_link(other.join("keep"), extracted.join("linked")).unwrap();
    assert!(!runtime_packs::discard_owned_tree(&extracted, &work));
    assert!(other.join("keep").exists());
}
#[test]
fn runtime_pack_archive_uses_native_sha512_resume_and_governed_stream_redirects() {
    use crate::HttpStreamResponse;
    use base64::Engine;
    use sha2::{Digest, Sha256, Sha512};
    use std::io::Cursor;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let bytes = (0..256 * 1024).map(|n| (n % 251) as u8).collect::<Vec<_>>();
    let sha256 = format!("{:x}", Sha256::digest(&bytes));
    let sha512 = base64::engine::general_purpose::STANDARD.encode(Sha512::digest(&bytes));
    struct Origin {
        bytes: Vec<u8>,
        calls: AtomicUsize,
    }
    impl HttpTransport for Origin {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            panic!("archive body must stream")
        }
        fn stream(&self, r: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
            assert_eq!(r.purpose, "artifact_download");
            assert_eq!(
                r.headers.get("range").map(String::as_str),
                Some("bytes=65536-")
            );
            let n = self.calls.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                assert_eq!(r.url, "https://github.com/fixture/pack.zip");
                return Ok(HttpStreamResponse {
                    status: 302,
                    headers: BTreeMap::from([(
                        "location".into(),
                        "https://release-assets.githubusercontent.com/fixture.zip".into(),
                    )]),
                    reader: Box::new(Cursor::new(vec![])),
                });
            }
            assert_eq!(
                r.url,
                "https://release-assets.githubusercontent.com/fixture.zip"
            );
            Ok(HttpStreamResponse {
                status: 206,
                headers: BTreeMap::from([
                    (
                        "content-length".into(),
                        (self.bytes.len() - 65536).to_string(),
                    ),
                    (
                        "content-range".into(),
                        format!("bytes 65536-{}/{}", self.bytes.len() - 1, self.bytes.len()),
                    ),
                ]),
                reader: Box::new(Cursor::new(self.bytes[65536..].to_vec())),
            })
        }
    }
    let (_d, mut c) = fixture();
    let origin = Arc::new(Origin {
        bytes: bytes.clone(),
        calls: AtomicUsize::new(0),
    });
    c.transport = origin.clone();
    let root = c
        .user_data
        .join("runtime-packs/work/runtime-pack-downloads/fixture");
    let staging = root.join("staging");
    std::fs::create_dir_all(&staging).unwrap();
    let key = format!(
        "sha512-{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha512::digest(&bytes))
    );
    std::fs::write(staging.join(format!("{key}.part")), &bytes[..65536]).unwrap();
    let path = runtime_packs::download_archive(
        &c,
        "fixture",
        "https://github.com/fixture/pack.zip",
        bytes.len() as u64,
        &sha256,
        &sha512,
        "pack.zip",
    )
    .unwrap();
    assert_eq!(std::fs::read(path).unwrap(), bytes);
    assert_eq!(origin.calls.load(Ordering::SeqCst), 2);
    assert!(!staging.join(format!("{key}.part")).exists());
}
#[test]
fn runtime_pack_archive_quarantines_corrupt_resume_prefix_before_publication() {
    use crate::HttpStreamResponse;
    use base64::Engine;
    use sha2::{Digest, Sha256, Sha512};
    use std::io::Cursor;
    let bytes = b"verified archive fixture".to_vec();
    let sha = format!("{:x}", Sha256::digest(&bytes));
    let sha512 = base64::engine::general_purpose::STANDARD.encode(Sha512::digest(&bytes));
    struct Tail(Vec<u8>);
    impl HttpTransport for Tail {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            panic!("stream only")
        }
        fn stream(&self, r: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
            assert_eq!(r.headers["range"], "bytes=5-");
            Ok(HttpStreamResponse {
                status: 206,
                headers: BTreeMap::from([
                    ("content-length".into(), (self.0.len() - 5).to_string()),
                    (
                        "content-range".into(),
                        format!("bytes 5-{}/{}", self.0.len() - 1, self.0.len()),
                    ),
                ]),
                reader: Box::new(Cursor::new(self.0[5..].to_vec())),
            })
        }
    }
    let (_d, mut c) = fixture();
    c.transport = Arc::new(Tail(bytes.clone()));
    let staging = c
        .user_data
        .join("runtime-packs/work/runtime-pack-downloads/fixture/staging");
    std::fs::create_dir_all(&staging).unwrap();
    let key = format!(
        "sha512-{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha512::digest(&bytes))
    );
    std::fs::write(staging.join(format!("{key}.part")), b"wrong").unwrap();
    let error = runtime_packs::download_archive(
        &c,
        "fixture",
        "https://github.com/fixture/pack.zip",
        bytes.len() as u64,
        &sha,
        &sha512,
        "pack.zip",
    )
    .unwrap_err();
    assert_eq!(error.code, "archive_invalid");
    assert!(!staging.parent().unwrap().join("pack.zip").exists());
    assert!(std::fs::read_dir(staging)
        .unwrap()
        .filter_map(Result::ok)
        .any(|e| e.file_name().to_string_lossy().contains("rejected")));
}
