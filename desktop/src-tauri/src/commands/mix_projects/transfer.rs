use super::*;

enum Stream {
    Write {
        writer: AtomicWrite,
        file_name: String,
        last_modified: u64,
    },
    Read {
        file: File,
        expected: String,
    },
}
pub(super) struct Transfer {
    token: String,
    profile: PathBuf,
    recent: Recent,
    stream: Stream,
    last: Instant,
    offset: u64,
    hash: Sha256,
}
impl Transfer {
    fn new(disk: &disk::Disk, recent: Recent, stream: Stream) -> Self {
        Self {
            token: Uuid::new_v4().to_string(),
            profile: disk.profile.clone(),
            recent,
            stream,
            last: Instant::now(),
            offset: 0,
            hash: Sha256::new(),
        }
    }
    pub fn live(&self) -> bool {
        self.last.elapsed() < Duration::from_secs(300)
    }
    pub fn matches(&self, profile: &Path, scope: &str, id: &str) -> bool {
        self.profile == profile && self.recent.scope == scope && self.recent.id == id
    }
    fn count(&self, offset: u64) -> Result<usize> {
        check(self.offset == offset && offset < self.recent.size, INVALID)?;
        Ok((self.recent.size - offset).min(CHUNK as u64) as usize)
    }
    fn advance(&mut self, bytes: &[u8]) {
        self.hash.update(bytes);
        self.offset += bytes.len() as u64;
        self.last = Instant::now();
    }
}
fn index(entries: &[Transfer], profile: &Path, scope: &str, token: &str) -> Result<usize> {
    entries
        .iter()
        .position(|v| v.profile == profile && v.recent.scope == scope && v.token == token)
        .ok_or(CONFLICT)
}
pub(super) fn begin(
    entries: &mut Vec<Transfer>,
    disk: &disk::Disk,
    recent: Recent,
    file_name: String,
    last_modified: u64,
) -> Result<Value> {
    check(entries.len() < 8, IO)?;
    let writer = disk.create(&recent.id)?;
    let transfer = Transfer::new(
        disk,
        recent,
        Stream::Write {
            writer,
            file_name,
            last_modified,
        },
    );
    let answer = json!({"id":transfer.recent.id,"token":transfer.token});
    entries.push(transfer);
    Ok(answer)
}
// The native store owns an opaque, immutable source. Check the first chunk
// here; the editor validates tracks, decoding and export on every open.
fn webm_header(bytes: &[u8]) -> bool {
    fn vint(bytes: &[u8], id: bool) -> Option<(usize, usize)> {
        let first = *bytes.first()?;
        let width = first.leading_zeros() as usize + 1;
        if width > 8 || (id && width > 4) {
            return None;
        }
        let mut value = if id {
            first as usize
        } else {
            first as usize & (255 >> width)
        };
        for &piece in bytes.get(1..width)? {
            value = value.checked_mul(256)?.checked_add(piece as usize)?;
        }
        Some((width, value))
    }
    if !bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        return false;
    }
    let Some((width, len)) = vint(&bytes[4..], false) else {
        return false;
    };
    let start = 4 + width;
    if len > 4096 - start || bytes.len() < start + len + 4 {
        return false;
    }
    let mut fields = &bytes[start..start + len];
    let mut webm = false;
    while !fields.is_empty() {
        let Some((id_len, id)) = vint(fields, true) else {
            return false;
        };
        let Some((size_len, size)) = vint(&fields[id_len..], false) else {
            return false;
        };
        fields = &fields[id_len + size_len..];
        if size > fields.len() {
            return false;
        }
        if id == 0x4282 {
            if webm || &fields[..size] != b"webm" {
                return false;
            }
            webm = true;
        }
        fields = &fields[size..];
    }
    webm && bytes[start + len..].starts_with(&[0x18, 0x53, 0x80, 0x67])
}

#[test]
fn webm_requires_exact_doctype_and_segment() {
    let mut bytes = *b"\x1a\x45\xdf\xa3\x87\x42\x82\x84webm\x18\x53\x80\x67";
    assert!(webm_header(&bytes));
    for len in 0..bytes.len() {
        assert!(!webm_header(&bytes[..len]));
    }
    bytes[8] = b'x';
    assert!(!webm_header(&bytes));
    bytes[4] = 0;
    assert!(!webm_header(&bytes));
}

pub(super) fn append(
    entries: &mut [Transfer],
    profile: &Path,
    scope: &str,
    token: &str,
    offset: u64,
    data: String,
) -> Result<Value> {
    let i = index(entries, profile, scope, token)?;
    let entry = &mut entries[i];
    let length = entry.count(offset)?;
    check(data.len() == length.div_ceil(3) * 4, INVALID)?;
    let bytes = STANDARD.decode(data).map_err(|_| INVALID)?;
    check(bytes.len() == length, INVALID)?;
    if offset == 0 {
        let Stream::Write { file_name, .. } = &entry.stream else {
            return Err(INVALID);
        };
        if file_name.to_ascii_lowercase().ends_with(".webm") {
            check(webm_header(&bytes), SOURCE)?;
        } else {
            check(bytes.len() >= 16 && &bytes[4..8] == b"ftyp", SOURCE)?;
            let first = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64;
            check(first >= 16 && first <= entry.recent.size, SOURCE)?;
        }
    }
    let Stream::Write { writer, .. } = &mut entry.stream else {
        return Err(INVALID);
    };
    writer.write_all(&bytes).map_err(|_| IO)?;
    entry.advance(&bytes);
    Ok(json!(entry.offset))
}
pub(super) fn commit(
    entries: &mut Vec<Transfer>,
    disk: &disk::Disk,
    token: String,
    edit: Edit,
) -> Result<Value> {
    let i = index(entries, &disk.profile, &disk.scope, &token)?;
    let entry = entries.swap_remove(i);
    let Stream::Write {
        writer,
        file_name,
        last_modified,
    } = entry.stream
    else {
        return Err(INVALID);
    };
    check(entry.offset == entry.recent.size, SOURCE)?;
    edit.validate(entry.recent.duration_ms)?;
    let mut recent = entry.recent;
    recent.updated_at = now()?;
    disk.publish(
        writer,
        Project {
            recent,
            edit,
            file_name,
            last_modified,
            sha256: format!("{:x}", entry.hash.finalize()),
        },
    )
}
pub(super) fn get(entries: &mut Vec<Transfer>, disk: &disk::Disk, id: String) -> Result<Value> {
    check(entries.len() < 8, IO)?;
    let p = disk.project(&id)?;
    let file = disk.media(&p.recent)?;
    let item = Transfer::new(
        disk,
        p.recent,
        Stream::Read {
            file,
            expected: p.sha256,
        },
    );
    let answer = json!({"token":item.token,"recent":item.recent,"edit":p.edit,"fileName":p.file_name,"lastModified":p.last_modified});
    entries.push(item);
    Ok(answer)
}
pub(super) fn read(
    entries: &mut Vec<Transfer>,
    profile: &Path,
    scope: &str,
    token: &str,
    offset: u64,
) -> Result<Value> {
    let i = index(entries, profile, scope, token)?;
    let entry = &mut entries[i];
    let mut bytes = vec![0; entry.count(offset)?];
    let Stream::Read { file, .. } = &mut entry.stream else {
        return Err(INVALID);
    };
    file.read_exact(&mut bytes).map_err(|_| CORRUPT)?;
    entry.advance(&bytes);
    if entry.offset == entry.recent.size {
        let closed = entries.swap_remove(i);
        let Stream::Read { expected, .. } = closed.stream else {
            return Err(INVALID);
        };
        check(format!("{:x}", closed.hash.finalize()) == expected, CORRUPT)?;
    }
    Ok(Value::String(STANDARD.encode(bytes)))
}
pub(super) fn abort(
    entries: &mut Vec<Transfer>,
    profile: &Path,
    scope: &str,
    token: &str,
) -> Result<Value> {
    // Idempotent if the final write/read has already consumed the handle.
    if let Ok(i) = index(entries, profile, scope, token) {
        let item = entries.swap_remove(i);
        if matches!(item.stream, Stream::Write { .. }) {
            drop(item.stream);
            if let Ok(disk) = disk::Disk::open(profile, scope.to_string()) {
                disk.remove_empty(&item.recent.id)
            }
        }
    }
    Ok(Value::Null)
}
