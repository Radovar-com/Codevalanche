//! Opening a store under the process lock. Only an absent or empty database
//! without recovery evidence is a first launch, or one that was killed before
//! it committed anything (`first_creation`). A transient failure must never
//! authorize a downgrade to an older snapshot.
use std::fs;
use std::path::{Path, PathBuf};

use crate::backup::{check_file, checked_backups, Health};
use crate::error::{Result, StoreError};
use crate::fsutil::{durable_rename, now_ms, sibling};
use crate::schema::LATEST_VERSION;
use crate::store::RESTORE_TMP;
use crate::{IntegrityStatus, RecoveryCode, RecoveryReport, StoreOptions};

const COMPANIONS: [&str; 3] = ["-wal", "-shm", "-journal"];

fn size(path: &Path) -> Result<Option<u64>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(Some(meta.len())),
        Ok(_) => Err(StoreError::Unavailable {
            path: path.to_owned(),
            reason: "expected a regular database file".into(),
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(StoreError::io("inspect database", path, e)),
    }
}

fn has_companions(path: &Path) -> Result<bool> {
    for suffix in COMPANIONS {
        if size(&sibling(path, suffix))?.is_some() {
            return Ok(true);
        }
    }
    Ok(false)
}

fn inspect(path: &Path, read_only: bool) -> Result<Health> {
    match check_file(path, read_only) {
        Health::Unavailable(reason) => Err(StoreError::Unavailable {
            path: path.into(),
            reason,
        }),
        Health::TooNew(found) => Err(StoreError::SchemaTooNew {
            found,
            supported: LATEST_VERSION,
        }),
        health => Ok(health),
    }
}

pub(crate) struct Prepared {
    pub existed: bool,
    pub integrity: IntegrityStatus,
    pub recovery: Option<RecoveryReport>,
}

impl Prepared {
    fn recovered(report: RecoveryReport) -> Self {
        Self {
            existed: report.code == RecoveryCode::RestoredFromBackup,
            integrity: IntegrityStatus::Corrupt {
                detail: report.reason.clone(),
            },
            recovery: Some(report),
        }
    }
}

pub(crate) fn prepare(path: &Path, options: &StoreOptions) -> Result<Prepared> {
    let len = size(path)?;
    let staged = sibling(path, RESTORE_TMP);
    let mut rejected = Vec::new();
    let mut damage = None;
    if len.is_some_and(|n| n > 0) {
        match inspect(path, false)? {
            Health::Healthy { .. } => {
                return Ok(Prepared {
                    existed: true,
                    integrity: IntegrityStatus::Ok,
                    recovery: None,
                });
            }
            Health::Fresh => {}
            Health::Corrupt(detail) => damage = Some(detail),
            Health::Foreign(application_id) => {
                return Err(StoreError::NotOurDatabase {
                    path: path.into(),
                    application_id,
                })
            }
            Health::Unavailable(_) | Health::TooNew(_) => unreachable!("handled by inspect"),
        }
    } else if size(&staged)?.is_some() {
        // A crash between moving the live file and publishing its replacement.
        // Never attach orphaned WAL pages to a different generation.
        match inspect(&staged, true)? {
            Health::Healthy { .. } => {
                if has_companions(&staged)? {
                    return Err(StoreError::Unavailable {
                        path: staged,
                        reason: "restore stage is not standalone".into(),
                    });
                }
                pending(path)?;
                let quarantined = set_aside(path, "corrupt")?;
                publish(&staged, path)?;
                return Ok(Prepared::recovered(RecoveryReport {
                    code: RecoveryCode::RestoredFromBackup,
                    reason: "an interrupted restore from backup was completed".into(),
                    quarantined,
                    restored_from: None,
                    rejected_backups: rejected,
                }));
            }
            other => rejected.push((staged.clone(), format!("{other:?}"))),
        }
    }

    let copies = checked_backups(path)?;
    if damage.is_none()
        && copies.is_empty()
        && rejected.is_empty()
        && !pending(path)?
        && (!has_companions(path)? || len.is_some() && crate::first_creation::interrupted(path)?)
    {
        return Ok(Prepared {
            existed: false,
            integrity: IntegrityStatus::New,
            recovery: None,
        });
    }
    let reason = damage.unwrap_or_else(|| match len {
        None => "the store file is missing but recovery files exist".into(),
        Some(0) => "the store file is empty (0 bytes) but recovery files exist".into(),
        Some(_) => "the store has no schema but recovery files exist".into(),
    });
    let mut chosen = None;
    for copy in copies {
        match inspect(&copy, true)? {
            Health::Healthy { .. } => {
                chosen = Some(copy);
                break;
            }
            other => rejected.push((copy, format!("{other:?}"))),
        }
    }
    if chosen.is_none() && !options.start_fresh_when_unrecoverable {
        return Err(StoreError::Unrecoverable {
            path: path.into(),
            reason,
            rejected_backups: rejected,
        });
    }

    let mut quarantined = Vec::new();
    if size(&staged)?.is_some() || has_companions(&staged)? {
        quarantined.extend(set_aside(&staged, "corrupt")?);
    }
    if let Some(copy) = &chosen {
        // Copy from one SQLite snapshot, including any committed WAL pages,
        // and verify the resulting database before touching the original.
        check_publication(path, &staged)?;
        crate::pre_migration::stage_checked_restore(copy, &staged)?;
    }
    quarantined.extend(set_aside(path, "corrupt")?);
    if chosen.is_some() {
        publish(&staged, path)?;
    }
    Ok(Prepared::recovered(RecoveryReport {
        code: if chosen.is_some() {
            RecoveryCode::RestoredFromBackup
        } else {
            RecoveryCode::StartedFresh
        },
        reason,
        quarantined,
        restored_from: chosen,
        rejected_backups: rejected,
    }))
}

// The OpenReport is ephemeral. A crash right after publishing a restored
// database must not allow a subsequent opener to dispatch its old queue.
// Keep the copy byte-for-byte unchanged until the first normal writer opens
// it (including a manual rollback to an older schema). The process lock
// spans publication, migration and recording. No consumer sees the database
// before the FULL-synchronous write and removal of the intent both succeed.
const PENDING: &str = ".restore-generation-pending";

fn pending(path: &Path) -> Result<bool> {
    match size(&sibling(path, PENDING))? {
        None => Ok(false),
        Some(0) => Ok(true),
        Some(_) => Err(StoreError::Unavailable {
            path: sibling(path, PENDING),
            reason: "unexpected restore intent format".into(),
        }),
    }
}

pub(crate) fn check_publication(path: &Path, staged: &Path) -> Result<()> {
    pending(path)?;
    if has_companions(staged)? {
        return Err(StoreError::Unavailable {
            path: staged.to_owned(),
            reason: "a previous stage has outstanding SQLite files".into(),
        });
    }
    Ok(())
}

pub(crate) fn publish(staged: &Path, path: &Path) -> Result<()> {
    let intent = sibling(path, PENDING);
    if !pending(path)? {
        // Keep the reservation on sync failure so the next open sees the intent.
        let file = codevalanche_fs_atomic::atomic::create_new_handle(&intent)
            .map_err(|e| StoreError::io("reserve restore generation", &intent, e))?;
        file.sync_all()
            .map_err(|e| StoreError::io("sync restore intent", &intent, e))?;
        crate::fsutil::sync_dir(
            intent
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new(".")),
        )?;
    }
    durable_rename(staged, path)
}

pub(crate) fn record_generation(path: &Path, conn: &rusqlite::Connection) -> Result<()> {
    if !pending(path)? {
        return Ok(());
    }
    // A copy can itself contain an already-consumed generation. Replace it
    // even when the exact same copy was restored twice in one millisecond.
    conn.execute(
        "INSERT INTO documents(domain,key,kind,body,revision,updated_at_ms)
         VALUES('store.recovery','generation','generation.v1',json_quote(lower(hex(randomblob(16)))),1,?1)
         ON CONFLICT(domain,key) DO UPDATE SET kind=excluded.kind,body=excluded.body,
             revision=documents.revision+1,updated_at_ms=excluded.updated_at_ms",
        [now_ms()],
    )?;
    let intent = sibling(path, PENDING);
    fs::remove_file(&intent).map_err(|e| StoreError::io("finish restore intent", &intent, e))?;
    crate::fsutil::sync_dir(
        intent
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new(".")),
    )
}

/// Both automatic recovery and explicit rollback move the entire SQLite
/// family, main file last. Reserve a tag for every member before moving any.
pub(crate) fn set_aside(path: &Path, kind: &str) -> Result<Vec<PathBuf>> {
    let mut files = Vec::new();
    for suffix in COMPANIONS.into_iter().chain([""]) {
        let file = sibling(path, suffix);
        if size(&file)?.is_some() {
            files.push(file);
        }
    }
    let base = format!(".{kind}-{}", now_ms());
    let mut tag = base.clone();
    let mut counter = 0;
    loop {
        let mut collision = false;
        for file in &files {
            collision |= size(&sibling(file, &tag))?.is_some();
        }
        if !collision {
            break;
        }
        counter += 1;
        tag = format!("{base}-{counter}");
    }
    let mut moved: Vec<PathBuf> = Vec::new();
    for from in &files {
        let to = sibling(from, &tag);
        if let Err(error) = durable_rename(from, &to) {
            for (original, renamed) in files.iter().zip(&moved).rev() {
                let _ = durable_rename(renamed, original);
            }
            return Err(error);
        }
        moved.push(to);
    }
    Ok(moved)
}

#[test]
fn failed_restore_publication_preserves_the_intent_until_retry() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("store.db");
    let stage = sibling(&path, ".restore-tmp");
    let intent = sibling(&path, PENDING);
    fs::write(&stage, b"staged").unwrap();
    crate::fsutil::faults::fail_next_rename_from(".restore-tmp");
    assert!(publish(&stage, &path).is_err());
    assert!(!path.exists());
    assert_eq!(fs::read(&stage).unwrap(), b"staged");
    assert_eq!(fs::metadata(&intent).unwrap().len(), 0);

    fs::write(&intent, b"incompatible").unwrap();
    assert!(publish(&stage, &path).is_err());
    assert_eq!(fs::read(&intent).unwrap(), b"incompatible");
    assert!(!path.exists());

    fs::write(&intent, []).unwrap();
    publish(&stage, &path).unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"staged");
    assert!(pending(&path).unwrap());
}
