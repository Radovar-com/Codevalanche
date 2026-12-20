//! The wire format is a sequence of typed-by-path, uncompressed regular files.
//! No links, permissions or external paths. The final digest covers framing too.
use super::{check, paths, Result};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::{Read, Seek, Write},
    path::Path,
};

const MAGIC: &[u8] = b"CVPROFILE\x01";
const MAX_FILE: u64 = 256 << 20;
const MAX_TOTAL: u64 = 32 << 30;

#[derive(Default)]
struct Inventory {
    seen: BTreeSet<String>,
    total: u64,
}

impl Inventory {
    fn add(&mut self, name: &str, size: u64) -> Result<()> {
        check(size <= MAX_FILE && self.total + size <= MAX_TOTAL && self.seen.len() < 500_000)?;
        check(
            (name == crate::missions::ENTRY || paths::allowed(name))
                && self.seen.insert(name.to_lowercase()),
        )?;
        self.total += size;
        Ok(())
    }
}

pub struct Writer {
    out: tempfile::NamedTempFile,
    hash: Sha256,
    files: Inventory,
}

impl Writer {
    pub fn new(parent: &Path) -> Result<Self> {
        let mut writer = Self {
            out: tempfile::NamedTempFile::new_in(parent)?,
            hash: Sha256::new(),
            files: Inventory::default(),
        };
        writer.write(MAGIC)?;
        Ok(writer)
    }
    fn write(&mut self, data: &[u8]) -> Result<()> {
        self.out.write_all(data)?;
        self.hash.update(data);
        Ok(())
    }
    pub fn add(&mut self, name: &str, data: &[u8]) -> Result<()> {
        self.files.add(name, data.len() as u64)?;
        self.write(&(name.len() as u32).to_le_bytes())?;
        self.write(&(data.len() as u64).to_le_bytes())?;
        self.write(name.as_bytes())?;
        self.write(data)
    }
    fn seal(&mut self, parent: &Path, source: &Path) -> Result<crate::outputs::Files> {
        let mut digest = self.hash.clone();
        digest.update(0u32.to_le_bytes());
        self.out.write_all(&0u32.to_le_bytes())?;
        self.out.write_all(&digest.finalize())?;
        self.out.as_file().sync_all()?;
        self.out.rewind()?;
        // Read back what actually reached the file before exposing it.
        let stage = tempfile::tempdir_in(parent)?;
        super::unpack(self.out.as_file_mut(), stage.path(), stage.path(), source)
    }

    pub fn finish(mut self, source: &Path, dest: &Path) -> Result<()> {
        check(!self.files.seen.is_empty())?;
        let parent = dest.parent().ok_or("parent")?;
        // Discover produced attachments from the product's replay of the copied
        // messages, never from superseded journal pages or external folders.
        let end = self.out.stream_position()?;
        let outputs = self.seal(parent, source)?;
        if outputs.complete().is_err() {
            self.out.seek(std::io::SeekFrom::Start(end))?;
            outputs.export(source, &mut self)?;
            self.seal(parent, source)?.complete()?;
        }
        self.out.persist_noclobber(dest)?;
        Ok(())
    }
}

pub fn read(file: &mut File, mut entry: impl FnMut(&str, &[u8]) -> Result<()>) -> Result<()> {
    let mut inventory = Inventory::default();
    let mut hash = Sha256::new();
    let mut take = |bytes: &mut [u8]| -> Result<()> {
        file.read_exact(bytes)?;
        hash.update(bytes);
        Ok(())
    };
    let mut magic = [0; MAGIC.len()];
    take(&mut magic)?;
    check(magic == MAGIC)?;
    loop {
        let mut len = [0; 4];
        take(&mut len)?;
        let len = u32::from_le_bytes(len) as usize;
        if len == 0 {
            break;
        }
        check(len <= 4096)?;
        let mut size = [0; 8];
        take(&mut size)?;
        let size = u64::from_le_bytes(size);
        let mut name = vec![0; len];
        take(&mut name)?;
        let name = String::from_utf8(name)?;
        inventory.add(&name, size)?;
        let mut content = vec![0; size as usize];
        take(&mut content)?;
        entry(&name, &content)?;
    }
    let mut digest = [0; 32];
    file.read_exact(&mut digest)?;
    check(!inventory.seen.is_empty() && hash.finalize()[..] == digest && file.read(&mut [0])? == 0)
}

pub fn bytes(path: &Path) -> Result<Vec<u8>> {
    let meta = fs::symlink_metadata(path)?;
    paths::regular(path)?;
    check(meta.len() <= MAX_FILE)?;
    let mut out = Vec::new();
    File::open(path)?.take(MAX_FILE + 1).read_to_end(&mut out)?;
    check(out.len() as u64 == meta.len())?;
    Ok(out)
}

#[cfg(test)]
#[test]
fn truncated_lengths_never_deliver_an_archive_entry() -> Result<()> {
    for length in 0..12 {
        let mut file = tempfile::tempfile()?;
        file.write_all(MAGIC)?;
        let mut header = [0u8; 12];
        header[0] = 1;
        file.write_all(&header[..length])?;
        file.rewind()?;
        let mut delivered = false;
        assert!(read(&mut file, |_, _| {
            delivered = true;
            Ok(())
        })
        .is_err());
        assert!(!delivered);
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn archive_lengths_and_digest_match_the_existing_writer() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut writer = Writer::new(dir.path())?;
    writer.add(paths::SETTINGS, b"{}")?;
    writer.add("harness-choices.json", b"")?;
    writer.write(&0u32.to_le_bytes())?;
    writer.out.write_all(&writer.hash.finalize())?;
    writer.out.rewind()?;
    let mut entries = Vec::new();
    read(writer.out.as_file_mut(), |path, data| {
        entries.push((path.to_owned(), data.to_vec()));
        Ok(())
    })?;
    assert_eq!(entries, [
        (paths::SETTINGS.to_owned(), b"{}".to_vec()),
        ("harness-choices.json".to_owned(), vec![]),
    ]);
    Ok(())
}
