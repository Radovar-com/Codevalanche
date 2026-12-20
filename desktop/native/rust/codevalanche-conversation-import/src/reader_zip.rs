//! Lazy central-directory traversal. Do not preload/deduplicate the directory or
//! open/decompress unrelated entries: yauzl selects the first matching root.
use crate::{
    reader::{read_json_counted, ImportReadError, CHATGPT_EXPORT_MAX_CONVERSATIONS_JSON_BYTES},
    ExternalConversation,
};
use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom},
};

fn error(message: impl Into<String>) -> ImportReadError {
    ImportReadError(message.into())
}
fn u16le(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes(bytes[offset..offset + 2].try_into().expect("fixed header"))
}
fn u32le(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().expect("fixed header"))
}
fn u64le(bytes: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes(bytes[offset..offset + 8].try_into().expect("fixed header"))
}
fn read_at(file: &mut File, offset: u64, into: &mut [u8]) -> Result<(), ImportReadError> {
    file.seek(SeekFrom::Start(offset))?;
    file.read_exact(into)?;
    Ok(())
}
fn footer(file: &mut File, length: u64) -> Result<(u64, u64), ImportReadError> {
    let tail_len = length.min(65_577) as usize;
    if tail_len < 22 {
        return Err(error("end of central directory record signature not found"));
    }
    let mut tail = vec![0; tail_len];
    read_at(file, length - tail_len as u64, &mut tail)?;
    for index in (0..=tail_len - 22).rev() {
        if u32le(&tail, index) != 0x06054b50 {
            continue;
        }
        if index + 22 + u16le(&tail, index + 20) as usize != tail.len() {
            return Err(error(
                "Invalid comment length in end of central directory record",
            ));
        }
        let mut disk = u16le(&tail, index + 4) as u32;
        let mut count = u16le(&tail, index + 10) as u64;
        let mut offset = u32le(&tail, index + 16) as u64;
        if index >= 20 && u32le(&tail, index - 20) == 0x07064b50 {
            let zip64_offset = u64le(&tail, index - 12);
            let mut zip64 = [0; 56];
            read_at(file, zip64_offset, &mut zip64)?;
            if u32le(&zip64, 0) != 0x06064b50 {
                return Err(error(
                    "invalid zip64 end of central directory record signature",
                ));
            }
            disk = u32le(&zip64, 16);
            count = u64le(&zip64, 32);
            offset = u64le(&zip64, 48);
        }
        if disk != 0 {
            return Err(error("multi-disk zip files are not supported"));
        }
        return Ok((offset, count));
    }
    Err(error("end of central directory record signature not found"))
}
fn extras(bytes: &[u8]) -> Result<Vec<(u16, &[u8])>, ImportReadError> {
    let mut fields = Vec::new();
    let mut index = 0;
    while index + 4 <= bytes.len() {
        let id = u16le(bytes, index);
        let size = u16le(bytes, index + 2) as usize;
        index += 4;
        if index + size > bytes.len() {
            return Err(error("extra field length exceeds extra field buffer size"));
        }
        fields.push((id, &bytes[index..index + size]));
        index += size;
    }
    Ok(fields)
}
fn file_name(raw: &[u8], extra: &[(u16, &[u8])]) -> String {
    for &(id, data) in extra {
        if id == 0x7075 && data.len() >= 6 && data[0] == 1 && u32le(data, 1) == crc32fast::hash(raw)
        {
            return String::from_utf8_lossy(&data[5..]).replace('\\', "/");
        }
    }
    // Only ASCII names can equal our selected root. CP437's high bytes cannot
    // introduce ASCII path separators, drive prefixes or '..' components.
    String::from_utf8_lossy(raw).replace('\\', "/")
}
fn valid_name(name: &str) -> Result<(), ImportReadError> {
    let bytes = name.as_bytes();
    if name.starts_with('/')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
    {
        return Err(error(format!("absolute path: {name}")));
    }
    if name.split('/').any(|part| part == "..") {
        return Err(error(format!("invalid relative path: {name}")));
    }
    Ok(())
}
struct CheckedEntry<R> {
    reader: R,
    expected: u64,
    count: u64,
}
impl<R: Read> Read for CheckedEntry<R> {
    fn read(&mut self, into: &mut [u8]) -> io::Result<usize> {
        let count = self.reader.read(into)?;
        self.count += count as u64;
        if self.count > self.expected {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "uncompressed size exceeds declared size",
            ));
        }
        if count == 0 && self.count != self.expected {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "uncompressed size differs from declared size",
            ));
        }
        Ok(count)
    }
}
fn checked<R: Read>(
    reader: R,
    expected: u64,
    mtime_ms: f64,
) -> Result<(Vec<ExternalConversation>, usize), ImportReadError> {
    read_json_counted(
        CheckedEntry {
            reader,
            expected,
            count: 0,
        },
        mtime_ms,
    )
}

pub(crate) fn read_zip(
    mut file: File,
    mtime_ms: f64,
) -> Result<(Vec<ExternalConversation>, usize), ImportReadError> {
    let length = file.metadata()?.len();
    let (mut offset, count) = footer(&mut file, length)?;
    struct Found {
        depth: usize,
        size: u64,
        compressed: u64,
        flags: u16,
        method: u16,
        local_offset: u64,
    }
    let mut best: Option<Found> = None;
    for _ in 0..count {
        let mut central = [0; 46];
        read_at(&mut file, offset, &mut central)?;
        if u32le(&central, 0) != 0x02014b50 {
            return Err(error("invalid central directory file header signature"));
        }
        let flags = u16le(&central, 8);
        let method = u16le(&central, 10);
        if flags & 0x40 != 0 {
            return Err(error("strong encryption is not supported"));
        }
        let mut compressed = u32le(&central, 20) as u64;
        let mut size = u32le(&central, 24) as u64;
        let name_len = u16le(&central, 28) as usize;
        let extra_len = u16le(&central, 30) as usize;
        let comment_len = u16le(&central, 32) as usize;
        let mut local_offset = u32le(&central, 42) as u64;
        offset = offset
            .checked_add(46)
            .ok_or_else(|| error("ZIP offset overflow"))?;
        let mut variable = vec![0; name_len + extra_len + comment_len];
        read_at(&mut file, offset, &mut variable)?;
        offset += variable.len() as u64;
        let extra = extras(&variable[name_len..name_len + extra_len])?;
        let name = file_name(&variable[..name_len], &extra);
        valid_name(&name)?;
        if let Some((_, data)) = extra.iter().find(|(id, _)| *id == 1) {
            let mut at = 0;
            for (value, label) in [
                (&mut size, "uncompressed size"),
                (&mut compressed, "compressed size"),
                (&mut local_offset, "relative header offset"),
            ] {
                if *value == u32::MAX as u64 {
                    if at + 8 > data.len() {
                        return Err(error(format!(
                            "zip64 extended information extra field does not include {label}"
                        )));
                    }
                    *value = u64le(data, at);
                    at += 8;
                }
            }
        }
        if method == 0 {
            // yauzl decodes ZIP64 metadata into JS Numbers before this check.
            // Around 2^53 and above, integer addition/comparison changes which
            // ignored entries are accepted. Physical reads/caps stay bounded.
            let expected = size as f64 + if flags & 1 != 0 { 12.0 } else { 0.0 };
            if compressed as f64 != expected {
                return Err(error(
                    "compressed/uncompressed size mismatch for stored file",
                ));
            }
        }
        // The official export keeps it at the root, but a re-zipped folder keeps it one level down:
        // any path ending in `/conversations.json` is accepted, the shallowest one first.
        if name != "conversations.json" && !name.ends_with("/conversations.json") {
            continue;
        }
        let depth = name.matches('/').count();
        if best.as_ref().is_some_and(|found| found.depth <= depth) {
            continue;
        }
        best = Some(Found { depth, size, compressed, flags, method, local_offset });
    }
    let Some(Found { size, compressed, flags, method, local_offset, .. }) = best else {
        return Err(error("conversations.json not found in export zip"));
    };
    if size > CHATGPT_EXPORT_MAX_CONVERSATIONS_JSON_BYTES {
        return Err(error(format!("conversations.json in the export zip is {size} bytes; the import refuses entries above {CHATGPT_EXPORT_MAX_CONVERSATIONS_JSON_BYTES} bytes")));
    }
    if flags & 1 != 0 {
        return Err(error("encrypted ZIP entries are not supported"));
    }
    let mut local = [0; 30];
    read_at(&mut file, local_offset, &mut local)?;
    if u32le(&local, 0) != 0x04034b50 {
        return Err(error("invalid local file header signature"));
    }
    let data_start = local_offset
        .checked_add(30 + u16le(&local, 26) as u64 + u16le(&local, 28) as u64)
        .ok_or_else(|| error("ZIP offset overflow"))?;
    if data_start
        .checked_add(compressed)
        .is_none_or(|end| end > length)
    {
        return Err(error("file data overflows file bounds"));
    }
    file.seek(SeekFrom::Start(data_start))?;
    let limited = file.take(compressed);
    match method {
        0 => checked(limited, size, mtime_ms),
        8 => checked(flate2::read::DeflateDecoder::new(limited), size, mtime_ms),
        _ => Err(error(format!("unsupported compression method: {method}"))),
    }
}
