//! The signed archive ledger (`codevalancheAgentDurableEventLogArchiveLedger.ts`):
//! which journal lines a compaction rewrote, folded into a digest the open walk
//! re-derives, and the archives that hold their originals.
use codevalanche_fs_journal::io_scope;
use super::{fail, sha256_hex, CResult};
use base64::Engine;
use codevalanche_agent_durable_writer::{persisted_json_line, RecordVerifier};
use serde_json::{json, Value};
use std::io::{Read, Write};

pub(crate) const LEDGER: &str = "events.archive-ledger.json";
const DOMAIN: &str = "codevalanche-agent-durable-event-log-archive-ledger-v1";
pub(super) const MAX_LEDGER_BYTES: u64 = 64 * 1024 * 1024;
const KEYS: [&str; 9] = ["v", "logId", "keyId", "lineCount", "rewrittenCount", "bitmap", "digest", "passes", "mac"];

pub(crate) fn digest_seed() -> String {
    sha256_hex(b"codevalanche-agent-durable-event-log-archive-ledger-digest-v1")
}
pub(crate) fn fold(previous: &str, line: u64, original: &str, live: &str) -> String {
    sha256_hex(format!("{previous}\n{line}\n{original}\n{live}").as_bytes())
}
pub(crate) fn bit(bitmap: &[u8], line: u64) -> bool {
    line > 0 && bitmap.get(((line - 1) / 8) as usize).is_some_and(|b| b & (1 << ((line - 1) % 8)) != 0)
}
pub(crate) fn set_bit(bitmap: &mut [u8], line: u64) {
    let index = (line - 1) as usize;
    bitmap[index / 8] |= 1 << (index % 8);
}
/// `zlib.deflateRawSync(bitmap).toString("base64")`. The compressed bytes are
/// the encoder's own; every reader inflates them.
pub(crate) fn encode_bitmap(bitmap: &[u8]) -> CResult<String> {
    let mut encoder = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
    encoder.write_all(bitmap).map_err(|e| e.to_string())?;
    Ok(base64::engine::general_purpose::STANDARD.encode(encoder.finish().map_err(|e| e.to_string())?))
}
pub(crate) fn decode_bitmap(encoded: &str, line_count: u64) -> CResult<Vec<u8>> {
    let expected = line_count.div_ceil(8);
    let compressed = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| "codevalanche_agent_event_log_archive_ledger_bitmap_size".to_owned())?;
    let mut raw = Vec::new();
    flate2::read::DeflateDecoder::new(compressed.as_slice())
        .take(expected.max(1) + 1)
        .read_to_end(&mut raw)
        .map_err(|e| e.to_string())?;
    if raw.len() as u64 != expected {
        return Err("codevalanche_agent_event_log_archive_ledger_bitmap_size".into());
    }
    Ok(raw)
}

/// A verified ledger and what its walk must agree with.
#[derive(Clone)]
pub(crate) struct Ledger {
    pub document: Value,
    pub line_count: u64,
    pub rewritten_count: u64,
    pub bitmap: Vec<u8>,
    pub digest: String,
}
impl Ledger {
    pub fn is_rewritten(&self, line: u64) -> bool {
        line <= self.line_count && bit(&self.bitmap, line)
    }
    pub fn passes(&self) -> Vec<Value> {
        self.document["passes"].as_array().cloned().unwrap_or_default()
    }
}

/// The raw ledger file, or None when there is none.
pub(crate) fn read_raw(root: &std::path::Path) -> CResult<Option<String>> {
    let path = root.join(LEDGER);
    match io_scope::symlink_metadata(&path) {
        Ok(meta) => {
            if !meta.is_file() || meta.len() > MAX_LEDGER_BYTES {
                return Err("codevalanche_agent_event_log_archive_ledger_invalid_file".into());
            }
            String::from_utf8(io_scope::read(&path).map_err(|e| e.to_string())?)
                .map(Some)
                .map_err(|_| "codevalanche_agent_event_log_archive_ledger_invalid_json".into())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// `parseCodevalancheAgentDurableEventLogArchiveLedger`.
pub(crate) fn parse(raw: &str, verifier: &RecordVerifier) -> CResult<Ledger> {
    let ledger: Value =
        serde_json::from_str(raw).map_err(|_| "codevalanche_agent_event_log_archive_ledger_invalid_json".to_owned())?;
    let shape = ledger
        .as_object()
        .is_some_and(|m| m.len() == KEYS.len() && KEYS.iter().all(|k| m.contains_key(*k)));
    if !shape {
        return fail("codevalanche_agent_event_log_archive_ledger_invalid_shape");
    }
    let audit = &verifier.manifest()["audit"];
    if ledger["v"] != 1 || ledger["logId"] != audit["logId"] || ledger["keyId"] != audit["keyId"] {
        return fail("codevalanche_agent_event_log_archive_ledger_identity_mismatch");
    }
    let safe = |v: &Value| v.as_u64().filter(|n| *n <= 9_007_199_254_740_991);
    let hex64 = |v: &Value| v.as_str().is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
    let (Some(line_count), Some(rewritten_count)) = (safe(&ledger["lineCount"]), safe(&ledger["rewrittenCount"])) else {
        return fail("codevalanche_agent_event_log_archive_ledger_invalid_shape");
    };
    if rewritten_count > line_count
        || !ledger["bitmap"].is_string()
        || !hex64(&ledger["digest"])
        || !ledger["passes"].is_array()
        || !hex64(&ledger["mac"])
    {
        return fail("codevalanche_agent_event_log_archive_ledger_invalid_shape");
    }
    let mut unsigned = ledger.clone();
    unsigned.as_object_mut().expect("checked object").shift_remove("mac");
    if !verifier.verify(DOMAIN, &unsigned, ledger["mac"].as_str().unwrap_or("")) {
        return fail("codevalanche_agent_event_log_archive_ledger_mac_mismatch");
    }
    Ok(Ledger {
        bitmap: decode_bitmap(ledger["bitmap"].as_str().unwrap_or(""), line_count)?,
        digest: ledger["digest"].as_str().unwrap_or("").to_owned(),
        line_count,
        rewritten_count,
        document: ledger,
    })
}

/// `signCodevalancheAgentDurableEventLogArchiveLedger`, in Node's key order.
pub(crate) fn sign(
    verifier: &RecordVerifier,
    line_count: u64,
    rewritten_count: u64,
    bitmap: &[u8],
    digest: &str,
    passes: Vec<Value>,
) -> CResult<Ledger> {
    let audit = &verifier.manifest()["audit"];
    let mut document = json!({
        "v": 1, "logId": audit["logId"], "keyId": audit["keyId"], "lineCount": line_count,
        "rewrittenCount": rewritten_count, "bitmap": encode_bitmap(bitmap)?, "digest": digest, "passes": passes,
    });
    let mac = verifier.sign(DOMAIN, &document);
    document["mac"] = json!(mac);
    let ledger = Ledger { document, line_count, rewritten_count, bitmap: bitmap.to_vec(), digest: digest.to_owned() };
    if serialize(&ledger).len() as u64 > MAX_LEDGER_BYTES { return fail("archive_ledger_size_limit"); }
    Ok(ledger)
}

/// `serializeCodevalancheAgentDurableEventLogArchiveLedger`.
pub(crate) fn serialize(ledger: &Ledger) -> String {
    format!("{}\n", persisted_json_line(&ledger.document))
}
