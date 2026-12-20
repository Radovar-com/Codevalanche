use super::{contained, ledger, write_durably, CResult};
use base64::Engine;
use codevalanche_agent_durable_writer::{persisted_json_line, RecordVerifier};
use serde_json::{json, Value};
use std::{
    io::{self, BufWriter, Read, Write},
    path::Path,
};

pub(super) const PLAN: &str = "events.archive-expiry.plan";
pub(super) const CURSOR: &str = "events.archive-expiry.cursor";
pub(super) const WORK: &str = "events.archive-expiry.work";
const DOMAIN: &str = "codevalanche.archive-progress.v1";

struct Limited<W> {
    inner: W,
    left: u64,
}
impl<W: Write> Write for Limited<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.len() as u64 > self.left {
            return Err(io::Error::other("archive_checkpoint_size_limit"));
        }
        let n = self.inner.write(buf)?;
        self.left -= n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

fn write_limited(inner: impl Write, payload: &Value, max: u64) -> CResult<()> {
    serde_json::to_writer(Limited { inner, left: max }, payload).map_err(|e| e.to_string())
}

fn compress(name: &str, payload: &Value, max: u64) -> CResult<Vec<u8>> {
    use flate2::{write::ZlibEncoder, Compression};
    let encoder = if name == PLAN {
        // With zlib-rs at level 1, base64 can expand a dense map of stub
        // hashes past the signed size limit. Batch the small JSON writes.
        let encoder = ZlibEncoder::new(Vec::new(), Compression::new(2));
        let mut buffer = BufWriter::with_capacity(64 * 1024, encoder);
        write_limited(&mut buffer, payload, max)?;
        buffer.into_inner().map_err(|e| e.into_error().to_string())?
    } else {
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
        write_limited(&mut encoder, payload, max)?;
        encoder
    };
    encoder.finish().map_err(|e| e.to_string())
}

pub(super) fn envelope(name: &str, payload: &Value, signer: &RecordVerifier) -> CResult<Value> {
    let bytes = compress(name, payload, ledger::MAX_LEDGER_BYTES)?;
    let envelope = json!({"v":1,"name":name,"logId":signer.manifest()["audit"]["logId"],
        "data":base64::engine::general_purpose::STANDARD.encode(bytes)});
    Ok(envelope)
}

pub(super) fn signed_bytes(mut envelope: Value, signer: &RecordVerifier) -> CResult<String> {
    envelope["mac"] = json!(signer.sign(DOMAIN, &envelope));
    let raw = persisted_json_line(&envelope);
    if raw.len() as u64 > ledger::MAX_LEDGER_BYTES {
        return Err("archive_checkpoint_size_limit".into());
    }
    Ok(raw)
}

pub(super) fn write(root: &Path, name: &str, payload: &Value, signer: &RecordVerifier) -> CResult<()> {
    let raw = signed_bytes(envelope(name, payload, signer)?, signer)?;
    write_durably(root, &root.join(name), raw.as_bytes())
}

pub(super) fn read(root: &Path, name: &str, signer: &RecordVerifier) -> CResult<Value> {
    let path = contained(root, &root.join(name))?;
    if codevalanche_fs_journal::io_scope::metadata(&path)
        .map_err(|e| if e.kind()==io::ErrorKind::NotFound {"archive_checkpoint_invalid".into()} else {e.to_string()})?
        .len()
        > ledger::MAX_LEDGER_BYTES
    {
        return Err("archive_checkpoint_size_limit".into());
    }
    let mut raw = Vec::new();
    codevalanche_fs_journal::io_scope::File::open(path)
        .map_err(|e| e.to_string())?
        .take(ledger::MAX_LEDGER_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|e| e.to_string())?;
    if raw.len() as u64 > ledger::MAX_LEDGER_BYTES {
        return Err("archive_checkpoint_size_limit".into());
    }
    let mut envelope: Value = serde_json::from_slice(&raw).map_err(|_| "archive_checkpoint_invalid")?;
    let mac = envelope
        .as_object_mut()
        .and_then(|m| m.shift_remove("mac"))
        .ok_or("archive_checkpoint_invalid")?;
    if envelope["v"] != 1
        || envelope["name"] != name
        || envelope["logId"] != signer.manifest()["audit"]["logId"]
        || !signer.verify(DOMAIN, &envelope, mac.as_str().unwrap_or(""))
    {
        return Err("archive_checkpoint_invalid".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(envelope["data"].as_str().ok_or("archive_checkpoint_invalid")?)
        .map_err(|_| "archive_checkpoint_invalid")?;
    let mut decoded = Vec::new();
    flate2::read::ZlibDecoder::new(bytes.as_slice())
        .take(ledger::MAX_LEDGER_BYTES + 1)
        .read_to_end(&mut decoded)
        .map_err(|_| "archive_checkpoint_invalid")?;
    if decoded.len() as u64 > ledger::MAX_LEDGER_BYTES {
        return Err("archive_checkpoint_size_limit".into());
    }
    let mut payload: Value = serde_json::from_slice(&decoded).map_err(|_| "archive_checkpoint_invalid")?;
    if !payload.is_object() {return Err("archive_checkpoint_invalid".into());}
    if name == CURSOR {
        payload["confirmed"] = envelope["confirmed"].clone();
    }
    Ok(payload)
}

/// Small fixed-schema record, readable even when the plan is large.
pub(super) fn ticket_bytes(mut payload: Value, signer: &RecordVerifier) -> CResult<String> {
    payload["name"] = json!(WORK);
    payload["logId"] = signer.manifest()["audit"]["logId"].clone();
    payload["mac"] = json!(signer.sign(DOMAIN, &payload));
    let raw = persisted_json_line(&payload);
    if raw.len() > 2048 {
        return Err("archive_work_ticket_invalid".into());
    }
    Ok(raw)
}
pub(super) fn ticket(root: &Path, signer: &RecordVerifier) -> CResult<Option<Value>> {
    let path = contained(root, &root.join(WORK))?;
    let mut file = match codevalanche_fs_journal::io_scope::File::open(&path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    if file.metadata().map_err(|e| e.to_string())?.len() > 2048 {
        return Err("archive_work_ticket_invalid".into());
    }
    let mut raw = Vec::new();
    (&mut file)
        .take(2049)
        .read_to_end(&mut raw)
        .map_err(|e| e.to_string())?;
    if raw.len() > 2048 {
        return Err("archive_work_ticket_invalid".into());
    }
    let mut ticket: Value = serde_json::from_slice(&raw).map_err(|_| "archive_work_ticket_invalid")?;
    let mac = ticket
        .as_object_mut()
        .and_then(|o| o.shift_remove("mac"))
        .ok_or("archive_work_ticket_invalid")?;
    if ticket["name"] != WORK
        || ticket["logId"] != signer.manifest()["audit"]["logId"]
        || !signer.verify(DOMAIN, &ticket, mac.as_str().unwrap_or(""))
    {
        return Err("archive_work_ticket_invalid".into());
    }
    Ok(Some(ticket))
}

pub(super) fn clear(root: &Path) -> CResult<()> {
    for name in [CURSOR, PLAN, WORK] {
        match codevalanche_fs_journal::io_scope::remove_file(contained(root, &root.join(name))?) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signed_plan_with_dense_stub_hashes_fits_its_expanded_size() {
        let (dir, store) = super::super::expiry_pacing_tests::paced_store();
        let root = dir.path().join("journal");
        let signer = store.compaction_exclusive(|j| j.record_verifier()).unwrap();
        // Scaled version of the desktop plan near the 64 MiB limit. Include
        // base64, the envelope and the MAC, not just the zlib stream.
        let mut stubs = serde_json::Map::new();
        for line in 100_000u64..116_384 {
            let hash = super::super::sha256_hex(&line.to_le_bytes());
            stubs.insert(line.to_string(), Value::String(hash));
        }
        let plan = json!({"walked":{"expiry":{"stubs":stubs}}});
        let expanded = serde_json::to_vec(&plan).unwrap().len();
        let signed = signed_bytes(envelope(PLAN, &plan, &signer).unwrap(), &signer).unwrap();
        assert!(signed.len() <= expanded, "{} > {expanded}", signed.len());
        std::fs::write(root.join(PLAN), signed).unwrap();
        assert!(read(&root, PLAN, &signer).unwrap() == plan);
    }

    #[test]
    fn m12_checkpoint_limits_the_expanded_payload_before_compression() {
        let value = json!({"ids":"0".repeat(65536)});
        let size = serde_json::to_vec(&value).unwrap().len() as u64;
        for name in [PLAN, CURSOR] {
            let bytes = compress(name, &value, size).unwrap();
            assert!((bytes.len() as u64) < size / 10);
            assert_eq!(compress(name, &value, size - 1).unwrap_err(), "archive_checkpoint_size_limit");
            let decoded: Value = serde_json::from_reader(flate2::read::ZlibDecoder::new(bytes.as_slice())).unwrap();
            assert_eq!(decoded, value);
        }
    }
}
