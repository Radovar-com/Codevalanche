//! Codex from the official GitHub release (no npm, no Node).
//!
//! The release API names the latest tag and its assets. The matching Windows asset is downloaded
//! over HTTPS from the project's own release path (redirects only to GitHub's own hosts), its
//! size and SHA-256 are checked against what the release publishes, the program is staged
//! beside the installed one, and the installed program is replaced by two renames with the
//! previous program kept aside and a snapshot of it kept in the state root. A program that
//! does not report the released version is put back.

use super::*;
use ring::digest::{Context, SHA256};

const RELEASE_API: &str = "https://api.github.com/repos/openai/codex/releases/latest";
const RELEASE_DOWNLOAD_PREFIX: &str = "https://github.com/openai/codex/releases/download/";
/// The program's release asset names for Windows x64, the raw program first.
pub(super) const WINDOWS_X64_ASSETS: &[&str] = &[
    "codex-x86_64-pc-windows-msvc.exe",
    "codex-x86_64-pc-windows-msvc.exe.zip",
];
/// The names the program may have inside an archive asset.
pub(super) const PROGRAM_ENTRY_NAMES: &[&str] = &["codex-x86_64-pc-windows-msvc.exe", "codex.exe"];
pub(super) fn windows_release(arm64: bool) -> (&'static [&'static str], &'static [&'static str]) {
    if arm64 {
        (
            &["codex-aarch64-pc-windows-msvc.exe", "codex-aarch64-pc-windows-msvc.exe.zip"],
            &["codex-aarch64-pc-windows-msvc.exe", "codex.exe"],
        )
    } else {
        (WINDOWS_X64_ASSETS, PROGRAM_ENTRY_NAMES)
    }
}
const MAX_RELEASE_JSON_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PROGRAM_BYTES: u64 = 400_000_000;
const MAX_CHECKSUM_BYTES: u64 = 4 * 1024;
const MAX_REDIRECTS: usize = 5;

/// Where the release comes from. The official source is fixed; tests point it at a local server.
#[derive(Debug, Clone)]
pub(super) struct ReleaseSource {
    pub(super) api_url: String,
    pub(super) download_prefix: String,
    /// Hosts a redirect may reach (exact), and whether a plain-HTTP hop is acceptable.
    pub(super) trusted_hosts: Vec<String>,
    pub(super) trusted_suffix: Option<String>,
    pub(super) https_only: bool,
}
impl ReleaseSource {
    pub(super) fn official() -> Self {
        Self {
            api_url: RELEASE_API.into(),
            download_prefix: RELEASE_DOWNLOAD_PREFIX.into(),
            trusted_hosts: vec!["api.github.com".into(), "github.com".into()],
            trusted_suffix: Some(".githubusercontent.com".into()),
            https_only: true,
        }
    }
    fn trusts(&self, url: &reqwest::Url) -> bool {
        if self.https_only && url.scheme() != "https" {
            return false;
        }
        if !url.username().is_empty() || url.password().is_some() {
            return false;
        }
        let Some(host) = url.host_str() else {
            return false;
        };
        self.trusted_hosts.iter().any(|trusted| trusted == host)
            || self
                .trusted_suffix
                .as_deref()
                .is_some_and(|suffix| host.ends_with(suffix))
    }
}

#[derive(Debug, Deserialize)]
struct Release {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    assets: Vec<ReleaseAsset>,
}
#[derive(Debug, Deserialize)]
struct ReleaseAsset {
    name: String,
    size: u64,
    #[serde(default)]
    digest: Option<String>,
    browser_download_url: String,
}

/// A released program, downloaded, verified and staged; nothing installed yet.
#[derive(Debug)]
pub(super) struct StagedCodex {
    pub(super) version: String,
    pub(super) program: PathBuf,
    pub(super) sha256: String,
    _staging: tempfile::TempDir,
}

/// `rust-v0.46.0`, `v0.46.0` and `0.46.0` all name version 0.46.0.
pub(super) fn release_version(tag: &str) -> Option<String> {
    let version = tag
        .strip_prefix("rust-v")
        .or_else(|| tag.strip_prefix('v'))
        .unwrap_or(tag);
    is_version(version).then(|| version.to_owned())
}

fn client(
    source: &ReleaseSource,
    timeout: Duration,
) -> Result<reqwest::blocking::Client, String> {
    let policy_source = source.clone();
    reqwest::blocking::Client::builder()
        .user_agent("codevalanche-cli-update")
        .timeout(timeout)
        .connect_timeout(timeout.min(Duration::from_secs(15)))
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= MAX_REDIRECTS || !policy_source.trusts(attempt.url()) {
                attempt.stop()
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|_| "cli_update_download_failed".to_string())
}

fn remaining(deadline: Instant) -> Result<Duration, String> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        Err("cli_update_command_timeout".to_string())
    } else {
        Ok(left)
    }
}

fn http_error(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "cli_update_command_timeout".to_string()
    } else {
        "cli_update_download_failed".to_string()
    }
}

fn get_small(
    source: &ReleaseSource,
    url: &str,
    limit: u64,
    deadline: Instant,
) -> Result<Vec<u8>, String> {
    let parsed = reqwest::Url::parse(url).map_err(|_| "cli_update_download_failed".to_string())?;
    if !source.trusts(&parsed) {
        return Err("cli_update_download_failed".into());
    }
    let response = client(source, remaining(deadline)?)?
        .get(parsed)
        .header("accept", "application/vnd.github+json, application/octet-stream")
        .send()
        .map_err(|e| http_error(&e))?;
    if response.status() != reqwest::StatusCode::OK {
        return Err("cli_update_package_tarball_unavailable".into());
    }
    let mut body = vec![];
    response
        .take(limit + 1)
        .read_to_end(&mut body)
        .map_err(|_| "cli_update_download_failed".to_string())?;
    if body.len() as u64 > limit {
        return Err("cli_update_download_failed".into());
    }
    Ok(body)
}

/// `sha256:<hex>` as GitHub publishes an asset digest, or a bare hex digest.
fn published_sha256(value: &str) -> Option<String> {
    let hex = value.strip_prefix("sha256:").unwrap_or(value).trim();
    is_sha256_hex(hex).then(|| hex.to_ascii_lowercase())
}

/// The first digest in a `<asset>.sha256` file (`<hex>` or `<hex>  <name>`).
fn checksum_file_digest(body: &[u8], asset: &str) -> Option<String> {
    let text = std::str::from_utf8(body).ok()?;
    text.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        let digest = parts.next()?;
        let named = parts.next().map(|name| name.trim_start_matches('*'));
        (named.is_none_or(|name| name == asset)).then(|| published_sha256(digest))?
    })
}

pub(super) fn fetch_release(
    source: &ReleaseSource,
    asset_names: &[&str],
    program_names: &[&str],
    deadline: Instant,
) -> Result<StagedCodex, String> {
    let body = get_small(source, &source.api_url, MAX_RELEASE_JSON_BYTES, deadline)?;
    let release: Release =
        serde_json::from_slice(&body).map_err(|_| "cli_update_package_tarball_unavailable".to_string())?;
    if release.draft || release.prerelease {
        return Err("cli_update_package_not_qualified".into());
    }
    let version =
        release_version(&release.tag_name).ok_or_else(|| "cli_update_package_not_qualified".to_string())?;
    let asset = asset_names
        .iter()
        .find_map(|name| release.assets.iter().find(|asset| asset.name == *name))
        .ok_or_else(|| "cli_update_package_tarball_unavailable".to_string())?;
    if asset.size == 0
        || asset.size > MAX_PROGRAM_BYTES
        || !asset.browser_download_url.starts_with(&source.download_prefix)
    {
        return Err("cli_update_package_not_qualified".into());
    }
    // The release's own word on the content: the asset digest, else a published checksum file.
    let mut expected = match asset.digest.as_deref() {
        Some(value) => Some(published_sha256(value).ok_or_else(|| "cli_update_package_digest_mismatch".to_string())?),
        None => None,
    };
    if expected.is_none() {
        if let Some(sibling) = release.assets.iter().find(|a| a.name == format!("{}.sha256", asset.name)) {
            if sibling.browser_download_url.starts_with(&source.download_prefix) {
                let file = get_small(source, &sibling.browser_download_url, MAX_CHECKSUM_BYTES, deadline)?;
                expected = Some(
                    checksum_file_digest(&file, &asset.name)
                        .ok_or_else(|| "cli_update_package_digest_mismatch".to_string())?,
                );
            }
        }
    }
    let staging = tempfile::Builder::new()
        .prefix("codevalanche-codex-release-")
        .tempdir()
        .map_err(|_| "cli_update_download_failed".to_string())?;
    let downloaded = staging.path().join("asset");
    let parsed = reqwest::Url::parse(&asset.browser_download_url)
        .map_err(|_| "cli_update_download_failed".to_string())?;
    let response = client(source, remaining(deadline)?)?
        .get(parsed)
        .header("accept", "application/octet-stream")
        .send()
        .map_err(|e| http_error(&e))?;
    if response.status() != reqwest::StatusCode::OK {
        return Err("cli_update_package_tarball_unavailable".into());
    }
    let mut context = Context::new(&SHA256);
    let mut size = 0u64;
    {
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&downloaded)
            .map_err(|_| "cli_update_download_failed".to_string())?;
        let mut reader = response.take(asset.size + 1);
        let mut buffer = vec![0u8; 64 * 1024];
        loop {
            remaining(deadline)?;
            let read = reader
                .read(&mut buffer)
                .map_err(|_| "cli_update_download_failed".to_string())?;
            if read == 0 {
                break;
            }
            size += read as u64;
            if size > asset.size {
                return Err("cli_update_package_digest_mismatch".into());
            }
            context.update(&buffer[..read]);
            file.write_all(&buffer[..read])
                .map_err(|_| "cli_update_download_failed".to_string())?;
        }
        file.flush().map_err(|_| "cli_update_download_failed".to_string())?;
    }
    if size != asset.size {
        return Err("cli_update_package_digest_mismatch".into());
    }
    let actual = hex(context.finish().as_ref());
    if expected.as_deref().is_some_and(|expected| expected != actual) {
        return Err("cli_update_package_digest_mismatch".into());
    }
    let program = if asset.name.ends_with(".zip") {
        extract_program(&downloaded, &staging.path().join("codex.exe"), program_names)?
    } else {
        let target = staging.path().join("codex.exe");
        fs::rename(&downloaded, &target).map_err(|_| "cli_update_download_failed".to_string())?;
        target
    };
    let sha256 = hash_file(&program)?;
    Ok(StagedCodex {
        version,
        program,
        sha256,
        _staging: staging,
    })
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes.iter().fold(String::new(), |mut out, byte| {
        let _ = write!(out, "{byte:02x}");
        out
    })
}

fn hash_file(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|_| "cli_update_executable_unavailable".to_string())?;
    let mut context = Context::new(&SHA256);
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|_| "cli_update_executable_unavailable".to_string())?;
        if read == 0 {
            return Ok(hex(context.finish().as_ref()));
        }
        context.update(&buffer[..read]);
    }
}

/// The one program entry of a release archive, by its own file name; no entry path is used.
fn extract_program(archive: &Path, output: &Path, names: &[&str]) -> Result<PathBuf, String> {
    let file = fs::File::open(archive).map_err(|_| "archive_invalid".to_string())?;
    let mut zip = zip::ZipArchive::new(file).map_err(|_| "archive_invalid".to_string())?;
    if zip.len() == 0 || zip.len() > 16 {
        return Err("archive_invalid".into());
    }
    for index in 0..zip.len() {
        let mut entry = zip.by_index(index).map_err(|_| "archive_invalid".to_string())?;
        let leaf = entry.name().map_err(|_| "archive_invalid".to_string())?.rsplit(['/', '\\']).next().unwrap_or("").to_owned();
        if entry.is_dir() || !names.contains(&leaf.as_str()) {
            continue;
        }
        if entry.size() == 0 || entry.size() > MAX_PROGRAM_BYTES {
            return Err("archive_invalid".into());
        }
        let expected = entry.size();
        let mut out = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(output)
            .map_err(|_| "extraction_failed".to_string())?;
        let copied = std::io::copy(&mut (&mut entry).take(expected + 1), &mut out)
            .map_err(|_| "extraction_failed".to_string())?;
        if copied != expected {
            return Err("archive_invalid".into());
        }
        out.flush().map_err(|_| "extraction_failed".to_string())?;
        return Ok(output.to_path_buf());
    }
    Err("payload_invalid".into())
}

const CODEX_PREVIOUS_SCHEMA: &str = "codevalanche.cli-update.codex-previous@1";

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodexPrevious {
    schema: String,
    version: String,
    sha256: String,
    size_bytes: u64,
}

/// Keeps the installed program in the state root before it is replaced (the one previous copy).
fn keep_previous(target: &Path, previous_dir: &Path, version: &str) -> Result<(), String> {
    let unavailable = || "cli_update_previous_unavailable".to_string();
    let mut missing = vec![];
    let mut cursor = previous_dir;
    while fs::symlink_metadata(cursor).is_err() {
        missing.push(cursor);
        cursor = cursor.parent().ok_or_else(unavailable)?;
    }
    for directory in missing.into_iter().rev() {
        ensure_plain_directory(directory).map_err(|_| unavailable())?;
    }
    ensure_plain_directory(previous_dir).map_err(|_| unavailable())?;
    let staging = create_random_directory(previous_dir, ".staging-")
        .map_err(|_| "cli_update_previous_unavailable".to_string())?;
    let result = (|| -> Result<(), String> {
        let copy = staging.join("codex.exe");
        fs::copy(target, &copy).map_err(|_| "cli_update_previous_unavailable".to_string())?;
        let record = CodexPrevious {
            schema: CODEX_PREVIOUS_SCHEMA.into(),
            version: version.into(),
            sha256: hash_file(&copy)?,
            size_bytes: fs::metadata(&copy).map_err(|_| "cli_update_previous_unavailable".to_string())?.len(),
        };
        fs::write(
            staging.join("previous.json"),
            serde_json::to_vec(&record).map_err(|_| "cli_update_previous_unavailable".to_string())?,
        )
        .map_err(|_| "cli_update_previous_unavailable".to_string())?;
        for name in ["codex.exe", "previous.json"] {
            let live = previous_dir.join(name);
            if live.exists() {
                fs::remove_file(&live).map_err(|_| "cli_update_previous_unavailable".to_string())?;
            }
            fs::rename(staging.join(name), live).map_err(|_| "cli_update_previous_unavailable".to_string())?;
        }
        Ok(())
    })();
    let _ = fs::remove_dir_all(&staging);
    result
}

fn aside_path(target: &Path, tag: &str) -> PathBuf {
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    target.with_file_name(format!(".{name}.previous-{tag}"))
}

/// An interrupted replacement left the previous program aside and no program in place:
/// put it back before anything else (the pending recovery of this single-file install).
pub(super) fn recover_interrupted_replacement(target: &Path, probe: &dyn Fn(&Path) -> Result<String, String>) -> Result<bool, String> {
    let Some(directory) = target.parent() else {
        return Ok(false);
    };
    let prefix = format!(".{}.previous-", target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
    let asides = || -> Result<Vec<PathBuf>, String> {
        let mut asides = fs::read_dir(directory)
            .map_err(|_| "cli_update_executable_unavailable".to_string())?
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(&prefix))
            .collect::<Vec<_>>();
        asides.sort_by_key(|entry| entry.file_name());
        Ok(asides.into_iter().map(|entry| entry.path()).collect())
    };
    let mut kept = asides()?;
    if target.exists() {
        // 1.1.70 Astra #5: stopped after the new program was moved in and
        // before it was checked. A program that starts stays; one that does
        // not is replaced by the previous one kept aside.
        let Some(aside) = kept.pop() else { return Ok(false) };
        if probe(target).is_ok() {
            // Left by updates made while Codex was running. One still running
            // refuses and waits for the next update.
            for leftover in kept.into_iter().chain([aside]) {
                let _ = fs::remove_file(leftover);
            }
            return Ok(false);
        }
        fs::remove_file(target).map_err(|_| "cli_update_restore_failed".to_string())?;
        fs::rename(aside, target).map_err(|_| "cli_update_restore_failed".to_string())?;
        return Ok(true);
    }
    match kept.pop() {
        Some(aside) => {
            fs::rename(aside, target).map_err(|_| "cli_update_restore_failed".to_string())?;
            Ok(true)
        }
        None => Ok(false),
    }
}

/// Replaces the installed program with the staged one and checks that it reports the released
/// version. On any failure the previous program is back in place before the error returns.
pub(super) fn replace_program(
    target: &Path,
    staged: &StagedCodex,
    previous_dir: &Path,
    before_version: &str,
    probe: &dyn Fn(&Path) -> Result<String, String>,
) -> Result<String, String> {
    keep_previous(target, previous_dir, before_version)?;
    let directory = target.parent().ok_or_else(|| "cli_update_executable_invalid".to_string())?;
    // Staged beside the installed program: both renames stay on one volume.
    let beside = create_random_directory(directory, ".codevalanche-codex-")
        .map_err(|_| "cli_update_executable_unavailable".to_string())?;
    let result = (|| -> Result<String, String> {
        let incoming = beside.join("codex.exe");
        fs::copy(&staged.program, &incoming).map_err(|_| "cli_update_executable_unavailable".to_string())?;
        if hash_file(&incoming)? != staged.sha256 {
            return Err("cli_update_package_digest_mismatch".into());
        }
        let tag = beside
            .file_name()
            .map(|n| n.to_string_lossy().trim_start_matches(".codevalanche-codex-").to_owned())
            .unwrap_or_default();
        let aside = aside_path(target, &tag);
        fs::rename(target, &aside).map_err(|_| "cli_update_cli_in_use".to_string())?;
        let restore = |aside: &Path| -> Result<(), String> {
            if target.exists() {
                fs::remove_file(target).map_err(|_| "cli_update_restore_failed".to_string())?;
            }
            fs::rename(aside, target).map_err(|_| "cli_update_restore_failed".to_string())
        };
        if fs::rename(&incoming, target).is_err() {
            restore(&aside)?;
            return Err("cli_update_command_failed".into());
        }
        match probe(target) {
            Ok(version) if version == staged.version => {
                // A program still running keeps its old file; the leftover is harmless.
                let _ = fs::remove_file(&aside);
                Ok(version)
            }
            _ => {
                restore(&aside)?;
                Err("cli_update_command_failed".into())
            }
        }
    })();
    let _ = fs::remove_dir_all(&beside);
    result
}

/// The host operation: refuse an equal or older release, otherwise install it.
pub(super) fn run_release_update(
    source: &ReleaseSource,
    target: &Path,
    previous_dir: &Path,
    asset_names: &[&str],
    program_names: &[&str],
    deadline: Instant,
    probe: &dyn Fn(&Path) -> Result<String, String>,
) -> Result<UpdateResponse, String> {
    recover_interrupted_replacement(target, probe)?;
    let metadata = fs::symlink_metadata(target).map_err(|_| "cli_update_executable_unavailable".to_string())?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata_is_reparse_point(&metadata) {
        return Err("cli_update_executable_untrusted".into());
    }
    let before = probe(target)?;
    let staged = fetch_release(source, asset_names, program_names, deadline)?;
    if compare_versions(&before, &staged.version) != Some(Ordering::Less) {
        return Err("cli_update_version_unchanged".into());
    }
    let after = replace_program(target, &staged, previous_dir, &before, probe)?;
    Ok(UpdateResponse {
        ok: true,
        before_version: before,
        after_version: after,
    })
}

#[cfg(test)]
#[path = "codex_release_tests.rs"]
mod tests;
