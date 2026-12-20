//! `installCodevalancheDedicatedAgentArtifact` and its archive extractor
//! (`codevalancheAcpArchive.ts`): a dedicated agent's publisher binary (OpenCode,
//! Grok Build, Kimi Code; Muse's single file) is downloaded over HTTPS under a
//! size cap, checked against the vendor pin's sha256 / sha512, unpacked (zip,
//! tar / tar.gz, a Brotli-compressed executable) into an owned, fresh folder,
//! and described by `installation.json`. No installer code runs.
//!
//! Codes are Node's: `dedicated_agent_artifact_invalid`,
//! `dedicated_agent_download_failed`, `dedicated_agent_download_too_large`,
//! `dedicated_agent_integrity_mismatch`, `dedicated_agent_managed_root_required`,
//! `acp_archive_invalid`. A failure Node leaves as a raw error (a disk error, a
//! damaged tar) is `acp_initialize_failed` here, which is what setup turns any
//! such error into.
use super::archive_path;
use serde_json::{json, Value};
use sha2::{Digest, Sha256, Sha512};
use std::{
    io::Read,
    path::{Path, PathBuf},
};

pub const MAX_BYTES: u64 = 512 * 1024 * 1024;
const MAX_EXTRACTED_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_ENTRIES: usize = 4096;
const OTHER: &str = "acp_initialize_failed";

/// The vendor pin (`CodevalancheDedicatedAgentArtifact`), as plain data.
#[derive(Clone, Debug)]
pub struct Artifact {
    pub agent_id: String,
    pub version: String,
    pub source: String,
    pub publisher_manifest: String,
    pub format: String,
    pub command: String,
    pub args: Vec<String>,
    pub compressed_command: Option<String>,
    pub algorithm: String,
    pub hex: String,
}
impl Artifact {
    /// A vendor pin shipped in the policy table.
    pub fn from_pin(pin: &crate::acp_connections::policy::ArtifactPin) -> Self {
        Self {
            agent_id: pin.agent_id.to_owned(),
            version: pin.version.to_owned(),
            source: pin.source.to_owned(),
            publisher_manifest: pin.publisher_manifest.to_owned(),
            format: pin.format.to_owned(),
            command: pin.command.to_owned(),
            args: pin.args.iter().map(|a| (*a).to_owned()).collect(),
            compressed_command: pin.compressed_command.map(str::to_owned),
            algorithm: pin.algorithm.to_owned(),
            hex: pin.hex.to_owned(),
        }
    }
    /// A pin read from the JSON Node uses; any wrong shape is an invalid artifact.
    pub fn from_json(value: &Value) -> Result<Self, &'static str> {
        let invalid = "dedicated_agent_artifact_invalid";
        let text = |v: &Value| v.as_str().map(str::to_owned).ok_or(invalid);
        let args = value["args"]
            .as_array()
            .ok_or(invalid)?
            .iter()
            .map(|a| a.as_str().map(str::to_owned).ok_or(invalid))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self {
            agent_id: text(&value["agentId"])?,
            version: text(&value["version"])?,
            source: text(&value["source"])?,
            publisher_manifest: text(&value["publisherManifest"])?,
            format: text(&value["format"])?,
            command: text(&value["command"])?,
            args,
            compressed_command: match value.get("compressedCommand") {
                None => None,
                Some(v) => Some(text(v)?),
            },
            algorithm: text(&value["checksum"]["algorithm"])?,
            hex: text(&value["checksum"]["hex"])?,
        })
    }
}

/// What the HTTPS fetch answered (the `Response` the install looks at).
pub struct Response {
    pub ok: bool,
    /// The `content-length` header, as sent.
    pub content_length: Option<String>,
    pub body: Option<Box<dyn Read + Send>>,
}
/// The outbound `artifact_download` fetch: follows redirects, 120 s limit.
pub trait Fetch {
    fn get(&self, url: &str) -> Result<Response, String>;
}

fn valid_url(value: &str) -> bool {
    url::Url::parse(value).is_ok_and(|u| {
        u.scheme() == "https"
            && u.username().is_empty()
            && u.password().is_none()
            && u.fragment().is_none_or(str::is_empty)
    })
}
/// `Number(header) > MAX_BYTES` (a missing header is 0, text that is no number is NaN).
fn declared_too_large(header: Option<&str>, max: u64) -> bool {
    header.is_some_and(|h| {
        let h = h.trim();
        !h.is_empty() && h.parse::<f64>().is_ok_and(|n| n > max as f64)
    })
}
fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}
fn validate(root: &Path, pin: &Artifact) -> bool {
    use regex::Regex;
    let id = Regex::new(r"^[a-z0-9][a-z0-9._-]{0,127}$").unwrap();
    let version = Regex::new(r"^[0-9][A-Za-z0-9.+_-]{0,127}$").unwrap();
    let expected = match pin.algorithm.as_str() {
        "sha256" => 64,
        "sha512" => 128,
        _ => return false,
    };
    root.is_absolute()
        && id.is_match(&pin.agent_id)
        && version.is_match(&pin.version)
        && valid_url(&pin.source)
        && valid_url(&pin.publisher_manifest)
        && ["zip", "tar", "file"].contains(&pin.format.as_str())
        && pin.args.len() <= 256
        && pin
            .args
            .iter()
            .all(|a| utf16_len(a) <= 16_384 && !a.contains('\0'))
        && pin.compressed_command.as_ref().is_none_or(|c| {
            pin.format != "file" && *c == format!("{}.br", pin.command)
        })
        && pin.hex.len() == expected
        && pin.hex.bytes().all(|b| b.is_ascii_hexdigit())
}

fn hex_of(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn digest(algorithm: &str, bytes: &[u8]) -> String {
    if algorithm == "sha512" {
        hex_of(&Sha512::digest(bytes))
    } else {
        hex_of(&Sha256::digest(bytes))
    }
}

fn other<E>(_: E) -> String {
    OTHER.to_owned()
}
fn mkdir(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path)
            .map_err(other)
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(path).map_err(other)
    }
}
fn open_new(path: &Path, mode: u32) -> std::io::Result<std::fs::File> {
    codevalanche_fs_journal::atomic::create_new_with_mode(path, mode)
}
/// `writeFile(..., { flag: "wx", mode: 0o600 })`.
fn write_new(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    open_new(path, 0o600)?.write_all(bytes)
}
fn mkdtemp(parent: &Path, prefix: &str) -> Result<PathBuf, String> {
    for _ in 0..16 {
        let suffix: String = (0..6)
            .map(|_| (b'a' + rand::random::<u8>() % 26) as char)
            .collect();
        let path = parent.join(format!("{prefix}{suffix}"));
        #[cfg(unix)]
        let created = {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new().mode(0o700).create(&path)
        };
        #[cfg(not(unix))]
        let created = std::fs::create_dir(&path);
        if created.is_ok() {
            return Ok(path);
        }
    }
    Err(OTHER.into())
}
fn link_count(meta: &std::fs::Metadata) -> u64 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        meta.nlink()
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        1
    }
}

/// The member path under the archive's root, or `acp_archive_invalid`.
fn member(root: &Path, name: &str) -> Result<PathBuf, String> {
    archive_path(root, name).map_err(str::to_owned)
}
struct Budget {
    total: u64,
    entries: usize,
}
impl Budget {
    fn check(&mut self, root: &Path, name: &str, size: u64) -> Result<PathBuf, String> {
        self.entries += 1;
        self.total = self.total.saturating_add(size);
        if self.entries > MAX_ENTRIES || self.total > MAX_EXTRACTED_BYTES {
            return Err("acp_archive_invalid".into());
        }
        member(root, name)
    }
}

// --- tar -------------------------------------------------------------------

fn tar_reader(bytes: &[u8]) -> Box<dyn Read + '_> {
    if bytes.starts_with(&[0x1f, 0x8b]) {
        Box::new(flate2::read::MultiGzDecoder::new(bytes))
    } else {
        Box::new(bytes)
    }
}
/// Only files and directories (`Some(is_directory)`); links, devices and pipes are not.
fn tar_kind(entry: &tar::Entry<impl Read>) -> Option<bool> {
    match entry.header().entry_type() {
        tar::EntryType::Regular => Some(false),
        tar::EntryType::Directory => Some(true),
        _ => None,
    }
}
fn extract_tar(bytes: &[u8], root: &Path) -> Result<(), String> {
    // Listing first: nothing is written unless every entry is acceptable.
    let mut budget = Budget {
        total: 0,
        entries: 0,
    };
    let mut archive = tar::Archive::new(tar_reader(bytes));
    let mut invalid = false;
    for entry in archive.entries().map_err(other)? {
        let entry = entry.map_err(other)?;
        let name = entry.path().map_err(other)?.to_string_lossy().into_owned();
        let kind = tar_kind(&entry);
        let name = if kind == Some(true) && (name == "." || name == "./") {
            ".".to_owned()
        } else {
            name
        };
        if budget.check(root, &name, entry.size()).is_err() || kind.is_none() {
            invalid = true;
        }
    }
    if invalid {
        return Err("acp_archive_invalid".into());
    }
    let mut archive = tar::Archive::new(tar_reader(bytes));
    for entry in archive.entries().map_err(other)? {
        let mut entry = entry.map_err(other)?;
        let name = entry.path().map_err(other)?.to_string_lossy().into_owned();
        let directory = tar_kind(&entry) == Some(true);
        let target = member(root, if directory && (name == "." || name == "./") { "." } else { &name })?;
        if directory {
            mkdir(&target)?;
            continue;
        }
        if let Some(parent) = target.parent() {
            mkdir(parent)?;
        }
        // node-tar replaces a file that is already there.
        let _ = std::fs::remove_file(&target);
        let mode = entry.header().mode().map_err(other)? & 0o777 & !0o022;
        let mut file = open_new(&target, mode).map_err(other)?;
        std::io::copy(&mut entry, &mut file).map_err(other)?;
    }
    Ok(())
}

// --- zip -------------------------------------------------------------------

const CP437: &str = "\u{c7}\u{fc}\u{e9}\u{e2}\u{e4}\u{e0}\u{e5}\u{e7}\u{ea}\u{eb}\u{e8}\u{ef}\u{ee}\u{ec}\u{c4}\u{c5}\u{c9}\u{e6}\u{c6}\u{f4}\u{f6}\u{f2}\u{fb}\u{f9}\u{ff}\u{d6}\u{dc}\u{a2}\u{a3}\u{a5}\u{20a7}\u{192}\u{e1}\u{ed}\u{f3}\u{fa}\u{f1}\u{d1}\u{aa}\u{ba}\u{bf}\u{2310}\u{ac}\u{bd}\u{bc}\u{a1}\u{ab}\u{bb}\u{2591}\u{2592}\u{2593}\u{2502}\u{2524}\u{2561}\u{2562}\u{2556}\u{2555}\u{2563}\u{2551}\u{2557}\u{255d}\u{255c}\u{255b}\u{2510}\u{2514}\u{2534}\u{252c}\u{251c}\u{2500}\u{253c}\u{255e}\u{255f}\u{255a}\u{2554}\u{2569}\u{2566}\u{2560}\u{2550}\u{256c}\u{2567}\u{2568}\u{2564}\u{2565}\u{2559}\u{2558}\u{2552}\u{2553}\u{256b}\u{256a}\u{2518}\u{250c}\u{2588}\u{2584}\u{258c}\u{2590}\u{2580}\u{3b1}\u{df}\u{393}\u{3c0}\u{3a3}\u{3c3}\u{b5}\u{3c4}\u{3a6}\u{398}\u{3a9}\u{3b4}\u{221e}\u{3c6}\u{3b5}\u{2229}\u{2261}\u{b1}\u{2265}\u{2264}\u{2320}\u{2321}\u{f7}\u{2248}\u{b0}\u{2219}\u{b7}\u{221a}\u{207f}\u{b2}\u{25a0}\u{a0}";

/// One central-directory record (what yauzl reads for an entry).
struct ZipEntry {
    name: String,
    flags: u16,
    method: u16,
    compressed: u64,
    size: u64,
    attributes: u32,
    offset: u64,
}
/// The entries of a zip, in directory order. Zip64 archives are not read.
fn zip_entries(bytes: &[u8]) -> Option<Vec<ZipEntry>> {
    let u16_at = |at: usize| bytes.get(at..at + 2).map(|b| u16::from_le_bytes([b[0], b[1]]));
    let u32_at = |at: usize| bytes.get(at..at + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
    let last = bytes.len().checked_sub(22)?;
    let eocd = (last.saturating_sub(65_535)..=last).rev().find(|&at| bytes[at..].starts_with(b"PK\x05\x06"))?;
    let count = u16_at(eocd + 10)? as usize;
    let mut at = u32_at(eocd + 16)? as usize;
    if count == 0xFFFF || at == 0xFFFF_FFFF || u32_at(eocd + 12)? == 0xFFFF_FFFF {
        return None;
    }
    let mut entries = Vec::with_capacity(count.min(MAX_ENTRIES + 1));
    for _ in 0..count {
        if !bytes.get(at..)?.starts_with(b"PK\x01\x02") {
            return None;
        }
        let flags = u16_at(at + 8)?;
        let (name_len, extra_len, comment_len) = (u16_at(at + 28)? as usize, u16_at(at + 30)? as usize, u16_at(at + 32)? as usize);
        let raw = bytes.get(at + 46..at + 46 + name_len)?;
        let name = if flags & 0x800 != 0 {
            String::from_utf8_lossy(raw).into_owned()
        } else {
            let table: Vec<char> = CP437.chars().collect();
            raw.iter().map(|&b| if b < 0x80 { b as char } else { table[b as usize - 0x80] }).collect()
        };
        entries.push(ZipEntry {
            name,
            flags,
            method: u16_at(at + 10)?,
            compressed: u32_at(at + 20)? as u64,
            size: u32_at(at + 24)? as u64,
            attributes: u32_at(at + 38)?,
            offset: u32_at(at + 42)? as u64,
        });
        at += 46 + name_len + extra_len + comment_len;
    }
    Some(entries)
}
/// Opening an entry's data (`openReadStream`): encrypted, an unsupported method or
/// a bad local header are refused before anything is written.
fn zip_open<'a>(bytes: &'a [u8], entry: &ZipEntry) -> Option<&'a [u8]> {
    if entry.flags & 1 != 0 || !matches!(entry.method, 0 | 8) {
        return None;
    }
    let at = entry.offset as usize;
    if !bytes.get(at..)?.starts_with(b"PK\x03\x04") {
        return None;
    }
    let skip = 30 + u16::from_le_bytes([*bytes.get(at + 26)?, *bytes.get(at + 27)?]) as usize + u16::from_le_bytes([*bytes.get(at + 28)?, *bytes.get(at + 29)?]) as usize;
    bytes.get(at + skip..at + skip + entry.compressed as usize)
}
/// What the stream yields: at most one byte more than the entry declares.
fn zip_read(packed: &[u8], entry: &ZipEntry) -> Vec<u8> {
    let mut out = Vec::new();
    if entry.method == 0 {
        out.extend_from_slice(&packed[..packed.len().min(entry.size.saturating_add(1) as usize)]);
    } else {
        let _ = flate2::read::DeflateDecoder::new(packed).take(entry.size.saturating_add(1)).read_to_end(&mut out);
    }
    out
}
fn extract_zip(bytes: &[u8], root: &Path) -> Result<(), String> {
    let invalid = || "acp_archive_invalid".to_owned();
    let entries = zip_entries(bytes).ok_or_else(invalid)?;
    let mut budget = Budget { total: 0, entries: 0 };
    for entry in &entries {
        // yauzl's strict names: no backslash, drive or leading slash, no `..`.
        if entry.name.contains('\\') {
            return Err(invalid());
        }
        let target = budget.check(root, &entry.name, entry.size)?;
        let kind = (entry.attributes >> 16) & 0o170000;
        if kind != 0 && kind != 0o100000 && kind != 0o040000 {
            return Err(invalid());
        }
        if entry.name.ends_with('/') {
            mkdir(&target).map_err(|_| invalid())?;
        } else {
            if let Some(parent) = target.parent() {
                mkdir(parent).map_err(|_| invalid())?;
            }
            let packed = zip_open(bytes, entry).ok_or_else(invalid)?;
            let mut file = open_new(&target, 0o600).map_err(|_| invalid())?;
            // The bytes that arrive are written. A stream longer than declared is stopped
            // before the chunk that crosses the size (chunks of 16 KiB); one that ends
            // short has written all it had. Either way the entry fails.
            let data = zip_read(packed, entry);
            let written = if data.len() as u64 > entry.size { (entry.size as usize / 16_384) * 16_384 } else { data.len() };
            std::io::Write::write_all(&mut file, &data[..written]).map_err(|_| invalid())?;
            if data.len() as u64 != entry.size {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

/// `extractCodevalancheAcpArchive`: `kind` is `zip` or `tar`.
pub fn extract(bytes: &[u8], root: &Path, kind: &str) -> Result<(), String> {
    if kind == "tar" {
        extract_tar(bytes, root)
    } else {
        extract_zip(bytes, root)
    }
}

// --- install ---------------------------------------------------------------

fn download(fetch: &dyn Fetch, url: &str, max: u64) -> Result<Vec<u8>, String> {
    let response = fetch.get(url)?;
    let body = match (response.ok, response.body) {
        (true, Some(body)) => body,
        _ => return Err("dedicated_agent_download_failed".into()),
    };
    if declared_too_large(response.content_length.as_deref(), max) {
        return Err("dedicated_agent_download_too_large".into());
    }
    let mut bytes = Vec::new();
    // One byte past the cap tells an over-long body from one that ends exactly on it.
    body.take(max + 1)
        .read_to_end(&mut bytes)
        .map_err(other)?;
    if bytes.len() as u64 > max {
        return Err("dedicated_agent_download_too_large".into());
    }
    Ok(bytes)
}
fn decompress_brotli(compressed: &[u8]) -> Result<Vec<u8>, ()> {
    let mut out = Vec::new();
    brotli::Decompressor::new(compressed, 4096)
        .take(MAX_BYTES + 1)
        .read_to_end(&mut out)
        .map_err(|_| ())?;
    if out.len() as u64 > MAX_BYTES {
        return Err(());
    }
    Ok(out)
}

pub struct Installation {
    pub root: PathBuf,
    pub command: PathBuf,
    pub args: Vec<String>,
    /// The record kept on the connection (and, with `schemaVersion`, in `installation.json`).
    pub record: Value,
}

/// `installCodevalancheDedicatedAgentArtifact`: `root` is `<profile>/acp-installs`.
pub fn install(root: &Path, pin: &Artifact, fetch: &dyn Fetch) -> Result<Installation, String> {
    let invalid = "dedicated_agent_artifact_invalid".to_owned();
    if !validate(root, pin) {
        return Err(invalid);
    }
    member(root, &pin.command)?;
    let bytes = download(fetch, &pin.source, MAX_BYTES)?;
    if digest(&pin.algorithm, &bytes) != pin.hex.to_ascii_lowercase() {
        return Err("dedicated_agent_integrity_mismatch".into());
    }
    mkdir(root)?;
    if std::fs::symlink_metadata(root)
        .map_err(other)?
        .file_type()
        .is_symlink()
    {
        return Err("dedicated_agent_managed_root_required".into());
    }
    let real = std::fs::canonicalize(root).map_err(other)?;
    let owned = mkdtemp(&real, &format!("{}-{}-", pin.agent_id, pin.version))?;
    let command = member(&owned, &pin.command)?;
    if pin.format == "file" {
        if let Some(parent) = command.parent() {
            mkdir(parent)?;
        }
        write_new(&command, &bytes).map_err(other)?;
    } else {
        // Both readers consume the verified bytes directly. A second copy here
        // would survive every install, even a failed extraction.
        extract(&bytes, &owned, &pin.format)?;
    }
    if let Some(compressed) = &pin.compressed_command {
        let packed = member(&owned, compressed)?;
        let unpacked = std::fs::read(&packed)
            .map_err(|_| ())
            .and_then(|b| decompress_brotli(&b))
            .and_then(|original| write_new(&command, &original).map_err(|_| ()));
        if unpacked.is_err() {
            return Err(invalid);
        }
    }
    let meta = std::fs::symlink_metadata(&command).map_err(other)?;
    let real_command = std::fs::canonicalize(&command).map_err(other)?;
    let real_owned = std::fs::canonicalize(&owned).map_err(other)?;
    if !meta.is_file()
        || meta.file_type().is_symlink()
        || link_count(&meta) != 1
        || real_command.strip_prefix(&real_owned).ok() != command.strip_prefix(&owned).ok()
    {
        return Err(invalid);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&command, std::fs::Permissions::from_mode(0o700)).map_err(other)?;
    }
    let text = |p: &Path| p.to_string_lossy().into_owned();
    let mut record = json!({
        "root": text(&owned), "command": text(&command), "args": pin.args,
        "agentId": pin.agent_id, "version": pin.version, "source": pin.source,
        "publisherManifest": pin.publisher_manifest,
    });
    if let Some(compressed) = &pin.compressed_command {
        record["compressedCommand"] = json!(compressed);
    }
    record["checksum"] = json!({"algorithm": pin.algorithm, "hex": pin.hex.to_ascii_lowercase()});
    record["executableSha256"] = json!(digest("sha256", &std::fs::read(&command).map_err(other)?));
    record["integrity"] = json!("verified_publisher_checksum");
    let mut file = json!({"schemaVersion": 1});
    for (key, value) in record.as_object().into_iter().flatten() {
        file[key] = value.clone();
    }
    write_new(&owned.join("installation.json"), format!("{file}\n").as_bytes()).map_err(other)?;
    Ok(Installation {
        root: owned,
        command,
        args: pin.args.clone(),
        record,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    struct Bytes(Vec<u8>);
    impl Fetch for Bytes {
        fn get(&self, _: &str) -> Result<Response, String> {
            Ok(Response {
                ok: true,
                content_length: None,
                body: Some(Box::new(Cursor::new(self.0.clone()))),
            })
        }
    }
    #[test]
    fn the_size_cap_counts_the_bytes_that_arrive() {
        assert_eq!(download(&Bytes(vec![0; 10]), "https://x/", 10).unwrap().len(), 10);
        assert_eq!(
            download(&Bytes(vec![0; 11]), "https://x/", 10).unwrap_err(),
            "dedicated_agent_download_too_large"
        );
    }
    #[test]
    fn a_declared_length_is_read_as_a_number() {
        assert!(declared_too_large(Some("11"), 10));
        assert!(!declared_too_large(Some("10"), 10));
        assert!(!declared_too_large(Some("abc"), 10));
        assert!(!declared_too_large(Some(""), 10));
        assert!(!declared_too_large(None, 10));
    }

    #[test]
    fn disk_budget_extracts_verified_bytes_without_retaining_a_second_download() {
        let temp = tempfile::tempdir().unwrap();
        let data = vec![42; 1024 * 1024];
        let mut archive = tar::Builder::new(Vec::new());
        let mut header = tar::Header::new_gnu();
        header.set_size(data.len() as u64);
        header.set_mode(0o700);
        header.set_cksum();
        archive.append_data(&mut header, "bin/tool", data.as_slice()).unwrap();
        let fetch = Bytes(archive.into_inner().unwrap());
        let mut pin = Artifact {
            agent_id: "fixture".into(),
            version: "1.0".into(),
            source: "https://example.invalid/tool.tar".into(),
            publisher_manifest: "https://example.invalid/manifest".into(),
            format: "tar".into(),
            command: "bin/tool".into(),
            args: vec![],
            compressed_command: None,
            algorithm: "sha256".into(),
            hex: digest("sha256", &fetch.0),
        };
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    let result = install(temp.path(), &pin, &fetch).unwrap();
                    assert_eq!(std::fs::read(result.command).unwrap(), data);
                    assert!(result.root.join("installation.json").is_file());
                });
            }
        });
        let invalid = Bytes(vec![0xff; 65536]);
        pin.hex = digest("sha256", &invalid.0);
        assert!(install(temp.path(), &pin, &invalid).is_err());
        let copies: Vec<_> = std::fs::read_dir(temp.path()).unwrap()
            .map(|entry| entry.unwrap().path().join(".downloaded-artifact"))
            .filter_map(|path| path.metadata().ok().map(|m| m.len()))
            .collect();
        eprintln!("4 concurrent successes and 1 failure: {} downloads, {} bytes retained",
            copies.len(), copies.iter().sum::<u64>());
        assert!(copies.is_empty());
    }
}
