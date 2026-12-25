//! Fake release server and temp directories only; no real network.
use super::*;
#[path = "../../../../../tests/git/l8-fake-http.rs"]
mod fake_http;
use fake_http::{Req, Resp, Server};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

const ASSET: &str = "codex-x86_64-pc-windows-msvc.exe";

fn sha(bytes: &[u8]) -> String {
    let mut context = Context::new(&SHA256);
    context.update(bytes);
    hex(context.finish().as_ref())
}
fn source(server: &Server) -> ReleaseSource {
    ReleaseSource {
        api_url: format!("{}/api/latest", server.address),
        download_prefix: format!("{}/openai/codex/releases/download/", server.address),
        trusted_hosts: vec!["127.0.0.1".into()],
        trusted_suffix: None,
        https_only: false,
    }
}
fn probe(path: &Path) -> Result<String, String> {
    fs::read_to_string(path)
        .map(|text| text.trim().to_owned())
        .map_err(|_| "cli_update_version_probe_failed".to_string())
}
fn soon() -> Instant {
    Instant::now() + Duration::from_secs(20)
}

/// A release server: `release` is the API answer builder, `files` maps a path to a body.
struct Release {
    server: Server,
    served: Arc<Mutex<Vec<String>>>,
}
fn release(
    tag: &str,
    assets: Vec<(&'static str, Vec<u8>, Option<String>)>,
    tweak: impl Fn(&mut Value) + Send + Sync + 'static,
) -> Release {
    let served = Arc::new(Mutex::new(vec![]));
    let tag = tag.to_owned();
    let bodies: Vec<(&'static str, Vec<u8>, Option<String>)> = assets;
    let seen = served.clone();
    let server = Server::start(move |request: &Req| {
        seen.lock().unwrap().push(request.target.clone());
        let base = format!("http://{}", request.headers["host"]);
        if request.path() == "/api/latest" {
            let mut listing = vec![];
            for (name, body, digest) in &bodies {
                let mut entry = json!({"name":name,"size":body.len(),"browser_download_url":format!("{base}/openai/codex/releases/download/{tag}/{name}")});
                if let Some(digest) = digest {
                    entry["digest"] = json!(digest);
                }
                listing.push(entry);
            }
            let mut release = json!({"tag_name":tag,"draft":false,"prerelease":false,"assets":listing});
            tweak(&mut release);
            return Resp::json(200, release);
        }
        for (name, body, _) in &bodies {
            if request.path() == format!("/openai/codex/releases/download/{tag}/{name}") {
                return Resp::bytes(200, body.clone());
            }
        }
        Resp::json(404, json!({}))
    });
    Release { server, served }
}
fn program(version: &str) -> Vec<u8> {
    version.as_bytes().to_vec()
}

#[test]
fn a_release_asset_is_downloaded_checked_against_its_published_digest_and_staged() {
    let body = program("0.46.0");
    let remote = release("rust-v0.46.0", vec![(ASSET, body.clone(), Some(format!("sha256:{}", sha(&body))))], |_| {});
    let staged = fetch_release(&source(&remote.server), WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon()).unwrap();
    assert_eq!(staged.version, "0.46.0");
    assert_eq!(fs::read(&staged.program).unwrap(), body);
    assert_eq!(staged.sha256, sha(&body));
    let requests = remote.server.requests();
    assert_eq!(requests[0].path(), "/api/latest");
    assert_eq!(requests[0].headers["accept"].split(',').next().unwrap(), "application/vnd.github+json");
    assert_eq!(requests[1].path(), format!("/openai/codex/releases/download/rust-v0.46.0/{ASSET}"));
    assert!(requests.iter().all(|r| !r.headers.contains_key("authorization")));
}

#[test]
fn a_digest_or_size_that_disagrees_with_the_release_is_refused_and_leaves_nothing() {
    let body = program("0.46.0");
    // A wrong digest.
    let remote = release("rust-v0.46.0", vec![(ASSET, body.clone(), Some(format!("sha256:{}", sha(b"other"))))], |_| {});
    assert_eq!(
        fetch_release(&source(&remote.server), WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon()).unwrap_err(),
        "cli_update_package_digest_mismatch"
    );
    // A malformed digest.
    let remote = release("rust-v0.46.0", vec![(ASSET, body.clone(), Some("md5:abc".into()))], |_| {});
    assert_eq!(
        fetch_release(&source(&remote.server), WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon()).unwrap_err(),
        "cli_update_package_digest_mismatch"
    );
    // The API promises more bytes than the download carries.
    let longer = body.len() + 10;
    let remote = release("rust-v0.46.0", vec![(ASSET, body.clone(), None)], move |release| {
        release["assets"][0]["size"] = json!(longer)
    });
    assert_eq!(
        fetch_release(&source(&remote.server), WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon()).unwrap_err(),
        "cli_update_package_digest_mismatch"
    );
    // And fewer.
    let shorter = body.len() - 2;
    let remote = release("rust-v0.46.0", vec![(ASSET, body.clone(), None)], move |release| {
        release["assets"][0]["size"] = json!(shorter)
    });
    assert_eq!(
        fetch_release(&source(&remote.server), WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon()).unwrap_err(),
        "cli_update_package_digest_mismatch"
    );
}

#[test]
fn a_published_checksum_file_stands_in_for_a_missing_digest() {
    let body = program("0.46.0");
    let checksum = format!("{}  {ASSET}\n", sha(&body)).into_bytes();
    let remote = release(
        "rust-v0.46.0",
        vec![(ASSET, body.clone(), None), ("codex-x86_64-pc-windows-msvc.exe.sha256", checksum, None)],
        |_| {},
    );
    assert!(fetch_release(&source(&remote.server), WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon()).is_ok());
    let wrong = release(
        "rust-v0.46.0",
        vec![(ASSET, body, None), ("codex-x86_64-pc-windows-msvc.exe.sha256", format!("{}  {ASSET}\n", sha(b"x")).into_bytes(), None)],
        |_| {},
    );
    assert_eq!(
        fetch_release(&source(&wrong.server), WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon()).unwrap_err(),
        "cli_update_package_digest_mismatch"
    );
}

fn zip_of(entries: &[(&str, &[u8])]) -> Vec<u8> {
    use std::io::Write as _;
    let mut out = std::io::Cursor::new(vec![]);
    {
        let mut writer = zip::ZipWriter::new(&mut out);
        for (name, body) in entries {
            writer
                .start_file(*name, zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored))
                .unwrap();
            writer.write_all(body).unwrap();
        }
        writer.finish().unwrap();
    }
    out.into_inner()
}

#[test]
fn an_archive_asset_yields_only_the_named_program_and_never_an_entry_path() {
    let archive = zip_of(&[("../evil.txt", b"x"), ("nested/dir/codex-x86_64-pc-windows-msvc.exe", b"0.46.0")]);
    let remote = release(
        "rust-v0.46.0",
        vec![("codex-x86_64-pc-windows-msvc.exe.zip", archive.clone(), Some(format!("sha256:{}", sha(&archive))))],
        |_| {},
    );
    let staged = fetch_release(&source(&remote.server), WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon()).unwrap();
    assert_eq!(fs::read(&staged.program).unwrap(), b"0.46.0");
    assert_eq!(staged.program.file_name().unwrap(), "codex.exe");
    // An archive without the program is refused.
    let empty = zip_of(&[("README.txt", b"hello")]);
    let remote = release("rust-v0.46.0", vec![("codex-x86_64-pc-windows-msvc.exe.zip", empty, None)], |_| {});
    assert_eq!(
        fetch_release(&source(&remote.server), WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon()).unwrap_err(),
        "payload_invalid"
    );
    // Bytes that are no archive at all.
    let remote = release("rust-v0.46.0", vec![("codex-x86_64-pc-windows-msvc.exe.zip", b"not a zip".to_vec(), None)], |_| {});
    assert_eq!(
        fetch_release(&source(&remote.server), WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon()).unwrap_err(),
        "archive_invalid"
    );
}

#[test]
fn drafts_prereleases_foreign_assets_and_foreign_urls_are_not_qualified() {
    let body = program("0.46.0");
    for (tweak, expected) in [
        (Box::new(|r: &mut Value| r["draft"] = json!(true)) as Box<dyn Fn(&mut Value) + Send + Sync>, "cli_update_package_not_qualified"),
        (Box::new(|r: &mut Value| r["prerelease"] = json!(true)), "cli_update_package_not_qualified"),
        (Box::new(|r: &mut Value| r["tag_name"] = json!("nightly")), "cli_update_package_not_qualified"),
        (
            Box::new(|r: &mut Value| r["assets"][0]["browser_download_url"] = json!("http://127.0.0.1:1/elsewhere/codex.exe")),
            "cli_update_package_not_qualified",
        ),
        (Box::new(|r: &mut Value| r["assets"][0]["size"] = json!(0)), "cli_update_package_not_qualified"),
        (Box::new(|r: &mut Value| r["assets"] = json!([])), "cli_update_package_tarball_unavailable"),
    ] {
        let remote = release("rust-v0.46.0", vec![(ASSET, body.clone(), None)], move |r| tweak(r));
        assert_eq!(
            fetch_release(&source(&remote.server), WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon()).unwrap_err(),
            expected
        );
    }
    // Another platform's asset is not this platform's.
    let remote = release("rust-v0.46.0", vec![("codex-aarch64-apple-darwin.tar.gz", body, None)], |_| {});
    assert_eq!(
        fetch_release(&source(&remote.server), WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon()).unwrap_err(),
        "cli_update_package_tarball_unavailable"
    );
}

#[test]
fn redirects_stay_on_trusted_hosts_and_a_stall_ends_at_the_deadline() {
    let body = program("0.46.0");
    let digest = format!("sha256:{}", sha(&body));
    let target = body.clone();
    // The asset URL redirects to another path on the trusted host: followed.
    let remote = Server::start(move |r: &Req| {
        let base = format!("http://{}", r.headers["host"]);
        match r.path() {
            "/api/latest" => Resp::json(200, json!({"tag_name":"v0.46.0","assets":[{"name":ASSET,"size":target.len(),"digest":digest,"browser_download_url":format!("{base}/openai/codex/releases/download/v0.46.0/{ASSET}")}]})),
            p if p.ends_with(ASSET) => Resp { status: 302, headers: vec![("location".into(), format!("{base}/cdn/blob"))], body: vec![], delay: Duration::ZERO },
            "/cdn/blob" => Resp::bytes(200, target.clone()),
            _ => Resp::json(404, json!({})),
        }
    });
    assert!(fetch_release(&source(&remote), WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon()).is_ok());
    // The same redirect to a host that is not trusted is never followed.
    let target = body.clone();
    let remote = Server::start(move |r: &Req| {
        let base = format!("http://{}", r.headers["host"]);
        match r.path() {
            "/api/latest" => Resp::json(200, json!({"tag_name":"v0.46.0","assets":[{"name":ASSET,"size":target.len(),"browser_download_url":format!("{base}/openai/codex/releases/download/v0.46.0/{ASSET}")}]})),
            p if p.ends_with(ASSET) => Resp { status: 302, headers: vec![("location".into(), "http://localhost:9/blob".into())], body: vec![], delay: Duration::ZERO },
            _ => Resp::json(404, json!({})),
        }
    });
    assert_eq!(
        fetch_release(&source(&remote), WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon()).unwrap_err(),
        "cli_update_package_tarball_unavailable"
    );
    // A server that never answers in time.
    let target = body.clone();
    let remote = Server::start(move |r: &Req| {
        let base = format!("http://{}", r.headers["host"]);
        if r.path() == "/api/latest" {
            Resp::json(200, json!({"tag_name":"v0.46.0","assets":[{"name":ASSET,"size":target.len(),"browser_download_url":format!("{base}/openai/codex/releases/download/v0.46.0/{ASSET}")}]}))
        } else {
            Resp::bytes(200, target.clone()).delayed(Duration::from_secs(5))
        }
    });
    assert_eq!(
        fetch_release(&source(&remote), WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, Instant::now() + Duration::from_millis(600)).unwrap_err(),
        "cli_update_command_timeout"
    );
    // Nothing listens at all.
    let dead = ReleaseSource { api_url: "http://127.0.0.1:1/api".into(), ..source(&remote) };
    assert_eq!(fetch_release(&dead, WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon()).unwrap_err(), "cli_update_download_failed");
}

#[test]
fn the_official_source_trusts_only_github_over_https() {
    let official = ReleaseSource::official();
    for (url, trusted) in [
        ("https://github.com/openai/codex/releases/download/v1/x", true),
        ("https://api.github.com/repos/openai/codex/releases/latest", true),
        ("https://objects.githubusercontent.com/blob", true),
        ("https://release-assets.githubusercontent.com/blob", true),
        ("http://github.com/x", false),
        ("https://github.com.evil.example/x", false),
        ("https://evilgithubusercontent.com/x", false),
        ("https://user:pass@github.com/x", false),
    ] {
        assert_eq!(official.trusts(&reqwest::Url::parse(url).unwrap()), trusted, "{url}");
    }
    assert!(official.download_prefix.starts_with("https://github.com/openai/codex/"));
}

#[test]
fn release_tags_name_versions_the_way_the_project_spells_them() {
    assert_eq!(release_version("rust-v0.46.0").as_deref(), Some("0.46.0"));
    assert_eq!(release_version("v1.2.3").as_deref(), Some("1.2.3"));
    assert_eq!(release_version("1.2.3-beta.1").as_deref(), Some("1.2.3-beta.1"));
    assert_eq!(release_version("latest"), None);
    assert_eq!(release_version(""), None);
}

fn installed(dir: &Path, version: &str) -> PathBuf {
    let target = dir.join("codex.exe");
    fs::write(&target, version).unwrap();
    target
}

#[test]
fn a_newer_release_replaces_the_program_keeps_the_previous_one_and_leaves_no_litter() {
    let body = program("0.46.0");
    let remote = release("rust-v0.46.0", vec![(ASSET, body.clone(), Some(format!("sha256:{}", sha(&body))))], |_| {});
    let temp = tempfile::tempdir().unwrap();
    let bin = temp.path().join("bin");
    fs::create_dir(&bin).unwrap();
    let target = installed(&bin, "0.45.0");
    let previous = temp.path().join("state/harnesses/previous/codex");
    let answer = run_release_update(&source(&remote.server), &target, &previous, WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon(), &probe).unwrap();
    assert_eq!((answer.before_version.as_str(), answer.after_version.as_str()), ("0.45.0", "0.46.0"));
    assert_eq!(fs::read(&target).unwrap(), body);
    assert_eq!(fs::read(previous.join("codex.exe")).unwrap(), b"0.45.0");
    let record: CodexPrevious = serde_json::from_slice(&fs::read(previous.join("previous.json")).unwrap()).unwrap();
    assert_eq!(record.version, "0.45.0");
    assert_eq!(record.sha256, sha(b"0.45.0"));
    // Only the program is left beside itself.
    assert_eq!(fs::read_dir(&bin).unwrap().count(), 1);
}

#[test]
fn an_equal_or_older_release_changes_nothing() {
    let body = program("0.46.0");
    let remote = release("rust-v0.46.0", vec![(ASSET, body, None)], |_| {});
    for current in ["0.46.0", "0.47.0"] {
        let temp = tempfile::tempdir().unwrap();
        let target = installed(temp.path(), current);
        let previous = temp.path().join("previous");
        assert_eq!(
            run_release_update(&source(&remote.server), &target, &previous, WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon(), &probe).unwrap_err(),
            "cli_update_version_unchanged"
        );
        assert_eq!(fs::read_to_string(&target).unwrap(), current);
        assert!(!previous.exists());
    }
}

#[test]
fn a_program_that_does_not_report_the_released_version_is_put_back() {
    let temp = tempfile::tempdir().unwrap();
    let target = installed(temp.path(), "0.45.0");
    let previous = temp.path().join("previous");
    let staging = tempfile::tempdir().unwrap();
    let program_path = staging.path().join("codex.exe");
    fs::write(&program_path, "0.99.9").unwrap();
    let staged = StagedCodex {
        version: "0.46.0".into(),
        sha256: sha(b"0.99.9"),
        program: program_path,
        _staging: staging,
    };
    assert_eq!(
        replace_program(&target, &staged, &previous, "0.45.0", &probe).unwrap_err(),
        "cli_update_command_failed"
    );
    assert_eq!(fs::read_to_string(&target).unwrap(), "0.45.0");
    assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 2, "only the program and the previous copy remain");
    // A probe that cannot run is the same failure.
    let fails = |_: &Path| -> Result<String, String> { Err("cli_update_version_probe_failed".into()) };
    assert_eq!(replace_program(&target, &staged, &previous, "0.45.0", &fails).unwrap_err(), "cli_update_command_failed");
    assert_eq!(fs::read_to_string(&target).unwrap(), "0.45.0");
}

#[test]
fn a_staged_program_that_changed_after_verification_is_never_installed() {
    let temp = tempfile::tempdir().unwrap();
    let target = installed(temp.path(), "0.45.0");
    let staging = tempfile::tempdir().unwrap();
    let program_path = staging.path().join("codex.exe");
    fs::write(&program_path, "0.46.0").unwrap();
    let staged = StagedCodex { version: "0.46.0".into(), sha256: sha(b"something else"), program: program_path, _staging: staging };
    assert_eq!(
        replace_program(&target, &staged, &temp.path().join("previous"), "0.45.0", &probe).unwrap_err(),
        "cli_update_package_digest_mismatch"
    );
    assert_eq!(fs::read_to_string(&target).unwrap(), "0.45.0");
}

#[test]
fn an_interrupted_replacement_is_undone_before_anything_else() {
    let temp = tempfile::tempdir().unwrap();
    let target = temp.path().join("codex.exe");
    let starts = |path: &Path| match fs::read_to_string(path) {
        Ok(text) if text != "broken" => Ok(text),
        _ => Err("cli_update_command_failed".to_string()),
    };
    // Nothing aside, nothing installed: nothing to recover.
    assert_eq!(recover_interrupted_replacement(&target, &starts), Ok(false));
    fs::write(aside_path(&target, "abc"), "0.45.0").unwrap();
    assert_eq!(recover_interrupted_replacement(&target, &starts), Ok(true));
    assert_eq!(fs::read_to_string(&target).unwrap(), "0.45.0");
    // An installed program that starts is never touched.
    fs::write(aside_path(&target, "def"), "old").unwrap();
    assert_eq!(recover_interrupted_replacement(&target, &starts), Ok(false));
    assert_eq!(fs::read_to_string(&target).unwrap(), "0.45.0");
}

/// 1.1.70 Astra #5: stopped after the new program was moved in, before it was
/// checked, and it does not start: the previous one kept aside comes back.
#[test]
fn n10_r9_05_a_new_program_that_does_not_start_is_replaced_by_the_kept_one() {
    let temp = tempfile::tempdir().unwrap();
    let target = temp.path().join("codex.exe");
    let starts = |path: &Path| match fs::read_to_string(path) {
        Ok(text) if text != "broken" => Ok(text),
        _ => Err("cli_update_command_failed".to_string()),
    };
    fs::write(&target, "broken").unwrap();
    fs::write(aside_path(&target, "abc"), "0.45.0").unwrap();
    assert_eq!(recover_interrupted_replacement(&target, &starts), Ok(true));
    assert_eq!(fs::read_to_string(&target).unwrap(), "0.45.0");
    // Nothing aside: a program that does not start is left for the update to report.
    let other = temp.path().join("other").join("codex.exe");
    fs::create_dir_all(other.parent().unwrap()).unwrap();
    fs::write(&other, "broken").unwrap();
    assert_eq!(recover_interrupted_replacement(&other, &starts), Ok(false));
}

/// Codex was running when it was replaced, so its old file could not be removed
/// then: the next update removes it, or every such update keeps one more copy.
#[test]
fn copies_kept_aside_by_earlier_updates_are_removed_once_the_program_starts() {
    let temp = tempfile::tempdir().unwrap();
    let target = temp.path().join("codex.exe");
    fs::write(&target, "0.47.0").unwrap();
    for (tag, version) in [("abc", "0.45.0"), ("def", "0.46.0")] {
        fs::write(aside_path(&target, tag), version).unwrap();
    }
    fs::write(temp.path().join("notes.txt"), "the person's").unwrap();
    assert_eq!(recover_interrupted_replacement(&target, &probe), Ok(false));
    let mut left = fs::read_dir(temp.path()).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect::<Vec<_>>();
    left.sort();
    assert_eq!(left, ["codex.exe", "notes.txt"]);
    assert_eq!(fs::read_to_string(&target).unwrap(), "0.47.0");
}

#[cfg(unix)]
#[test]
fn a_link_is_not_an_installed_program() {
    let remote = release("rust-v0.46.0", vec![(ASSET, program("0.46.0"), None)], |_| {});
    let temp = tempfile::tempdir().unwrap();
    let real = installed(temp.path(), "0.45.0");
    let link = temp.path().join("link").join("codex.exe");
    fs::create_dir(temp.path().join("link")).unwrap();
    std::os::unix::fs::symlink(&real, &link).unwrap();
    assert_eq!(
        run_release_update(&source(&remote.server), &link, &temp.path().join("p"), WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES, soon(), &probe).unwrap_err(),
        "cli_update_executable_untrusted"
    );
    assert!(remote.served.lock().unwrap().is_empty(), "nothing is fetched for an untrusted install");
}

#[test]
fn the_codex_operation_has_its_own_closed_request_shape_and_no_npm_operation_runs() {
    let lease = "a".repeat(64);
    let base = std::env::temp_dir();
    let (executable, state) = (base.join("codex.exe"), base.join("state"));
    let valid = json!({"schema":REQUEST_SCHEMA,"operation":"codex_release_update","cliId":"codex","executablePath":executable,"stateRoot":state,"leaseId":lease});
    assert!(parse_update_request(valid.to_string().as_bytes()).is_ok());
    for hostile in [
        {let mut v = valid.clone(); v["cliId"] = json!("gemini"); v},
        {let mut v = valid.clone(); v["npmPrefixPath"] = json!(base.join("prefix")); v},
        {let mut v = valid.clone(); v.as_object_mut().unwrap().remove("leaseId"); v},
        {let mut v = valid.clone(); v.as_object_mut().unwrap().remove("stateRoot"); v},
        {let mut v = valid.clone(); v["executablePath"] = json!(" "); v},
    ] {
        assert!(parse_update_request(hostile.to_string().as_bytes()).is_err(), "{hostile}");
    }
    // Codex is no npm CLI: the npm operations cannot name it.
    let npm = json!({"schema":REQUEST_SCHEMA,"operation":"update","cliId":"codex","executablePath":executable,"npmPrefixPath":base.join("p"),"stateRoot":state});
    assert!(parse_update_request(npm.to_string().as_bytes()).is_err());
}

#[test]
fn codex_windows_release_selects_only_the_requested_architecture() {
    let arm = "codex-aarch64-pc-windows-msvc.exe";
    let x = program("x64");
    let a = program("arm64");
    let remote = release("rust-v0.46.0", vec![
        (ASSET, x.clone(), Some(format!("sha256:{}", sha(&x)))),
        (arm, a.clone(), Some(format!("sha256:{}", sha(&a)))),
    ], |_| {});
    for (arm64, expected) in [(true, a), (false, x)] {
        let (assets, names) = windows_release(arm64);
        let staged = fetch_release(&source(&remote.server), assets, names, soon()).unwrap();
        assert_eq!(fs::read(staged.program).unwrap(), expected);
        assert!(names.contains(&assets[0]));
        assert!(!names.contains(&if arm64 { ASSET } else { arm }));
    }
}
