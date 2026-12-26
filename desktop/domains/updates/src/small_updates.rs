//! Small updates: rebuilds the next installer, byte for byte, from the one the
//! running version was installed from plus the parts that changed.
//!
//! Only the transfer is different. The signed feed names every part by SHA-256,
//! the rebuilt file must match the same signed SHA-512 as a full download, and
//! the install, its rollback and the person's data are untouched by this code.
//! Any refusal returns `false`, which means: do the ordinary full transfer.
//!
//! Parts are cut by content, not at fixed offsets, so an insertion early in the
//! installer does not shift every later part. The missing ones are read with
//! HTTP ranges out of the published installer itself; nothing else is hosted.
//! `scripts/prepare-small-update-parts.mjs` cuts with the same rule
//! (shared vector: `tests/fixtures/installer-files-cut.json`). If the two ever
//! disagreed, fewer parts would be reused and nothing wrong could be built.
use crate::{feed::Candidate, storage, verify_feed, HttpRequest, HttpTransport};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use sha2::{Digest, Sha256, Sha512};
use std::{
    cell::Cell,
    collections::{BTreeMap, HashMap},
    fs::{self, File},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU8, Ordering},
};

const SCHEMA: &str = "codevalanche.installer-files@2";
const CUT_BITS: u32 = 18;
const MIN_PART: usize = 1 << (CUT_BITS - 2);
const MAX_PART: usize = 1 << (CUT_BITS + 2);
const MAX_INSTALLER: u64 = 8 * 1024 * 1024 * 1024;
const MAX_PARTS: usize = 8192;
/// Reusable bytes between two missing parts that are cheaper to download again
/// than to skip with one more request.
const BRIDGE: u64 = 256 * 1024;

type PartHash = [u8; 32];

#[derive(Clone, Copy)]
struct Part {
    hash: PartHash,
    size: u64,
    /// Where the base installer holds these bytes; `None` means download them.
    base: Option<u64>,
}

/// Prefer the exact release, then the numeric version behind a stable build
/// label. Ordering equality alone also matches unrelated suffixes.
pub(crate) fn base(root: &Path, current: &str) -> Option<PathBuf> {
    let current = current.trim_start_matches(['v', 'V']);
    let stable = current.split_once("-stable-").map(|(version, _)| version);
    [Some(current), stable]
        .into_iter()
        .flatten()
        .find_map(|version| {
            if !crate::feed::safe_version(version) || crate::compare_versions(current, version) != 0
            {
                return None;
            }
            let dir = root.join(version);
            let record = storage::read_json(&dir.join("download.json")).ok()??;
            if record["version"] != version || record["phase"] != "ready_to_install" {
                return None;
            }
            let name = record["fileName"]
                .as_str()
                .filter(|name| crate::feed::safe_file(name))?;
            let path = dir.join(name);
            storage::open_file(&path, false, false).ok()?;
            Some(path)
        })
}

fn gear() -> [u32; 256] {
    std::array::from_fn(|index| {
        let digest = Sha256::digest(format!("{SCHEMA}\n{index}").as_bytes());
        u32::from_le_bytes([digest[0], digest[1], digest[2], digest[3]])
    })
}

/// Length of the first part of `bytes`, which holds a full `MAX_PART` unless
/// the file ends there.
fn cut(gear: &[u32; 256], bytes: &[u8]) -> usize {
    let end = bytes.len().min(MAX_PART);
    if end <= MIN_PART {
        return end;
    }
    let roll = |hash: u32, byte: &u8| (hash << 1).wrapping_add(gear[usize::from(*byte)]);
    let mut hash = bytes[MIN_PART - 32..MIN_PART].iter().fold(0, roll);
    for (index, byte) in bytes[MIN_PART..end].iter().enumerate() {
        hash = roll(hash, byte);
        if hash >> (32 - CUT_BITS) == 0 {
            return MIN_PART + index + 1;
        }
    }
    end
}

fn aborted(control: &AtomicU8) -> Result<(), String> {
    if control.load(Ordering::SeqCst) == 0 {
        Ok(())
    } else {
        Err("installer_files_aborted".into())
    }
}

/// The signed part list, bound to exactly the installer that was offered.
fn parts(candidate: &Candidate, keys: &[String]) -> Result<Vec<Part>, String> {
    let invalid = || "installer_files_manifest_invalid".to_owned();
    let document = candidate
        .installer_files_feed
        .as_ref()
        .ok_or("installer_files_unsigned")?;
    let body = verify_feed(document, keys).map_err(|_| "installer_files_unsigned")?;
    let installer = &body["installer"];
    let size = candidate.expected_total_bytes;
    if body["updatesHalted"] == true
        || body["version"] != candidate.version
        || body["commit"] != candidate.commit
        || body["channel"] != candidate.channel
        || installer["url"] != candidate.artifact_url
        || installer["fileName"] != candidate.file_name
        || installer["sha512"] != candidate.sha512
        || installer["sizeBytes"].as_u64() != Some(size)
        || size == 0
        || size > MAX_INSTALLER
        || body["installerFiles"]["schema"] != SCHEMA
    {
        return Err(invalid());
    }
    let url = url::Url::parse(&candidate.artifact_url).map_err(|_| invalid())?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid());
    }
    let listed = body["installerFiles"]["parts"]
        .as_array()
        .filter(|parts| !parts.is_empty() && parts.len() <= MAX_PARTS)
        .ok_or_else(invalid)?;
    let mut total = 0u64;
    let mut parts = Vec::with_capacity(listed.len());
    for part in listed {
        let pair = part
            .as_array()
            .filter(|p| p.len() == 2)
            .ok_or_else(invalid)?;
        let size = pair[0]
            .as_u64()
            .filter(|size| (1..=MAX_PART as u64).contains(size))
            .ok_or_else(invalid)?;
        let hash = pair[1]
            .as_str()
            .and_then(|text| STANDARD.decode(text).ok())
            .and_then(|bytes| PartHash::try_from(bytes).ok())
            .ok_or_else(invalid)?;
        total += size;
        parts.push(Part {
            hash,
            size,
            base: None,
        });
    }
    if total != size {
        return Err(invalid());
    }
    Ok(parts)
}

/// Every part of the base installer, by hash. The base is not trusted: a part
/// is read again and checked against the signed list when it is used.
fn index(base: &mut File, control: &AtomicU8) -> Result<HashMap<PartHash, (u64, u64)>, String> {
    let gear = gear();
    let mut found = HashMap::new();
    let mut window = Vec::with_capacity(4 * MAX_PART);
    let (mut start, mut offset, mut ended) = (0usize, 0u64, false);
    loop {
        aborted(control)?;
        if !ended && window.len() - start < MAX_PART {
            window.drain(..start);
            start = 0;
            let room = (4 * MAX_PART - window.len()) as u64;
            let read = Read::by_ref(base)
                .take(room)
                .read_to_end(&mut window)
                .map_err(|_| "installer_files_base_unreadable")?;
            ended = (read as u64) < room;
        }
        if start == window.len() {
            return Ok(found);
        }
        let length = cut(&gear, &window[start..]);
        let hash = Sha256::digest(&window[start..start + length]).into();
        found.insert(hash, (offset, length as u64));
        start += length;
        offset += length as u64;
        if offset > MAX_INSTALLER {
            return Err("installer_files_base_unreadable".into());
        }
    }
}

/// One response body for `length` bytes at `offset` of the published installer.
fn request_range(
    transport: &dyn HttpTransport,
    candidate: &Candidate,
    offset: u64,
    length: u64,
) -> Result<Box<dyn Read + Send>, String> {
    let last = offset + length - 1;
    let response = transport.get(HttpRequest {
        url: candidate.artifact_url.clone(),
        headers: BTreeMap::from([
            ("Accept-Encoding".into(), "identity".into()),
            ("Range".into(), format!("bytes={offset}-{last}")),
        ]),
    })?;
    let expected = format!("bytes {offset}-{last}/{}", candidate.expected_total_bytes);
    if response.status != 206
        || response.headers.get("content-range") != Some(&expected)
        || response
            .headers
            .get("content-length")
            .is_some_and(|s| s.parse::<u64>().ok() != Some(length))
        || response
            .headers
            .get("content-encoding")
            .is_some_and(|encoding| encoding != "identity")
    {
        return Err("installer_files_transfer_failed".into());
    }
    Ok(response.body)
}

/// Continue a dropped range once, at the exact next byte still needed by
/// read_exact. Even a split part must pass its single signed hash before
/// reaching the file. The retry budget is shared by all ranges.
struct Ranges<'a> {
    transport: &'a dyn HttpTransport,
    candidate: &'a Candidate,
    control: &'a AtomicU8,
    retry: Option<&'a Path>,
    no_space: &'a Cell<bool>,
    body: Option<Box<dyn Read + Send>>,
    next: u64,
    end: u64,
}

fn create_retry_marker(marker: &Path) -> std::io::Result<()> {
    #[cfg(test)]
    transfer_tests::before_retry_marker()?;
    fs::create_dir(marker)
}

impl Read for Ranges<'_> {
    fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
        use std::io::Error;
        if bytes.is_empty() {
            return Ok(0);
        }
        loop {
            aborted(self.control).map_err(Error::other)?;
            if self.body.is_none() {
                match request_range(
                    self.transport,
                    self.candidate,
                    self.next,
                    self.end - self.next,
                ) {
                    // A stop that arrived with the headers must not wait for
                    // the first byte of a stalled body.
                    Ok(body) => {
                        aborted(self.control).map_err(Error::other)?;
                        self.body = Some(body);
                    }
                    Err(code) if code == "update_transport_failed" => {}
                    Err(code) => return Err(Error::other(code)),
                }
            }
            if let Some(input) = &mut self.body {
                match input.read(bytes) {
                    Ok(n) if n > 0 || self.next == self.end => {
                        self.next += n as u64;
                        return Ok(n);
                    }
                    Err(error) if self.next == self.end => return Err(error),
                    _ => {}
                }
            }
            aborted(self.control).map_err(Error::other)?;
            let marker = self
                .retry
                .take()
                .ok_or_else(|| Error::other("installer_files_transfer_failed"))?;
            // read_part erases I/O causes. Record only this local failure,
            // never a status or a read error from the response body.
            create_retry_marker(marker).map_err(|error| {
                self.no_space.set(storage_full(&error));
                Error::other("installer_files_storage_failed")
            })?;
            self.body = None;
        }
    }
}

/// Downloads short reusable stretches again when they only separate two
/// missing parts, so a scattered change does not become hundreds of requests.
fn bridge(parts: &mut [Part]) {
    let mut last_missing: Option<usize> = None;
    for index in 0..parts.len() {
        if parts[index].base.is_some() {
            continue;
        }
        if let Some(previous) = last_missing {
            let gap = &mut parts[previous + 1..index];
            if gap.iter().map(|part| part.size).sum::<u64>() <= BRIDGE {
                gap.iter_mut().for_each(|part| part.base = None);
            }
        }
        last_missing = Some(index);
    }
}

fn read_part(input: &mut dyn Read, part: &Part, buffer: &mut [u8]) -> Result<(), String> {
    let bytes = &mut buffer[..part.size as usize];
    input
        .read_exact(bytes)
        .map_err(|_| "installer_files_transfer_failed")?;
    if PartHash::from(Sha256::digest(&*bytes)) != part.hash {
        return Err("installer_files_hash_mismatch".into());
    }
    Ok(())
}

const SCRATCH: &str = ".installer-files-v2";
pub(crate) const REBUILT: &str = "installer.rebuilt";

struct Assembly<'a> {
    version_dir: &'a Path,
    retry: bool,
}

/// One shared retry for a lost process or a lost connection. An empty
/// directory records the spent retry before issuing another range request.
/// Never consume the previous writer's bytes as an HTTP prefix.
fn discard_interrupted(version_dir: &Path, interrupted: bool) -> Option<Assembly<'_>> {
    let directory = version_dir.join(SCRATCH);
    let retry = directory.join("retry");
    storage::validate_ancestors(&retry).ok()?;
    let previous = directory.try_exists().ok()?;
    if previous {
        let spent = retry.try_exists().ok()?;
        // A crash between removing the spent marker and its parent leaves
        // an empty directory. It must not grant a fresh retry on restart.
        let assembled = directory.join("assembled");
        let had_output = fs::symlink_metadata(&assembled).is_ok();
        storage::remove_file(&assembled).ok()?;
        if spent {
            fs::remove_dir(&retry).ok()?;
        }
        fs::remove_dir(&directory).ok()?;
        if spent || !had_output {
            return None;
        }
    }
    // A scratch directory without recovery authority is stale. An interrupted
    // HTTP transfer without scratch stays on HTTP, even at offset zero.
    if previous != interrupted {
        return None;
    }
    Some(Assembly {
        version_dir,
        retry: previous,
    })
}

/// Use the same on-disk pause signal as the whole-file writer, but never
/// expose unverified local bytes as an HTTP resume offset.
fn create_pause_marker(partial: &Path) -> Result<(), String> {
    let file = storage::open_file(partial, true, true)?;
    if file
        .metadata()
        .map_err(|_| "installer_files_storage_failed")?
        .len()
        != 0
    {
        return Err("installer_files_transfer_started".into());
    }
    file.sync_all()
        .map_err(|_| "installer_files_storage_failed".into())
}

impl crate::NativeUpdateService {
    /// The installer kept for reuse, while small updates are switched on.
    pub(crate) fn small_update_base(&self) -> Option<PathBuf> {
        if !self.config.small_updates || self.config.experimental_installer_files.is_some() {
            return None;
        }
        base(&self.config.staging_root, &self.config.current_version)
    }
    /// What `transfer` tries before asking for the whole installer. `true`: the
    /// transfer has ended, staged or stopped by the person. `false`: go on with
    /// the ordinary download.
    pub(crate) fn reconstruct(
        &self,
        candidate: &Candidate,
        interrupted: bool,
        version_dir: &Path,
        partial: &Path,
    ) -> Result<bool, String> {
        let progress = |count: u64| {
            self.publish(json!({"status":"downloading","bytesDownloaded":count,"totalBytes":candidate.expected_total_bytes,"resumed":false}))
        };
        let small = self.config.small_updates && self.config.experimental_installer_files.is_none();
        let rebuilt = version_dir.join(REBUILT);
        let assembly = small
            .then(|| discard_interrupted(version_dir, interrupted))
            .flatten();
        let reconstructed = if let Some(config) = &self.config.experimental_installer_files {
            crate::installer_files::reconstruct(
                config,
                candidate,
                &self.config.staging_root,
                &self.keys,
                self.transport.as_ref(),
                &self.stop,
                progress,
            )
        } else if small
            && rebuilt
                .try_exists()
                .map_err(|_| "update_staging_artifact_corrupt")?
        {
            // A real HTTP prefix takes precedence over any leftover local file.
            if storage::open_file(partial, true, true)?
                .metadata()
                .map_err(|_| "update_staging_artifact_corrupt")?
                .len()
                == 0
            {
                true
            } else {
                storage::remove_file(&rebuilt)?;
                false
            }
        } else if let Some((assembly, base)) = assembly.zip(self.small_update_base()) {
            reconstruct(
                &base,
                candidate,
                assembly,
                &self.keys,
                self.transport.as_ref(),
                &self.stop,
                progress,
            )
        } else {
            false
        };
        if small && reconstructed {
            // Check the retained file against the current offer, including the
            // final disk read after the verifying notification. Only a failed
            // local check may fall through to an ordinary whole-file request.
            let attempt = self
                .verify_file(candidate, &rebuilt)
                .and_then(|()| self.finish_transfer(candidate, rebuilt.clone(), false, None, None));
            match attempt {
                Err(code)
                    if matches!(
                        code.as_str(),
                        "update_checksum_mismatch" | "update_staging_artifact_corrupt"
                    ) =>
                {
                    storage::remove_file(&rebuilt)?;
                    progress(0);
                }
                result => return result.map(|()| true),
            }
        } else if reconstructed {
            if self.verify_file(candidate, partial).is_ok() {
                return self
                    .finish_transfer(candidate, partial.to_owned(), false, None, None)
                    .map(|()| true);
            }
            storage::remove_file(partial)?;
        }
        Ok(false)
    }
}

#[cfg(test)]
mod transfer_tests;

fn storage_full(error: &std::io::Error) -> bool {
    // Windows also reports HANDLE_DISK_FULL, DISK_FULL and
    // DISK_QUOTA_EXCEEDED as raw OS errors.
    matches!(
        error.kind(),
        std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded
    ) || (cfg!(windows) && matches!(error.raw_os_error(), Some(39 | 112 | 1295)))
}

fn open_assembly(path: &Path, no_space: &Cell<bool>) -> Result<File, String> {
    storage::open_file_observed(path, true, true, |error| no_space.set(storage_full(error)))
}

fn write_part(output: &mut File, bytes: &[u8]) -> std::io::Result<()> {
    #[cfg(test)]
    transfer_tests::before_write()?;
    output.write_all(bytes)
}

/// One write of the ordinary transfer at `offset`. The retained installer is
/// only a cache: when the volume is full, it gives its space back and the same
/// bytes are written once more. Any other error leaves it alone.
pub(crate) fn write_or_release(
    output: &mut File,
    offset: u64,
    bytes: &[u8],
    base: impl FnOnce() -> Option<PathBuf>,
) -> std::io::Result<()> {
    let error = match write_part(output, bytes) {
        Ok(()) => return Ok(()),
        Err(error) => error,
    };
    let released = storage_full(&error)
        && base().is_some_and(|installer| storage::remove_file(&installer).is_ok());
    if !released {
        return Err(error);
    }
    output.seek(SeekFrom::Start(offset))?;
    write_part(output, bytes)
}

/// Leaves the verified installer at `installer.rebuilt` and returns `true`, or
/// returns `false`. The shared control switch stays set, so
/// a pause or cancel cannot start the full transfer behind the person's back.
fn reconstruct(
    base_installer: &Path,
    candidate: &Candidate,
    assembly: Assembly<'_>,
    keys: &[String],
    transport: &dyn HttpTransport,
    control: &AtomicU8,
    mut progress: impl FnMut(u64),
) -> bool {
    let version_dir = assembly.version_dir;
    let partial = version_dir.join("installer.part");
    let mut started = false;
    let no_space = Cell::new(false);
    let storage_failure = |error: std::io::Error| {
        no_space.set(storage_full(&error));
        "installer_files_storage_failed"
    };
    let outcome = (|| {
        let mut parts = parts(candidate, keys)?;
        storage::create_dir(version_dir)?;
        // A nonempty partial belongs to the ordinary resumable transfer.
        create_pause_marker(&partial)?;
        let mut base = storage::open_file(base_installer, false, false)?;
        if base
            .metadata()
            .map_err(|_| "installer_files_base_unreadable")?
            .len()
            > MAX_INSTALLER
        {
            return Ok(false);
        }
        aborted(control)?;
        let directory = version_dir.join(SCRATCH);
        storage::validate_ancestors(&directory)?;
        fs::create_dir(&directory).map_err(storage_failure)?;
        started = true;
        let retry = directory.join("retry");
        if assembly.retry {
            fs::create_dir(&retry).map_err(storage_failure)?;
        }
        let assembled = directory.join("assembled");
        let known = index(&mut base, control)?;
        for part in &mut parts {
            part.base = known
                .get(&part.hash)
                .filter(|(_, length)| *length == part.size)
                .map(|(offset, _)| *offset);
        }
        bridge(&mut parts);
        let missing: u64 = parts
            .iter()
            .filter(|p| p.base.is_none())
            .map(|p| p.size)
            .sum();
        // Little in common: a full transfer costs about the same and, unlike
        // this one, continues where it stopped.
        if missing > candidate.expected_total_bytes / 4 * 3 {
            return Ok(false);
        }
        let mut output = open_assembly(&assembled, &no_space)?;
        let mut whole = Sha512::new();
        let mut buffer = vec![0u8; MAX_PART];
        let mut done = 0u64;
        let mut ranges = Ranges {
            transport,
            candidate,
            control,
            retry: (!assembly.retry).then_some(retry.as_path()),
            no_space: &no_space,
            body: None,
            next: 0,
            end: 0,
        };
        for (position, part) in parts.iter().enumerate() {
            aborted(control)?;
            if let Some(offset) = part.base {
                base.seek(SeekFrom::Start(offset))
                    .map_err(|_| "installer_files_base_unreadable")?;
                read_part(&mut base, part, &mut buffer)?;
            } else {
                if ranges.body.is_none() {
                    let length: u64 = parts[position..]
                        .iter()
                        .take_while(|part| part.base.is_none())
                        .map(|part| part.size)
                        .sum();
                    ranges.next = done;
                    ranges.end = done + length;
                }
                read_part(&mut ranges, part, &mut buffer)?;
                if parts
                    .get(position + 1)
                    .is_none_or(|next| next.base.is_some())
                {
                    aborted(control)?;
                    if ranges
                        .read(&mut [0u8; 1])
                        .map_err(|_| "installer_files_transfer_failed")?
                        != 0
                    {
                        return Err("installer_files_size_mismatch".into());
                    }
                    ranges.body = None;
                }
            }
            aborted(control)?;
            let bytes = &buffer[..part.size as usize];
            write_part(&mut output, bytes).map_err(storage_failure)?;
            whole.update(bytes);
            done += part.size;
            progress(done);
        }
        if STANDARD.encode(whole.finalize()) != candidate.sha512 {
            return Err("installer_files_final_hash_mismatch".into());
        }
        output.sync_all().map_err(storage_failure)?;
        drop(output);
        // A pause from here on keeps the finished file: `finish_transfer` reports
        // it, and resuming only verifies what is already here.
        create_pause_marker(&partial)?;
        // Keep the zero-byte marker until final promotion. On restart a damaged
        // reconstruction must never look like an ordinary HTTP prefix.
        storage::promote(&assembled, &version_dir.join(REBUILT))?;
        Ok::<_, String>(true)
    })();
    if started {
        let _ = discard_interrupted(version_dir, false);
        if !matches!(outcome, Ok(true)) && aborted(control).is_ok() {
            progress(0);
        }
    }
    // Both handles are closed. Only a local write error may evict this
    // validated cache file. Transport and verification errors never do.
    if no_space.get() && aborted(control).is_ok() {
        let _ = storage::remove_file(base_installer);
    }
    outcome.unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stop_that_arrives_with_the_headers_never_waits_for_the_body() {
        use crate::HttpResponse;
        use std::sync::{atomic::AtomicUsize, Arc};
        struct Body(Arc<AtomicUsize>);
        impl Read for Body {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                self.0.fetch_add(1, Ordering::SeqCst);
                Ok(0)
            }
        }
        /// Presses the button while request number `at` waits for its headers.
        struct Origin<'a> {
            control: &'a AtomicU8,
            press: u8,
            at: usize,
            requests: AtomicUsize,
            reads: Arc<AtomicUsize>,
        }
        impl HttpTransport for Origin<'_> {
            fn get(&self, _: HttpRequest) -> Result<HttpResponse, String> {
                if self.requests.fetch_add(1, Ordering::SeqCst) + 1 == self.at {
                    self.control.store(self.press, Ordering::SeqCst);
                }
                Ok(HttpResponse {
                    status: 206,
                    headers: BTreeMap::from([("content-range".into(), "bytes 0-9/10".into())]),
                    body: Box::new(Body(self.reads.clone())),
                })
            }
        }
        let candidate: Candidate = serde_json::from_value(serde_json::json!({
            "version":"1.2.0","channel":"stable","commit":"a","artifactUrl":"https://cdn.example/a.exe",
            "fileName":"a.exe","expectedTotalBytes":10,"sha512":"","fromVersion":"1.0.0","rolloutStage":"general"
        }))
        .unwrap();
        for press in [1, 2] {
            // The first request, then the single retry after a dropped body.
            for at in [1, 2] {
                let control = AtomicU8::new(0);
                let marker = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
                let origin = Origin {
                    control: &control,
                    press,
                    at,
                    requests: AtomicUsize::new(0),
                    reads: Arc::default(),
                };
                let no_space = Cell::new(false);
                let mut ranges = Ranges {
                    transport: &origin,
                    candidate: &candidate,
                    control: &control,
                    retry: Some(&marker),
                    no_space: &no_space,
                    body: None,
                    next: 0,
                    end: 10,
                };
                assert!(ranges.read(&mut [0; 4]).is_err());
                let _ = fs::remove_dir(&marker);
                assert_eq!(origin.requests.load(Ordering::SeqCst), at);
                assert_eq!(origin.reads.load(Ordering::SeqCst), at - 1);
            }
        }
    }

    #[test]
    fn indexing_the_base_stops_at_once_when_the_person_paused_or_cancelled() {
        let mut base = File::open(concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml")).unwrap();
        for stop in [1, 2] {
            assert!(index(&mut base, &AtomicU8::new(stop)).is_err());
            assert_eq!(base.stream_position().unwrap(), 0, "nothing more was read");
        }
        assert_eq!(index(&mut base, &AtomicU8::new(0)).unwrap().len(), 1);
    }
}
