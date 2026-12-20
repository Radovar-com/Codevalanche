//! Signed chunk reconstruction of an EXE, with ordinary full-transfer fallback.
use crate::{
    feed::Candidate, storage, verify_feed, HttpRequest, HttpTransport, InstallerFilesConfig,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256, Sha512};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
    sync::atomic::{AtomicU8, Ordering},
};
struct Chunk {
    sha256: String,
    size: u64,
}
struct Manifest {
    chunk_size: usize,
    chunks: Vec<Chunk>,
}
fn manifest(candidate: &Candidate, keys: &[String]) -> Result<Manifest, String> {
    let document = candidate
        .installer_files_feed
        .as_ref()
        .ok_or("installer_files_unsigned")?;
    let body = verify_feed(document, keys).map_err(|_| "installer_files_unsigned")?;
    let installer = &body["installer"];
    let data = &body["installerFiles"];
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
        || size > 8 * 1024u64.pow(3)
        || data["schema"] != "codevalanche.installer-files@1"
    {
        return Err("installer_files_manifest_invalid".into());
    }
    let chunk_size = data["chunkSize"]
        .as_u64()
        .filter(|n| (65536..=8 * 1024 * 1024).contains(n))
        .ok_or("installer_files_manifest_invalid")?;
    let files = data["files"]
        .as_array()
        .filter(|files| {
            !files.is_empty()
                && files.len() <= 8192
                && files.len() as u64 == size.div_ceil(chunk_size)
        })
        .ok_or("installer_files_manifest_invalid")?;
    let url =
        url::Url::parse(&candidate.artifact_url).map_err(|_| "installer_files_url_invalid")?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("installer_files_url_invalid".into());
    }
    let mut chunks = Vec::new();
    for (index, file) in files.iter().enumerate() {
        let expected = chunk_size.min(size - index as u64 * chunk_size);
        let object = file.as_object().ok_or("installer_files_chunk_invalid")?;
        let hash = file["sha256"]
            .as_str()
            .ok_or("installer_files_chunk_invalid")?;
        if object.len() != 2
            || hash.len() != 64
            || !hash
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || file["sizeBytes"].as_u64() != Some(expected)
        {
            return Err("installer_files_chunk_invalid".into());
        }
        chunks.push(Chunk {
            sha256: hash.into(),
            size: expected,
        });
    }
    Ok(Manifest {
        chunk_size: chunk_size as usize,
        chunks,
    })
}
fn aborted(control: &AtomicU8) -> Result<(), String> {
    if control.load(Ordering::SeqCst) == 0 {
        Ok(())
    } else {
        Err("installer_files_aborted".into())
    }
}
/// All reconstruction errors request the established full EXE transfer. The
/// shared control switch remains set, so cancellation cannot start a fallback.
pub(crate) fn reconstruct(
    config: &InstallerFilesConfig,
    candidate: &Candidate,
    root: &Path,
    keys: &[String],
    transport: &dyn HttpTransport,
    control: &AtomicU8,
    mut progress: impl FnMut(u64),
) -> bool {
    if !config.enabled {
        return false;
    }
    let version_dir = root.join(&candidate.version);
    let partial = version_dir.join("installer.part");
    let mut scratch = None;
    let outcome = (|| {
        let manifest = manifest(candidate, keys)?;
        aborted(control)?;
        storage::create_dir(&version_dir)?;
        if partial
            .try_exists()
            .map_err(|_| "installer_files_storage_failed")?
        {
            return Ok(false);
        }
        let mut base = storage::open_file(&config.base_installer_path, false, false)?;
        let base_size = base
            .metadata()
            .map_err(|_| "installer_files_storage_failed")?
            .len();
        if base_size > 8 * 1024u64.pow(3) {
            return Ok(false);
        }
        let mut index = HashMap::new();
        let mut buffer = vec![0u8; manifest.chunk_size];
        let mut offset = 0u64;
        while offset < base_size {
            aborted(control)?;
            let length = (base_size - offset).min(manifest.chunk_size as u64) as usize;
            base.read_exact(&mut buffer[..length])
                .map_err(|_| "installer_files_base_truncated")?;
            index.insert(format!("{:x}", Sha256::digest(&buffer[..length])), offset);
            offset += length as u64;
        }
        let directory = version_dir.join(format!(".installer-files-{}", uuid::Uuid::new_v4()));
        storage::validate_ancestors(&directory)?;
        fs::create_dir(&directory).map_err(|_| "installer_files_storage_failed")?;
        scratch = Some(directory.clone());
        let assembled = directory.join("assembled");
        let mut output = storage::open_file(&assembled, true, true)?;
        let mut final_hash = Sha512::new();
        let mut completed = 0;
        for chunk in manifest.chunks {
            aborted(control)?;
            let bytes = if let Some(offset) = index.get(&chunk.sha256) {
                let bytes = &mut buffer[..chunk.size as usize];
                base.seek(SeekFrom::Start(*offset))
                    .and_then(|_| base.read_exact(bytes))
                    .map_err(|_| "installer_files_base_truncated")?;
                bytes.to_vec()
            } else {
                let destination = directory.join(&chunk.sha256);
                let response = transport.get(HttpRequest {
                    url: format!("{}.chunks/{}", candidate.artifact_url, chunk.sha256),
                    headers: BTreeMap::from([("Accept-Encoding".into(), "identity".into())]),
                })?;
                if response.status != 200
                    || response
                        .headers
                        .get("content-length")
                        .and_then(|s| s.parse::<u64>().ok())
                        .is_some_and(|n| n != chunk.size)
                    || response
                        .headers
                        .get("content-encoding")
                        .is_some_and(|s| s != "identity")
                {
                    return Err("installer_files_transfer_failed".into());
                }
                let mut input = response.body;
                let mut downloaded = storage::open_file(&destination, true, true)?;
                let mut written = 0u64;
                let mut block = [0u8; 65536];
                loop {
                    aborted(control)?;
                    let length = input
                        .read(&mut block)
                        .map_err(|_| "installer_files_transfer_failed")?;
                    if length == 0 {
                        break;
                    }
                    written += length as u64;
                    if written > chunk.size {
                        return Err("installer_files_size_mismatch".into());
                    }
                    downloaded
                        .write_all(&block[..length])
                        .map_err(|_| "installer_files_storage_failed")?;
                }
                downloaded
                    .sync_all()
                    .map_err(|_| "installer_files_storage_failed")?;
                drop(downloaded);
                if written != chunk.size {
                    return Err("installer_files_size_mismatch".into());
                }
                let mut downloaded = storage::open_file(&destination, false, false)?;
                let mut bytes = Vec::new();
                downloaded
                    .read_to_end(&mut bytes)
                    .map_err(|_| "installer_files_storage_failed")?;
                drop(downloaded);
                storage::remove_file(&destination)?;
                bytes
            };
            aborted(control)?;
            if bytes.len() as u64 != chunk.size
                || format!("{:x}", Sha256::digest(&bytes)) != chunk.sha256
            {
                return Err("installer_files_hash_mismatch".into());
            }
            output
                .write_all(&bytes)
                .map_err(|_| "installer_files_storage_failed")?;
            final_hash.update(&bytes);
            completed += chunk.size;
            progress(completed);
        }
        if STANDARD.encode(final_hash.finalize()) != candidate.sha512 {
            return Err("installer_files_final_hash_mismatch".into());
        }
        output
            .sync_all()
            .map_err(|_| "installer_files_storage_failed")?;
        drop(output);
        aborted(control)?;
        storage::promote(&assembled, &partial)?;
        Ok::<_, String>(true)
    })();
    if let Some(scratch) = scratch {
        let _ = storage::safe_remove_tree(root, &scratch);
    }
    outcome.unwrap_or(false)
}
