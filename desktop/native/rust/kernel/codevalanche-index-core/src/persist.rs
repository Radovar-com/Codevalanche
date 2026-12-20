//! Putting an index on disk, and refusing to believe a damaged one.
//!
//! An index that is expensive to build is worth keeping across restarts. The
//! risk of keeping it is not disk cost: it is that a half-written or bit-rotted
//! file still looks like a file. A reader that believes one serves symbol and
//! dependency answers derived from bytes nobody ever computed, and the agent
//! edits code on the strength of them. Two mechanisms make that impossible
//! here — the write is atomic, so a torn file is never published, and the read
//! is framed and checksummed, so a damaged one is refused instead of parsed.
//!
//! ## The on-disk contract
//!
//! ```text
//! offset  size  field
//! ------  ----  ------------------------------------------------------------
//! 0       4     magic, ASCII "CIX1" (PERSIST_MAGIC)
//! 4       8     payload length in bytes, little-endian u64
//! 12      4     CRC-32 of the payload, little-endian u32
//! 16      N     payload: UTF-8 JSON of PersistedIndex, camelCase keys
//! ```
//!
//! The checksum covers the payload only, never the header. The header is what
//! tells a reader where the payload ends, so it has to be usable before there
//! is anything to check.
//!
//! The CRC is CRC-32/ISO-HDLC: reflected, polynomial `0xEDB88320`, initial
//! value `0xFFFFFFFF`, final xor `0xFFFFFFFF` — the variant zip and gzip use,
//! so an operator can check a file with an ordinary tool instead of trusting
//! this crate's arithmetic. The published check value
//! `CRC32("123456789") == 0xCBF43926` is asserted in the tests.
//!
//! The frame is exact: a well-formed file is `16 + length` bytes and not one
//! more. Trailing bytes are a refusal rather than something to skip, because
//! the ways to acquire them — a different writer, or a shorter index written
//! over a longer one without truncating — both mean the reader should stop.
//!
//! ## Damaged is not the same as unfamiliar
//!
//! [`read_index`] reports damage (`IndexCorrupt`) and schema skew
//! (`IndexVersion`) as different refusals, and the boundary between them is the
//! CRC. Bytes that fail the frame or the checksum are damaged: the operator
//! response is to delete the file and look at the disk. Bytes that pass the
//! checksum are exactly what some writer intended, so a parse failure past that
//! point means a different build wrote them: the response is to rebuild the
//! index, and nothing is wrong with the machine. Reporting one as the other
//! sends people hunting the wrong problem, which is why the codes are split.

use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::catalog::{Catalog, CATALOG_FORMAT};
use crate::error::{IndexError, IndexErrorCode, IndexResult};
use crate::limits::IndexLimits;

/// The first four bytes of every index file.
///
/// The format version lives in the magic rather than in a field, so a file
/// written by a future format is rejected by the cheapest check available
/// instead of being parsed far enough to discover it is foreign.
pub const PERSIST_MAGIC: &[u8; 4] = b"CIX1";

/// Magic, length, and checksum: the fixed prefix before any payload byte.
const HEADER_BYTES: usize = 16;

/// How many times the final rename is retried before a write is reported
/// failed.
///
/// On Windows an antivirus scanner or a search indexer can hold a transient
/// handle on the destination, which surfaces as a permission error that is gone
/// milliseconds later. Failing a durable write over that would be a lie about
/// the disk.
const RENAME_ATTEMPTS: u32 = 6;

/// Everything one persisted index file holds.
///
/// `symbols` and `edges` stay `serde_json::Value` deliberately. What a symbol
/// or an import means is a product decision that changes with the ecosystem and
/// lives in TypeScript; this module's job is to move those bytes to disk and
/// back without corrupting them, and giving them a Rust shape here would force
/// an on-disk format change every time the product learned a new language.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedIndex {
    /// The tree the derived data was built from, so a reader can answer
    /// questions about files without re-walking.
    pub catalog: Catalog,
    /// Extracted symbols, opaque to this module.
    pub symbols: serde_json::Value,
    /// Extracted dependency edges, opaque to this module.
    pub edges: serde_json::Value,
    /// `Catalog::fingerprint()` of the tree the derived data was computed from.
    ///
    /// This is the only thing that decides whether the file may be served:
    /// [`read_index_if_fresh`] compares it against the live catalog. A caller
    /// that stores a fingerprint from a catalog other than the one its symbols
    /// and edges came from has defeated the staleness rule, and no check here
    /// can detect it — the value has to be computed from the same inputs.
    pub fingerprint: String,
    /// When the file was written, in Unix epoch milliseconds, supplied by the
    /// caller because this crate never reads the clock.
    ///
    /// Nothing compares it against a clock. Age cannot answer whether an index
    /// is stale — the fingerprint can — and this field exists so an operator
    /// reading a support bundle can see how old a file is, not so code can
    /// expire it.
    pub written_ms: i64,
}

/// Writes `index` to `path` atomically, returning the size of the file left
/// behind, header included.
///
/// Atomic means the bytes go to a temp file **in the same directory**, are
/// written and fsynced, and only then renamed over `path`. Same directory is
/// load bearing: a rename across volumes is a copy, and a copy has a window in
/// which the destination is a prefix of the new file. A concurrent reader
/// therefore observes either the whole old index or the whole new one. A
/// partially written index that a reader believes is the most damaging outcome
/// available here, and the write path is the only place it can be prevented —
/// no amount of checking on the read side recovers bytes that were never
/// written.
///
/// The temp file is removed on every path that does not commit, including a
/// refused limit and a failed rename, so a crashed write leaves no litter for
/// the next walk to catalog.
///
/// The size bound is applied to the whole file rather than to the payload, so
/// anything this function writes can be read back by [`read_index`] under the
/// same limits.
pub fn write_index(path: &Path, index: &PersistedIndex, limits: &IndexLimits) -> IndexResult<u64> {
    let name = path.file_name().and_then(|name| name.to_str()).ok_or_else(|| {
        IndexError::new(IndexErrorCode::PathInvalid, "index path has no file name component")
            .with_path(path.display().to_string())
    })?;
    let directory = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    let payload = serde_json::to_vec(index).map_err(|error| {
        IndexError::index_corrupt(format!("index could not be encoded as JSON: {error}"))
            .with_path(path.display().to_string())
    })?;
    let total = (HEADER_BYTES as u64).saturating_add(payload.len() as u64);
    if total > limits.max_persisted_bytes {
        return Err(IndexError::limit_exceeded(format!(
            "persisted index would be {total} bytes, limit is {}",
            limits.max_persisted_bytes
        ))
        .with_path(path.display().to_string()));
    }

    let mut framed = Vec::with_capacity(HEADER_BYTES + payload.len());
    framed.extend_from_slice(PERSIST_MAGIC);
    framed.extend_from_slice(&(payload.len() as u64).to_le_bytes());
    framed.extend_from_slice(&crc32(&payload).to_le_bytes());
    framed.extend_from_slice(&payload);

    let mut scratch = Scratch::create(directory, name)?;
    scratch.write(&framed)?;
    scratch.commit(path)?;
    Ok(total)
}

/// Reads and verifies the index at `path`.
///
/// A missing file is an error here, not `Ok`: a caller reaching for
/// [`read_index`] named one specific file and wants to hear that it is not
/// there. The refusal is `ReadFailed` with `path` set and `NotFound` in the
/// detail — the crate has no dedicated "missing index" code, and calling
/// absence `IndexCorrupt` would send an operator looking for a damaged file
/// that does not exist. Callers for which absence is routine want
/// [`read_index_if_fresh`], which answers `Ok(None)`.
///
/// Refusals, in the order they are decided: over `max_persisted_bytes`
/// (`LimitExceeded`, decided during the read so an oversized file is never
/// fully buffered just to discover it is oversized), wrong magic, a length that
/// does not frame the file exactly, a checksum mismatch (all `IndexCorrupt`),
/// and a payload that survives the checksum but does not deserialize into this
/// build's schema (`IndexVersion`).
pub fn read_index(path: &Path, limits: &IndexLimits) -> IndexResult<PersistedIndex> {
    match read_framed(path, limits)? {
        Some(bytes) => decode(path, &bytes),
        None => Err(IndexError::read_failed(
            path.display().to_string(),
            "no persisted index at this path (NotFound)",
        )),
    }
}

/// Reads the index at `path` and returns it only if it describes `catalog`.
///
/// `Ok(None)` covers the two conditions that are normal rather than wrong: the
/// file does not exist yet (first run on a workspace) and the stored
/// fingerprint does not match `catalog.fingerprint()` (every branch switch,
/// every edit since the last write). Making either an error would train callers
/// to shrug off errors from this function, and the error they would then shrug
/// off is the corrupt one.
///
/// Integrity is still enforced: a damaged or foreign file is a refusal, never a
/// quiet `None`. "This index is old" and "this index is broken" need different
/// responses, and only one of them is safe to ignore.
pub fn read_index_if_fresh(
    path: &Path,
    catalog: &Catalog,
    limits: &IndexLimits,
) -> IndexResult<Option<PersistedIndex>> {
    let Some(bytes) = read_framed(path, limits)? else {
        return Ok(None);
    };
    let index = decode(path, &bytes)?;
    if index.fingerprint != catalog.fingerprint() {
        return Ok(None);
    }
    Ok(Some(index))
}

/// CRC-32/ISO-HDLC over `bytes`: reflected, polynomial `0xEDB88320`, initial
/// and final value `0xFFFFFFFF`.
///
/// Written here rather than pulled in as a dependency because the index kernel
/// takes no crates it does not need, and because the on-disk format is a
/// contract other tools verify — pinning the exact variant in code, with the
/// standard check value asserted in the tests, is what keeps that contract from
/// drifting into "whatever the crate we happened to use computes".
pub fn crc32(bytes: &[u8]) -> u32 {
    let table = crc_table();
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in bytes {
        let index = ((crc ^ u32::from(byte)) & 0xFF) as usize;
        crc = table[index] ^ (crc >> 8);
    }
    crc ^ 0xFFFF_FFFF
}

/// The 256-entry CRC table, built once on first use.
///
/// Lazily rather than as a `const`, so a process that never persists an index
/// never pays for it, and so the polynomial appears exactly once in the crate.
fn crc_table() -> &'static [u32; 256] {
    static TABLE: OnceLock<[u32; 256]> = OnceLock::new();
    TABLE.get_or_init(|| {
        let mut table = [0u32; 256];
        for (index, slot) in table.iter_mut().enumerate() {
            let mut value = index as u32;
            for _ in 0..8 {
                value = if value & 1 == 1 { 0xEDB8_8320 ^ (value >> 1) } else { value >> 1 };
            }
            *slot = value;
        }
        table
    })
}

/// Reads the whole file, or `None` when it is not there.
///
/// The bound is enforced with a `take` of one byte past the limit rather than
/// from the metadata: metadata can be stale by the time the read happens, and
/// the point of the limit is that this process never holds more bytes than it
/// allows.
fn read_framed(path: &Path, limits: &IndexLimits) -> IndexResult<Option<Vec<u8>>> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_failure(path, "opening the persisted index", &error)),
    };
    let ceiling = limits.max_persisted_bytes.saturating_add(1);
    let mut bytes = Vec::new();
    file.take(ceiling)
        .read_to_end(&mut bytes)
        .map_err(|error| io_failure(path, "reading the persisted index", &error))?;
    if bytes.len() as u64 > limits.max_persisted_bytes {
        return Err(IndexError::limit_exceeded(format!(
            "persisted index is over the {}-byte limit",
            limits.max_persisted_bytes
        ))
        .with_path(path.display().to_string()));
    }
    Ok(Some(bytes))
}

/// Verifies the frame, then the checksum, then the schema.
fn decode(path: &Path, bytes: &[u8]) -> IndexResult<PersistedIndex> {
    let corrupt =
        |detail: String| IndexError::index_corrupt(detail).with_path(path.display().to_string());
    let skewed = |detail: String| {
        IndexError::new(IndexErrorCode::IndexVersion, detail).with_path(path.display().to_string())
    };

    if bytes.len() < HEADER_BYTES {
        return Err(corrupt(format!(
            "file is {} bytes, shorter than the {HEADER_BYTES}-byte header",
            bytes.len()
        )));
    }
    if &bytes[..PERSIST_MAGIC.len()] != PERSIST_MAGIC.as_slice() {
        return Err(corrupt(format!(
            "wrong magic: expected \"CIX1\" (0x{}), found 0x{}",
            hex(PERSIST_MAGIC.as_slice()),
            hex(&bytes[..PERSIST_MAGIC.len()])
        )));
    }

    let mut length_bytes = [0u8; 8];
    length_bytes.copy_from_slice(&bytes[4..12]);
    let declared = u64::from_le_bytes(length_bytes);
    let mut crc_bytes = [0u8; 4];
    crc_bytes.copy_from_slice(&bytes[12..HEADER_BYTES]);
    let stored_crc = u32::from_le_bytes(crc_bytes);

    // A damaged or hostile header can declare a payload larger than this
    // process can address. Refuse on the arithmetic, never on an allocation.
    let end = usize::try_from(declared)
        .ok()
        .and_then(|declared| HEADER_BYTES.checked_add(declared))
        .ok_or_else(|| {
            corrupt(format!("header declares a payload of {declared} bytes, which cannot exist"))
        })?;
    if end > bytes.len() {
        return Err(corrupt(format!(
            "header declares a {declared}-byte payload but only {} bytes follow the header",
            bytes.len() - HEADER_BYTES
        )));
    }
    if end < bytes.len() {
        return Err(corrupt(format!(
            "header declares a {declared}-byte payload but {} bytes trail it",
            bytes.len() - end
        )));
    }

    let payload = &bytes[HEADER_BYTES..end];
    let computed_crc = crc32(payload);
    if computed_crc != stored_crc {
        return Err(corrupt(format!(
            "checksum mismatch over {declared} payload bytes: header records 0x{stored_crc:08x}, \
             payload computes 0x{computed_crc:08x}"
        )));
    }

    // Past the checksum the bytes are exactly what some writer intended, so
    // every remaining failure is a schema difference rather than damage.
    let index: PersistedIndex = serde_json::from_slice(payload).map_err(|error| {
        skewed(format!(
            "payload passed its checksum but does not match this build's schema: {error}"
        ))
    })?;
    // Unknown JSON fields are ignored by serde, so a future catalog can parse
    // as this one with fields silently dropped. The format string is the only
    // thing that catches that.
    if index.catalog.format != CATALOG_FORMAT {
        return Err(skewed(format!(
            "catalog format is \"{}\", this build reads \"{CATALOG_FORMAT}\"",
            index.catalog.format
        )));
    }
    Ok(index)
}

/// The temp file a write goes to, deleted on every path that does not commit.
///
/// A guard rather than cleanup at each error site: there are five ways to fail
/// between creating the temp file and renaming it, and the one that gets
/// forgotten is the one that fills a workspace with `.tmp` files the next walk
/// then catalogs.
struct Scratch {
    path: PathBuf,
    file: Option<File>,
    armed: bool,
}

impl Scratch {
    /// Creates a uniquely named temp file in `directory` — the directory the
    /// final file lives in, so the commit is a rename and not a copy.
    fn create(directory: &Path, target_name: &str) -> IndexResult<Self> {
        static SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let mut attempt = 0u32;
        loop {
            let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|since| since.as_nanos())
                .unwrap_or(0);
            let path = directory
                .join(format!(".{target_name}.{}.{sequence}.{nanos:x}.tmp", std::process::id()));
            // `create_new` so two writers can never share a temp file: a unique
            // name is an argument, exclusive creation is a guarantee.
            match codevalanche_fs_journal::atomic::create_new_handle(&path) {
                Ok(file) => return Ok(Self { path, file: Some(file), armed: true }),
                Err(error) if error.kind() == ErrorKind::AlreadyExists && attempt < 8 => {
                    attempt += 1;
                }
                Err(error) => {
                    return Err(io_failure(&path, "creating the temp index file", &error))
                }
            }
        }
    }

    /// Writes the whole frame and fsyncs it. Returning before the fsync would
    /// let the rename publish a file whose contents the kernel has not
    /// committed, which is the torn-file outcome wearing an atomic rename.
    fn write(&mut self, bytes: &[u8]) -> IndexResult<()> {
        let Some(file) = self.file.as_mut() else {
            return Err(IndexError::read_failed(
                self.path.display().to_string(),
                "temp index file is already closed",
            ));
        };
        file.write_all(bytes)
            .map_err(|error| io_failure(&self.path, "writing the temp index file", &error))?;
        file.sync_all()
            .map_err(|error| io_failure(&self.path, "fsyncing the temp index file", &error))
    }

    /// Closes the handle and renames the temp file over `target`.
    fn commit(mut self, target: &Path) -> IndexResult<()> {
        // Close first: renaming over a handle this process still holds is a
        // platform-specific gamble with nothing to win.
        self.file = None;
        let mut attempt = 0u32;
        loop {
            match codevalanche_fs_journal::atomic::move_entry(&self.path, target) {
                Ok(()) => {
                    self.armed = false;
                    // On Unix the rename is durable only once the directory
                    // entry is synced. Windows exposes no directory handle to
                    // sync, so best effort is all either platform offers.
                    #[cfg(unix)]
                    if let Some(directory) = target.parent() {
                        if let Ok(handle) = File::open(directory) {
                            let _ = handle.sync_all();
                        }
                    }
                    return Ok(());
                }
                Err(error) => {
                    attempt += 1;
                    if attempt >= RENAME_ATTEMPTS || error.kind() != ErrorKind::PermissionDenied {
                        return Err(io_failure(
                            target,
                            "renaming the temp index file into place",
                            &error,
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(u64::from(attempt) * 5));
                }
            }
        }
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        self.file = None;
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Wraps an io failure.
///
/// Write failures are reported as `ReadFailed` because that is the only io code
/// the crate has; the detail names the operation, so nobody reading
/// "read_failed" after a failed rename goes looking at the read path.
fn io_failure(path: &Path, action: &str, error: &std::io::Error) -> IndexError {
    IndexError::read_failed(path.display().to_string(), format!("{action} failed: {error}"))
}

/// Lowercase hex, for naming bytes in a refusal someone has to act on.
fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;
    use crate::catalog::{FileEntry, FileIdentity};

    /// A temp directory that cleans up after itself. Every test writes only
    /// inside the directory it creates.
    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(tag: &str) -> Self {
            static SEQUENCE: AtomicU64 = AtomicU64::new(0);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|since| since.as_nanos())
                .unwrap_or(0);
            let path = std::env::temp_dir().join(format!(
                "codevalanche-index-persist-{tag}-{}-{}-{nanos:x}",
                std::process::id(),
                SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn sample_catalog(root: &str) -> Catalog {
        let mut catalog = Catalog::new(root);
        catalog.insert(FileEntry {
            path: "src/main.rs".to_owned(),
            identity: FileIdentity {
                size: 42,
                modified_ms: Some(1_700_000_000_000),
                sha256: Some("a".repeat(64)),
            },
            is_dir: false,
            is_link: false,
            content_skipped: false,
        });
        catalog.insert(FileEntry {
            path: "src/ünïcode/файл-测试.rs".to_owned(),
            identity: FileIdentity { size: 7, modified_ms: None, sha256: None },
            is_dir: false,
            is_link: true,
            content_skipped: true,
        });
        catalog
    }

    fn sample_index(root: &str) -> PersistedIndex {
        let catalog = sample_catalog(root);
        let fingerprint = catalog.fingerprint();
        PersistedIndex {
            catalog,
            symbols: serde_json::json!({
                "src/main.rs": [{ "name": "main", "line": 1, "kind": "fn" }],
                "src/ünïcode/файл-测试.rs": []
            }),
            edges: serde_json::json!([["src/main.rs", "std::io"], ["src/main.rs", "./util"]]),
            fingerprint,
            // Negative on purpose: the field is an i64 and a pre-epoch clock
            // has to survive the round trip rather than wrap.
            written_ms: -1_234_567,
        }
    }

    /// Builds a well-formed frame around an arbitrary payload, so a test can
    /// present bytes that pass the checksum and still are not an index.
    fn frame(payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(HEADER_BYTES + payload.len());
        out.extend_from_slice(PERSIST_MAGIC);
        out.extend_from_slice(&(payload.len() as u64).to_le_bytes());
        out.extend_from_slice(&crc32(payload).to_le_bytes());
        out.extend_from_slice(payload);
        out
    }

    fn names_in(directory: &Path) -> BTreeSet<String> {
        fs::read_dir(directory)
            .expect("read temp dir")
            .map(|entry| entry.expect("dir entry").file_name().to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn crc32_matches_the_published_check_values() {
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926, "the standard CRC-32 check value");
        assert_eq!(crc32(b""), 0);
        assert_eq!(crc32(b"a"), 0xE8B7_BE43);
        assert_eq!(crc32(&[0u8]), 0xD202_EF8D);
        // A one-character difference has to move the digest.
        assert_ne!(crc32(b"123456789"), crc32(b"123456788"));
    }

    #[test]
    fn a_written_index_reads_back_with_every_field_intact() {
        let dir = TempDir::new("roundtrip");
        let path = dir.path().join("index.cix");
        let index = sample_index("/workspace");

        let written = write_index(&path, &index, &IndexLimits::DEFAULT).expect("write");
        assert_eq!(written, fs::metadata(&path).expect("stat").len(), "reported size is file size");

        let back = read_index(&path, &IndexLimits::DEFAULT).expect("read");
        assert_eq!(back, index);
        assert_eq!(back.written_ms, -1_234_567);
        assert_eq!(back.catalog.len(), 2);
        assert_eq!(back.symbols, index.symbols);
        assert_eq!(back.edges, index.edges);
        assert_eq!(back.fingerprint, back.catalog.fingerprint());
        assert!(back.catalog.get("src/ünïcode/файл-测试.rs").expect("unicode entry").is_link);
    }

    #[test]
    fn the_header_is_exactly_the_documented_layout() {
        let dir = TempDir::new("layout");
        let path = dir.path().join("index.cix");
        write_index(&path, &sample_index("/w"), &IndexLimits::DEFAULT).expect("write");

        let bytes = fs::read(&path).expect("read raw");
        assert_eq!(&bytes[..4], PERSIST_MAGIC.as_slice());
        let mut length_bytes = [0u8; 8];
        length_bytes.copy_from_slice(&bytes[4..12]);
        let declared = u64::from_le_bytes(length_bytes) as usize;
        assert_eq!(declared + HEADER_BYTES, bytes.len(), "the frame is exact");
        let mut crc_bytes = [0u8; 4];
        crc_bytes.copy_from_slice(&bytes[12..16]);
        assert_eq!(u32::from_le_bytes(crc_bytes), crc32(&bytes[HEADER_BYTES..]));

        // camelCase on the wire, and the payload is valid UTF-8 JSON.
        let payload: serde_json::Value =
            serde_json::from_slice(&bytes[HEADER_BYTES..]).expect("payload parses");
        let object = payload.as_object().expect("object");
        assert!(object.contains_key("writtenMs"), "keys are camelCase: {:?}", object.keys());
        for key in ["catalog", "symbols", "edges", "fingerprint"] {
            assert!(object.contains_key(key), "missing {key}");
        }
    }

    #[test]
    fn a_wrong_magic_is_refused_as_corrupt() {
        let dir = TempDir::new("magic");
        let path = dir.path().join("index.cix");
        write_index(&path, &sample_index("/w"), &IndexLimits::DEFAULT).expect("write");

        let mut bytes = fs::read(&path).expect("read raw");
        bytes[3] = b'2';
        fs::write(&path, &bytes).expect("rewrite");

        let error = read_index(&path, &IndexLimits::DEFAULT).expect_err("must refuse");
        assert_eq!(error.code, IndexErrorCode::IndexCorrupt);
        assert!(error.detail.contains("magic"), "{}", error.detail);
        assert!(error.detail.contains("43495832"), "names what it found: {}", error.detail);
        assert!(error.path.is_some());
    }

    #[test]
    fn every_truncation_is_refused_as_corrupt() {
        let dir = TempDir::new("truncate");
        let path = dir.path().join("index.cix");
        write_index(&path, &sample_index("/w"), &IndexLimits::DEFAULT).expect("write");
        let whole = fs::read(&path).expect("read raw");

        for cut in [0usize, 1, 4, 8, 12, 15, HEADER_BYTES, HEADER_BYTES + 1, whole.len() - 1] {
            fs::write(&path, &whole[..cut]).expect("truncate");
            let error = read_index(&path, &IndexLimits::DEFAULT)
                .expect_err(&format!("{cut} bytes must be refused"));
            assert_eq!(error.code, IndexErrorCode::IndexCorrupt, "at {cut} bytes: {error}");
        }

        // The whole file still reads, so the loop above proved truncation is
        // detected and not merely that this test writes unreadable files.
        fs::write(&path, &whole).expect("restore");
        read_index(&path, &IndexLimits::DEFAULT).expect("the untruncated file reads");
    }

    #[test]
    fn trailing_bytes_are_refused_rather_than_ignored() {
        let dir = TempDir::new("trailing");
        let path = dir.path().join("index.cix");
        write_index(&path, &sample_index("/w"), &IndexLimits::DEFAULT).expect("write");

        let mut bytes = fs::read(&path).expect("read raw");
        bytes.extend_from_slice(b"leftovers from a longer index");
        fs::write(&path, &bytes).expect("rewrite");

        let error = read_index(&path, &IndexLimits::DEFAULT).expect_err("must refuse");
        assert_eq!(error.code, IndexErrorCode::IndexCorrupt);
        assert!(error.detail.contains("trail"), "{}", error.detail);
    }

    #[test]
    fn an_absurd_declared_length_refuses_instead_of_allocating() {
        let dir = TempDir::new("absurd");
        let path = dir.path().join("index.cix");
        let mut bytes = Vec::new();
        bytes.extend_from_slice(PERSIST_MAGIC);
        bytes.extend_from_slice(&u64::MAX.to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(b"tiny");
        fs::write(&path, &bytes).expect("write hostile file");

        let error = read_index(&path, &IndexLimits::DEFAULT).expect_err("must refuse");
        assert_eq!(error.code, IndexErrorCode::IndexCorrupt);
        assert!(error.detail.contains("18446744073709551615"), "{}", error.detail);
    }

    #[test]
    fn a_checksum_mismatch_names_both_digests() {
        let dir = TempDir::new("crc");
        let path = dir.path().join("index.cix");
        write_index(&path, &sample_index("/w"), &IndexLimits::DEFAULT).expect("write");

        let mut bytes = fs::read(&path).expect("read raw");
        let stored = crc32(&bytes[HEADER_BYTES..]);
        // Flip a bit deep in the payload: the frame still describes the file
        // exactly, only the content is wrong. This is what bit rot looks like.
        let victim = bytes.len() - 5;
        bytes[victim] ^= 0x20;
        let computed = crc32(&bytes[HEADER_BYTES..]);
        assert_ne!(stored, computed);
        fs::write(&path, &bytes).expect("rewrite");

        let error = read_index(&path, &IndexLimits::DEFAULT).expect_err("must refuse");
        assert_eq!(error.code, IndexErrorCode::IndexCorrupt);
        assert!(error.detail.contains(&format!("{stored:08x}")), "{}", error.detail);
        assert!(error.detail.contains(&format!("{computed:08x}")), "{}", error.detail);
    }

    #[test]
    fn a_payload_that_frames_but_does_not_parse_is_a_version_refusal() {
        let dir = TempDir::new("version");
        let path = dir.path().join("index.cix");

        for payload in [
            &b""[..],
            &b"{}"[..],
            &b"not json at all"[..],
            &br#"{"catalog":{},"symbols":null}"#[..],
            // Valid JSON of a plausible other shape, missing `edges`.
            &br#"{"catalog":null,"symbols":{},"fingerprint":"x","writtenMs":1}"#[..],
        ] {
            fs::write(&path, frame(payload)).expect("write frame");
            let error = read_index(&path, &IndexLimits::DEFAULT).expect_err("must refuse");
            assert_eq!(
                error.code,
                IndexErrorCode::IndexVersion,
                "intact bytes that do not parse are a version skew, not damage: {error}"
            );
        }
    }

    #[test]
    fn a_foreign_catalog_format_is_a_version_refusal() {
        let dir = TempDir::new("format");
        let path = dir.path().join("index.cix");

        let mut value =
            serde_json::to_value(sample_index("/w")).expect("index serializes to a value");
        value["catalog"]["format"] = serde_json::json!("codevalanche-index-catalog/v2");
        let payload = serde_json::to_vec(&value).expect("re-encode");
        fs::write(&path, frame(&payload)).expect("write frame");

        let error = read_index(&path, &IndexLimits::DEFAULT).expect_err("must refuse");
        assert_eq!(error.code, IndexErrorCode::IndexVersion);
        assert!(error.detail.contains("codevalanche-index-catalog/v2"), "{}", error.detail);
        assert!(error.detail.contains(CATALOG_FORMAT), "{}", error.detail);
    }

    #[test]
    fn a_missing_file_is_an_error_for_read_and_none_for_read_if_fresh() {
        let dir = TempDir::new("missing");
        let path = dir.path().join("never-written.cix");

        let error = read_index(&path, &IndexLimits::DEFAULT).expect_err("must refuse");
        assert_eq!(error.code, IndexErrorCode::ReadFailed);
        assert_eq!(error.path.as_deref(), Some(path.display().to_string().as_str()));
        assert!(error.detail.contains("NotFound"), "{}", error.detail);

        let catalog = sample_catalog("/w");
        assert_eq!(read_index_if_fresh(&path, &catalog, &IndexLimits::DEFAULT).expect("ok"), None);
    }

    #[test]
    fn a_stale_fingerprint_is_none_and_a_matching_one_is_some() {
        let dir = TempDir::new("fresh");
        let path = dir.path().join("index.cix");
        write_index(&path, &sample_index("/w"), &IndexLimits::DEFAULT).expect("write");

        let same = sample_catalog("/w");
        let hit = read_index_if_fresh(&path, &same, &IndexLimits::DEFAULT).expect("ok");
        assert_eq!(hit.expect("a fresh index is served").fingerprint, same.fingerprint());

        // One edited file is enough: the identity changed, so the derived
        // answers were computed from inputs that no longer exist.
        let mut edited = sample_catalog("/w");
        edited.insert(FileEntry {
            path: "src/main.rs".to_owned(),
            identity: FileIdentity {
                size: 43,
                modified_ms: Some(1_700_000_000_001),
                sha256: Some("b".repeat(64)),
            },
            is_dir: false,
            is_link: false,
            content_skipped: false,
        });
        assert_ne!(edited.fingerprint(), same.fingerprint());
        assert_eq!(
            read_index_if_fresh(&path, &edited, &IndexLimits::DEFAULT)
                .expect("stale is not an error"),
            None
        );

        // A different workspace root with identical entries is also stale.
        let elsewhere = sample_catalog("/other");
        assert_eq!(
            read_index_if_fresh(&path, &elsewhere, &IndexLimits::DEFAULT).expect("ok"),
            None
        );
    }

    #[test]
    fn read_if_fresh_surfaces_damage_rather_than_calling_it_stale() {
        let dir = TempDir::new("fresh-corrupt");
        let path = dir.path().join("index.cix");
        write_index(&path, &sample_index("/w"), &IndexLimits::DEFAULT).expect("write");

        let mut bytes = fs::read(&path).expect("read raw");
        let victim = bytes.len() - 3;
        bytes[victim] ^= 0xFF;
        fs::write(&path, &bytes).expect("rewrite");

        let error = read_index_if_fresh(&path, &sample_catalog("/w"), &IndexLimits::DEFAULT)
            .expect_err("damage is never a quiet None");
        assert_eq!(error.code, IndexErrorCode::IndexCorrupt);
    }

    #[test]
    fn an_oversize_index_is_refused_on_both_sides_and_leaves_nothing_behind() {
        let dir = TempDir::new("oversize");
        let path = dir.path().join("index.cix");
        let index = sample_index("/w");
        let tight = IndexLimits { max_persisted_bytes: 64, ..IndexLimits::DEFAULT };

        let error = write_index(&path, &index, &tight).expect_err("write must refuse");
        assert_eq!(error.code, IndexErrorCode::LimitExceeded);
        assert!(error.detail.contains("64"), "{}", error.detail);
        assert!(!path.exists(), "a refused write publishes nothing");
        assert!(names_in(dir.path()).is_empty(), "no temp file: {:?}", names_in(dir.path()));

        // The same index, written under the shipped limits, is refused when
        // read back under the tight ones: the bound covers the whole file.
        let size = write_index(&path, &index, &IndexLimits::DEFAULT).expect("write");
        assert!(size > 64);
        let error = read_index(&path, &tight).expect_err("read must refuse");
        assert_eq!(error.code, IndexErrorCode::LimitExceeded);
        assert_eq!(
            read_index_if_fresh(&path, &sample_catalog("/w"), &tight)
                .expect_err("over the limit is never a quiet None")
                .code,
            IndexErrorCode::LimitExceeded
        );

        // A limit that exactly admits the file lets it through: the boundary is
        // inclusive, and one byte tighter is not.
        let exact = IndexLimits { max_persisted_bytes: size, ..IndexLimits::DEFAULT };
        read_index(&path, &exact).expect("a file at exactly the limit is readable");
        let under = IndexLimits { max_persisted_bytes: size - 1, ..IndexLimits::DEFAULT };
        assert_eq!(
            read_index(&path, &under).expect_err("one byte over").code,
            IndexErrorCode::LimitExceeded
        );
    }

    #[test]
    fn a_successful_write_leaves_only_the_index() {
        let dir = TempDir::new("no-litter");
        let path = dir.path().join("index.cix");
        for _ in 0..3 {
            write_index(&path, &sample_index("/w"), &IndexLimits::DEFAULT).expect("write");
        }
        assert_eq!(names_in(dir.path()), BTreeSet::from(["index.cix".to_owned()]));
    }

    #[test]
    fn a_failed_write_leaves_no_temp_file() {
        let dir = TempDir::new("failed-write");
        // A directory where the index file should be: the temp file gets
        // created and written, then the rename fails. That is the only failure
        // path that can strand a temp file, so it is the one worth proving.
        let path = dir.path().join("index.cix");
        fs::create_dir(&path).expect("create the obstruction");

        let error =
            write_index(&path, &sample_index("/w"), &IndexLimits::DEFAULT).expect_err("must fail");
        assert_eq!(error.code, IndexErrorCode::ReadFailed);
        assert!(error.detail.contains("renaming"), "{}", error.detail);
        assert_eq!(
            names_in(dir.path()),
            BTreeSet::from(["index.cix".to_owned()]),
            "the temp file was cleaned up"
        );

        // A parent that does not exist fails too, and creates nothing.
        let nowhere = dir.path().join("no-such-dir").join("index.cix");
        let error = write_index(&nowhere, &sample_index("/w"), &IndexLimits::DEFAULT)
            .expect_err("must fail");
        assert_eq!(error.code, IndexErrorCode::ReadFailed);
        assert!(!dir.path().join("no-such-dir").exists());
    }

    #[test]
    fn a_path_with_no_file_name_is_refused_before_any_io() {
        let error = write_index(Path::new(".."), &sample_index("/w"), &IndexLimits::DEFAULT)
            .expect_err("must refuse");
        assert_eq!(error.code, IndexErrorCode::PathInvalid);
        assert!(error.code.is_caller_fixable());
    }

    #[test]
    fn unicode_directories_and_file_names_round_trip() {
        let dir = TempDir::new("ünïcode-测试");
        let nested = dir.path().join("проект — ünïcode");
        fs::create_dir_all(&nested).expect("create unicode dir");
        let path = nested.join("índex-ĉix.données");

        let index = sample_index("/шкаф/ünïcode");
        write_index(&path, &index, &IndexLimits::DEFAULT).expect("write");
        let back = read_index(&path, &IndexLimits::DEFAULT).expect("read");
        assert_eq!(back, index);
        assert_eq!(names_in(&nested), BTreeSet::from(["índex-ĉix.données".to_owned()]));
    }

    #[test]
    fn two_concurrent_writers_leave_one_whole_index_never_a_mix() {
        let dir = TempDir::new("concurrent");
        let path = dir.path().join("index.cix");
        // One index up front, so the racing reader below has something to open
        // from its first iteration.
        write_index(&path, &writer_index(0), &IndexLimits::DEFAULT).expect("seed");

        let reader = {
            let path = path.clone();
            std::thread::spawn(move || {
                let mut whole = 0usize;
                for _ in 0..400 {
                    match read_index(&path, &IndexLimits::DEFAULT) {
                        Ok(index) => {
                            assert_eq!(
                                index.fingerprint,
                                index.catalog.fingerprint(),
                                "a reader saw a mix of two writers"
                            );
                            assert_eq!(index.catalog.root, format!("/w{}", index.written_ms));
                            whole += 1;
                        }
                        // The file can be momentarily unopenable while a rename
                        // replaces it. It can never be readable and wrong.
                        Err(error) => {
                            assert_eq!(error.code, IndexErrorCode::ReadFailed, "{error}");
                        }
                    }
                }
                whole
            })
        };

        let writers: Vec<_> = (0..2i64)
            .map(|writer| {
                let path = path.clone();
                std::thread::spawn(move || {
                    let index = writer_index(writer);
                    for _ in 0..40 {
                        write_index(&path, &index, &IndexLimits::DEFAULT)
                            .expect("concurrent write");
                    }
                })
            })
            .collect();

        for writer in writers {
            writer.join().expect("writer thread");
        }
        let whole = reader.join().expect("reader thread");
        assert!(whole > 0, "the reader never managed a successful read");

        let final_index = read_index(&path, &IndexLimits::DEFAULT).expect("last write wins");
        assert!(final_index.written_ms == 0 || final_index.written_ms == 1);
        assert_eq!(final_index, writer_index(final_index.written_ms), "the survivor is whole");
        assert_eq!(names_in(dir.path()), BTreeSet::from(["index.cix".to_owned()]));
    }

    /// Two indexes that share no bytes, so a torn file cannot pass for either.
    fn writer_index(writer: i64) -> PersistedIndex {
        let mut catalog = Catalog::new(format!("/w{writer}"));
        for file in 0..24u64 {
            catalog.insert(FileEntry {
                path: format!("writer{writer}/file{file:03}.rs"),
                identity: FileIdentity {
                    size: file * (writer as u64 + 1),
                    modified_ms: Some(1_000 + writer),
                    sha256: Some(format!("{writer}").repeat(64)),
                },
                is_dir: false,
                is_link: false,
                content_skipped: false,
            });
        }
        let fingerprint = catalog.fingerprint();
        PersistedIndex {
            catalog,
            symbols: serde_json::json!({ "writer": writer, "pad": "x".repeat(4096) }),
            edges: serde_json::Value::Array(vec![serde_json::json!(writer); 64]),
            fingerprint,
            written_ms: writer,
        }
    }
}
