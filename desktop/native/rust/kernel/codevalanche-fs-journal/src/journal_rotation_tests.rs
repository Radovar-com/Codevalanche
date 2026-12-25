//! A segment that is full makes room for the next one, and the oldest go.
use super::tests::{append_raw, begin, sample_records, segment_zero, txn, TempDir};
use super::*;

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
fn rotation_leaves_no_unfinished_record_behind() {
    let dir = TempDir::new("rotate-after-failed-append");
    let records = sample_records();
    let mut journal = Journal::open(&dir.path, &FsLimits::TINY).expect("open");
    for record in &records {
        journal.append(record).expect("append");
    }
    // What an append on a full disk leaves: part of a record, not counted.
    append_raw(&segment_zero(&dir.path), b"CFJ1\x40\x00\x00\x00\x11\x22");
    journal.rotate().expect("rotate");
    journal.append(&begin("t9", 9_000)).expect("append after rotation");

    let report = journal.read_all().expect("read");
    assert_eq!(report.corrupt_records, 0);
    assert!(!report.truncated_tail);
    assert_eq!(report.records[..records.len()], records[..]);
    assert_eq!(report.records[records.len()..], [begin("t9", 9_000)]);
}
