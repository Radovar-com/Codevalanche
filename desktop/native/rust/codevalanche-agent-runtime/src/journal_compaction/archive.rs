//! The compressed archive a pass moves old raw output into
//! (`codevalancheAgentDurableEventLogArchive.ts`): independent gzip members of
//! about 4 MiB of JSONL each, and the index that names their ranges.
use codevalanche_fs_journal::io_scope;
use super::{create_new_under, sha256_hex, CResult};
use codevalanche_agent_durable_writer::persisted_json_line;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

pub(crate) const ARCHIVE_DIR: &str = "archive";
/// Node counts `text.length`: UTF-16 units, not bytes.
const MEMBER_UNITS: usize = 4 * 1024 * 1024;
const MAX_MEMBER_INFLATED: u64 = 256 * 1024 * 1024;

pub(crate) struct ArchivePaths {
    pub archive: PathBuf,
    pub index: PathBuf,
    pub relative: String,
}
pub(crate) fn paths(root: &Path, pass_id: &str) -> ArchivePaths {
    ArchivePaths {
        archive: root.join(ARCHIVE_DIR).join(format!("{pass_id}.jsonl.gz")),
        index: root.join(ARCHIVE_DIR).join(format!("{pass_id}.index.json")),
        relative: format!("{ARCHIVE_DIR}/{pass_id}.jsonl.gz"),
    }
}

pub(crate) struct ArchiveRecord<'a> {
    pub line: u64,
    pub run_id: &'a str,
    pub seq: &'a Value,
    pub original_hash: &'a str,
    pub masked: bool,
    pub text: &'a str,
}

pub(crate) struct ArchiveWriter {
    file: Option<io_scope::File>,
    path: PathBuf,
    pass_id: String,
    relative: String,
    digest: Sha256,
    members: Vec<Value>,
    pending: String,
    pending_units: usize,
    pending_records: u64,
    pending_runs: Vec<String>,
    first_line: u64,
    last_line: u64,
    offset: u64,
    records: u64,
}
impl ArchiveWriter {
    pub fn create(root: &Path, path: &Path, pass_id: &str, relative: &str) -> CResult<Self> {
        Ok(Self {
            file: Some(create_new_under(root, path)?),
            path: path.to_owned(),
            pass_id: pass_id.into(),
            relative: relative.into(),
            digest: Sha256::new(),
            members: Vec::new(),
            pending: String::new(),
            pending_units: 0,
            pending_records: 0,
            pending_runs: Vec::new(),
            first_line: 0,
            last_line: 0,
            offset: 0,
            records: 0,
        })
    }
    pub fn add(&mut self, record: ArchiveRecord<'_>) -> CResult<()> {
        let text = format!(
            "{{\"n\":{},\"r\":{},\"s\":{},\"h\":{},\"m\":{},\"event\":{}}}\n",
            record.line,
            persisted_json_line(&json!(record.run_id)),
            persisted_json_line(record.seq),
            persisted_json_line(&json!(record.original_hash)),
            if record.masked { 1 } else { 0 },
            record.text
        );
        if self.pending_records == 0 {
            self.first_line = record.line;
        }
        self.pending_units += text.encode_utf16().count();
        self.pending.push_str(&text);
        self.pending_records += 1;
        if !self.pending_runs.iter().any(|r| r == record.run_id) {
            self.pending_runs.push(record.run_id.to_owned());
        }
        self.last_line = record.line;
        self.records += 1;
        if self.pending_units >= MEMBER_UNITS {
            self.flush()?;
        }
        Ok(())
    }
    fn flush(&mut self) -> CResult<()> {
        if self.pending_records == 0 {
            return Ok(());
        }
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(6));
        encoder.write_all(self.pending.as_bytes()).map_err(|e| e.to_string())?;
        let compressed = encoder.finish().map_err(|e| e.to_string())?;
        self.file.as_mut().ok_or("archive_closed")?.write_all(&compressed).map_err(|e| e.to_string())?;
        self.digest.update(&compressed);
        self.members.push(json!({
            "offset": self.offset, "bytes": compressed.len(), "firstLine": self.first_line, "lastLine": self.last_line,
            "records": self.pending_records, "runIds": std::mem::take(&mut self.pending_runs),
        }));
        self.offset += compressed.len() as u64;
        self.pending.clear();
        self.pending_units = 0;
        self.pending_records = 0;
        Ok(())
    }
    /// Flushes, fsyncs and closes; the index the reader needs.
    pub fn finish(mut self) -> CResult<Value> {
        self.flush()?;
        let file = self.file.take().ok_or("archive_closed")?;
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
        Ok(json!({
            "format": "codevalanche.journal-archive-index.v1", "passId": self.pass_id, "archive": self.relative,
            "members": self.members, "records": self.records,
            "sha256": format!("{:x}", self.digest.clone().finalize()), "bytes": self.offset,
        }))
    }
    pub fn abort(mut self) {
        self.file.take();
        let _ = io_scope::remove_file(&self.path);
    }
}

/// `verifyArchive`: the bytes the index names, every unmasked record hashing to
/// its audit entry, and the record count.
pub(crate) fn verify(path: &Path, index: &Value) -> CResult<()> {
    visit_verified(path, index, |_, _| Ok(()))
}

/// A callback may collect a plan or stage private output. Publication is safe only after
/// the digest of the entire source and the record coverage have both been checked.
pub(super) fn visit_verified(path: &Path, index: &Value, mut visit: impl FnMut(&Value, &str) -> CResult<()>) -> CResult<()> {
    visit_members(path, index, |_, compressed| {
        verified_records(compressed, |header, text, _| visit(header, text))
    })
}

pub(super) fn verified_records(compressed: &[u8], mut visit: impl FnMut(&Value, &str, &str) -> CResult<()>) -> CResult<u64> {
    let mut count = 0;
    decode_member(compressed, |header, text, wire| {
        if header["m"] != 1 && header["h"] != format!("sha256:{}", sha256_hex(text.as_bytes())) {
            return Err(format!("codevalanche_agent_journal_compaction_archive_record_mismatch:{}", header["n"]));
        }
        visit(&header, text, wire)?;
        count += 1;
        Ok(())
    })?;
    Ok(count)
}

pub(super) fn visit_members(path: &Path, index: &Value, mut visit: impl FnMut(usize, &[u8]) -> CResult<u64>) -> CResult<()> {
    const INVALID: &str = "codevalanche_agent_journal_compaction_archive_unreadable";
    let mut file = io_scope::File::open(path).map_err(|e| e.to_string())?;
    let size = file.metadata().map_err(|e| e.to_string())?.len();
    if index["bytes"] != size { return Err(INVALID.into()); }
    let mut digest = Sha256::new();
    let mut end = 0u64;
    let mut records = 0u64;
    for (number, member) in index["members"].as_array().ok_or(INVALID)?.iter().enumerate() {
        let length = member["bytes"].as_u64().ok_or(INVALID)?;
        if member["offset"] != end { return Err(INVALID.into()); }
        end = end.checked_add(length).filter(|n| *n <= size).ok_or(INVALID)?;
        let mut compressed = Vec::new();
        let read = (&mut file).take(length).read_to_end(&mut compressed);
        #[cfg(test)]
        super::expiry_policy::metrics::record(index["passId"].as_str().unwrap_or(""), compressed.len() as u64, 0, 0);
        read.map_err(|e| e.to_string())?;
        if compressed.len() as u64 != length { return Err(INVALID.into()); }
        digest.update(&compressed);
        let member_count = visit(number, &compressed)?;
        if member["records"] != member_count { return Err(INVALID.into()); }
        records += member_count;
    }
    if end != size || index["sha256"] != format!("{:x}", digest.finalize()) { return Err(INVALID.into()); }
    if index["records"] != records { return Err("codevalanche_agent_journal_compaction_archive_count_mismatch".into()); }
    Ok(())
}

/// A v1 ledger authenticates the gzip but may have no digest of the index.
pub(super) fn verify_member_index(path:&Path,index:&Value)->CResult<()> {
    let mut lines=std::collections::HashSet::new();
    visit_members(path,index,|number,bytes| {
        let mut runs=Vec::new();
        let mut ids=std::collections::HashSet::new();
        let (mut first,mut last)=(None,None);
        let count=verified_records(bytes,|header,_,_|{
            let line=header["n"].as_u64().ok_or("archive_line_invalid")?;
            if !lines.insert(line) {return Err("archive_identity_mismatch".into());}
            first.get_or_insert(line);
            last=Some(line);
            let id=header["r"].as_str().ok_or("archive_run_invalid")?;
            if ids.insert(id.to_owned()) {runs.push(id.to_owned());}
            Ok(())
        })?;
        let member=&index["members"][number];
        if first!=member["firstLine"].as_u64() || last!=member["lastLine"].as_u64() || member["runIds"]!=json!(runs) {
            return Err("archive_member_identity_mismatch".into());
        }
        Ok(count)
    })
}

/// One member's records for indexed, random-access history reads.
#[cfg(test)]
pub(crate) fn read_member(path: &Path, member: &Value) -> CResult<Vec<(u64, String, bool, String)>> {
    let offset = member["offset"].as_u64().ok_or("codevalanche_agent_journal_archive_truncated")?;
    let size = member["bytes"].as_u64().ok_or("codevalanche_agent_journal_archive_truncated")?;
    let mut file = io_scope::File::open(path).map_err(|e| e.to_string())?;
    file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
    let mut compressed = Vec::new();
    file.take(size).read_to_end(&mut compressed).map_err(|e| e.to_string())?;
    if compressed.len() as u64 != size { return Err("codevalanche_agent_journal_archive_truncated".into()); }
    let mut records = Vec::new();
    decode_member(&compressed, |header, line, _| {
        records.push((header["n"].as_u64().unwrap(), header["h"].as_str().unwrap().to_owned(), header["m"] == 1, line.to_owned()));
        Ok(())
    })?;
    Ok(records)
}

fn decode_member(compressed: &[u8], mut consume: impl FnMut(Value, &str, &str) -> CResult<()>) -> CResult<()> {
    let mut inflated = Vec::new();
    flate2::read::MultiGzDecoder::new(compressed)
        .take(MAX_MEMBER_INFLATED + 1)
        .read_to_end(&mut inflated)
        .map_err(|e| e.to_string())?;
    if inflated.len() as u64 > MAX_MEMBER_INFLATED {
        return Err("codevalanche_agent_journal_archive_inflate_limit".into());
    }
    let text = String::from_utf8(inflated).map_err(|_| "codevalanche_agent_journal_archive_record_invalid".to_owned())?;
    for record in text.split('\n').filter(|s| !s.is_empty()) {
        let invalid = || "codevalanche_agent_journal_archive_record_invalid".to_owned();
        let marker = record.find(",\"event\":").ok_or_else(invalid)?;
        if !record.ends_with('}') {
            return Err(invalid());
        }
        let head: Value = serde_json::from_str(&format!("{}}}", &record[..marker])).map_err(|_| invalid())?;
        let line = &record[marker + ",\"event\":".len()..record.len() - 1];
        if head["n"].as_u64().is_none() || head["s"].as_u64().is_none() || !head["r"].is_string()
            || !head["h"].is_string() || !matches!(head["m"].as_u64(), Some(0 | 1))
        {
            return Err(invalid());
        }
        consume(head, line, record)?;
    }
    Ok(())
}

#[derive(serde::Serialize, serde::Deserialize, Default)]
pub(super) struct MemberCursor {
    pub member: usize,
    pub offset: u64,
    pub records: u64,
    pub hash: Option<([u32; 8], Vec<u8>, u64)>,
}

/// Reads complete members from the durable cursor. The signed whole-file hash
/// binds resumed input, including every byte before the seek.
pub(super) fn visit_slice(
    path: &Path, index: &Value, cursor: &mut MemberCursor, slice: u64, fault:&super::Fault,
    visit: impl FnMut(usize, &[u8]) -> CResult<u64>,
) -> CResult<bool> {
    visit_slice_with_prefix(path,index,cursor,slice,fault,&[],visit)
}

pub(super) fn visit_slice_with_prefix(
    path:&Path,index:&Value,cursor:&mut MemberCursor,slice:u64,fault:&super::Fault,prefix:&[u8],
    mut visit:impl FnMut(usize,&[u8])->CResult<u64>,
)->CResult<bool> {
    use codevalanche_fs_journal::meta::{digest_hex, StreamingSha256};
    const INVALID: &str = "archive_source_cursor_invalid";
    let members = index["members"].as_array().ok_or(INVALID)?;
    let mut file = io_scope::File::open(path).map_err(|e|e.to_string())?;
    let size = file.metadata().map_err(|e|e.to_string())?.len();
    if index["bytes"] != size || cursor.member > members.len() { return Err(INVALID.into()); }
    let mut digest = match cursor.hash.take() {
        Some((state,tail,n)) if n == cursor.offset => StreamingSha256::resume(state,&tail,n).ok_or(INVALID)?,
        None if cursor.offset == 0 && cursor.member == 0 => StreamingSha256::new(),
        _ => return Err(INVALID.into()),
    };
    if !prefix.is_empty() && (cursor.offset!=0 || cursor.member!=0 ||
        members.first().and_then(|m|m["bytes"].as_u64()).is_none_or(|len|prefix.len() as u64>len)) {return Err(INVALID.into());}
    file.seek(SeekFrom::Start(cursor.offset+prefix.len() as u64)).map_err(|e|e.to_string())?;
    let start = cursor.offset;
    for (n, member) in members.iter().enumerate().skip(cursor.member) {
        let len = member["bytes"].as_u64().ok_or(INVALID)?;
        let end = cursor.offset.checked_add(len).filter(|v|*v <= size).ok_or(INVALID)?;
        if member["offset"] != cursor.offset { return Err(INVALID.into()); }
        if cursor.offset != start && end - start > slice { break; }
        fault.at("expiry-before-member-read")?;
        let mut bytes=if n==0 {prefix.to_vec()}else{Vec::new()};
        let remaining=len-bytes.len() as u64;
        (&mut file).take(remaining).read_to_end(&mut bytes).map_err(|e|e.to_string())?;
        #[cfg(test)]
        super::expiry_policy::metrics::record(index["passId"].as_str().unwrap_or(""),bytes.len() as u64,0,0);
        if bytes.len() as u64 != len { return Err(INVALID.into()); }
        fault.at("expiry-member-read")?;
        digest.update(&bytes);
        let count = visit(n,&bytes)?;
        if member["records"] != count { return Err(INVALID.into()); }
        cursor.offset = end;
        cursor.records += count;
        cursor.member = n+1;
    }
    if cursor.member < members.len() {
        cursor.hash = Some(digest.checkpoint());
        return Ok(false);
    }
    if cursor.offset != size || index["records"] != cursor.records || index["sha256"] != digest_hex(&digest.finalize()) {
        return Err("archive_source_digest_mismatch".into());
    }
    Ok(true)
}
