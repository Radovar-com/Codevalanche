//! Applying one operation, checking its precondition, and restoring it on undo.

use super::*;

/// Publishes one operation's change. Everything it needs was decided in
/// prepare, so the only failures left here are the filesystem's.
pub(super) fn apply_op(
    context: &TransactionContext,
    op: &FileOp,
    prepared: &Prepared,
    staged: Option<AtomicWrite>,
) -> FsResult<OpOutcome> {
    let root = context.root.as_path();

    match op {
        FileOp::WriteFile { content, create_parents, .. } => {
            let rel = &prepared.resolved[0];
            let after = match staged {
                Some(writer) => writer.commit()?,
                // Deferred by prepare because the destination directory did not
                // exist yet. `write_atomic` builds the chain and still stages,
                // fsyncs, and renames, so the file itself is no less atomic —
                // only its bytes reach the disk later.
                None => {
                    let options = AtomicWriteOptions {
                        create_parents: *create_parents,
                        ..AtomicWriteOptions::durable()
                    };
                    write_atomic(
                        &paths::join_within(root, rel),
                        content,
                        &options,
                        &context.limits,
                    )?
                }
            };
            Ok(OpOutcome::Applied {
                path: rel.as_path().to_path_buf(),
                after,
                undo_blob: prepared.outcome_blob.clone(),
            })
        }

        FileOp::DeleteFile { .. } => {
            let rel = &prepared.resolved[0];
            let target = paths::join_within(root, rel);
            let meta = FileMeta::read(&target)?;
            match meta.kind {
                FileKind::Absent => Ok(OpOutcome::NoOp {
                    path: rel.as_path().to_path_buf(),
                    reason: "path is already absent".to_owned(),
                }),
                FileKind::File => {
                    remove_file_idempotent(&target)?;
                    Ok(OpOutcome::Applied {
                        path: rel.as_path().to_path_buf(),
                        after: FileMeta::ABSENT,
                        undo_blob: prepared.outcome_blob.clone(),
                    })
                }
                FileKind::Symlink => Err(FsError::new(
                    FsErrorCode::UnexpectedLink,
                    "target became a symlink between prepare and commit",
                )
                .with_path(rel.as_str())),
                other => Err(FsError::new(
                    FsErrorCode::WrongKind,
                    format!("target is a {}, not a file", other.as_str()),
                )
                .with_path(rel.as_str())),
            }
        }

        FileOp::CreateDir { create_parents, .. } => {
            let rel = &prepared.resolved[0];
            let target = paths::join_within(root, rel);
            let meta = FileMeta::read(&target)?;
            match meta.kind {
                FileKind::Directory => Ok(OpOutcome::NoOp {
                    path: rel.as_path().to_path_buf(),
                    reason: "directory already exists".to_owned(),
                }),
                FileKind::Absent => {
                    let created = if *create_parents {
                        fs::create_dir_all(&target)
                    } else {
                        fs::create_dir(&target)
                    };
                    created.map_err(|error| {
                        FsError::from_io(&error, Some(&target), "could not create directory")
                    })?;
                    Ok(OpOutcome::Applied {
                        path: rel.as_path().to_path_buf(),
                        after: FileMeta::read(&target)?,
                        undo_blob: None,
                    })
                }
                other => Err(FsError::new(
                    FsErrorCode::WrongKind,
                    format!("a {} is already at this path", other.as_str()),
                )
                .with_path(rel.as_str())),
            }
        }

        FileOp::DeleteDir { recursive, .. } => {
            let rel = &prepared.resolved[0];
            let target = paths::join_within(root, rel);
            let meta = FileMeta::read(&target)?;
            match meta.kind {
                FileKind::Absent => Ok(OpOutcome::NoOp {
                    path: rel.as_path().to_path_buf(),
                    reason: "directory is already absent".to_owned(),
                }),
                FileKind::Directory => {
                    if *recursive {
                        // The listing was taken in prepare, parents first, so
                        // reversing it removes children before their parents
                        // without a second walk and without recursion.
                        for entry in prepared.subtree.iter().rev() {
                            let path = paths::join_within(root, entry);
                            let entry_meta = FileMeta::read(&path)?;
                            match entry_meta.kind {
                                FileKind::Absent => {}
                                FileKind::Directory => remove_dir_if_empty(&path)?,
                                FileKind::File => {
                                    remove_file_idempotent(&path)?;
                                }
                                other => {
                                    return Err(FsError::new(
                                        FsErrorCode::WrongKind,
                                        format!(
                                            "subtree entry became a {} between prepare and commit",
                                            other.as_str()
                                        ),
                                    )
                                    .with_path(entry.as_str()))
                                }
                            }
                        }
                    }
                    remove_dir_if_empty(&target)?;
                    Ok(OpOutcome::Applied {
                        path: rel.as_path().to_path_buf(),
                        after: FileMeta::ABSENT,
                        undo_blob: None,
                    })
                }
                other => Err(FsError::new(
                    FsErrorCode::WrongKind,
                    format!("target is a {}, not a directory", other.as_str()),
                )
                .with_path(rel.as_str())),
            }
        }

        FileOp::Move { overwrite, .. } => {
            let from_rel = &prepared.resolved[0];
            let to_rel = &prepared.resolved[1];
            let from = paths::join_within(root, from_rel);
            let to = paths::join_within(root, to_rel);

            let from_meta = FileMeta::read(&from)?;
            if !from_meta.kind.exists() {
                return Err(FsError::not_found(from_rel.as_str()));
            }
            let to_meta = FileMeta::read(&to)?;
            if to_meta.kind.exists() {
                if !*overwrite {
                    return Err(FsError::already_exists(to_rel.as_str()));
                }
                match to_meta.kind {
                    FileKind::File => {
                        remove_file_idempotent(&to)?;
                    }
                    other => {
                        return Err(FsError::new(
                            FsErrorCode::WrongKind,
                            format!(
                                "refusing to move onto an existing {}; overwrite replaces a file, \
                                 never a directory or a link",
                                other.as_str()
                            ),
                        )
                        .with_path(to_rel.as_str()))
                    }
                }
            }
            fs::rename(&from, &to)
                .map_err(|error| FsError::from_io(&error, Some(&to), "could not move path"))?;
            Ok(OpOutcome::Applied {
                path: to_rel.as_path().to_path_buf(),
                after: FileMeta::read(&to)?,
                undo_blob: prepared.outcome_blob.clone(),
            })
        }

        FileOp::Copy { overwrite, .. } => {
            let to_rel = &prepared.resolved[1];
            let to = paths::join_within(root, to_rel);
            if !*overwrite && FileMeta::read(&to)?.kind.exists() {
                return Err(FsError::already_exists(to_rel.as_str()));
            }
            let writer = staged.ok_or_else(|| {
                FsError::transaction_state("copy was never staged; prepare did not run")
            })?;
            let after = writer.commit()?;
            Ok(OpOutcome::Applied {
                path: to_rel.as_path().to_path_buf(),
                after,
                undo_blob: prepared.outcome_blob.clone(),
            })
        }

        FileOp::CustodiedReplace { .. } => Err(FsError::transaction_state(
            "custodiedReplace requires Transaction::apply_custodied",
        )),

        FileOp::SetPermissions { read_only, executable, .. } => {
            let rel = &prepared.resolved[0];
            let target = paths::join_within(root, rel);
            let meta = FileMeta::read(&target)?;
            match meta.kind {
                FileKind::Absent => return Err(FsError::not_found(rel.as_str())),
                FileKind::Symlink => {
                    return Err(FsError::new(
                        FsErrorCode::UnexpectedLink,
                        "refusing to change the permissions of a link's destination",
                    )
                    .with_path(rel.as_str()))
                }
                _ => {}
            }
            if permissions_already_match(&meta, *read_only, *executable) {
                return Ok(OpOutcome::NoOp {
                    path: rel.as_path().to_path_buf(),
                    reason: "permissions already match".to_owned(),
                });
            }
            set_permission_bits(&target, *read_only, *executable)?;
            Ok(OpOutcome::Applied {
                path: rel.as_path().to_path_buf(),
                after: FileMeta::read(&target)?,
                undo_blob: prepared.outcome_blob.clone(),
            })
        }
    }
}

/// Puts one captured path back exactly as it was.
///
/// Refuses rather than improvises whenever the current shape of the path is not
/// one this transaction could have produced — a directory sitting where a file
/// used to be means something else has been at work, and deleting it to make
/// room for a rollback would destroy data this transaction never owned.
///
/// A file read and found holding its pre-image is left alone: whatever kept the
/// operation from replacing it would keep the rollback from doing so too. One
/// that cannot be read proves nothing and is written back.
pub(super) fn restore(blobs: &BlobStore, limits: &FsLimits, target: &UndoTarget) -> FsResult<()> {
    let current = FileMeta::read(&target.absolute)?;
    match target.prior.kind {
        FileKind::Absent => match current.kind {
            FileKind::Absent => Ok(()),
            FileKind::File => remove_file_idempotent(&target.absolute).map(|_| ()),
            FileKind::Directory => remove_dir_if_empty(&target.absolute),
            other => Err(FsError::new(
                FsErrorCode::RecoveryImpossible,
                format!("path should not exist but holds a {}", other.as_str()),
            )
            .with_path(&target.absolute)),
        },
        FileKind::File => {
            let digest = target.blob.as_ref().ok_or_else(|| {
                FsError::new(
                    FsErrorCode::RecoveryImpossible,
                    "pre-image was a file but no blob was captured for it",
                )
                .with_path(&target.absolute)
            })?;
            if matches!(current.kind, FileKind::Directory | FileKind::Other) {
                return Err(FsError::new(
                    FsErrorCode::RecoveryImpossible,
                    format!(
                        "a {} now occupies a path whose pre-image is a file; refusing to delete it",
                        current.kind.as_str()
                    ),
                )
                .with_path(&target.absolute));
            }
            if crate::capability::is_restored_to(&current, &target.prior)
                && hash_file(&target.absolute, limits).is_ok_and(|actual| actual == *digest)
            {
                return Ok(());
            }
            blobs.restore_to(digest, &target.absolute, limits)?;
            set_permission_bits(&target.absolute, target.prior.read_only, target.prior.executable)
        }
        FileKind::Directory => match current.kind {
            FileKind::Directory => Ok(()),
            FileKind::Absent => fs::create_dir_all(&target.absolute).map_err(|error| {
                FsError::from_io(
                    &error,
                    Some(&target.absolute),
                    "could not recreate a directory this transaction removed",
                )
            }),
            other => Err(FsError::new(
                FsErrorCode::RecoveryImpossible,
                format!("a {} occupies a path whose pre-image is a directory", other.as_str()),
            )
            .with_path(&target.absolute)),
        },
        other => Err(FsError::new(
            FsErrorCode::RecoveryImpossible,
            format!("a {} has no pre-image this kernel can restore", other.as_str()),
        )
        .with_path(&target.absolute)),
    }
}

/// Checks one operation's expectation against the live filesystem.
///
/// Every refusal names what was expected and what was found. A bare
/// "precondition failed" makes the user diff two files by hand to learn which
/// byte moved; naming the digests turns it into a sentence they can act on.
pub(super) fn check_precondition(
    target: &Path,
    rel: &SafeRelPath,
    precondition: &Precondition,
    limits: &FsLimits,
) -> FsResult<()> {
    let meta = FileMeta::read(target)?;
    match precondition {
        Precondition::None => Ok(()),

        Precondition::Absent => {
            if meta.kind.exists() {
                Err(FsError::new(
                    FsErrorCode::AlreadyExists,
                    format!("expected nothing here, found a {}", meta.kind.as_str()),
                )
                .with_path(rel.as_str()))
            } else {
                Ok(())
            }
        }

        Precondition::Present => {
            if meta.kind.exists() {
                Ok(())
            } else {
                Err(FsError::new(FsErrorCode::NotFound, "expected an existing path, found nothing")
                    .with_path(rel.as_str()))
            }
        }

        Precondition::ContentHash { sha256 } => match meta.kind {
            FileKind::Absent => Err(FsError::new(
                FsErrorCode::NotFound,
                format!("expected a file hashing to {sha256}, found nothing"),
            )
            .with_path(rel.as_str())),
            FileKind::File => {
                let actual = hash_file(target, limits)?;
                if actual == *sha256 {
                    Ok(())
                } else {
                    Err(FsError::stale_baseline(
                        rel.as_str(),
                        format!("expected content {sha256}, found {actual}"),
                    ))
                }
            }
            other => Err(FsError::stale_baseline(
                rel.as_str(),
                format!("expected a file hashing to {sha256}, found a {}", other.as_str()),
            )),
        },

        Precondition::Metadata { size, modified_ms } => match meta.kind {
            FileKind::Absent => Err(FsError::new(
                FsErrorCode::NotFound,
                format!("expected a file of {size} bytes, found nothing"),
            )
            .with_path(rel.as_str())),
            FileKind::File => {
                if meta.size == *size && meta.modified_ms == Some(*modified_ms) {
                    Ok(())
                } else {
                    let found_mtime = match meta.modified_ms {
                        Some(value) => value.to_string(),
                        None => "unreadable".to_owned(),
                    };
                    Err(FsError::stale_baseline(
                        rel.as_str(),
                        format!(
                            "expected size {size} modified {modified_ms}, found size {} \
                             modified {found_mtime}",
                            meta.size
                        ),
                    ))
                }
            }
            other => Err(FsError::stale_baseline(
                rel.as_str(),
                format!("expected a file of {size} bytes, found a {}", other.as_str()),
            )),
        },
    }
}

/// The precondition an operation carries, and which of its resolved paths the
/// precondition is about.
///
/// A `Move`'s precondition guards the source: it is the file the caller read
/// and is about to relocate, and the destination is by definition not what they
/// looked at.
pub(super) fn precondition_of(op: &FileOp) -> Option<(&Precondition, usize)> {
    match op {
        FileOp::WriteFile { precondition, .. }
        | FileOp::DeleteFile { precondition, .. }
        | FileOp::Move { precondition, .. } => Some((precondition, 0)),
        FileOp::CustodiedReplace { precondition, .. } => Some((precondition, 1)),
        _ => None,
    }
}

/// Which resolved path carries the pre-image the receipt attributes to this
/// operation. Mirrors [`FileOp::undo_source`] as an index.
pub(super) fn undo_source_slot(op: &FileOp) -> Option<usize> {
    match op {
        FileOp::WriteFile { .. }
        | FileOp::DeleteFile { .. }
        | FileOp::SetPermissions { .. }
        | FileOp::Move { .. } => Some(0),
        FileOp::Copy { .. } => Some(1),
        FileOp::CustodiedReplace { .. } => Some(1),
        FileOp::CreateDir { .. } | FileOp::DeleteDir { .. } => None,
    }
}

/// Which resolved path an outcome names: the place the change ended up, which
/// for a move or a copy is the destination and not the source.
pub(super) fn outcome_slot(op: &FileOp) -> usize {
    match op {
        FileOp::Move { .. } | FileOp::Copy { .. } | FileOp::CustodiedReplace { .. } => 1,
        _ => 0,
    }
}

pub(super) fn custody_expectations(
    operation: &FileOp,
    prepared: &Prepared,
) -> FsResult<Vec<CustodiedPathExpectation>> {
    let prior = |slot: usize| -> FsResult<Option<String>> {
        let relative = prepared
            .resolved
            .get(slot)
            .ok_or_else(|| FsError::transaction_state("custodied path slot is missing"))?;
        let undo = prepared
            .undo
            .iter()
            .find(|target| target.rel == *relative)
            .ok_or_else(|| FsError::transaction_state("custodied pre-image is missing"))?;
        match undo.prior.kind {
            FileKind::Absent => Ok(None),
            FileKind::File => undo.blob.clone().map(Some).ok_or_else(|| {
                FsError::transaction_state("custodied file pre-image has no digest")
            }),
            other => Err(FsError::new(
                FsErrorCode::WrongKind,
                format!("custodied path prior is a {}, not a file or absence", other.as_str()),
            )),
        }
    };
    let expectation = |slot: usize, mut allowed: Vec<Option<String>>| {
        let prior = prior(slot)?;
        if !allowed.contains(&prior) {
            allowed.push(prior);
        }
        Ok(CustodiedPathExpectation {
            path: prepared.resolved[slot].as_path().to_path_buf(),
            allowed_sha256: allowed,
        })
    };
    match operation {
        FileOp::Move { precondition, .. } => {
            let Precondition::ContentHash { sha256 } = precondition else {
                return Err(FsError::transaction_state(
                    "custodied move requires an exact content precondition",
                ));
            };
            Ok(vec![expectation(0, vec![None])?, expectation(1, vec![Some(sha256.clone())])?])
        }
        FileOp::CustodiedReplace { content, .. } => {
            let replacement = hash_bytes(content);
            let target_prior = prior(1)?;
            Ok(vec![
                expectation(0, vec![Some(replacement.clone()), None])?,
                expectation(1, vec![Some(replacement), None])?,
                expectation(2, vec![target_prior, None])?,
            ])
        }
        FileOp::DeleteFile { .. } => Ok(vec![expectation(0, vec![None])?]),
        _ => {
            Err(FsError::transaction_state("operation has no closed custodied recovery vocabulary"))
        }
    }
}

/// The question the receipt's `applied` count asks.
///
/// [`OpOutcome::is_refused`] already exists; its opposite is not "not refused",
/// because a `NoOp` is neither — and counting no-ops as applied would report
/// work on files nothing touched.
pub(super) fn is_applied(outcome: &OpOutcome) -> bool {
    matches!(outcome, OpOutcome::Applied { .. })
}

/// Refuses an operation whose file is no longer the one prepare captured. Another
/// program, or the person's own editor, does not take this root's lock, and
/// what it saved after the capture is in no pre-image: publishing over it
/// would lose it for good.
///
/// Paths an earlier operation of the same plan changes are its own work, and so
/// is everything under a folder it moved. A folder it only made may already hold
/// someone else's file. A custodied replacement keeps the file it moves aside, so it checks for itself.
pub(super) fn refuse_later_edits(
    limits: &FsLimits,
    ops: &[FileOp],
    prepared: &[Prepared],
    index: usize,
) -> FsResult<()> {
    if matches!(ops[index], FileOp::CustodiedReplace { .. }) {
        return Ok(());
    }
    let (earlier, rest) = prepared.split_at(index);
    let ours = |rel: &SafeRelPath| {
        earlier.iter().zip(ops).any(|(done, op)| {
            let moved = matches!(op, FileOp::Move { .. });
            done.resolved.iter().chain(done.undo.iter().map(|target| &target.rel))
                .any(|path| rel == path || (moved && rel.as_path().starts_with(path.as_path())))
        })
    };
    for target in &rest[0].undo {
        // A folder on the way that appeared meanwhile takes nothing from anyone.
        let named = rest[0].resolved.contains(&target.rel);
        if target.prior.kind == FileKind::Directory || (target.blob.is_none() && !named) {
            continue;
        }
        let now = FileMeta::read(&target.absolute)?;
        if now == target.prior || ours(&target.rel) {
            continue;
        }
        let same = match (&target.blob, now.kind) {
            // The bytes decide: a clock or a permission alone is not an edit.
            (Some(blob), FileKind::File) => hash_file(&target.absolute, limits)? == *blob,
            // A file that went away leaves nothing to lose, and a folder made
            // meanwhile is what `CreateDir` was asked for.
            (Some(_), FileKind::Absent) | (None, FileKind::Directory) => true,
            _ => false,
        };
        if !same {
            return Err(FsError::stale_baseline(
                target.rel.as_str(),
                "the file changed while the operation was being prepared",
            ));
        }
    }
    Ok(())
}

/// Whether a folder this operation made still has something in it once its own
/// files are gone. What is left belongs to someone else or to an earlier
/// operation that is undone next, so the folder stays. A moved folder is no
/// such case: its contents have to go back.
pub(super) fn holds_other_files(op: &FileOp, target: &UndoTarget) -> bool {
    target.prior.kind == FileKind::Absent
        && !matches!(op, FileOp::Move { .. })
        && fs::read_dir(&target.absolute).is_ok_and(|mut entries| entries.next().is_some())
}
