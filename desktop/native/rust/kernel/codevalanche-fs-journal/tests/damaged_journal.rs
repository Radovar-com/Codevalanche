//! What recovery may delete, and undo, when part of the journal cannot be read.
use codevalanche_fs_journal::{
    blobs::BlobStore,
    journal::{read_dir, Journal, JournalRecord},
    recovery::{recover, RecoveryReport},
    FileMeta, FsLimits, OpOutcome, TransactionId,
};
use std::fs;
use std::path::{Path, PathBuf};

struct Project {
    path: PathBuf,
    digests: Vec<String>,
}

impl Drop for Project {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

impl Project {
    /// One change of `a.txt` and `b.txt`, both already replaced, without an
    /// ending. With `split`, its `applied` records are in a second segment.
    fn unfinished(name: &str, split: bool) -> Self {
        let path = std::env::temp_dir()
            .join(format!("codevalanche-damaged-journal-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(path.join("root")).unwrap();
        let mut project = Self { path, digests: Vec::new() };
        let store = project.store();
        let mut journal = Journal::open(&project.journal(), &FsLimits::default()).unwrap();
        let id = TransactionId::parse("change-1").unwrap();
        journal
            .append(&JournalRecord::Begin {
                id: id.clone(),
                root: project.root(),
                summary: "change".into(),
                op_count: 2,
                at_ms: 1,
            })
            .unwrap();
        for file in ["a.txt", "b.txt"] {
            let target = project.root().join(file);
            let before = format!("{file} before");
            fs::write(&target, &before).unwrap();
            let digest = store.put_bytes(before.as_bytes(), &FsLimits::default()).unwrap();
            journal
                .append(&JournalRecord::Undo {
                    id: id.clone(),
                    path: file.into(),
                    blob: Some(digest.clone()),
                    prior: FileMeta::read(&target).unwrap(),
                    at_ms: 2,
                })
                .unwrap();
            project.digests.push(digest);
        }
        if split {
            journal.rotate().unwrap();
        }
        for (index, file) in ["a.txt", "b.txt"].into_iter().enumerate() {
            let target = project.root().join(file);
            fs::write(&target, format!("{file} after")).unwrap();
            journal
                .append(&JournalRecord::Applied {
                    id: id.clone(),
                    index,
                    outcome: OpOutcome::Applied {
                        path: file.into(),
                        after: FileMeta::read(&target).unwrap(),
                        undo_blob: Some(project.digests[index].clone()),
                    },
                    at_ms: 3,
                })
                .unwrap();
        }
        project
    }

    fn root(&self) -> PathBuf {
        self.path.join("root")
    }

    fn state(&self) -> PathBuf {
        self.path.join("state")
    }

    fn journal(&self) -> PathBuf {
        self.state().join("journal")
    }

    fn store(&self) -> BlobStore {
        BlobStore::open(&self.state().join("blobs")).unwrap()
    }

    fn recover(&self) -> RecoveryReport {
        recover(&self.root(), &self.state(), 9, &FsLimits::default()).unwrap()
    }

    fn files(&self) -> Vec<String> {
        ["a.txt", "b.txt"]
            .into_iter()
            .map(|file| fs::read_to_string(self.root().join(file)).unwrap())
            .collect()
    }

    /// Recovery refuses, deletes no pre-image and leaves the files alone, again
    /// and again.
    fn assert_nothing_lost(&self) {
        for _ in 0..2 {
            let report = self.recover();
            for digest in &self.digests {
                assert!(self.store().has(digest), "a pre-image was deleted: {report:?}");
            }
            assert_eq!(report.blobs_pruned, 0, "{report:?}");
            assert_eq!(report.failed.len(), 1, "{report:?}");
            assert_eq!(self.files(), ["a.txt after", "b.txt after"], "{report:?}");
        }
    }
}

/// Breaks the record of the first segment which names `b.txt`: its pre-image is
/// then named by no readable `undo` record.
fn damage_the_second_undo(journal: &Path) {
    let segment = journal.join("journal-000000.log");
    let mut bytes = fs::read(&segment).unwrap();
    let at = bytes.windows(5).position(|window| window == b"b.txt").unwrap();
    bytes[at] = b'B';
    fs::write(&segment, bytes).unwrap();
}

#[test]
fn a_pre_image_named_only_by_a_damaged_record_is_not_deleted() {
    let project = Project::unfinished("middle", false);
    damage_the_second_undo(&project.journal());
    let read = read_dir(&project.journal(), &FsLimits::default()).unwrap();
    assert_eq!((read.corrupt_records, read.truncated_tail), (1, false));
    project.assert_nothing_lost();
}

/// A segment is complete before the next one is created, so a bad record at its
/// end is damage and not a write that was interrupted.
#[test]
fn damage_at_the_end_of_an_older_segment_undoes_nothing_and_deletes_nothing() {
    let project = Project::unfinished("older-end", true);
    damage_the_second_undo(&project.journal());
    project.assert_nothing_lost();
    let read = read_dir(&project.journal(), &FsLimits::default()).unwrap();
    assert_eq!((read.corrupt_records, read.truncated_tail), (1, false));
}

/// The ordinary shape of a crash: the last record of the newest segment is cut.
#[test]
fn an_interrupted_last_record_is_still_undone_and_cleaned_up() {
    let project = Project::unfinished("newest-end", true);
    let segment = project.journal().join("journal-000001.log");
    let bytes = fs::read(&segment).unwrap();
    fs::write(&segment, &bytes[..bytes.len() - 5]).unwrap();
    let read = read_dir(&project.journal(), &FsLimits::default()).unwrap();
    assert_eq!((read.corrupt_records, read.truncated_tail), (0, true));

    let report = project.recover();
    assert!(report.failed.is_empty(), "{report:?}");
    assert_eq!(project.files(), ["a.txt before", "b.txt before"]);
    assert_eq!(report.blobs_pruned, 2, "{report:?}");
}
