//! The append-only transaction journal: intent written down before the act,
//! completion written down after it.
//!
//! Recovery has exactly three answers it is allowed to give about a
//! transaction — never started, complete, in-flight — and it can only give them
//! if the record of intent reached the platter *before* the first byte of the
//! mutation did. That ordering is the entire value of this module, and it is
//! why [`Journal::append`] fsyncs on every call instead of buffering.
//!
//! # On-disk contract
//!
//! Records live in segment files named `journal-<6-digit index>.log`, read in
//! ascending index order. Each record is one frame:
//!
//! | offset | size | meaning                                          |
//! |--------|------|--------------------------------------------------|
//! | 0      | 4    | magic `CFJ1`                                      |
//! | 4      | 4    | payload length, little-endian `u32`               |
//! | 8      | 4    | CRC-32 of the payload bytes, little-endian `u32`  |
//! | 12     | n    | UTF-8 JSON payload                                |
//!
//! The CRC is IEEE 802.3 (reflected polynomial `0xEDB88320`, init `0xFFFFFFFF`,
//! final xor `0xFFFFFFFF`) and covers the payload only — a header that is
//! itself torn fails the magic or the bounds check first, so checksumming it
//! would buy nothing.
//!
//! # Why framing at all, when the payload is JSON
//!
//! Line-delimited JSON cannot tell a half-written last line from a complete one
//! that happens to contain a newline, and a power loss produces exactly that.
//! The length-plus-CRC frame makes a torn tail *detectable*, which is what lets
//! the reader drop it instead of guessing, and lets the writer refuse to append
//! after unverifiable bytes.
//!
//! # Durability, honestly
//!
//! Every append is `write_all` followed by `File::sync_all`, so a returned
//! sequence number means the bytes are on the device. What is **not** covered:
//! the directory entry itself. Creating a new segment or deleting a pruned one
//! is a directory metadata change, and `std` offers no way to open a directory
//! handle for `fsync` on Windows. A crash in the window between creating a
//! segment and writing its first record can therefore leave the directory entry
//! missing on some filesystems. The consequence is bounded and benign: the lost
//! segment is empty, and [`Journal::open`] simply reuses the index. No record
//! ever depends on a directory sync to be readable, because a record is only
//! acknowledged after `sync_all` on a file that already exists.
//!
//! # Time
//!
//! This module never reads the clock. `at_ms` arrives inside the record the
//! caller hands over, so a test can replay an entire journal deterministically.

use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use crate::error::{FsError, FsErrorCode, FsResult};
use crate::limits::FsLimits;
use crate::meta::FileMeta;
use crate::ops::{OpOutcome, TransactionId};

/// The format string this build reads and writes.
///
/// It appears in the refusal text when a payload parses as JSON but not as a
/// record, so an operator staring at a `journal_version` error learns which
/// dialect the running binary speaks without reading the source.
pub const JOURNAL_FORMAT: &str = "codevalanche-fs-journal/v1";

/// Frame magic. Four bytes that do not occur in the JSON payloads this crate
/// writes, so a reader that has lost its place can hunt for the next one.
const MAGIC: [u8; 4] = *b"CFJ1";

/// magic + length + crc.
const HEADER_BYTES: usize = 12;

const SEGMENT_PREFIX: &str = "journal-";
const SEGMENT_SUFFIX: &str = ".log";

/// How many false magic hits a single resynchronization will examine before it
/// gives up and calls the rest of the segment lost.
///
/// Random bytes contain the magic about once every four billion bytes, so real
/// corruption never comes close to this. A *crafted* segment could otherwise
/// make recovery quadratic by seeding a magic every few bytes, and a startup
/// path that can be made to hang is a denial of service on the whole product.
const MAX_RESYNC_CANDIDATES: usize = 4096;

/// CRC-32 (IEEE 802.3) over `bytes`.
///
/// Hand-rolled because this crate sits in the integrity path and every
/// dependency there is a decision, not a convenience. Graded in the tests
/// against the published check value `CRC32("123456789") == 0xCBF43926`.
fn crc32(bytes: &[u8]) -> u32 {
    let table = crc32_table();
    let mut crc = 0xFFFF_FFFF_u32;
    for byte in bytes {
        let index = ((crc ^ u32::from(*byte)) & 0xff) as usize;
        crc = (crc >> 8) ^ table[index];
    }
    crc ^ 0xFFFF_FFFF
}

/// The 256-entry table, built once on first use.
///
/// Lazy rather than `const`: the table costs 1 KiB and 2048 shifts, and a
/// process that never touches a journal should pay neither.
fn crc32_table() -> &'static [u32; 256] {
    static TABLE: OnceLock<[u32; 256]> = OnceLock::new();
    TABLE.get_or_init(|| {
        const POLYNOMIAL: u32 = 0xEDB8_8320;
        let mut table = [0_u32; 256];
        for (index, entry) in table.iter_mut().enumerate() {
            let mut value = index as u32;
            for _ in 0..8 {
                value = if value & 1 == 1 { (value >> 1) ^ POLYNOMIAL } else { value >> 1 };
            }
            *entry = value;
        }
        table
    })
}

/// One durable fact about a transaction.
///
/// The set is deliberately small and closed. Recovery classifies a transaction
/// by which of these it finds, so a record that could be read two ways is a
/// record that makes recovery guess — and a recovery that guesses will
/// eventually guess against the user's data.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum JournalRecord {
    /// Intent. Written and synced before the first mutation, so a crash after
    /// this point is discoverable and a crash before it leaves nothing to find.
    Begin { id: TransactionId, root: PathBuf, summary: String, op_count: usize, at_ms: i64 },
    /// The pre-image of one path, captured before it was touched.
    ///
    /// `blob` is `None` when the prior state was "absent" — there is nothing to
    /// store, and undo is a delete. Recording it anyway is what lets rollback
    /// tell "we created this file" apart from "we never reached it".
    Undo { id: TransactionId, path: PathBuf, blob: Option<String>, prior: FileMeta, at_ms: i64 },
    /// One operation finished. `index` is its position in the plan, so a
    /// partial replay knows exactly where it stopped.
    Applied { id: TransactionId, index: usize, outcome: OpOutcome, at_ms: i64 },
    /// The transaction is complete and must be rolled forward, never undone.
    /// Only a synced commit gives permission to discard the pre-images.
    Commit { id: TransactionId, applied: usize, at_ms: i64 },
    /// The transaction was undone deliberately, with the reason preserved for
    /// the human who will read the recovery report.
    Rollback { id: TransactionId, reason: String, at_ms: i64 },
    /// Recovery could neither finish nor undo this transaction and is leaving
    /// it alone. The loudest thing the journal can say, and never inferred:
    /// something decided to stop touching user data and said why.
    Abandoned { id: TransactionId, detail: String, at_ms: i64 },
}

impl JournalRecord {
    /// The transaction this record belongs to.
    ///
    /// Every variant carries one, so recovery can group a segment's records by
    /// transaction without matching on the variant first.
    pub fn id(&self) -> &TransactionId {
        match self {
            Self::Begin { id, .. }
            | Self::Undo { id, .. }
            | Self::Applied { id, .. }
            | Self::Commit { id, .. }
            | Self::Rollback { id, .. }
            | Self::Abandoned { id, .. } => id,
        }
    }

    /// When the fact was recorded, in epoch milliseconds as supplied by the
    /// caller. Never used to order records — file order is the order, because a
    /// clock that steps backwards must not be able to reorder a commit.
    pub fn at_ms(&self) -> i64 {
        match self {
            Self::Begin { at_ms, .. }
            | Self::Undo { at_ms, .. }
            | Self::Applied { at_ms, .. }
            | Self::Commit { at_ms, .. }
            | Self::Rollback { at_ms, .. }
            | Self::Abandoned { at_ms, .. } => *at_ms,
        }
    }

    /// The wire tag, identical to the `type` field on disk.
    ///
    /// Sharing one spelling between logs, receipts, and the JSON keeps a grep
    /// for `commit` honest.
    pub fn label(&self) -> &'static str {
        match self {
            Self::Begin { .. } => "begin",
            Self::Undo { .. } => "undo",
            Self::Applied { .. } => "applied",
            Self::Commit { .. } => "commit",
            Self::Rollback { .. } => "rollback",
            Self::Abandoned { .. } => "abandoned",
        }
    }
}

/// Everything one pass over the journal found, including what it could not
/// read.
///
/// The damage counters are part of the result rather than an error because a
/// journal with a torn tail is the *expected* state after a power loss, and a
/// recovery path that refuses to run until the journal is pristine is a
/// recovery path that never runs when it is needed.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadReport {
    pub records: Vec<JournalRecord>,
    /// A frame at the end could not be verified and was ignored. Almost always
    /// a write that was in flight when the machine stopped.
    pub truncated_tail: bool,
    /// Frames that failed verification but were followed by a valid one, so
    /// they were stepped over rather than treated as the end. Non-zero here
    /// means real damage in the middle of the log, not an interrupted write.
    pub corrupt_records: usize,
    /// Bytes the reader consumed before it stopped: the full length of each
    /// segment it read to the end, and the last verified offset of one it
    /// stopped inside.
    pub bytes_read: u64,
}

/// An open journal directory with one segment being appended to.
///
/// Single-writer by construction. Nothing here coordinates between processes —
/// that is the lock module's job — and two `Journal` values appending to the
/// same directory will interleave frames and lose records.
#[derive(Debug)]
pub struct Journal {
    dir: PathBuf,
    limits: FsLimits,
    active_index: u32,
    active: File,
    active_bytes: u64,
    sequence: u64,
}

impl Journal {
    /// Opens (creating if needed) the journal directory and repairs the tail of
    /// the active segment.
    ///
    /// Two things happen here that are easy to skip and expensive to omit.
    ///
    /// First, the retained segments are walked to count records, so the
    /// sequence continues across a restart instead of handing a second record
    /// the number a first one already used.
    ///
    /// Second, if the active segment ends in bytes that do not verify, the file
    /// is truncated to the last good frame. Appending after an unverifiable
    /// tail would bury the damage in the middle of the log, where every future
    /// reader has to resynchronize past it forever; truncating is the only way
    /// a torn tail stays a tail. If the *entire* active segment is
    /// unverifiable, that truncation empties it — those bytes were not
    /// interpretable by any reader, and keeping them would poison the segment
    /// permanently.
    ///
    /// The counting walk verifies framing and checksums but does not parse
    /// JSON, so a directory containing records from a newer build still opens
    /// for appending. Refusing to open would strand the very recovery that
    /// needs to run.
    pub fn open(dir: &Path, limits: &FsLimits) -> FsResult<Self> {
        fs::create_dir_all(dir).map_err(|error| {
            FsError::from_io(&error, Some(dir), "could not create the journal directory")
        })?;

        let indices = segment_indices(dir)?;
        let active_index = indices.last().copied().unwrap_or(0);

        let mut sequence = 0_u64;
        for index in &indices {
            if *index == active_index {
                continue;
            }
            let path = segment_path(dir, *index);
            let bytes = read_segment_bytes(&path, limits)?;
            sequence += scan_segment(&bytes, false, limits, &path)?.frames;
        }

        let path = segment_path(dir, active_index);
        let mut active = crate::atomic::open_with_options(&path, |options| {
            options.read(true).write(true).create(true).truncate(false);
        })
            .map_err(|error| {
                FsError::from_io(&error, Some(&path), "could not open the active journal segment")
            })?;

        let bytes = read_open_segment_bytes(&mut active, &path, limits)?;
        let scan = scan_segment(&bytes, false, limits, &path)?;
        sequence += scan.frames;

        let mut active_bytes = bytes.len() as u64;
        if scan.truncated_tail {
            active.set_len(scan.good_end).map_err(|error| {
                FsError::from_io(&error, Some(&path), "could not truncate a torn journal tail")
            })?;
            active.sync_all().map_err(|error| {
                FsError::from_io(&error, Some(&path), "could not sync the truncated journal tail")
            })?;
            active_bytes = scan.good_end;
        }

        Ok(Self {
            dir: dir.to_path_buf(),
            limits: *limits,
            active_index,
            active,
            active_bytes,
            sequence,
        })
    }

    /// Writes one record and does not return until it is on the device.
    ///
    /// This is the expensive call in the crate, on purpose. An `fsync` per
    /// record costs milliseconds on a spinning disk and hundreds of
    /// microseconds on an SSD, and a caller who finds that too slow is asking
    /// for a journal that can lie about what it recorded. Batch by writing
    /// fewer, larger records — never by deferring the sync.
    ///
    /// Returns the sequence number assigned to the record, counting from one.
    ///
    /// Rotation is checked *before* the write rather than after: if a rotation
    /// fails, the caller gets an error for a record that was never written,
    /// instead of an error for one that is already durable and would be
    /// duplicated on retry.
    pub fn append(&mut self, record: &JournalRecord) -> FsResult<u64> {
        if self.active_bytes > self.limits.max_journal_segment_bytes {
            self.rotate()?;
        }

        let payload = serde_json::to_vec(record).map_err(|error| {
            // The only realistic failure is a path that is not valid UTF-8,
            // which JSON cannot carry. Naming it as an invalid path points the
            // operator at the file to rename rather than at the journal.
            FsError::new(
                FsErrorCode::InvalidPath,
                format!("journal record could not be encoded as JSON: {error}"),
            )
        })?;

        if payload.len() > self.limits.max_journal_record_bytes {
            return Err(FsError::limit_exceeded(format!(
                "journal record is {} bytes, limit is {}",
                payload.len(),
                self.limits.max_journal_record_bytes
            )));
        }
        let length = u32::try_from(payload.len()).map_err(|_| {
            FsError::limit_exceeded(format!(
                "journal record is {} bytes, which a frame header cannot express",
                payload.len()
            ))
        })?;

        let mut frame = Vec::with_capacity(HEADER_BYTES + payload.len());
        frame.extend_from_slice(&MAGIC);
        frame.extend_from_slice(&length.to_le_bytes());
        frame.extend_from_slice(&crc32(&payload).to_le_bytes());
        frame.extend_from_slice(&payload);

        let path = self.active_path();
        // Seek from the verified length rather than trusting the file cursor:
        // the cursor is state this process carries, the length is state the
        // filesystem carries, and when they disagree the filesystem is right.
        self.active.seek(SeekFrom::Start(self.active_bytes)).map_err(|error| {
            FsError::from_io(&error, Some(&path), "could not seek to the journal append point")
        })?;
        self.active.write_all(&frame).map_err(|error| {
            FsError::from_io(&error, Some(&path), "could not write the journal record")
        })?;
        self.active.sync_all().map_err(|error| {
            FsError::from_io(&error, Some(&path), "could not sync the journal record")
        })?;

        self.active_bytes += frame.len() as u64;
        self.sequence += 1;
        Ok(self.sequence)
    }

    /// Forces the active segment to the device.
    ///
    /// [`Journal::append`] already syncs, so in the normal path this finds
    /// nothing dirty and costs one syscall. It exists for the moments append
    /// does not cover: after [`Journal::rotate`] has created an empty segment,
    /// and before a caller hands the directory to another process. It does not
    /// and cannot sync the directory entry itself — see the module docs.
    pub fn sync(&mut self) -> FsResult<()> {
        let path = self.active_path();
        self.active.sync_all().map_err(|error| {
            FsError::from_io(&error, Some(&path), "could not sync the journal segment")
        })
    }

    /// The number of the last record written, counting every record still
    /// retained in the directory when it was opened.
    ///
    /// Not a durable identifier: pruning a segment lowers the count a later
    /// `open` computes. It is a within-run handle for "the record I just
    /// wrote", nothing more.
    pub fn sequence(&self) -> u64 {
        self.sequence
    }

    /// Re-reads every retained segment from disk, including what this handle
    /// just wrote.
    ///
    /// Reads the files rather than any in-memory copy, so the answer is what a
    /// recovery running in a different process would see.
    pub fn read_all(&self) -> FsResult<ReadReport> {
        read_dir(&self.dir, &self.limits)
    }

    /// Closes the current segment, starts the next one, and prunes.
    ///
    /// Rotating an empty active segment is a no-op: creating a second empty
    /// file would push a segment full of real history out of the retention
    /// window, which is the opposite of what rotation is for.
    ///
    /// The new segment's directory entry is not fsynced — `std` cannot open a
    /// directory handle for that on Windows. The exposure is an empty file that
    /// may not survive a crash, and `open` handles a missing index by reusing
    /// it.
    pub fn rotate(&mut self) -> FsResult<()> {
        if self.active_bytes == 0 {
            return Ok(());
        }
        self.sync()?;

        let highest = segment_indices(&self.dir)?.last().copied().unwrap_or(self.active_index);
        let next = highest
            .max(self.active_index)
            .checked_add(1)
            .ok_or_else(|| FsError::limit_exceeded("journal segment index space is exhausted"))?;
        let path = segment_path(&self.dir, next);
        let file = crate::atomic::create_new_handle(&path).map_err(
            |error| {
                FsError::from_io(&error, Some(&path), "could not create the next journal segment")
            },
        )?;
        file.sync_all().map_err(|error| {
            FsError::from_io(&error, Some(&path), "could not sync the new journal segment")
        })?;

        self.active = file;
        self.active_index = next;
        self.active_bytes = 0;
        self.prune()
    }

    /// Every segment in the directory, ascending by index — which is also read
    /// order.
    ///
    /// Listed from the directory rather than from memory, because pruning and
    /// another build's leftovers are exactly the things an in-memory list would
    /// be wrong about.
    pub fn segment_paths(&self) -> FsResult<Vec<PathBuf>> {
        Ok(segment_indices(&self.dir)?
            .into_iter()
            .map(|index| segment_path(&self.dir, index))
            .collect())
    }

    fn active_path(&self) -> PathBuf {
        segment_path(&self.dir, self.active_index)
    }

    /// Deletes the oldest segments beyond the retention count.
    ///
    /// Clamped to keep at least one: a limit of zero would otherwise delete the
    /// file being appended to, and the next write would land in a file no
    /// reader lists.
    fn prune(&self) -> FsResult<()> {
        let keep = self.limits.max_journal_segments.max(1);
        let indices = segment_indices(&self.dir)?;
        if indices.len() <= keep {
            return Ok(());
        }
        for index in indices.iter().take(indices.len() - keep) {
            if *index == self.active_index {
                continue;
            }
            let path = segment_path(&self.dir, *index);
            match fs::remove_file(&path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(FsError::from_io(
                        &error,
                        Some(&path),
                        "could not prune an old journal segment",
                    ))
                }
            }
        }
        Ok(())
    }
}

/// Reads a journal directory without opening it for writing.
///
/// This is the recovery entry point: a crashed process left a directory behind,
/// and the next one has to find out what it was doing without modifying
/// anything. Nothing here writes, truncates, or creates — a reader that repairs
/// is a reader that can destroy evidence before a human sees it.
///
/// A torn tail is reported, never raised as an error. Reading continues into
/// later segments even after one is found, because segments written after a
/// damaged one are still facts and a later `Commit` changes the recovery
/// decision entirely.
pub fn read_dir(dir: &Path, limits: &FsLimits) -> FsResult<ReadReport> {
    let mut report = ReadReport::default();
    for index in segment_indices(dir)? {
        let path = segment_path(dir, index);
        let bytes = read_segment_bytes(&path, limits)?;
        let mut scan = scan_segment(&bytes, true, limits, &path)?;
        report.records.append(&mut scan.records);
        report.corrupt_records += scan.corrupt_records;
        report.truncated_tail |= scan.truncated_tail;
        report.bytes_read += if scan.truncated_tail { scan.good_end } else { bytes.len() as u64 };
    }
    Ok(report)
}

fn segment_path(dir: &Path, index: u32) -> PathBuf {
    dir.join(format!("{SEGMENT_PREFIX}{index:06}{SEGMENT_SUFFIX}"))
}

/// Parses a segment file name back to its index.
///
/// Accepts more than six digits so a journal that ever passes 999999 segments
/// stays readable in order instead of silently dropping out of the listing.
fn segment_index(name: &str) -> Option<u32> {
    let digits = name.strip_prefix(SEGMENT_PREFIX)?.strip_suffix(SEGMENT_SUFFIX)?;
    if digits.len() < 6 || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    digits.parse::<u32>().ok()
}

fn segment_indices(dir: &Path) -> FsResult<Vec<u32>> {
    let entries = fs::read_dir(dir).map_err(|error| {
        FsError::from_io(&error, Some(dir), "could not list the journal directory")
    })?;
    let mut indices = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| {
            FsError::from_io(&error, Some(dir), "could not read a journal directory entry")
        })?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some(index) = segment_index(name) else { continue };
        if entry.file_type().is_ok_and(|kind| kind.is_file()) {
            indices.push(index);
        }
    }
    indices.sort_unstable();
    Ok(indices)
}

/// The largest segment this build will pull into memory.
///
/// A segment can legitimately overshoot the rotation threshold by one record,
/// because rotation is decided on the next append. Anything at twice that is
/// not a segment this build wrote, and reading it would let a file on disk
/// choose the process's memory footprint.
fn segment_read_cap(limits: &FsLimits) -> u64 {
    limits
        .max_journal_segment_bytes
        .saturating_add(limits.max_journal_record_bytes as u64)
        .saturating_add(HEADER_BYTES as u64)
        .saturating_mul(2)
}

fn read_segment_bytes(path: &Path, limits: &FsLimits) -> FsResult<Vec<u8>> {
    let mut file = File::open(path).map_err(|error| {
        FsError::from_io(&error, Some(path), "could not open a journal segment")
    })?;
    read_open_segment_bytes(&mut file, path, limits)
}

fn read_open_segment_bytes(file: &mut File, path: &Path, limits: &FsLimits) -> FsResult<Vec<u8>> {
    let length = file
        .metadata()
        .map_err(|error| {
            FsError::from_io(&error, Some(path), "could not measure a journal segment")
        })?
        .len();
    let cap = segment_read_cap(limits);
    if length > cap {
        return Err(FsError::limit_exceeded(format!(
            "journal segment is {length} bytes, this build reads at most {cap}"
        ))
        .with_path(path));
    }
    file.seek(SeekFrom::Start(0)).map_err(|error| {
        FsError::from_io(&error, Some(path), "could not rewind a journal segment")
    })?;
    let mut bytes = Vec::with_capacity(usize::try_from(length).unwrap_or(0));
    file.read_to_end(&mut bytes).map_err(|error| {
        FsError::from_io(&error, Some(path), "could not read a journal segment")
    })?;
    Ok(bytes)
}

#[derive(Default)]
struct SegmentScan {
    records: Vec<JournalRecord>,
    frames: u64,
    /// Offset just past the last frame that verified. The truncation point.
    good_end: u64,
    truncated_tail: bool,
    corrupt_records: usize,
}

/// Walks one segment's frames.
///
/// `collect` decides whether payloads are deserialized. `open` counts frames
/// with it off, so an unreadable record from a newer build cannot stop the
/// journal from being appended to; `read_dir` turns it on, because that is the
/// whole point of reading.
fn scan_segment(
    bytes: &[u8],
    collect: bool,
    limits: &FsLimits,
    path: &Path,
) -> FsResult<SegmentScan> {
    let mut scan = SegmentScan::default();
    let mut offset = 0_usize;
    let max_payload = limits.max_journal_record_bytes;

    while offset < bytes.len() {
        match read_frame_at(bytes, offset, max_payload) {
            Some(frame) => {
                if collect {
                    scan.records.push(parse_payload(frame.payload, path)?);
                }
                scan.frames += 1;
                offset += frame.total;
                scan.good_end = offset as u64;
            }
            // The frame here is unreadable. Whether that is damage or the end
            // of the world is decided by what follows: another valid frame
            // means the writer got past this point, so this is a hole. Nothing
            // valid after it means the writer stopped here, which is what a
            // power loss looks like.
            None => match find_next_frame(bytes, offset.saturating_add(1), max_payload) {
                Some(next) => {
                    scan.corrupt_records += 1;
                    offset = next;
                }
                None => {
                    scan.truncated_tail = true;
                    break;
                }
            },
        }
    }

    Ok(scan)
}

struct Frame<'a> {
    payload: &'a [u8],
    total: usize,
}

/// Reads and verifies the frame starting at `offset`, or `None` if there is not
/// one there.
///
/// A zero-length payload is rejected rather than treated as an empty record,
/// and that rejection is load-bearing: a torn write that landed the magic and
/// then zeros produces `length = 0` with `crc = 0`, which is exactly the CRC of
/// an empty payload. Accepting it would turn shredded bytes into a valid frame.
fn read_frame_at(bytes: &[u8], offset: usize, max_payload: usize) -> Option<Frame<'_>> {
    let header_end = offset.checked_add(HEADER_BYTES)?;
    if header_end > bytes.len() || bytes[offset..offset + 4] != MAGIC {
        return None;
    }
    let length_bytes: [u8; 4] = bytes[offset + 4..offset + 8].try_into().ok()?;
    let crc_bytes: [u8; 4] = bytes[offset + 8..header_end].try_into().ok()?;
    let length = u32::from_le_bytes(length_bytes) as usize;
    if length == 0 || length > max_payload {
        return None;
    }
    let payload_end = header_end.checked_add(length)?;
    if payload_end > bytes.len() {
        return None;
    }
    let payload = &bytes[header_end..payload_end];
    if crc32(payload) != u32::from_le_bytes(crc_bytes) {
        return None;
    }
    Some(Frame { payload, total: HEADER_BYTES + length })
}

/// Finds the next offset at or after `from` that holds a fully verified frame.
fn find_next_frame(bytes: &[u8], from: usize, max_payload: usize) -> Option<usize> {
    let mut at = from;
    let mut candidates = 0_usize;
    while at < bytes.len() {
        let found = bytes[at..].windows(MAGIC.len()).position(|window| window == MAGIC)? + at;
        if read_frame_at(bytes, found, max_payload).is_some() {
            return Some(found);
        }
        candidates += 1;
        if candidates >= MAX_RESYNC_CANDIDATES {
            return None;
        }
        at = found + 1;
    }
    None
}

/// Turns a checksum-verified payload into a record, or says which kind of wrong
/// it is.
///
/// The split matters to whoever gets paged. JSON this build does not recognize
/// means a newer writer touched this directory: the action is to run the newer
/// build, and the bytes are fine. Not-JSON behind a passing checksum means the
/// record was garbage when it was written: the action is to investigate the
/// writer, and no upgrade will help.
fn parse_payload(payload: &[u8], path: &Path) -> FsResult<JournalRecord> {
    match serde_json::from_slice::<JournalRecord>(payload) {
        Ok(record) => Ok(record),
        Err(error) if serde_json::from_slice::<serde_json::Value>(payload).is_ok() => {
            Err(FsError::new(
                FsErrorCode::JournalVersion,
                format!("record is not a {JOURNAL_FORMAT} record: {error}"),
            )
            .with_path(path))
        }
        Err(error) => Err(FsError::journal_corrupt(format!(
            "record passed its checksum but is not JSON: {error}"
        ))
        .with_path(path)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::meta::FileKind;

    /// A temp directory that removes itself even when the test panics, so a
    /// failing run does not leave litter for the next one to trip over.
    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(test: &str) -> Self {
            let path = std::env::temp_dir()
                .join(format!("codevalanche-fs-journal-{test}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn txn(id: &str) -> TransactionId {
        TransactionId::parse(id).expect("transaction id")
    }

    fn begin(id: &str, at_ms: i64) -> JournalRecord {
        JournalRecord::Begin {
            id: txn(id),
            root: PathBuf::from("C:/work/root"),
            summary: "rewrite eleven files".to_owned(),
            op_count: 11,
            at_ms,
        }
    }

    fn sample_records() -> Vec<JournalRecord> {
        vec![
            begin("t1", 1_000),
            JournalRecord::Undo {
                id: txn("t1"),
                path: PathBuf::from("src/main.rs"),
                blob: Some("a".repeat(64)),
                prior: FileMeta {
                    kind: FileKind::File,
                    size: 42,
                    modified_ms: Some(-5_000),
                    read_only: false,
                    executable: false,
                },
                at_ms: 1_001,
            },
            JournalRecord::Applied {
                id: txn("t1"),
                index: 0,
                outcome: OpOutcome::Applied {
                    path: PathBuf::from("src/main.rs"),
                    after: FileMeta {
                        kind: FileKind::File,
                        size: 99,
                        modified_ms: Some(1_700_000_000_000),
                        read_only: false,
                        executable: false,
                    },
                    undo_blob: Some("b".repeat(64)),
                },
                at_ms: 1_002,
            },
            JournalRecord::Commit { id: txn("t1"), applied: 1, at_ms: 1_003 },
            JournalRecord::Rollback {
                id: txn("t2"),
                reason: "precondition failed on src/lib.rs".to_owned(),
                at_ms: 2_000,
            },
            JournalRecord::Abandoned {
                id: txn("t3"),
                detail: "pre-image blob is missing; refusing to guess".to_owned(),
                at_ms: 3_000,
            },
        ]
    }

    fn segment_zero(dir: &Path) -> PathBuf {
        segment_path(dir, 0)
    }

    fn raw_frame(payload: &[u8]) -> Vec<u8> {
        let mut frame = Vec::with_capacity(HEADER_BYTES + payload.len());
        frame.extend_from_slice(&MAGIC);
        frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        frame.extend_from_slice(&crc32(payload).to_le_bytes());
        frame.extend_from_slice(payload);
        frame
    }

    fn append_raw(path: &Path, bytes: &[u8]) {
        let mut file =
            std::fs::OpenOptions::new().create(true).append(true).open(path).expect("open for raw append");
        file.write_all(bytes).expect("raw append");
    }

    /// Offsets of every frame in a segment, walked the way the reader walks
    /// them. Used to corrupt one specific record.
    fn frame_offsets(path: &Path) -> Vec<usize> {
        let bytes = fs::read(path).expect("read segment");
        let mut offsets = Vec::new();
        let mut offset = 0_usize;
        while let Some(frame) = read_frame_at(&bytes, offset, usize::MAX) {
            offsets.push(offset);
            offset += frame.total;
        }
        offsets
    }

    fn flip_byte(path: &Path, offset: usize) {
        let mut bytes = fs::read(path).expect("read segment");
        bytes[offset] ^= 0xFF;
        fs::write(path, &bytes).expect("write segment");
    }

    fn chop(path: &Path, count: u64) {
        let file = std::fs::OpenOptions::new().write(true).open(path).expect("open for chop");
        let length = file.metadata().expect("metadata").len();
        file.set_len(length - count).expect("chop");
    }

    #[test]
    fn crc32_matches_the_published_check_value() {
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
        // An empty payload hashes to zero, which is precisely why a zero-length
        // frame has to be rejected by the framing rather than by the checksum.
        assert_eq!(crc32(b""), 0);
        assert_eq!(crc32(b"a"), 0xE8B7_BE43);
        assert_ne!(crc32(b"CFJ1"), crc32(b"CFJ2"));
    }

    #[test]
    fn every_record_type_survives_a_round_trip() {
        let dir = TempDir::new("round-trip");
        let records = sample_records();
        {
            let mut journal = Journal::open(&dir.path, &FsLimits::TINY).expect("open");
            for (index, record) in records.iter().enumerate() {
                let sequence = journal.append(record).expect("append");
                assert_eq!(sequence, index as u64 + 1);
            }
            assert_eq!(journal.sequence(), records.len() as u64);
        }

        let report = read_dir(&dir.path, &FsLimits::TINY).expect("read");
        assert_eq!(report.records, records);
        assert!(!report.truncated_tail);
        assert_eq!(report.corrupt_records, 0);
        assert_eq!(report.bytes_read, fs::metadata(segment_zero(&dir.path)).expect("meta").len());
    }

    #[test]
    fn the_wire_tag_and_the_label_are_the_same_word() {
        for record in sample_records() {
            let json = serde_json::to_string(&record).expect("serialize");
            let value: serde_json::Value = serde_json::from_str(&json).expect("parse");
            assert_eq!(value["type"].as_str(), Some(record.label()), "{json}");
        }
    }

    #[test]
    fn record_fields_serialize_as_camel_case() {
        let json = serde_json::to_string(&begin("t1", 7)).expect("serialize");
        assert!(json.contains("\"opCount\":11"), "{json}");
        assert!(json.contains("\"atMs\":7"), "{json}");
        assert!(json.contains("\"type\":\"begin\""), "{json}");
    }

    #[test]
    fn accessors_reach_every_variant() {
        for record in sample_records() {
            let id = record.id().clone();
            let at_ms = record.at_ms();
            let json = serde_json::to_value(&record).expect("value");
            assert_eq!(json["id"].as_str(), Some(id.as_str()));
            assert_eq!(json["atMs"].as_i64(), Some(at_ms));
            assert!(at_ms > 0);
        }
    }

    #[test]
    fn an_empty_directory_opens_and_reads_as_nothing() {
        let dir = TempDir::new("empty-dir");
        let journal = Journal::open(&dir.path.join("nested"), &FsLimits::TINY).expect("open");
        assert_eq!(journal.sequence(), 0);
        assert_eq!(journal.read_all().expect("read"), ReadReport::default());
        assert_eq!(journal.segment_paths().expect("segments").len(), 1);
    }

    #[test]
    fn a_torn_final_frame_is_a_tail_not_an_error() {
        let records = sample_records();
        for chopped in 1_u64..=12 {
            let dir = TempDir::new(&format!("torn-tail-{chopped}"));
            {
                let mut journal = Journal::open(&dir.path, &FsLimits::TINY).expect("open");
                for record in &records {
                    journal.append(record).expect("append");
                }
            }
            let path = segment_zero(&dir.path);
            let intact = fs::metadata(&path).expect("meta").len();
            chop(&path, chopped);

            let report = read_dir(&dir.path, &FsLimits::TINY).expect("read");
            assert!(report.truncated_tail, "chopping {chopped} bytes went unnoticed");
            assert_eq!(report.corrupt_records, 0, "a tail is not a hole (chopped {chopped})");
            assert_eq!(
                report.records,
                records[..records.len() - 1],
                "records before the torn one were lost (chopped {chopped})"
            );
            assert!(report.bytes_read < intact - chopped);
        }
    }

    #[test]
    fn opening_after_a_torn_tail_truncates_it_and_appending_stays_clean() {
        let dir = TempDir::new("repair-tail");
        let records = sample_records();
        {
            let mut journal = Journal::open(&dir.path, &FsLimits::TINY).expect("open");
            for record in &records {
                journal.append(record).expect("append");
            }
        }
        let path = segment_zero(&dir.path);
        chop(&path, 5);

        let mut journal = Journal::open(&dir.path, &FsLimits::TINY).expect("reopen");
        // The torn record is gone, so the sequence continues from the survivors
        // rather than from a number that counted a record nobody can read.
        assert_eq!(journal.sequence(), records.len() as u64 - 1);
        let sequence = journal.append(&begin("t9", 9_000)).expect("append after repair");
        assert_eq!(sequence, records.len() as u64);

        let report = journal.read_all().expect("read");
        assert!(!report.truncated_tail, "the tail survived the repair");
        assert_eq!(report.corrupt_records, 0);
        assert_eq!(report.records.len(), records.len());
        assert_eq!(report.records[records.len() - 1], begin("t9", 9_000));
    }

    #[test]
    fn a_corrupt_middle_frame_is_counted_and_stepped_over() {
        let dir = TempDir::new("corrupt-middle");
        let records = sample_records();
        {
            let mut journal = Journal::open(&dir.path, &FsLimits::TINY).expect("open");
            for record in &records {
                journal.append(record).expect("append");
            }
        }
        let path = segment_zero(&dir.path);
        let offsets = frame_offsets(&path);
        assert_eq!(offsets.len(), records.len());
        // Flip a payload byte of the third record: its checksum fails, the
        // frame is unreadable, and the reader has to find the fourth.
        flip_byte(&path, offsets[2] + HEADER_BYTES + 1);

        let report = read_dir(&dir.path, &FsLimits::TINY).expect("read");
        assert_eq!(report.corrupt_records, 1);
        assert!(!report.truncated_tail, "a hole in the middle is not a tail");
        let expected: Vec<JournalRecord> = records
            .iter()
            .enumerate()
            .filter(|(index, _)| *index != 2)
            .map(|(_, record)| record.clone())
            .collect();
        assert_eq!(report.records, expected);
    }

    #[test]
    fn a_torn_tail_after_a_hole_reports_both() {
        let dir = TempDir::new("hole-then-tail");
        let records = sample_records();
        {
            let mut journal = Journal::open(&dir.path, &FsLimits::TINY).expect("open");
            for record in &records {
                journal.append(record).expect("append");
            }
        }
        let path = segment_zero(&dir.path);
        let offsets = frame_offsets(&path);
        flip_byte(&path, offsets[1] + HEADER_BYTES + 1);
        chop(&path, 6);

        let report = read_dir(&dir.path, &FsLimits::TINY).expect("read");
        assert_eq!(report.corrupt_records, 1);
        assert!(report.truncated_tail);
        assert_eq!(report.records.len(), records.len() - 2);
    }

    #[test]
    fn magic_followed_by_zeros_is_a_tail_not_an_empty_record() {
        let dir = TempDir::new("zero-length-frame");
        {
            let mut journal = Journal::open(&dir.path, &FsLimits::TINY).expect("open");
            journal.append(&begin("t1", 1)).expect("append");
        }
        let path = segment_zero(&dir.path);
        // Exactly what a torn write leaves: the header landed, the payload did
        // not, and the sector reads back as zeros.
        let mut torn = MAGIC.to_vec();
        torn.extend_from_slice(&[0_u8; 8]);
        append_raw(&path, &torn);

        let report = read_dir(&dir.path, &FsLimits::TINY).expect("read");
        assert_eq!(report.records, vec![begin("t1", 1)]);
        assert!(report.truncated_tail);
        assert_eq!(report.corrupt_records, 0);
    }

    #[test]
    fn unknown_json_is_a_version_refusal_and_non_json_is_corruption() {
        let dir = TempDir::new("payload-version");
        append_raw(
            &segment_zero(&dir.path),
            &raw_frame(br#"{"type":"quantumTunnel","id":"t1","atMs":1}"#),
        );
        let error = read_dir(&dir.path, &FsLimits::TINY).expect_err("unknown shape must refuse");
        assert_eq!(error.code, FsErrorCode::JournalVersion);
        assert!(error.detail.contains(JOURNAL_FORMAT), "{}", error.detail);

        let other = TempDir::new("payload-corrupt");
        append_raw(&segment_zero(&other.path), &raw_frame(b"not json, but the checksum agrees"));
        let error = read_dir(&other.path, &FsLimits::TINY).expect_err("garbage must refuse");
        assert_eq!(error.code, FsErrorCode::JournalCorrupt);
    }

    #[test]
    fn a_record_over_the_limit_is_refused_before_it_reaches_the_disk() {
        let dir = TempDir::new("oversize-record");
        let limits = FsLimits { max_journal_record_bytes: 256, ..FsLimits::TINY };
        let mut journal = Journal::open(&dir.path, &limits).expect("open");
        let record = JournalRecord::Rollback { id: txn("t1"), reason: "x".repeat(1024), at_ms: 1 };
        let error = journal.append(&record).expect_err("oversize must refuse");
        assert_eq!(error.code, FsErrorCode::LimitExceeded);
        assert_eq!(journal.sequence(), 0);
        assert_eq!(fs::metadata(segment_zero(&dir.path)).expect("meta").len(), 0);

        // The limit is a refusal, not a poisoning: a record under it still goes.
        journal
            .append(&JournalRecord::Commit { id: txn("t1"), applied: 0, at_ms: 2 })
            .expect("append");
        assert_eq!(journal.read_all().expect("read").records.len(), 1);
    }

    #[test]
    fn a_segment_far_over_the_read_cap_is_refused_rather_than_loaded() {
        let dir = TempDir::new("oversize-segment");
        let limits = FsLimits {
            max_journal_segment_bytes: 64,
            max_journal_record_bytes: 64,
            ..FsLimits::TINY
        };
        let bloat = usize::try_from(segment_read_cap(&limits)).expect("cap fits") + 1;
        append_raw(&segment_zero(&dir.path), &vec![0_u8; bloat]);
        let error = read_dir(&dir.path, &limits).expect_err("oversize segment must refuse");
        assert_eq!(error.code, FsErrorCode::LimitExceeded);
    }

    #[test]
    fn rotation_starts_a_new_segment_and_keeps_read_order() {
        let dir = TempDir::new("rotation");
        let limits =
            FsLimits { max_journal_segment_bytes: 300, max_journal_segments: 16, ..FsLimits::TINY };
        let mut journal = Journal::open(&dir.path, &limits).expect("open");

        // Rotating an empty segment must not manufacture one: that would push
        // real history out of the retention window for nothing.
        journal.rotate().expect("rotate empty");
        assert_eq!(journal.segment_paths().expect("segments").len(), 1);

        let written: Vec<JournalRecord> =
            (0..12).map(|index| begin(&format!("t{index}"), 1_000 + index)).collect();
        for record in &written {
            journal.append(record).expect("append");
        }

        let segments = journal.segment_paths().expect("segments");
        assert!(segments.len() > 2, "expected rotation, got {} segment(s)", segments.len());
        let names: Vec<String> = segments
            .iter()
            .map(|path| path.file_name().expect("name").to_string_lossy().into_owned())
            .collect();
        let mut sorted = names.clone();
        sorted.sort();
        assert_eq!(names, sorted, "segments are not listed in ascending order");
        assert_eq!(names[0], "journal-000000.log");

        let report = journal.read_all().expect("read");
        assert_eq!(report.records, written, "rotation reordered the log");
        assert!(!report.truncated_tail);
    }

    #[test]
    fn pruning_keeps_exactly_the_retained_segment_count() {
        let dir = TempDir::new("pruning");
        let limits =
            FsLimits { max_journal_segment_bytes: 200, max_journal_segments: 2, ..FsLimits::TINY };
        let mut journal = Journal::open(&dir.path, &limits).expect("open");
        for index in 0..20 {
            journal.append(&begin(&format!("t{index}"), 1_000 + index)).expect("append");
        }
        let segments = journal.segment_paths().expect("segments");
        assert_eq!(segments.len(), 2, "pruning kept {segments:?}");

        // The survivors are the newest segments, and they still read.
        let report = journal.read_all().expect("read");
        assert!(!report.records.is_empty());
        assert!(!report.truncated_tail);
        assert_eq!(report.corrupt_records, 0);
        assert_eq!(report.records.last().expect("last record").id(), &txn("t19"));
    }

    #[test]
    fn a_sequence_continues_across_a_reopen() {
        let dir = TempDir::new("sequence-continuity");
        {
            let mut journal = Journal::open(&dir.path, &FsLimits::TINY).expect("open");
            for index in 0..3 {
                journal.append(&begin(&format!("t{index}"), 1_000 + index)).expect("append");
            }
        }
        let mut journal = Journal::open(&dir.path, &FsLimits::TINY).expect("reopen");
        assert_eq!(journal.sequence(), 3);
        assert_eq!(journal.append(&begin("t3", 1_003)).expect("append"), 4);
        // Across a rotation the count spans segments, not just the active one.
        journal.rotate().expect("rotate");
        assert_eq!(journal.append(&begin("t4", 1_004)).expect("append"), 5);
        assert_eq!(Journal::open(&dir.path, &FsLimits::TINY).expect("reopen again").sequence(), 5);
    }

    #[test]
    fn a_process_killed_before_commit_leaves_an_in_flight_transaction() {
        let dir = TempDir::new("crash-before-commit");
        {
            let mut journal = Journal::open(&dir.path, &FsLimits::TINY).expect("open");
            journal.append(&begin("t1", 1_000)).expect("begin");
            journal
                .append(&JournalRecord::Undo {
                    id: txn("t1"),
                    path: PathBuf::from("src/main.rs"),
                    blob: None,
                    prior: FileMeta::ABSENT,
                    at_ms: 1_001,
                })
                .expect("undo");
            journal
                .append(&JournalRecord::Applied {
                    id: txn("t1"),
                    index: 0,
                    outcome: OpOutcome::NoOp {
                        path: PathBuf::from("src/main.rs"),
                        reason: "content already matched".to_owned(),
                    },
                    at_ms: 1_002,
                })
                .expect("applied");
            // The handle drops here with no Commit: this is the kill.
        }

        let report = read_dir(&dir.path, &FsLimits::TINY).expect("read");
        assert_eq!(report.records.len(), 3);
        assert!(!report.truncated_tail);
        let began =
            report.records.iter().any(|record| matches!(record, JournalRecord::Begin { .. }));
        let committed =
            report.records.iter().any(|record| matches!(record, JournalRecord::Commit { .. }));
        assert!(began && !committed, "recovery must see this as in-flight");
        // The pre-image record is what makes rollback possible without the file
        // it is undoing.
        assert!(report.records.iter().any(|record| matches!(
            record,
            JournalRecord::Undo { prior, .. } if prior.kind == FileKind::Absent
        )));
    }

    #[test]
    fn a_reader_racing_the_writer_never_sees_a_hole() {
        let dir = TempDir::new("concurrent-reader");
        let limits = FsLimits { max_journal_segment_bytes: 1 << 20, ..FsLimits::TINY };
        let writer_dir = dir.path.clone();
        let total = 200_i64;

        let writer = std::thread::spawn(move || {
            let mut journal = Journal::open(&writer_dir, &limits).expect("open");
            for index in 0..total {
                journal.append(&begin(&format!("t{index}"), 1_000 + index)).expect("append");
            }
        });

        let mut observed = 0_usize;
        let mut reads = 0_usize;
        while !writer.is_finished() {
            let report = read_dir(&dir.path, &limits).expect("read while writing");
            // A partially written frame is a tail; it is never a hole, and it
            // never makes an already durable record disappear.
            assert_eq!(report.corrupt_records, 0);
            assert!(report.records.len() >= observed, "a durable record vanished");
            observed = report.records.len();
            reads += 1;
        }
        writer.join().expect("writer thread");

        let report = read_dir(&dir.path, &limits).expect("final read");
        assert_eq!(report.records.len(), total as usize);
        assert!(!report.truncated_tail);
        assert!(reads > 0);
    }

    #[test]
    fn stray_files_in_the_directory_are_not_segments() {
        let dir = TempDir::new("stray-files");
        fs::write(dir.path.join("journal-42.log"), b"too few digits").expect("write");
        fs::write(dir.path.join("journal-000001.log.tmp"), b"wrong suffix").expect("write");
        fs::write(dir.path.join("notes.txt"), b"unrelated").expect("write");
        fs::create_dir(dir.path.join("journal-000002.log")).expect("mkdir");

        let mut journal = Journal::open(&dir.path, &FsLimits::TINY).expect("open");
        journal.append(&begin("t1", 1)).expect("append");
        assert_eq!(journal.segment_paths().expect("segments"), vec![segment_zero(&dir.path)]);
        assert_eq!(journal.read_all().expect("read").records.len(), 1);
    }

    #[test]
    fn resynchronization_gives_up_instead_of_scanning_forever() {
        // A crafted run of magic bytes with nothing valid behind them: the
        // reader must stop, not grind through it quadratically.
        let mut bytes = raw_frame(br#"{"type":"commit","id":"t1","applied":1,"atMs":1}"#);
        let good = bytes.len();
        for _ in 0..(MAX_RESYNC_CANDIDATES + 16) {
            bytes.extend_from_slice(&MAGIC);
        }
        let scan = scan_segment(&bytes, true, &FsLimits::TINY, Path::new("crafted")).expect("scan");
        assert_eq!(scan.records.len(), 1);
        assert!(scan.truncated_tail);
        assert_eq!(scan.good_end, good as u64);
    }
}
