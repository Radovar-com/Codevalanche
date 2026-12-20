//! Snapshot v3. The writer authenticates the complete payload (including every
//! compressed block) before this reader runs. A directory is implicit: the
//! id-counter document, then one header and one optional detail block per run.
//! Lengths are little-endian u32s. No external files or caller-provided paths.
use super::super::details::Details;
use super::*;
use base64::Engine as _;

pub(super) const SCHEMA_V3: &str = "codevalanche-runtime-state@3";
pub(super) const CODEC: &str = "run-blocks-zlib-base64";
const MAGIC: &[u8] = b"CVS3";

pub(super) struct Row {
    pub(super) header: Details,
    pub(super) details: Option<Details>,
}

fn sized(n: usize) -> AgentResult<[u8; 4]> {
    Ok(u32::try_from(n).map_err(|_| unknown())?.to_le_bytes())
}

fn append(out: &mut Vec<u8>, total: &mut u64, block: Option<&Details>) -> AgentResult<()> {
    let Some(block) = block else {
        out.extend_from_slice(&[0; 8]);
        return Ok(());
    };
    *total = total.checked_add(block.raw as u64).ok_or_else(unknown)?;
    if *total > codec::MAX_RAW_BYTES || (out.len() + 8 + block.zipped.len()) as u64 > MAX_BYTES {
        return Err(unknown());
    }
    out.extend_from_slice(&sized(block.raw)?);
    out.extend_from_slice(&sized(block.zipped.len())?);
    out.extend_from_slice(&block.zipped);
    Ok(())
}

pub(super) fn encode(
    parts: Parts,
    metrics: &mut Metrics,
    fresh: &mut Vec<(String, CachedPart)>,
) -> AgentResult<Vec<u8>> {
    let mut out = MAGIC.to_vec();
    let ids = serde_json::to_vec(&parts.ids).map_err(|_| unknown())?;
    if parts.runs.len() != parts.details.len() || ids.len() as u64 > MAX_BYTES {
        return Err(unknown());
    }
    out.extend_from_slice(&sized(ids.len())?);
    out.extend_from_slice(&ids);
    out.extend_from_slice(&sized(parts.runs.len())?);
    *fresh = parts.packed;
    metrics.raw_bytes = ids.len() as u64;
    for (part, details) in parts.runs.into_iter().zip(parts.details) {
        let header = match part {
            Part::Cached(block) => block,
            Part::Fresh { id, count, text } => {
                let block = Details {
                    raw: text.len(),
                    zipped: compress_run(&text)?,
                };
                fresh.push((
                    id,
                    CachedPart {
                        count,
                        shadows: parts.shadows.clone(),
                        block: block.clone(),
                    },
                ));
                block
            }
        };
        append(&mut out, &mut metrics.raw_bytes, Some(&header))?;
        append(&mut out, &mut metrics.raw_bytes, details.as_ref())?;
    }
    Ok(out)
}

fn take<'a>(input: &mut &'a [u8], n: usize) -> AgentResult<&'a [u8]> {
    let (front, tail) = input.split_at_checked(n).ok_or_else(unknown)?;
    *input = tail;
    Ok(front)
}

fn size(input: &mut &[u8]) -> AgentResult<usize> {
    Ok(u32::from_le_bytes(take(input, 4)?.try_into().map_err(|_| unknown())?) as usize)
}

fn read_block(input: &mut &[u8], remaining: &mut u64) -> AgentResult<Option<Details>> {
    let raw = size(input)?;
    let len = size(input)?;
    if raw == 0 && len == 0 {
        return Ok(None);
    }
    if raw == 0 || len == 0 {
        return Err(unknown());
    }
    *remaining = remaining.checked_sub(raw as u64).ok_or_else(unknown)?;
    Ok(Some(Details {
        raw,
        zipped: take(input, len)?.into(),
    }))
}

pub(super) fn decode(payload: &Value, metrics: &Metrics) -> AgentResult<(Value, Vec<Row>)> {
    if payload["schema"] != SCHEMA_V3
        || payload["codec"] != CODEC
        || payload.as_object().is_none_or(|o| o.len() != 6)
        || metrics.raw_bytes > codec::MAX_RAW_BYTES
        || metrics.compressed_bytes > MAX_BYTES
    {
        return Err(unknown());
    }
    let data = payload["data"]
        .as_str()
        .filter(|s| s.len() as u64 <= MAX_BYTES)
        .ok_or_else(unknown)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| unknown())?;
    let mut input = bytes.as_slice();
    if input.len() as u64 != metrics.compressed_bytes || take(&mut input, MAGIC.len())? != MAGIC {
        return Err(unknown());
    }
    let n = size(&mut input)?;
    let ids: Value = serde_json::from_slice(take(&mut input, n)?).map_err(|_| unknown())?;
    let mut remaining = metrics
        .raw_bytes
        .checked_sub(n as u64)
        .ok_or_else(unknown)?;
    let count = size(&mut input)?;
    if count > input.len() / 17
        || count as u64 > payload["eventCount"].as_u64().ok_or_else(unknown)?
    {
        return Err(unknown());
    }
    let mut rows = Vec::new();
    let mut runs = Vec::new();
    for _ in 0..count {
        let header = read_block(&mut input, &mut remaining)?.ok_or_else(unknown)?;
        let details = read_block(&mut input, &mut remaining)?;
        let text = String::from_utf8(header.expand()?).map_err(|_| unknown())?;
        runs.push(Value::String(text));
        rows.push(Row { header, details });
    }
    if !input.is_empty() || remaining != 0 {
        return Err(unknown());
    }
    let mut logical = json!({"schema":SCHEMA,"eventCount":payload["eventCount"]});
    logical["ids"] = ids;
    logical["runs"] = Value::Array(runs);
    Ok((logical, rows))
}

/// Keep the authenticated old-format file byte for byte before replacing it.
/// A competing or unreadable backup must never be silently overwritten.
///
/// `opened_from`: the SHA-256 of the old-format file this owner restored its
/// state from, given only once the whole journal has verified. A profile left
/// by 1.1.85/1.1.85.1 holds such a cache rewritten after the migration, so it
/// differs from the kept original and every v3 write was refused forever
/// (1.1.85.2 archive probe). That exact file is a cache the verified journal
/// derives in full; it may be replaced. The kept original is never touched.
pub(super) fn protect_previous(root: &std::path::Path, path: &std::path::Path, opened_from: Option<&[u8; 32]>) -> AgentResult<()> {
    use codevalanche_fs_journal::io_scope::File;
    use codevalanche_projects::fs::{checked_path, private_stream, write_atomic};
    let read = |file: &std::path::Path| -> AgentResult<Option<Vec<u8>>> {
        let handle = match File::open(file) {
            Ok(f) => f,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let mut bytes = Vec::new();
        handle.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(unknown());
        }
        Ok(Some(bytes))
    };
    let Some(old) = read(path)? else {
        return Ok(());
    };
    if serde_json::from_slice::<Value>(&old).is_ok_and(|v| v["payload"]["schema"] == SCHEMA_V3) {
        return Ok(());
    }
    let backup = checked_path(root, "events.state-snapshot.before-v3.json", true)?;
    if read(&backup)?.is_none() {
        write_atomic(
            &backup,
            private_stream(|out| {
                out.write_all(&old)?;
                Ok(())
            }),
        )?;
    }
    if read(path)?.as_deref() != Some(old.as_slice()) {
        return Err(unknown());
    }
    if read(&backup)?.as_deref() != Some(old.as_slice()) {
        use sha2::Digest as _;
        let opened = opened_from.is_some_and(|digest| <[u8; 32]>::from(sha2::Sha256::digest(&old)) == *digest);
        if !opened || read(&backup)?.is_none() {
            return Err(unknown());
        }
    }
    Ok(())
}
