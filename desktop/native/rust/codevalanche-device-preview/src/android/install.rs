//! Installing the Android SDK (`codevalancheAndroidInstall.ts` and
//! `...PackageMetadata.ts`): read Google's catalogue, plan, ask for the
//! licences, download with resume, check the hash, unpack safely, and move the
//! package into place. Only `https://dl.google.com/android/repository/` is
//! ever fetched. The network is behind [`Fetch`] so Node's answers can be
//! replayed against a fake.
use super::{
    contracts::{Failure, Result},
    deps::{Cancel, Deps},
    sdk,
    service::{Acceptance, Installer, Plan},
};
use crate::{js, ordered::Json};
use regex::Regex;
use serde_json::json;
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
};

fn catalogue() -> Failure {
    Failure::new("catalogue")
}

#[derive(Clone, Debug, PartialEq)]
pub struct Package {
    pub id: String,
    pub name: String,
    pub url: String,
    pub bytes: u64,
    pub algorithm: &'static str,
    pub sha: String,
    pub licence: String,
    pub licence_id: String,
    pub package_xml: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Licence {
    pub hash: String,
    pub text: String,
    pub id: String,
}

#[derive(Clone, Debug)]
pub struct InstallPlan {
    pub id: String,
    pub root: PathBuf,
    pub packages: Vec<Package>,
    pub licences: Vec<Licence>,
    pub download_bytes: u64,
    pub required_bytes: u64,
}

fn rx(pattern: &str) -> Regex {
    Regex::new(pattern).expect("pattern")
}

/// JavaScript's `Number(text)` for the plain decimal and `0x` forms catalogues carry.
fn js_number(text: &str) -> f64 {
    let text = js::trim(text);
    if text.is_empty() {
        return 0.0;
    }
    if let Some(hex) = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")) {
        return u64::from_str_radix(hex, 16).map_or(f64::NAN, |v| v as f64);
    }
    if text.chars().any(|c| !(c.is_ascii_digit() || matches!(c, '+' | '-' | '.' | 'e' | 'E'))) {
        return f64::NAN;
    }
    text.parse().unwrap_or(f64::NAN)
}

fn decode_xml(text: &str) -> String {
    let cdata = rx(r"(?s)<!\[CDATA\[(.*?)\]\]>");
    let text = cdata.replace_all(text, "$1");
    let numeric = rx(r"(?i)&#(x[0-9a-f]+|[0-9]+);");
    let text = numeric.replace_all(&text, |found: &regex::Captures<'_>| {
        let digits = &found[1];
        let code = if digits.starts_with(['x', 'X']) { u32::from_str_radix(&digits[1..], 16).ok() } else { digits.parse().ok() };
        match code.and_then(char::from_u32) {
            Some(c) => c.to_string(),
            None => found[0].to_owned(),
        }
    });
    text.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")
}

fn tag(xml: &str, name: &str) -> String {
    let pattern = rx(&format!(r"(?s)<{name}(?:\s[^>]*)?>(.*?)</{name}>"));
    pattern.captures(xml).map_or(String::new(), |found| js::trim(&found[1]).to_owned())
}

fn official_url(url: &str) -> Result<()> {
    let target = url::Url::parse(url).map_err(|_| Failure::Other)?;
    if target.origin().ascii_serialization() != "https://dl.google.com"
        || !target.path().starts_with("/android/repository/")
        || !target.username().is_empty()
        || target.password().is_some()
        || target.query().is_some_and(|q| !q.is_empty())
        || target.fragment().is_some_and(|f| !f.is_empty())
    {
        return Err(catalogue());
    }
    Ok(())
}

fn escape_xml(value: &str) -> String {
    value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

/// `androidLocalPackageXml`.
pub fn local_package_xml(repository: &str, body: &str, id: &str, name: &str, licence: &str, licence_id: &str) -> Result<String> {
    let details = rx(r"(?s)<type-details(?-u:\b)[^>]*(?:/>|>.*?</type-details>)").find(body).map(|m| m.as_str());
    let revision = rx(r"(?s)<revision(?-u:\b)[^>]*>.*?</revision>").find(body).map(|m| m.as_str());
    let (Some(details), Some(revision)) = (details, revision) else { return Err(catalogue()) };
    if !rx(r"<major>[0-9]+</major>").is_match(revision) {
        return Err(catalogue());
    }
    let mut namespaces: Vec<(String, String)> = Vec::new();
    let root = rx(r"<[A-Za-z0-9_:-]+(?-u:\b)[^>]*>").find(repository).map_or("", |m| m.as_str());
    for found in rx(r#"xmlns:([A-Za-z0-9_.-]+)="([^"]+)""#).captures_iter(root) {
        if !found[2].starts_with("http://schemas.android.com/") && &found[2] != "http://www.w3.org/2001/XMLSchema-instance" {
            return Err(catalogue());
        }
        match namespaces.iter_mut().find(|(known, _)| *known == found[1]) {
            Some(entry) => entry.1 = found[2].to_owned(),
            None => namespaces.push((found[1].to_owned(), found[2].to_owned())),
        }
    }
    let mut prefix = "localrepo".to_owned();
    while namespaces.iter().any(|(known, _)| *known == prefix) {
        prefix.push('_');
    }
    namespaces.push((prefix.clone(), "http://schemas.android.com/repository/android/common/02".into()));
    let declarations = namespaces.iter().map(|(name, uri)| format!("xmlns:{name}=\"{}\"", escape_xml(uri))).collect::<Vec<_>>().join(" ");
    let dependencies = rx(r"(?s)<dependencies(?-u:\b)[^>]*>.*?</dependencies>").find(body).map_or("", |m| m.as_str());
    Ok(format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<{prefix}:repository {declarations}>\n<license id=\"{}\" type=\"text\">{}</license>\n<localPackage path=\"{}\" obsolete=\"false\">\n{details}{revision}<display-name>{}</display-name>\n<uses-license ref=\"{}\"/>{dependencies}\n</localPackage></{prefix}:repository>\n",
        escape_xml(licence_id),
        escape_xml(licence),
        escape_xml(id),
        escape_xml(name),
        escape_xml(licence_id),
    ))
}

/// `parseAndroidCatalogue`.
pub fn parse_catalogue(xml: &str, base: &str, host: &str, abi: &str) -> Result<Vec<Package>> {
    official_url(base)?;
    if js::utf16_len(xml) > 16 * 1024 * 1024 || rx(r"(?i)<!DOCTYPE|<!ENTITY").is_match(xml) {
        return Err(catalogue());
    }
    let mut licences: Vec<(String, String)> = Vec::new();
    for found in rx(r#"(?s)<license(?-u:\b)[^>]*id="([A-Za-z0-9_.-]+)"[^>]*>(.*?)</license>"#).captures_iter(xml) {
        let text = decode_xml(&found[2]);
        match licences.iter_mut().find(|(known, _)| *known == found[1]) {
            Some(entry) => entry.1 = text,
            None => licences.push((found[1].to_owned(), text)),
        }
    }
    let system_image = rx(&format!(r"^system-images;android-[0-9]+(\.[0-9]+)?;google_apis;{}$", regex::escape(abi)));
    let remote = rx(r"(?s)<remotePackage(?-u:\b)([^>]*)>(.*?)</remotePackage>");
    let path_attr = rx(r#"(?-u:\b)path="([A-Za-z0-9_;.-]+)""#);
    let channel = rx(r#"<channelRef ref="channel-[1-9]""#);
    let uses_license = rx(r#"<uses-license(?-u:\b)[^>]*ref="([A-Za-z0-9_.-]+)""#);
    let archives = rx(r"(?s)<archive>(.*?)</archive>");
    let checksum = rx(r#"(?i)<checksum(?:\s+type="(sha1|sha256)")?>([0-9a-f]+)</checksum>"#);
    let mut packages = Vec::new();
    for found in remote.captures_iter(xml) {
        let (attributes, body) = (&found[1], &found[2]);
        let Some(id) = path_attr.captures(attributes).map(|p| p[1].to_owned()) else { continue };
        if attributes.contains("obsolete=\"true\"") || channel.is_match(body) {
            continue;
        }
        if !["cmdline-tools;latest", "platform-tools", "emulator"].contains(&id.as_str()) && !system_image.is_match(&id) {
            continue;
        }
        let licence_id = uses_license.captures(body).map_or(String::new(), |l| l[1].to_owned());
        let Some(licence) = licences.iter().find(|(known, _)| *known == licence_id).map(|(_, text)| text.clone()) else {
            return Err(Failure::new("licence"));
        };
        for archive in archives.captures_iter(body) {
            let archive = &archive[1];
            let (archive_host, arch) = (tag(archive, "host-os"), tag(archive, "host-arch"));
            let allowed: &[&str] = if abi == "arm64-v8a" { &["aarch64", "arm64"] } else { &["x86_64", "x64"] };
            if (!archive_host.is_empty() && archive_host != host) || (!arch.is_empty() && !allowed.contains(&arch.as_str())) {
                continue;
            }
            let complete = tag(archive, "complete");
            let size = js_number(&tag(&complete, "size"));
            let Some(sum) = checksum.captures(&complete) else { return Err(catalogue()) };
            if !(size.fract() == 0.0 && size.abs() <= 9_007_199_254_740_991.0) || size <= 0.0 || size > 16.0 * 1024.0 * 1024.0 * 1024.0 {
                return Err(catalogue());
            }
            let algorithm = match sum.get(1).map(|m| m.as_str()) {
                Some("sha256") => "sha256",
                _ => "sha1",
            };
            let sha = sum[2].to_lowercase();
            let joined = url::Url::parse(base).and_then(|base| base.join(&decode_xml(&tag(&complete, "url")))).map_err(|_| Failure::Other)?;
            let url = joined.as_str().to_owned();
            official_url(&url)?;
            if sha.len() != if algorithm == "sha256" { 64 } else { 40 } {
                return Err(catalogue());
            }
            let name = decode_xml(&tag(body, "display-name"));
            let package_xml = local_package_xml(xml, body, &id, &name, &licence, &licence_id)?;
            packages.push(Package { id: id.clone(), name, bytes: size as u64, url, algorithm, sha, licence: licence.clone(), licence_id: licence_id.clone(), package_xml });
            break;
        }
    }
    Ok(packages)
}

/// `createAndroidInstallPlan`.
pub fn create_plan(packages: &[Package], root: &Path, id: String) -> Result<InstallPlan> {
    let mut selected: Vec<Option<&Package>> = ["cmdline-tools;latest", "platform-tools", "emulator"].iter().map(|want| packages.iter().find(|p| p.id == *want)).collect();
    let mut images: Vec<&Package> = packages.iter().filter(|p| p.id.starts_with("system-images;")).collect();
    let api = |p: &Package| js_number(p.id.split(';').nth(1).map_or("", |part| part.get(8..).unwrap_or("")));
    // A stable sort, newest first; `NaN` orders against nothing, as in the comparator's `NaN`.
    images.sort_by(|a, b| (api(b) - api(a)).partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal));
    selected.push(images.first().copied());
    if selected.iter().any(Option::is_none) || !root.is_absolute() {
        return Err(catalogue());
    }
    let items: Vec<Package> = selected.into_iter().flatten().cloned().collect();
    let download_bytes: u64 = items.iter().map(|p| p.bytes).sum();
    let mut licences: Vec<Licence> = Vec::new();
    for item in &items {
        let hash: String = Sha256::digest(item.licence.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
        let entry = Licence { hash: hash.clone(), text: item.licence.clone(), id: item.licence_id.clone() };
        match licences.iter_mut().find(|known| known.hash == hash) {
            Some(known) => *known = entry,
            None => licences.push(entry),
        }
    }
    let temporary_or_device = items.iter().map(|p| p.bytes).chain([sdk::AVD_STORAGE_BYTES]).max().unwrap_or(0);
    Ok(InstallPlan { id, root: root.to_path_buf(), packages: items, licences, download_bytes, required_bytes: download_bytes * 4 + temporary_or_device + sdk::FREE_DISK_FLOOR_BYTES })
}

/// The plan as the route sends it: `{...plan, availableBytes, java}` in Node's key order.
pub fn plan_json(plan: &InstallPlan, available: u64, java: Option<u32>) -> Json {
    let packages = plan
        .packages
        .iter()
        .map(|p| {
            Json::object()
                .with("id", p.id.as_str())
                .with("name", p.name.as_str())
                .with("bytes", p.bytes)
                .with("url", p.url.as_str())
                .with("algorithm", p.algorithm)
                .with("sha", p.sha.as_str())
                .with("licence", p.licence.as_str())
                .with("licenceId", p.licence_id.as_str())
                .with("packageXml", p.package_xml.as_str())
        })
        .collect::<Vec<_>>();
    let licences = plan.licences.iter().map(|l| Json::object().with("hash", l.hash.as_str()).with("text", l.text.as_str()).with("id", l.id.as_str())).collect::<Vec<_>>();
    Json::object()
        .with("id", plan.id.as_str())
        .with("root", plan.root.to_string_lossy().into_owned())
        .with("packages", packages)
        .with("licences", licences)
        .with("downloadBytes", plan.download_bytes)
        .with("requiredBytes", plan.required_bytes)
        .with("availableBytes", available)
        .with(
            "java",
            Json::object()
                .with("available", java.is_some())
                .with("version", Json::Value(java.map_or(serde_json::Value::Null, |v| json!(v))))
                .with("minimumVersion", u64::from(super::java::MINIMUM_VERSION)),
        )
}

// --- the network ---------------------------------------------------------------

pub struct Reply {
    pub status: u16,
    pub content_range: Option<String>,
    pub body: Box<dyn Read + Send>,
}

/// One GET with redirects refused; `range_from` asks for `bytes=N-`.
pub trait Fetch: Send + Sync {
    fn get(&self, url: &str, range_from: Option<u64>, cancel: &Cancel) -> Result<Reply>;
}

/// The real network: TLS, no redirects. The request and its body are read on a worker thread so that an
/// abort, the 30 s wait for headers and the 60 s idle limit of Node's `artifact_download` class are honoured
/// even while the socket is silent.
pub struct Https {
    client: reqwest::blocking::Client,
}

impl Https {
    pub fn new() -> std::result::Result<Self, reqwest::Error> {
        Ok(Self {
            client: reqwest::blocking::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .https_only(true)
                .connect_timeout(std::time::Duration::from_secs(30))
                .timeout(std::time::Duration::from_secs(24 * 60 * 60))
                .build()?,
        })
    }
}

enum Piece {
    Head(u16, Option<String>),
    Chunk(Vec<u8>),
    End,
    Broken,
}

struct Pieces {
    receiver: std::sync::mpsc::Receiver<Piece>,
    cancel: Cancel,
    buffer: Vec<u8>,
    at: usize,
    done: bool,
}

impl Read for Pieces {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        use std::sync::mpsc::RecvTimeoutError;
        while self.at >= self.buffer.len() {
            if self.done {
                return Ok(0);
            }
            let idle = std::time::Instant::now();
            let piece = loop {
                match self.receiver.recv_timeout(std::time::Duration::from_millis(50)) {
                    Ok(piece) => break piece,
                    Err(RecvTimeoutError::Timeout) if !self.cancel.is_set() && idle.elapsed() < std::time::Duration::from_secs(60) => {}
                    Err(_) => return Err(std::io::Error::other("download_interrupted")),
                }
            };
            match piece {
                Piece::Chunk(bytes) => {
                    self.buffer = bytes;
                    self.at = 0;
                }
                Piece::End => self.done = true,
                _ => return Err(std::io::Error::other("download_broken")),
            }
        }
        let count = out.len().min(self.buffer.len() - self.at);
        out[..count].copy_from_slice(&self.buffer[self.at..self.at + count]);
        self.at += count;
        Ok(count)
    }
}

impl Fetch for Https {
    fn get(&self, url: &str, range_from: Option<u64>, cancel: &Cancel) -> Result<Reply> {
        cancel.check()?;
        let mut request = self.client.get(url);
        if let Some(offset) = range_from {
            request = request.header("Range", format!("bytes={offset}-"));
        }
        let (sender, receiver) = std::sync::mpsc::sync_channel::<Piece>(4);
        std::thread::spawn(move || {
            let mut response = match request.send() {
                Ok(response) => response,
                Err(_) => {
                    let _ = sender.send(Piece::Broken);
                    return;
                }
            };
            let content_range = response.headers().get("content-range").and_then(|v| v.to_str().ok()).map(str::to_owned);
            if sender.send(Piece::Head(response.status().as_u16(), content_range)).is_err() {
                return;
            }
            let mut buffer = vec![0u8; 65536];
            loop {
                match response.read(&mut buffer) {
                    Ok(0) => {
                        let _ = sender.send(Piece::End);
                        return;
                    }
                    Ok(read) => {
                        if sender.send(Piece::Chunk(buffer[..read].to_vec())).is_err() {
                            return;
                        }
                    }
                    Err(_) => {
                        let _ = sender.send(Piece::Broken);
                        return;
                    }
                }
            }
        });
        let started = std::time::Instant::now();
        let head = loop {
            match receiver.recv_timeout(std::time::Duration::from_millis(50)) {
                Ok(piece) => break piece,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) if !cancel.is_set() && started.elapsed() < std::time::Duration::from_secs(30) => {}
                Err(_) => {
                    cancel.check()?;
                    return Err(Failure::Other);
                }
            }
        };
        let Piece::Head(status, content_range) = head else { return Err(Failure::Other) };
        // `redirect: "error"`: any redirect is a failure, not a download.
        if (300..400).contains(&status) {
            return Err(Failure::Other);
        }
        Ok(Reply { status, content_range, body: Box::new(Pieces { receiver, cancel: cancel.clone(), buffer: Vec::new(), at: 0, done: false }) })
    }
}

fn hash_file(path: &Path, algorithm: &str) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut buffer = vec![0u8; 65536];
    let mut sha1 = Sha1::new();
    let mut sha256 = Sha256::new();
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        if algorithm == "sha256" { sha256.update(&buffer[..read]) } else { sha1.update(&buffer[..read]) }
    }
    let bytes: Vec<u8> = if algorithm == "sha256" { sha256.finalize().to_vec() } else { sha1.finalize().to_vec() };
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

#[cfg(unix)]
fn open_private(path: &Path, append: bool) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut options = std::fs::OpenOptions::new();
    options.mode(0o600);
    if append { options.append(true).create(true) } else { options.write(true).create(true).truncate(true) }.open(path)
}
#[cfg(not(unix))]
fn open_private(path: &Path, append: bool) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    if append { options.append(true).create(true) } else { options.write(true).create(true).truncate(true) }.open(path)
}

/// `downloadAndroidArchive`: resumes a partial file, refuses a body longer than announced, checks the hash.
pub fn download_archive(item: &Package, file: &Path, fetch: &dyn Fetch, cancel: &Cancel, progress: &dyn Fn(u64)) -> Result<()> {
    official_url(&item.url)?;
    let mut offset = std::fs::metadata(file).map_or(0, |meta| meta.len());
    if offset > item.bytes {
        codevalanche_fs_journal::atomic::open_existing_for_write(file).and_then(|f| f.set_len(0)).map_err(|_| Failure::Other)?;
        offset = 0;
    }
    if offset < item.bytes {
        let mut reply = fetch.get(&item.url, (offset > 0).then_some(offset), cancel)?;
        if reply.status == 200 {
            offset = 0;
        } else if reply.status != 206 || reply.content_range.as_deref() != Some(format!("bytes {offset}-{}/{}", item.bytes - 1, item.bytes).as_str()) {
            return Err(Failure::new("download"));
        }
        let mut handle = open_private(file, offset > 0).map_err(|_| Failure::Other)?;
        let mut buffer = vec![0u8; 65536];
        loop {
            cancel.check()?;
            let read = reply.body.read(&mut buffer).map_err(|_| Failure::Other)?;
            if read == 0 {
                break;
            }
            offset += read as u64;
            if offset > item.bytes {
                return Err(Failure::new("checksum"));
            }
            handle.write_all(&buffer[..read]).map_err(|_| Failure::Other)?;
            progress(offset);
        }
    }
    if offset != item.bytes {
        return Err(Failure::new("download"));
    }
    let digest = hash_file(file, item.algorithm).map_err(|_| Failure::Other)?;
    if digest != item.sha {
        let _ = std::fs::remove_file(file);
        return Err(Failure::new("checksum"));
    }
    Ok(())
}

/// `extractAndroidArchive`: names, links and sizes are checked before anything is written.
pub fn extract_archive(file: &Path, destination: &Path, max_bytes: u64, cancel: &Cancel) -> Result<()> {
    let archive_error = || Failure::new("archive");
    let mut zip = zip::ZipArchive::new(std::fs::File::open(file).map_err(|_| archive_error())?).map_err(|_| archive_error())?;
    let (mut count, mut size) = (0u32, 0u64);
    let root = lexical(destination);
    let mut written = std::collections::HashSet::new();
    for index in 0..zip.len() {
        cancel.check()?;
        let mut entry = zip.by_index(index).map_err(|_| archive_error())?;
        // yauzl turns backslashes into slashes and refuses these names itself, with a plain error.
        let name = entry.name().map_err(|_| archive_error())?.replace('\\', "/");
        let drive = name.as_bytes().first().is_some_and(u8::is_ascii_alphabetic) && name.as_bytes().get(1) == Some(&b':');
        if drive || name.starts_with('/') || name.split('/').any(|part| part == "..") {
            return Err(Failure::Other);
        }
        let mode = entry.unix_mode().unwrap_or(0);
        count += 1;
        size = size.saturating_add(entry.size());
        if count > 200_000 || name.is_empty() || name.contains('\0') || name.split('/').any(|part| part.contains(':')) || mode & 0xf000 == 0xa000 || size > max_bytes {
            return Err(archive_error());
        }
        let target = lexical(&destination.join(&name));
        if !target.starts_with(&root) || target == root {
            return Err(archive_error());
        }
        if name.ends_with('/') {
            make_directories(&target)?;
            continue;
        }
        make_directories(target.parent().ok_or_else(archive_error)?)?;
        // Two entries with one name: Node's `wx` open stops at the second with EEXIST.
        if !written.insert(target.clone()) {
            return Err(Failure::Other);
        }
        let mut output = create_new(&target, mode & 0o111 != 0).map_err(|_| Failure::Other)?;
        let mut buffer = vec![0u8; 65536];
        loop {
            cancel.check()?;
            let read = entry.read(&mut buffer).map_err(|_| Failure::Other)?;
            if read == 0 {
                break;
            }
            output.write_all(&buffer[..read]).map_err(|_| Failure::Other)?;
        }
    }
    // The zip library keeps one entry per name, so a second entry with the same name is invisible above;
    // Node's second `wx` open fails with EEXIST, which is the same plain error.
    if declared_entries(file).is_some_and(|declared| declared > zip.len()) {
        return Err(Failure::Other);
    }
    Ok(())
}

/// The entry count the end-of-central-directory record announces (None when absent or zip64).
fn declared_entries(file: &Path) -> Option<usize> {
    let bytes = std::fs::read(file).ok()?;
    let start = bytes.len().saturating_sub(22 + 65535);
    let at = bytes[start..].windows(4).rposition(|w| w == [0x50, 0x4b, 0x05, 0x06])? + start;
    let count = u16::from_le_bytes(bytes.get(at + 10..at + 12)?.try_into().ok()?);
    (count != 0xffff).then_some(count as usize)
}

/// `path.resolve` without touching the disk: `.` and empty parts dropped.
fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn make_directories(path: &Path) -> Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path).map_err(|_| Failure::Other)
}

#[cfg(unix)]
fn create_new(path: &Path, executable: bool) -> std::io::Result<std::fs::File> {
    codevalanche_fs_journal::atomic::create_new_with_mode(path, if executable { 0o700 } else { 0o600 })
}
#[cfg(not(unix))]
fn create_new(path: &Path, _: bool) -> std::io::Result<std::fs::File> {
    codevalanche_fs_journal::atomic::create_new_handle(path)
}

// --- the installer the service uses ------------------------------------------------

/// What the machine is, for choosing archives.
#[derive(Clone, Copy)]
pub struct Target {
    pub host: &'static str,
    pub arm64: bool,
}

pub struct SdkInstaller {
    deps: Arc<dyn Deps>,
    fetch: Arc<dyn Fetch>,
    target: Target,
    new_id: Box<dyn Fn() -> String + Send + Sync>,
    plans: Mutex<Vec<InstallPlan>>,
}

impl SdkInstaller {
    /// Keeps a plan for the install that will name it, and returns what the service holds.
    pub fn remember(&self, plan: InstallPlan, available: u64, java: Option<u32>) -> Plan {
        let json = plan_json(&plan, available, java);
        let summary = Plan { id: plan.id.clone(), licences: plan.licences.iter().map(|l| l.hash.clone()).collect(), download_bytes: plan.download_bytes, json };
        let mut plans = self.plans.lock().unwrap();
        plans.retain(|known| known.id != plan.id);
        plans.push(plan);
        if plans.len() > 16 {
            plans.remove(0);
        }
        summary
    }

    pub fn new(deps: Arc<dyn Deps>, fetch: Arc<dyn Fetch>, target: Target, new_id: Box<dyn Fn() -> String + Send + Sync>) -> Self {
        Self { deps, fetch, target, new_id, plans: Mutex::new(Vec::new()) }
    }

    fn read_catalogue(&self, source: &str, cancel: &Cancel) -> Result<String> {
        let mut reply = self.fetch.get(source, None, cancel)?;
        if !(200..300).contains(&reply.status) {
            return Err(catalogue());
        }
        let mut bytes = Vec::new();
        let mut buffer = vec![0u8; 65536];
        loop {
            cancel.check()?;
            let read = reply.body.read(&mut buffer).map_err(|_| Failure::Other)?;
            if read == 0 {
                break;
            }
            bytes.extend_from_slice(&buffer[..read]);
            if bytes.len() > 16 * 1024 * 1024 {
                return Err(catalogue());
            }
        }
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }
}

impl Installer for SdkInstaller {
    fn plan(&self, sdk_directory: &Path, cancel: Option<&Cancel>) -> Result<Plan> {
        let cancel = cancel.cloned().unwrap_or_default();
        let java = self.deps.java(&cancel)?;
        let abi = if self.target.arm64 { "arm64-v8a" } else { "x86_64" };
        let mut packages = Vec::new();
        for source in ["https://dl.google.com/android/repository/repository2-3.xml", "https://dl.google.com/android/repository/sys-img/google_apis/sys-img2-3.xml"] {
            let xml = self.read_catalogue(source, &cancel)?;
            packages.extend(parse_catalogue(&xml, &source[..=source.rfind('/').unwrap()], self.target.host, abi)?);
        }
        let plan = create_plan(&packages, sdk_directory, (self.new_id)())?;
        let available = self.deps.free_bytes(sdk_directory)?;
        Ok(self.remember(plan, available, java.as_ref().map(|j| j.version)))
    }

    fn install(&self, summary: &Plan, acceptance: &Acceptance, progress: &dyn Fn(&str, u64, u64), cancel: &Cancel) -> Result<()> {
        let plan = self.plans.lock().unwrap().iter().find(|known| known.id == summary.id).cloned().ok_or(Failure::new("busy"))?;
        if !acceptance.accepted || acceptance.plan_id != plan.id {
            return Err(Failure::new("consent"));
        }
        if plan.licences.iter().any(|licence| !acceptance.licences.contains(&licence.hash)) {
            return Err(Failure::new("licence"));
        }
        cancel.check()?;
        // No Java check: the runtime writes the device's files itself (`runtime::write_avd`).
        sdk::assert_space(self.deps.free_bytes(&plan.root)? as f64, plan.required_bytes as f64)?;
        self.deps.private_directory(&plan.root)?;
        let staging = plan.root.join(".downloads");
        make_directories(&staging)?;
        let mut completed = 0u64;
        for item in &plan.packages {
            cancel.check()?;
            let destination = item.id.split(';').fold(plan.root.clone(), |path, part| path.join(part));
            if destination.exists() {
                completed += item.bytes;
                continue;
            }
            sdk::assert_space(self.deps.free_bytes(&plan.root)? as f64, (item.bytes * 5 + sdk::FREE_DISK_FLOOR_BYTES) as f64)?;
            let archive = staging.join(format!("{}.part", item.sha));
            download_archive(item, &archive, self.fetch.as_ref(), cancel, &|bytes| progress("download", completed + bytes, plan.download_bytes))?;
            progress("verify", completed + item.bytes, plan.download_bytes);
            let unpack = tempdir_in(&staging)?;
            let outcome = (|| -> Result<()> {
                progress("extract", completed + item.bytes, plan.download_bytes);
                extract_archive(&archive, &unpack, item.bytes * 4, cancel)?;
                let roots: Vec<_> = std::fs::read_dir(&unpack).map_err(|_| Failure::Other)?.filter_map(|e| e.ok()).collect();
                if roots.len() != 1 || !roots[0].path().is_dir() {
                    return Err(Failure::new("archive"));
                }
                let root = roots[0].path();
                write_private(&root.join("package.xml"), item.package_xml.as_bytes())?;
                make_directories(destination.parent().ok_or(Failure::Other)?)?;
                codevalanche_fs_journal::atomic::move_entry(&root, &destination).map_err(|_| Failure::Other)?;
                std::fs::remove_file(&archive).map_err(|_| Failure::Other)
            })();
            let _ = std::fs::remove_dir_all(&unpack);
            outcome?;
            completed += item.bytes;
        }
        let directory = plan.root.join("licenses");
        make_directories(&directory)?;
        for licence in &plan.licences {
            let line = format!("{}\n", Sha1::digest(licence.text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>());
            let mut file = open_private(&directory.join(&licence.id), true).map_err(|_| Failure::Other)?;
            file.write_all(line.as_bytes()).map_err(|_| Failure::Other)?;
        }
        Ok(())
    }
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = open_private(path, false).map_err(|_| Failure::Other)?;
    file.write_all(bytes).map_err(|_| Failure::Other)
}

/// `fs.mkdtemp(staging/unpack-)`.
fn tempdir_in(staging: &Path) -> Result<PathBuf> {
    for attempt in 0..100u32 {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.subsec_nanos());
        let path = staging.join(format!("unpack-{:06x}", (nanos ^ attempt.wrapping_mul(2654435761)) & 0xffffff));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        if builder.create(&path).is_ok() {
            return Ok(path);
        }
    }
    Err(Failure::Other)
}
