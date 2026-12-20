//! The negative cases. These are the point of the lane: a downloader that only
//! works when everything goes right has no integrity guarantee, it has a happy
//! path.
//!
//! Everything is served from `support::Origin`, a local 127.0.0.1 server this
//! suite fully controls — including how it lies. No network access, no real
//! model host, no multi-gigabyte artifact: truncation, corruption, and offset
//! accounting behave identically at 300 KiB and at 30 GiB, and the tests that
//! need a process to survive being killed need it to be alive for milliseconds,
//! not minutes.
//!
//! Every wait in this file is bounded. A test that hangs is not a red.

mod support;

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use codevalanche_download_protocol::{
    RefusalCode, Sha256Digest, Sha512Digest, StagingDisposition, DOWNLOAD_PROTOCOL_VERSION,
};
use codevalanche_downloader::ExpectedDigest;
use codevalanche_downloader::{run_download, DownloadJob, DownloadOutcome};
use codevalanche_sha256::{sha256_hex, sha512::Sha512};

use support::{artifact_bytes, read_file, Fault, Origin};

const ARTIFACT_BYTES: usize = 300 * 1024;
const CHILD_TIMEOUT: Duration = Duration::from_secs(30);

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(tag: &str) -> Self {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "codevalanche-downloader-{tag}-{}-{stamp}",
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn join(&self, name: &str) -> PathBuf {
        self.path.join(name)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct Fixture {
    _temp: TempDir,
    staging_dir: PathBuf,
    destination: PathBuf,
    body: Vec<u8>,
    digest_hex: String,
}

impl Fixture {
    fn new(tag: &str, len: usize) -> Self {
        let temp = TempDir::new(tag);
        let staging_dir = temp.join("staging");
        let destination = temp.join("published").join("artifact.bin");
        let body = artifact_bytes(len);
        let digest_hex = sha256_hex(&body);
        Self {
            _temp: temp,
            staging_dir,
            destination,
            body,
            digest_hex,
        }
    }

    fn job(&self, url: String) -> DownloadJob {
        DownloadJob {
            url,
            expected_digest: ExpectedDigest::Sha256(
                Sha256Digest::parse(&self.digest_hex).expect("fixture digest"),
            ),
            if_range: None,
            expected_size_bytes: self.body.len() as u64,
            staging_dir: self.staging_dir.clone(),
            destination_path: self.destination.clone(),
        }
    }

    fn staging_path(&self) -> PathBuf {
        self.staging_dir.join(format!("{}.part", self.digest_hex))
    }

    fn quarantined_files(&self) -> Vec<PathBuf> {
        let Ok(entries) = fs::read_dir(&self.staging_dir) else {
            return Vec::new();
        };
        entries
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .map(|name| name.to_string_lossy().contains(".rejected-"))
                    .unwrap_or(false)
            })
            .collect()
    }
}

fn run(job: &DownloadJob) -> DownloadOutcome {
    let mut progress = |_completed: u64, _total: u64| {};
    run_download(job, &mut progress)
}

fn expect_refusal(outcome: DownloadOutcome) -> (RefusalCode, String, StagingDisposition) {
    match outcome {
        DownloadOutcome::Refused {
            code,
            detail,
            staging,
        } => (code, detail, staging),
        DownloadOutcome::Published { path, digest, .. } => {
            panic!("expected a refusal, but the downloader PUBLISHED {path:?} with digest {digest}")
        }
    }
}

/// A published artifact must be observable, complete, and correct — asserted as
/// one thing, because "the file exists" is not the claim.
fn assert_published_bytes_are_the_expected_artifact(destination: &Path, expected: &[u8]) {
    assert!(
        destination.exists(),
        "destination is missing: {}",
        destination.display()
    );
    let published = read_file(destination);
    assert_eq!(published.len(), expected.len(), "published length differs");
    assert!(
        published == expected,
        "published bytes differ from the artifact"
    );
}

// ---------------------------------------------------------------------------
// Positive control — without this, every negative below could pass vacuously
// ---------------------------------------------------------------------------

#[test]
fn positive_control_a_healthy_download_publishes_the_exact_artifact() {
    let fixture = Fixture::new("healthy", ARTIFACT_BYTES);
    let origin = Origin::start(fixture.body.clone(), Fault::None);
    let outcome = run(&fixture.job(origin.url("/artifact.bin")));

    match outcome {
        DownloadOutcome::Published {
            ref path,
            ref digest,
            bytes,
            resumed,
        } => {
            assert_eq!(digest.to_hex(), fixture.digest_hex);
            assert_eq!(bytes, fixture.body.len() as u64);
            assert!(!resumed, "a fresh download must not claim it resumed");
            assert_published_bytes_are_the_expected_artifact(path, &fixture.body);
        }
        other => panic!("expected Published, got {other:?}"),
    }
    assert!(
        !fixture.staging_path().exists(),
        "the .part file must be gone after publication, not copied"
    );
}

#[test]
fn a_sha512_update_download_uses_the_same_verified_publication_witness() {
    let fixture = Fixture::new("sha512-update", ARTIFACT_BYTES);
    let mut hasher = Sha512::new();
    hasher.update(&fixture.body);
    let expected_sha512 = Sha512Digest::from_bytes(hasher.finalize());
    let origin = Origin::start(fixture.body.clone(), Fault::None);
    let mut job = fixture.job(origin.url("/Codevalanche-Setup.exe"));
    job.expected_digest = ExpectedDigest::Sha512(expected_sha512.clone());

    match run(&job) {
        DownloadOutcome::Published { digest, bytes, .. } => {
            // The terminal frame remains compatible and reports an independent
            // SHA-256 over the published bytes, while SHA-512 was the admission
            // predicate that made publication reachable.
            assert_eq!(digest.to_hex(), fixture.digest_hex);
            assert_eq!(bytes, fixture.body.len() as u64);
        }
        other => panic!("SHA-512 update transfer did not publish: {other:?}"),
    }
    assert_published_bytes_are_the_expected_artifact(&fixture.destination, &fixture.body);
    assert!(!fixture
        .staging_dir
        .join(format!("{}.part", expected_sha512.staging_key()))
        .exists());
}

#[test]
fn a_sha512_mismatch_is_quarantined_and_never_published() {
    let fixture = Fixture::new("sha512-mismatch", ARTIFACT_BYTES);
    let expected_sha512 = Sha512Digest::from_bytes([0u8; 64]);
    let origin = Origin::start(fixture.body.clone(), Fault::None);
    let mut job = fixture.job(origin.url("/Codevalanche-Setup.exe"));
    job.expected_digest = ExpectedDigest::Sha512(expected_sha512);

    let (code, detail, staging) = expect_refusal(run(&job));
    assert_eq!(code, RefusalCode::DigestMismatch);
    assert!(detail.contains("sha512 mismatch"), "{detail}");
    assert_eq!(staging, StagingDisposition::Quarantined);
    assert!(!fixture.destination.exists());
}

#[test]
fn a_large_artifact_streams_to_disk_with_bounded_monotonic_progress() {
    const LARGE_ARTIFACT_BYTES: usize = 16 * 1024 * 1024;
    let fixture = Fixture::new("large", LARGE_ARTIFACT_BYTES);
    let origin = Origin::start(fixture.body.clone(), Fault::None);
    let mut progress = Vec::new();

    let outcome = run_download(
        &fixture.job(origin.url("/large-model.gguf")),
        &mut |completed, total| progress.push((completed, total)),
    );

    match outcome {
        DownloadOutcome::Published { bytes, resumed, .. } => {
            assert_eq!(bytes, LARGE_ARTIFACT_BYTES as u64);
            assert!(!resumed);
        }
        other => panic!("large transfer did not publish: {other:?}"),
    }
    assert_published_bytes_are_the_expected_artifact(&fixture.destination, &fixture.body);
    assert!(
        progress.len() > 2,
        "large transfer must report intermediate progress"
    );
    assert!(
        progress.windows(2).all(|pair| pair[0].0 <= pair[1].0),
        "progress moved backwards: {progress:?}"
    );
    assert!(
        progress
            .iter()
            .all(|(completed, total)| *completed <= *total && *total == LARGE_ARTIFACT_BYTES as u64),
        "progress escaped the declared artifact bound"
    );
    assert_eq!(
        progress.last(),
        Some(&(LARGE_ARTIFACT_BYTES as u64, LARGE_ARTIFACT_BYTES as u64))
    );
}

#[test]
fn a_catalog_digest_revision_uses_a_new_partial_namespace_and_cannot_adopt_old_bytes() {
    let fixture = Fixture::new("catalog-revision", ARTIFACT_BYTES);
    let old_body = artifact_bytes(ARTIFACT_BYTES - 1);
    let old_digest = sha256_hex(&old_body);
    let old_partial = fixture.staging_dir.join(format!("{old_digest}.part"));
    fs::create_dir_all(&fixture.staging_dir).expect("staging dir");
    fs::write(&old_partial, &old_body[..80_000]).expect("old catalog partial");

    let origin = Origin::start(fixture.body.clone(), Fault::None);
    let outcome = run(&fixture.job(origin.url("/revised-model.gguf")));

    match outcome {
        DownloadOutcome::Published {
            resumed,
            ref digest,
            ..
        } => {
            assert!(!resumed, "bytes from the old catalog digest were adopted");
            assert_eq!(digest.to_hex(), fixture.digest_hex);
        }
        other => panic!("revised catalog artifact did not publish: {other:?}"),
    }
    assert_published_bytes_are_the_expected_artifact(&fixture.destination, &fixture.body);
    assert_eq!(
        read_file(&old_partial),
        old_body[..80_000],
        "the new revision touched evidence belonging to the old digest"
    );
}

// ---------------------------------------------------------------------------
// NEGATIVE 1 — truncated download
// ---------------------------------------------------------------------------

#[test]
fn negative_1_a_truncated_download_refuses_typed_and_leaves_no_usable_artifact() {
    let fixture = Fixture::new("truncated", ARTIFACT_BYTES);
    let cut_at = 100_000usize;
    let origin = Origin::start(fixture.body.clone(), Fault::TruncateAfter { sent: cut_at });

    let (code, detail, staging) = expect_refusal(run(&fixture.job(origin.url("/artifact.bin"))));

    assert_eq!(code, RefusalCode::TruncatedTransfer, "{detail}");
    assert!(
        !fixture.destination.exists(),
        "a truncated transfer must leave NOTHING usable at the destination"
    );
    // The partial is kept on purpose: it is a resume point. Keeping it grants
    // it no trust — the resume re-hashes it (negative case 3 proves that).
    assert_eq!(staging, StagingDisposition::Retained);
    let partial = read_file(&fixture.staging_path());
    assert_eq!(
        partial.len(),
        cut_at,
        "the partial must hold exactly what arrived"
    );
    assert!(partial[..] == fixture.body[..cut_at]);
}

// NOTE — the ABORTIVE close (RST) flavour of a truncation is deliberately NOT
// pinned here. This origin cannot provoke a reset reliably on Windows loopback
// (SO_LINGER is unstable on the pinned toolchain, and closing with unread
// receive data delivered a graceful FIN in practice), so a test here would be
// asserting coverage it does not have. It is pinned where it genuinely
// reproduces: `tests/codevalanche-rust-downloader-integrity.test.mts`, against a
// node:http origin whose `res.destroy()` does reset the connection. That test
// is what found the classification bug — the reset path originally reported
// `transport_failed` instead of `truncated_transfer`.

#[test]
fn a_truncated_download_resumes_from_the_partial_and_publishes() {
    let fixture = Fixture::new("resume", ARTIFACT_BYTES);
    let cut_at = 100_000usize;

    let broken = Origin::start(fixture.body.clone(), Fault::TruncateAfter { sent: cut_at });
    let (code, _, _) = expect_refusal(run(&fixture.job(broken.url("/artifact.bin"))));
    assert_eq!(code, RefusalCode::TruncatedTransfer);
    drop(broken);

    let healthy = Origin::start(fixture.body.clone(), Fault::None);
    let outcome = run(&fixture.job(healthy.url("/artifact.bin")));
    match outcome {
        DownloadOutcome::Published {
            ref path, resumed, ..
        } => {
            assert!(
                resumed,
                "the second run must report that it RESUMED, not restarted"
            );
            assert_published_bytes_are_the_expected_artifact(path, &fixture.body);
        }
        other => panic!("expected Published, got {other:?}"),
    }
    assert_eq!(
        healthy.request_count(),
        1,
        "the resume must be a single ranged request"
    );
}

// ---------------------------------------------------------------------------
// NEGATIVE 2 — corrupted byte
// ---------------------------------------------------------------------------

#[test]
fn negative_2_a_corrupted_byte_is_caught_quarantined_and_never_published() {
    let fixture = Fixture::new("corrupt", ARTIFACT_BYTES);
    // Length, Content-Length and status are all impeccable. Only the CONTENT is
    // wrong — nothing except the digest can catch this.
    let origin = Origin::start(
        fixture.body.clone(),
        Fault::CorruptByteAt {
            index: ARTIFACT_BYTES / 2,
        },
    );

    let (code, detail, staging) = expect_refusal(run(&fixture.job(origin.url("/artifact.bin"))));

    assert_eq!(code, RefusalCode::DigestMismatch, "{detail}");
    assert!(
        detail.contains(&fixture.digest_hex),
        "the refusal must name the expected digest: {detail}"
    );
    assert!(
        !fixture.destination.exists(),
        "corrupt bytes must never become observable at the destination"
    );
    assert_eq!(staging, StagingDisposition::Quarantined);
    assert!(
        !fixture.staging_path().exists(),
        "the poisoned .part must be moved aside so the next attempt starts clean"
    );
    let quarantined = fixture.quarantined_files();
    assert_eq!(
        quarantined.len(),
        1,
        "expected exactly one quarantined file"
    );
    assert_eq!(
        read_file(&quarantined[0]).len(),
        fixture.body.len(),
        "the evidence must survive intact for diagnosis"
    );
}

#[test]
fn a_quarantined_corrupt_download_self_heals_on_the_next_attempt() {
    // This is the behaviour the shipped TypeScript store lacks: there, a
    // full-size staged artifact that fails its digest is left in place, and
    // every retry re-reads the same poisoned bytes and fails identically until
    // the user explicitly cancels.
    let fixture = Fixture::new("selfheal", ARTIFACT_BYTES);

    let bad = Origin::start(fixture.body.clone(), Fault::CorruptByteAt { index: 7 });
    let (code, _, _) = expect_refusal(run(&fixture.job(bad.url("/artifact.bin"))));
    assert_eq!(code, RefusalCode::DigestMismatch);
    drop(bad);

    let good = Origin::start(fixture.body.clone(), Fault::None);
    match run(&fixture.job(good.url("/artifact.bin"))) {
        DownloadOutcome::Published {
            ref path, resumed, ..
        } => {
            assert!(
                !resumed,
                "the retry must start clean, not resume poisoned bytes"
            );
            assert_published_bytes_are_the_expected_artifact(path, &fixture.body);
        }
        other => panic!("expected Published on the retry, got {other:?}"),
    }
}

#[test]
fn a_fully_staged_but_corrupt_partial_is_refused_without_any_transfer() {
    let fixture = Fixture::new("staged-corrupt", ARTIFACT_BYTES);
    fs::create_dir_all(&fixture.staging_dir).expect("staging dir");
    let mut poisoned = fixture.body.clone();
    poisoned[42] ^= 0xff;
    fs::write(fixture.staging_path(), &poisoned).expect("seed poisoned staging");

    // The origin is honest but must never be contacted: the staged file is
    // already full-length, so the only thing left to do is verify it.
    let origin = Origin::start(fixture.body.clone(), Fault::None);
    let (code, _, staging) = expect_refusal(run(&fixture.job(origin.url("/artifact.bin"))));

    assert_eq!(code, RefusalCode::DigestMismatch);
    assert_eq!(staging, StagingDisposition::Quarantined);
    assert_eq!(
        origin.request_count(),
        0,
        "a complete staged file needs no transfer"
    );
    assert!(!fixture.destination.exists());
}

// ---------------------------------------------------------------------------
// NEGATIVE 3 — resumed download whose earlier part was tampered with
// ---------------------------------------------------------------------------

#[test]
fn negative_3_a_resume_over_a_tampered_prefix_is_still_caught_by_the_final_hash() {
    let fixture = Fixture::new("tampered-prefix", ARTIFACT_BYTES);
    let prefix_len = 120_000usize;
    let tampered_index = 1_234usize;

    // Someone (or something) edited the .part file between runs. The tail that
    // arrives is perfectly honest; a downloader that hashed only the newly
    // downloaded bytes, or that trusted a persisted hasher state, would publish
    // this corrupt artifact.
    fs::create_dir_all(&fixture.staging_dir).expect("staging dir");
    let mut prefix = fixture.body[..prefix_len].to_vec();
    prefix[tampered_index] ^= 0xff;
    fs::write(fixture.staging_path(), &prefix).expect("seed tampered prefix");

    let origin = Origin::start(fixture.body.clone(), Fault::None);
    let (code, detail, staging) = expect_refusal(run(&fixture.job(origin.url("/artifact.bin"))));

    assert_eq!(code, RefusalCode::DigestMismatch, "{detail}");
    assert!(!fixture.destination.exists());
    assert_eq!(staging, StagingDisposition::Quarantined);

    // Prove WHERE the corruption was, so this test cannot pass for the wrong
    // reason: the tail must be byte-identical to the origin's artifact, and the
    // tampered prefix byte must still be the tampered one.
    let quarantined = fixture.quarantined_files();
    assert_eq!(quarantined.len(), 1);
    let staged = read_file(&quarantined[0]);
    assert_eq!(staged.len(), fixture.body.len());
    assert!(
        staged[prefix_len..] == fixture.body[prefix_len..],
        "the resumed tail must be honest — the refusal must come from the prefix"
    );
    assert_eq!(staged[tampered_index], fixture.body[tampered_index] ^ 0xff);
    assert_eq!(
        origin.request_count(),
        1,
        "the resume must have actually happened as a ranged request"
    );
}

// ---------------------------------------------------------------------------
// NEGATIVE 4 — interrupted publication
// ---------------------------------------------------------------------------

struct ChildRun {
    status: Option<std::process::ExitStatus>,
    stdout: String,
}

/// Run the real binary with `request` on stdin, bounded. Returns `status: None`
/// only if the child had to be killed for exceeding the timeout — which is
/// itself a test failure the caller asserts on, never a silent pass.
fn run_binary(request: &str, extra_env: &[(&str, &str)]) -> ChildRun {
    let mut command = Command::new(env!("CARGO_BIN_EXE_codevalanche-downloader"));
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for (key, value) in extra_env {
        command.env(key, value);
    }
    let mut child = command.spawn().expect("spawn codevalanche-downloader");

    {
        let mut stdin = child.stdin.take().expect("child stdin");
        let _ = stdin.write_all(request.as_bytes());
        let _ = stdin.write_all(b"\n");
        let _ = stdin.flush();
        // Dropping closes stdin, which is how the child knows the frame ended.
    }

    let stdout_handle = child.stdout.take().expect("child stdout");
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut buffer = String::new();
        let mut handle = stdout_handle;
        use std::io::Read;
        let _ = handle.read_to_string(&mut buffer);
        let _ = sender.send(buffer);
    });

    let status = wait_bounded(&mut child, CHILD_TIMEOUT);
    let stdout = receiver
        .recv_timeout(Duration::from_secs(5))
        .unwrap_or_default();
    ChildRun { status, stdout }
}

fn wait_bounded(child: &mut Child, timeout: Duration) -> Option<std::process::ExitStatus> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) => {}
            Err(_) => return None,
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        thread::sleep(Duration::from_millis(5));
    }
}

fn request_json(fixture: &Fixture, url: &str) -> String {
    serde_json_line(
        DOWNLOAD_PROTOCOL_VERSION,
        url,
        &fixture.digest_hex,
        fixture.body.len() as u64,
        &fixture.staging_dir,
        &fixture.destination,
    )
}

fn serde_json_line(
    version: u32,
    url: &str,
    digest: &str,
    size: u64,
    staging: &Path,
    destination: &Path,
) -> String {
    format!(
        r#"{{"type":"download","protocolVersion":{version},"url":{url},"expectedSha256":{digest},"expectedSizeBytes":{size},"stagingDir":{staging},"destinationPath":{destination}}}"#,
        url = json_string(url),
        digest = json_string(digest),
        staging = json_string(&staging.to_string_lossy()),
        destination = json_string(&destination.to_string_lossy()),
    )
}

fn json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

#[test]
fn negative_4_a_publication_interrupted_after_verification_leaves_nothing_half_written() {
    let fixture = Fixture::new("interrupted-publish", ARTIFACT_BYTES);
    let origin = Origin::start(fixture.body.clone(), Fault::None);
    let url = origin.url("/artifact.bin");

    // The crash is aimed at the exact window that matters: bytes fully
    // downloaded, digest already verified, publication not yet performed.
    let crashed = run_binary(
        &request_json(&fixture, &url),
        &[("CODEVALANCHE_DOWNLOADER_TEST_CRASH_BEFORE_PUBLISH", "1")],
    );
    let status = crashed
        .status
        .expect("the crash run must terminate, not hang");
    assert!(
        !status.success(),
        "an aborted publication must not report success: {status:?}"
    );
    assert!(
        !fixture.destination.exists(),
        "an interrupted publication left an artifact at the destination"
    );
    assert!(
        !crashed.stdout.contains("\"published\""),
        "no published frame may be emitted for an interrupted publication: {}",
        crashed.stdout
    );

    // The verified bytes are still staged — so recovery is a rename, not a
    // re-download — and the second run publishes them.
    let staged = read_file(&fixture.staging_path());
    assert_eq!(staged.len(), fixture.body.len());
    assert_eq!(sha256_hex(&staged), fixture.digest_hex);

    let recovered = run_binary(&request_json(&fixture, &url), &[]);
    let status = recovered.status.expect("the recovery run must terminate");
    assert!(
        status.success(),
        "recovery run failed: {}",
        recovered.stdout
    );
    assert!(
        recovered.stdout.contains("\"published\""),
        "{}",
        recovered.stdout
    );
    assert_published_bytes_are_the_expected_artifact(&fixture.destination, &fixture.body);
}

#[test]
fn killing_the_downloader_at_arbitrary_moments_never_exposes_a_partial_artifact() {
    // The deterministic test above aims the interruption at the publication
    // window. This one aims nowhere in particular, repeatedly: whatever the
    // process was doing when it died, the destination is either absent or the
    // complete verified artifact. Never a prefix.
    let big = 6 * 1024 * 1024;
    let mut observed_published = 0usize;
    for iteration in 0..12u64 {
        let fixture = Fixture::new(&format!("kill-{iteration}"), big);
        let origin = Origin::start(fixture.body.clone(), Fault::None);
        let request = request_json(&fixture, &origin.url("/artifact.bin"));

        let mut child = Command::new(env!("CARGO_BIN_EXE_codevalanche-downloader"))
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn codevalanche-downloader");
        {
            let mut stdin = child.stdin.take().expect("child stdin");
            let _ = stdin.write_all(request.as_bytes());
            let _ = stdin.write_all(b"\n");
        }

        // Spread the kill across the whole run, so some iterations land during
        // transfer, some during verification, and some after the process has
        // already finished (which is a valid outcome, not a skipped case).
        thread::sleep(Duration::from_millis(2 + iteration * 30));
        let _ = child.kill();
        let status = wait_bounded(&mut child, Duration::from_secs(10));
        assert!(
            status.is_some(),
            "iteration {iteration}: child had to be force-killed"
        );

        if fixture.destination.exists() {
            observed_published += 1;
            assert_published_bytes_are_the_expected_artifact(&fixture.destination, &fixture.body);
        }
    }
    // Recorded, not asserted: how many kills landed after publication depends on
    // machine speed, and asserting it would make this test flaky. But a run
    // where NONE of them published has only ever exercised the "destination
    // absent" half, so the print below is what keeps this honest rather than
    // silently degenerating.
    println!("iterations that had already published when killed: {observed_published}/12");

    // Deterministic coverage of the other half, so this test is never reduced
    // to "the destination is always missing": one un-killed run must publish
    // the exact artifact.
    let fixture = Fixture::new("kill-control", big);
    let origin = Origin::start(fixture.body.clone(), Fault::None);
    let control = run_binary(&request_json(&fixture, &origin.url("/artifact.bin")), &[]);
    assert_eq!(
        control.status.expect("control run must terminate").code(),
        Some(0),
        "{}",
        control.stdout
    );
    assert_published_bytes_are_the_expected_artifact(&fixture.destination, &fixture.body);
}

// ---------------------------------------------------------------------------
// Hostile origin behaviours
// ---------------------------------------------------------------------------

#[test]
fn an_origin_that_lies_about_content_range_is_refused_before_a_byte_is_appended() {
    let fixture = Fixture::new("lying-range", ARTIFACT_BYTES);
    let prefix_len = 50_000usize;
    fs::create_dir_all(&fixture.staging_dir).expect("staging dir");
    fs::write(fixture.staging_path(), &fixture.body[..prefix_len]).expect("seed prefix");

    let origin = Origin::start(fixture.body.clone(), Fault::LyingContentRange);
    let (code, detail, _) = expect_refusal(run(&fixture.job(origin.url("/artifact.bin"))));

    assert_eq!(code, RefusalCode::ContentRangeInvalid, "{detail}");
    assert!(!fixture.destination.exists());
    assert_eq!(
        read_file(&fixture.staging_path()).len(),
        prefix_len,
        "a refused range must not have appended anything"
    );
}

#[test]
fn an_origin_that_ignores_the_range_restarts_from_zero_rather_than_appending() {
    let fixture = Fixture::new("ignored-range", ARTIFACT_BYTES);
    let prefix_len = 50_000usize;
    fs::create_dir_all(&fixture.staging_dir).expect("staging dir");
    // Seed a WRONG prefix. If the downloader appended the ignored-range body to
    // it, the result would be both overlong and corrupt.
    fs::write(fixture.staging_path(), vec![0xAAu8; prefix_len]).expect("seed prefix");

    let origin = Origin::start(fixture.body.clone(), Fault::IgnoreRange);
    match run(&fixture.job(origin.url("/artifact.bin"))) {
        DownloadOutcome::Published {
            ref path, resumed, ..
        } => {
            assert!(
                !resumed,
                "a 200 answer to a range request is a restart, not a resume"
            );
            assert_published_bytes_are_the_expected_artifact(path, &fixture.body);
        }
        other => panic!("expected Published, got {other:?}"),
    }
}

#[test]
fn an_origin_sending_more_bytes_than_it_declared_is_refused() {
    let fixture = Fixture::new("oversize", ARTIFACT_BYTES);
    let origin = Origin::start(fixture.body.clone(), Fault::OversizeBy { extra: 4096 });
    let (code, detail, _) = expect_refusal(run(&fixture.job(origin.url("/artifact.bin"))));
    assert_eq!(code, RefusalCode::OversizeBody, "{detail}");
    assert!(!fixture.destination.exists());
}

#[test]
fn a_chunked_response_is_refused_because_byte_offsets_would_be_a_guess() {
    let fixture = Fixture::new("chunked", ARTIFACT_BYTES);
    let origin = Origin::start(fixture.body.clone(), Fault::Chunked);
    let (code, detail, _) = expect_refusal(run(&fixture.job(origin.url("/artifact.bin"))));
    assert_eq!(code, RefusalCode::UnsupportedEncoding, "{detail}");
    assert!(!fixture.destination.exists());
}

#[test]
fn a_server_error_is_a_typed_refusal_not_an_empty_artifact() {
    let fixture = Fixture::new("500", ARTIFACT_BYTES);
    let origin = Origin::start(fixture.body.clone(), Fault::ServerError);
    let (code, detail, _) = expect_refusal(run(&fixture.job(origin.url("/artifact.bin"))));
    assert_eq!(code, RefusalCode::HttpStatusUnexpected, "{detail}");
    assert!(!fixture.destination.exists());
}

#[test]
fn an_occupied_destination_is_refused_rather_than_overwritten() {
    let fixture = Fixture::new("occupied", ARTIFACT_BYTES);
    fs::create_dir_all(fixture.destination.parent().expect("parent")).expect("dest dir");
    fs::write(&fixture.destination, b"an artifact somebody else published").expect("seed dest");

    let origin = Origin::start(fixture.body.clone(), Fault::None);
    let (code, detail, _) = expect_refusal(run(&fixture.job(origin.url("/artifact.bin"))));

    assert_eq!(code, RefusalCode::DestinationOccupied, "{detail}");
    assert_eq!(
        read_file(&fixture.destination),
        b"an artifact somebody else published".to_vec(),
        "the pre-existing artifact must be untouched"
    );
    assert_eq!(
        origin.request_count(),
        0,
        "the refusal must precede any transport"
    );
}

fn assert_a_staging_hard_link_never_modifies_other_files(prefix_len: usize, fault: Fault) {
    let fixture = Fixture::new("staging-hard-link", 32);
    fs::create_dir_all(&fixture.staging_dir).expect("staging directory");
    let outside = fixture._temp.join("outside.bin");
    let original = &fixture.body[..prefix_len];
    fs::write(&outside, original).expect("outside file");
    fs::hard_link(&outside, fixture.staging_path()).expect("alias outside file as staging");
    let origin = Origin::start(fixture.body.clone(), fault);

    let outcome = run(&fixture.job(origin.url("/artifact.bin")));

    assert_eq!(read_file(&outside), original,
        "a downloader must not truncate or append through a staging hard link");
    let (code, detail, _) = expect_refusal(outcome);
    assert_eq!(code, RefusalCode::StorageFailed, "{detail}");
    assert_eq!(read_file(&fixture.staging_path()), original);
    assert!(!fixture.destination.exists());
    assert_eq!(origin.request_count(), 1, "the refusal checks the file opened after HTTP");
}

#[test]
fn a_fresh_download_refuses_a_staging_hard_link_before_writing() {
    assert_a_staging_hard_link_never_modifies_other_files(0, Fault::None);
}

#[test]
fn a_resumed_download_refuses_a_staging_hard_link_before_writing() {
    assert_a_staging_hard_link_never_modifies_other_files(8, Fault::None);
}

#[test]
fn an_ignored_range_refuses_a_staging_hard_link_before_truncating() {
    assert_a_staging_hard_link_never_modifies_other_files(8, Fault::IgnoreRange);
}

#[test]
fn a_staged_partial_larger_than_the_artifact_is_quarantined_not_truncated() {
    let fixture = Fixture::new("overlong-partial", ARTIFACT_BYTES);
    fs::create_dir_all(&fixture.staging_dir).expect("staging dir");
    fs::write(fixture.staging_path(), vec![0u8; ARTIFACT_BYTES + 1]).expect("seed overlong");

    let origin = Origin::start(fixture.body.clone(), Fault::None);
    let (code, detail, staging) = expect_refusal(run(&fixture.job(origin.url("/artifact.bin"))));

    assert_eq!(code, RefusalCode::StagingArtifactInvalid, "{detail}");
    assert_eq!(staging, StagingDisposition::Quarantined);
    assert_eq!(origin.request_count(), 0);
}

// ---------------------------------------------------------------------------
// Contract surface, exercised through the real binary
// ---------------------------------------------------------------------------

#[test]
fn the_binary_refuses_an_unsupported_protocol_version_as_a_typed_fatal() {
    let fixture = Fixture::new("bad-version", ARTIFACT_BYTES);
    let origin = Origin::start(fixture.body.clone(), Fault::None);
    let frame = serde_json_line(
        DOWNLOAD_PROTOCOL_VERSION + 1,
        &origin.url("/artifact.bin"),
        &fixture.digest_hex,
        fixture.body.len() as u64,
        &fixture.staging_dir,
        &fixture.destination,
    );

    let run = run_binary(&frame, &[]);
    let status = run.status.expect("must terminate");
    assert_eq!(
        status.code(),
        Some(2),
        "a fatal must exit 2: {}",
        run.stdout
    );
    assert!(
        run.stdout
            .contains(r#""code":"protocol_version_unsupported""#),
        "{}",
        run.stdout
    );
    assert!(!fixture.destination.exists());
    assert!(
        !fixture.staging_dir.exists(),
        "a fatal must touch nothing on disk"
    );
    assert_eq!(origin.request_count(), 0);
}

#[test]
fn the_binary_refuses_a_request_with_no_digest_as_a_typed_fatal() {
    let fixture = Fixture::new("no-digest", ARTIFACT_BYTES);
    let origin = Origin::start(fixture.body.clone(), Fault::None);
    let frame = serde_json_line(
        DOWNLOAD_PROTOCOL_VERSION,
        &origin.url("/artifact.bin"),
        "",
        fixture.body.len() as u64,
        &fixture.staging_dir,
        &fixture.destination,
    );

    let run = run_binary(&frame, &[]);
    assert_eq!(run.status.expect("must terminate").code(), Some(2));
    assert!(
        run.stdout.contains(r#""code":"digest_missing""#),
        "{}",
        run.stdout
    );
    assert!(!fixture.destination.exists());
    assert_eq!(origin.request_count(), 0);
}

#[test]
fn the_binary_publishes_and_reports_the_digest_of_the_bytes_it_published() {
    let fixture = Fixture::new("binary-happy", ARTIFACT_BYTES);
    let origin = Origin::start(fixture.body.clone(), Fault::None);
    let run = run_binary(&request_json(&fixture, &origin.url("/artifact.bin")), &[]);

    assert_eq!(
        run.status.expect("must terminate").code(),
        Some(0),
        "{}",
        run.stdout
    );
    let terminal = run.stdout.lines().last().unwrap_or_default();
    assert!(terminal.contains(r#""type":"published""#), "{terminal}");
    assert!(terminal.contains(&fixture.digest_hex), "{terminal}");
    assert_published_bytes_are_the_expected_artifact(&fixture.destination, &fixture.body);
}

#[test]
fn the_binary_reports_a_corrupt_download_as_a_typed_refusal_with_exit_code_one() {
    let fixture = Fixture::new("binary-corrupt", ARTIFACT_BYTES);
    let origin = Origin::start(fixture.body.clone(), Fault::CorruptByteAt { index: 99 });
    let run = run_binary(&request_json(&fixture, &origin.url("/artifact.bin")), &[]);

    assert_eq!(
        run.status.expect("must terminate").code(),
        Some(1),
        "{}",
        run.stdout
    );
    let terminal = run.stdout.lines().last().unwrap_or_default();
    assert!(
        terminal.contains(r#""code":"digest_mismatch""#),
        "{terminal}"
    );
    assert!(
        terminal.contains(r#""staging":"quarantined""#),
        "{terminal}"
    );
    assert!(!fixture.destination.exists());
}

// ---------------------------------------------------------------------------
// Source pins — these guard properties no runtime assertion can observe
// ---------------------------------------------------------------------------

fn crate_source(relative: &str) -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(relative);
    fs::read_to_string(&path).unwrap_or_else(|error| panic!("read {}: {error}", path.display()))
}

#[test]
fn the_fault_injection_hook_can_do_nothing_but_abort() {
    let source = crate_source("src/lib.rs");
    let body = source
        .split("fn test_only_crash_before_publish() {")
        .nth(1)
        .and_then(|rest| rest.split("\n}").next())
        .expect("the hook function must exist");
    let statements: Vec<&str> = body
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("//"))
        .collect();
    assert_eq!(
        statements,
        vec![
            "if std::env::var_os(TEST_CRASH_BEFORE_PUBLISH_ENV).is_some() {",
            "std::process::abort();",
            "}",
        ],
        "the crash hook grew a branch that does something other than abort: {statements:?}"
    );

    // And it is the ONLY place this crate reads the environment at all, so no
    // second, less disciplined hook can be introduced unnoticed.
    let env_reads = source.matches("std::env::").count();
    assert_eq!(
        env_reads, 1,
        "codevalanche-downloader gained another environment read"
    );
}

#[test]
fn publication_is_reachable_only_through_the_verified_artifact_witness() {
    let source = crate_source("src/lib.rs");
    assert!(
        source.contains("fn publish(verified: VerifiedArtifact, destination: &Path)"),
        "publish must consume the witness by value"
    );
    // Atomic, non-replacing publication must happen in exactly one place.
    assert_eq!(
        source
            .matches("publication::rename_no_replace(verified.staging_path(), destination)")
            .count(),
        1,
        "there must be exactly one publication site"
    );

    let verify_source = crate_source("src/verify.rs");
    let constructions = verify_source.matches("Ok(VerifiedArtifact {").count();
    assert_eq!(
        constructions, 1,
        "VerifiedArtifact must have exactly one construction site, inside the verifier"
    );
    for field in [
        "staging_path: PathBuf",
        "sha256_digest: Sha256Digest",
        "bytes: u64",
    ] {
        assert!(
            verify_source.contains(&format!("    {field},")),
            "VerifiedArtifact field {field} must stay private (no `pub`)"
        );
    }
}
