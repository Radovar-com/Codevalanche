//! The operations layer. Every public operation goes through [`ContainedFs::resolve`]
//! before it touches the filesystem — there is no operation in this file that reaches
//! `std::fs` with a caller-supplied string.

use codevalanche_fs_journal::{
    atomic::{AtomicWrite, AtomicWriteOptions},
    FsError, FsErrorCode, FsLimits,
};
use std::fs::OpenOptions;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use crate::grant::{FsGrant, GrantMode};
use crate::path_guard::{lexical_components, resolve_contained, verify_contained};
use crate::refusal::Refusal;

/// Prefix for staging files. Reserved: a caller cannot create one through this API,
/// because `.` -prefixed names are legal but this exact prefix is refused on the
/// public path (see [`ContainedFs::resolve`]).
pub const PARTIAL_PREFIX: &str = ".creator-contained-fs-partial-";

/// What the caller intends to do. The write path takes `Access::Write` and the grant
/// mode is consulted BEFORE any path work, so a read-only grant cannot even learn
/// whether a write target exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    Read,
    Write,
}

/// A filesystem confined to one explicitly granted root.
#[derive(Debug, Clone)]
pub struct ContainedFs {
    grant: FsGrant,
}

impl ContainedFs {
    /// The only constructor. No `Default`, no environment lookup, no implicit root.
    pub fn open(grant: FsGrant) -> ContainedFs {
        ContainedFs { grant }
    }

    pub fn grant(&self) -> &FsGrant {
        &self.grant
    }

    pub fn root(&self) -> &Path {
        self.grant.root()
    }

    /// Resolve a caller-supplied relative path for a given access.
    ///
    /// The returned `PathBuf` is a DIAGNOSTIC, not a capability: it was contained at
    /// the instant of this call and nothing keeps it contained afterwards. Operations
    /// on this type re-resolve; callers who stash the path and write to it themselves
    /// have left the containment (this is the TOCTOU window, demonstrated in the
    /// test suite rather than denied).
    pub fn resolve(&self, candidate: &str, access: Access) -> Result<PathBuf, Refusal> {
        if access == Access::Write && self.grant.mode() == GrantMode::ReadOnly {
            return Err(Refusal::GrantReadOnly {
                attempted: candidate.to_string(),
            });
        }
        if candidate.contains(PARTIAL_PREFIX) {
            return Err(Refusal::PathIllegalCharacter {
                component: format!("{PARTIAL_PREFIX}* is reserved for staging"),
            });
        }
        resolve_contained(self.grant.root(), candidate)
    }

    pub fn read(&self, candidate: &str) -> Result<Vec<u8>, Refusal> {
        let mut file = self.open_read_contained(candidate, OpenOptions::new().read(true))?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).map_err(|error| Refusal::io("read", &error))?;
        Ok(bytes)
    }

    /// Opens `candidate` and proves the opened object is the one a fresh
    /// containment check reaches AFTER the open (Astra 3 Dec 2026, Z7): a
    /// parent swapped for a junction between check and open leads the open
    /// outside the root, and then either the re-check refuses the junction or
    /// the object behind the name is not the one opened.
    fn open_read_contained(&self, candidate: &str, options: &OpenOptions) -> Result<std::fs::File, Refusal> {
        let path = self.resolve(candidate, Access::Read)?;
        #[cfg(test)]
        read_swap_tests::between_resolve_and_open();
        let file = options.open(&path).map_err(|error| Refusal::io("open source", &error))?;
        let again = self.resolve(candidate, Access::Read)?;
        let named = OpenOptions::new()
            .read(true)
            .open(&again)
            .map_err(|error| Refusal::io("recheck source", &error))?;
        let opened = crate::hard_link::file_identity(&file).map_err(|error| Refusal::io("inspect source", &error))?;
        let current = crate::hard_link::file_identity(&named).map_err(|error| Refusal::io("recheck source", &error))?;
        if opened != current {
            return Err(Refusal::Io { reason: "source was replaced while it was opened".into() });
        }
        Ok(file)
    }

    /// Stream a regular file to a caller-owned sink. The caller must discard
    /// the sink on error, including if the source changed during the copy.
    pub fn copy_to(&self, candidate: &str, sink: &mut impl Write) -> Result<u64, Refusal> {
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
            options.share_mode(FILE_SHARE_READ);
        }
        let mut file = self.open_read_contained(candidate, &options)?;
        let before = file.metadata().map_err(|error| Refusal::io("inspect source", &error))?;
        let modified = before.modified().map_err(|error| Refusal::io("inspect source time", &error))?;
        if !before.is_file() {
            return Err(Refusal::Io { reason: "source is no longer a regular file".into() });
        }
        let copied = io::copy(&mut (&mut file).take(before.len()), sink)
            .map_err(|error| Refusal::io("stream source", &error))?;
        let current = self.resolve(candidate, Access::Read)?;
        let after = std::fs::metadata(current).map_err(|error| Refusal::io("recheck source", &error))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if before.dev() != after.dev() || before.ino() != after.ino() {
                return Err(Refusal::Io { reason: "source was replaced during the copy".into() });
            }
        }
        if !after.is_file() || copied != before.len() || after.len() != before.len()
            || after.modified().map_err(|error| Refusal::io("recheck source time", &error))? != modified
        {
            return Err(Refusal::Io { reason: "source changed during the copy".into() });
        }
        Ok(copied)
    }

    pub fn read_to_string(&self, candidate: &str) -> Result<String, Refusal> {
        let bytes = self.read(candidate)?;
        String::from_utf8(bytes).map_err(|error| Refusal::Io {
            reason: format!("read: not valid utf-8: {error}"),
        })
    }

    pub fn exists(&self, candidate: &str) -> Result<bool, Refusal> {
        let path = self.resolve(candidate, Access::Read)?;
        Ok(path.exists())
    }

    pub fn list_dir(&self, candidate: &str) -> Result<Vec<String>, Refusal> {
        let path = self.resolve(candidate, Access::Read)?;
        list_dir_at(&path)
    }

    /// List the granted root itself. A separate method ON PURPOSE: `""`, `"."` and
    /// friends stay hard refusals in [`ContainedFs::resolve`] rather than acquiring a
    /// second meaning, so no caller string can ever denote the root by accident.
    pub fn list_root(&self) -> Result<Vec<String>, Refusal> {
        let root = verify_contained(self.grant.root(), &[])?;
        list_dir_at(&root)
    }

    pub fn create_dir_all(&self, candidate: &str) -> Result<(), Refusal> {
        let path = self.resolve(candidate, Access::Write)?;
        std::fs::create_dir_all(&path).map_err(|error| Refusal::io("create_dir_all", &error))
    }

    pub fn remove_file(&self, candidate: &str) -> Result<(), Refusal> {
        // Grant mode and the reserved staging prefix are checked by `resolve`.
        self.resolve(candidate, Access::Write)?;
        self.remove_contained(&lexical_components(candidate)?)
    }

    /// Deletes the file the components name, bound to the object the
    /// containment check proved (Astra 3 Dec 2026, Z7): open without following
    /// the final name, verify the name again, require that the handle IS the
    /// object behind the verified name, then delete on the handle. A parent
    /// swapped for a junction at any instant can no longer steer the delete
    /// outside the granted root.
    fn remove_contained(&self, components: &[String]) -> Result<(), Refusal> {
        let path = verify_contained(self.grant.root(), components)?;
        #[cfg(test)]
        remove_swap_tests::between_check_and_open();
        let file = crate::handle_delete::open_for_delete(&path)
            .map_err(|error| Refusal::io("remove_file", &error))?;
        let again = verify_contained(self.grant.root(), components)?;
        let named = crate::handle_delete::open_for_identity(&again)
            .map_err(|error| Refusal::io("recheck remove target", &error))?;
        let opened = crate::handle_delete::identity(&file)
            .map_err(|error| Refusal::io("inspect remove target", &error))?;
        let current = crate::handle_delete::identity(&named)
            .map_err(|error| Refusal::io("recheck remove target", &error))?;
        drop(named);
        if opened != current {
            return Err(Refusal::Io {
                reason: "remove target was replaced while it was opened".into(),
            });
        }
        if !file
            .metadata()
            .map_err(|error| Refusal::io("inspect remove target", &error))?
            .is_file()
        {
            return Err(Refusal::Io { reason: "remove target is not a regular file".into() });
        }
        crate::handle_delete::delete_by_handle(&file, &again)
            .map_err(|error| Refusal::io("remove_file", &error))
    }

    /// Stage a write without publishing it. The content lands in a uniquely named
    /// staging file in the TARGET'S OWN DIRECTORY (so the publish is a same-volume
    /// rename, never a copy), is flushed to disk, and becomes visible at the target
    /// path only on [`StagedWrite::commit`].
    ///
    /// Dropping the handle without committing removes the staging file and leaves the
    /// target exactly as it was.
    pub fn stage_write(&self, candidate: &str, content: &[u8]) -> Result<StagedWrite, Refusal> {
        self.stage_write_from(candidate, content).map(|(staged, _)| staged)
    }

    /// Stage bytes from a reader through the same atomic publish path, returning
    /// the length staged so the caller can check the stream before committing.
    pub fn stage_write_from(&self, candidate: &str, mut source: impl Read) -> Result<(StagedWrite, u64), Refusal> {
        let target = self.resolve(candidate, Access::Write)?;
        let target_components = lexical_components(candidate)?;
        let options = AtomicWriteOptions {
            create_parents: true,
            temp_prefix: PARTIAL_PREFIX.into(),
            ..AtomicWriteOptions::durable()
        };
        let limits = FsLimits {
            max_file_bytes: u64::MAX,
            ..FsLimits::DEFAULT
        };
        let writer = AtomicWrite::begin_under(self.root(), &target, &options, &limits)
            .map_err(atomic_refusal)?;
        let mut staging_components = target_components.clone();
        *staging_components.last_mut().expect("resolved target leaf") = writer
            .temp_path()
            .file_name()
            .expect("atomic staging leaf")
            .to_string_lossy()
            .into_owned();
        let mut staged = StagedWrite {
            writer: Some(writer),
            target,
            root: self.root().to_path_buf(),
            target_components,
            staging_components,
        };
        staged.verify_stage(staged.staging_path().expect("staging path"))?;
        let writer = staged.writer.as_mut().expect("staged write");
        let length = io::copy(&mut source, writer)
            .map_err(|error| Refusal::io("write staging file", &error))?;
        writer.prepare().map_err(atomic_refusal)?;
        Ok((staged, length))
    }

    /// Remove orphaned staging files left behind by a hard kill. Returns how many were
    /// removed. Staging files are never the target path, so a sweep can never destroy
    /// committed data.
    pub fn sweep_partials(&self, candidate: &str) -> Result<usize, Refusal> {
        self.resolve(candidate, Access::Write)?;
        self.sweep_contained(&lexical_components(candidate)?)
    }

    /// Sweep staging residue from the granted root itself. Requires a read-write grant.
    pub fn sweep_root(&self) -> Result<usize, Refusal> {
        if self.grant.mode() == GrantMode::ReadOnly {
            return Err(Refusal::GrantReadOnly {
                attempted: "<granted root>".to_string(),
            });
        }
        self.sweep_contained(&[])
    }

    /// Lists the directory, then deletes each staging file through
    /// [`ContainedFs::remove_contained`], so every delete is re-verified and
    /// handle-bound: a directory swapped for a junction after the listing
    /// cannot turn the sweep into a delete outside the root.
    fn sweep_contained(&self, directory: &[String]) -> Result<usize, Refusal> {
        let dir = verify_contained(self.grant.root(), directory)?;
        #[cfg(test)]
        remove_swap_tests::between_check_and_open();
        let entries = list_dir_at(&dir)?;
        // Recheck even if every name is skipped (including a swapped directory).
        verify_contained(self.grant.root(), directory)?;
        let mut removed = 0usize;
        for name in entries {
            if !codevalanche_fs_journal::sweep::is_abandoned_contained_stage(&name) {
                continue;
            }
            let mut components = directory.to_vec();
            components.push(name);
            self.remove_contained(&components)?;
            removed += 1;
        }
        Ok(removed)
    }
}

fn atomic_refusal(error: FsError) -> Refusal {
    match error.code {
        FsErrorCode::UnexpectedLink => Refusal::PathReparsePoint {
            component: error.path.unwrap_or_default(),
        },
        FsErrorCode::PathEscape => Refusal::PathEscapesRoot {
            resolved: error.path.map(PathBuf::from).unwrap_or_default(),
        },
        _ => Refusal::io("staged write", &io::Error::other(error)),
    }
}

fn list_dir_at(path: &Path) -> Result<Vec<String>, Refusal> {
    let mut names = Vec::new();
    let entries = std::fs::read_dir(path).map_err(|error| Refusal::io("read_dir", &error))?;
    for entry in entries {
        let entry = entry.map_err(|error| Refusal::io("read_dir entry", &error))?;
        names.push(entry.file_name().to_string_lossy().into_owned());
    }
    names.sort();
    Ok(names)
}

/// A write that exists on disk but is not yet visible at its target path.
#[derive(Debug)]
pub struct StagedWrite {
    writer: Option<AtomicWrite>,
    target: PathBuf,
    root: PathBuf,
    target_components: Vec<String>,
    staging_components: Vec<String>,
}

impl StagedWrite {
    pub fn staging_path(&self) -> Option<&Path> {
        self.writer.as_ref().map(AtomicWrite::temp_path)
    }

    pub fn target_path(&self) -> &Path {
        &self.target
    }

    /// Publish through the retained parent after proving both names again at
    /// each attempt. A reader sees either the whole old file or the whole new one.
    pub fn commit(mut self) -> Result<(), Refusal> {
        let writer = self.writer.take().expect("staged write");
        let staging = writer.temp_path().to_path_buf();
        let mut denial = None;
        #[cfg(test)]
        let mut checked = false;
        match writer.commit_in_scope(|| {
            #[cfg(test)]
            {
                if checked {
                    retry_tests::after_contention();
                }
                checked = true;
            }
            self.verify_stage(&staging)
                .and_then(|_| verify_contained(&self.root, &self.target_components).map(|_| ()))
                .map_err(|refusal| {
                    let error = FsError::new(FsErrorCode::PathEscape, refusal.to_string());
                    denial = Some(refusal);
                    error
                })
        }) {
            Ok(()) => Ok(()),
            Err((error, writer)) => {
                self.writer = Some(writer);
                let _ = self.remove_staging_if_contained();
                Err(denial.unwrap_or_else(|| atomic_refusal(error)))
            }
        }
    }

    fn verify_stage(&self, expected: &Path) -> Result<(), Refusal> {
        let staging = verify_contained(&self.root, &self.staging_components)?;
        if staging.as_path() != expected {
            return Err(Refusal::Io {
                reason: "verified staging path no longer matches the staged write".to_string(),
            });
        }
        Ok(())
    }

    fn remove_staging_if_contained(&mut self) -> Result<(), Refusal> {
        let Some(writer) = self.writer.take() else {
            return Ok(());
        };
        if let Err(refusal) = self.verify_stage(writer.temp_path()) {
            writer.leave_staged();
            return Err(refusal);
        }
        writer.abort().map_err(atomic_refusal)
    }

    /// Explicit discard. Equivalent to dropping, but returns the error if any.
    pub fn abandon(mut self) -> Result<(), Refusal> {
        self.remove_staging_if_contained()
    }
}

impl Drop for StagedWrite {
    fn drop(&mut self) {
        let _ = self.remove_staging_if_contained();
    }
}

#[cfg(test)]
mod stream_tests {
    use super::*;
    use crate::test_support::Sandbox;

    #[test]
    fn a_failed_stream_does_not_publish_or_leave_a_staging_file() {
        let sandbox = Sandbox::new("failed-stream");
        let contained = ContainedFs::open(FsGrant::new(&sandbox.root, GrantMode::ReadWrite).unwrap());
        contained.stage_write("doc.txt", b"old").and_then(|staged| staged.commit()).unwrap();
        struct FailedRead;
        impl Read for FailedRead {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::other("synthetic read failure"))
            }
        }
        let source = (&b"partial"[..]).chain(FailedRead);
        let result = contained.stage_write_from("doc.txt", source);
        assert!(result.is_err());
        assert_eq!(contained.read("doc.txt").unwrap(), b"old");
        assert_eq!(contained.list_root().unwrap(), ["doc.txt"]);
    }

    #[test]
    fn a_source_cannot_be_silently_changed_during_streaming() {
        struct MutateSource(PathBuf, bool);
        impl Write for MutateSource {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                self.1 = true;
                let mutation = std::fs::write(&self.0, b"short");
                #[cfg(windows)]
                assert!(mutation.is_err(), "an open source must reject write sharing");
                #[cfg(unix)]
                mutation.unwrap();
                Ok(bytes.len())
            }

            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let sandbox = Sandbox::new("changing-stream");
        let source = sandbox.root.join("doc.txt");
        std::fs::write(&source, b"original contents").unwrap();
        let contained = ContainedFs::open(FsGrant::new(&sandbox.root, GrantMode::ReadOnly).unwrap());
        let mut sink = MutateSource(source, false);
        let result = contained.copy_to("doc.txt", &mut sink);
        assert!(sink.1);
        #[cfg(windows)]
        assert_eq!(result.unwrap(), b"original contents".len() as u64);
        #[cfg(unix)]
        assert!(result.is_err());
    }
}

#[cfg(test)]
mod remove_swap_tests {
    use super::*;
    use crate::test_support::{make_junction, Sandbox};
    use std::cell::RefCell;

    thread_local! {
        static BETWEEN: RefCell<Option<Box<dyn FnOnce()>>> = RefCell::new(None);
    }

    /// Test-only barrier between the containment check and the filesystem call.
    pub(super) fn between_check_and_open() {
        let hook = BETWEEN.with(|cell| cell.borrow_mut().take());
        if let Some(hook) = hook {
            hook();
        }
    }

    fn arm_parent_swap(sandbox: &Sandbox, parent: &str) {
        let parent = sandbox.root.join(parent);
        let displaced = sandbox.root.join("displaced");
        let outside = sandbox.outside.clone();
        BETWEEN.with(|cell| {
            *cell.borrow_mut() = Some(Box::new(move || {
                std::fs::rename(&parent, &displaced).expect("move verified parent away");
                assert!(make_junction(&parent, &outside), "junction to outside");
            }))
        });
    }

    #[test]
    fn a_parent_swapped_for_a_junction_cannot_steer_remove_file_outside_the_root() {
        let sandbox = Sandbox::new("remove-parent-swap");
        let contained = ContainedFs::open(FsGrant::new(&sandbox.root, GrantMode::ReadWrite).unwrap());
        std::fs::create_dir_all(sandbox.root.join("work")).unwrap();
        std::fs::write(sandbox.root.join("work/loot.txt"), b"inside").unwrap();
        arm_parent_swap(&sandbox, "work");

        let outcome = contained.remove_file("work/loot.txt");

        assert!(sandbox.loot_is_pristine(), "the file outside the root must survive");
        let refusal = outcome.expect_err("a swapped parent must refuse the delete");
        assert_eq!(refusal.code(), "path.reparse_point");
        assert_eq!(std::fs::read(sandbox.root.join("displaced/loot.txt")).unwrap(), b"inside");
    }

    #[test]
    fn a_directory_swapped_for_a_junction_cannot_turn_a_sweep_outside_the_root() {
        let sandbox = Sandbox::new("sweep-parent-swap");
        let contained = ContainedFs::open(FsGrant::new(&sandbox.root, GrantMode::ReadWrite).unwrap());
        std::fs::create_dir_all(sandbox.root.join("work")).unwrap();
        let foreign = format!("{PARTIAL_PREFIX}foreign");
        std::fs::write(sandbox.outside.join(&foreign), b"not ours").unwrap();
        arm_parent_swap(&sandbox, "work");

        let outcome = contained.sweep_partials("work");

        assert_eq!(
            std::fs::read(sandbox.outside.join(&foreign)).unwrap(),
            b"not ours",
            "a staging-named file outside the root must survive"
        );
        assert_eq!(outcome.expect_err("the swapped directory must refuse").code(), "path.reparse_point");
    }

    #[test]
    fn remove_file_still_deletes_a_plain_contained_file_including_a_read_only_one() {
        let sandbox = Sandbox::new("remove-plain");
        let contained = ContainedFs::open(FsGrant::new(&sandbox.root, GrantMode::ReadWrite).unwrap());
        std::fs::create_dir_all(sandbox.root.join("work")).unwrap();
        let target = sandbox.root.join("work/doc.txt");
        std::fs::write(&target, b"bytes").unwrap();
        let mut permissions = std::fs::metadata(&target).unwrap().permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&target, permissions).unwrap();

        contained.remove_file("work/doc.txt").expect("plain delete");

        assert!(!target.exists());
        assert!(contained.remove_file("work").is_err(), "a directory is not a file");
        assert!(sandbox.root.join("work").is_dir());
    }
}

#[cfg(test)]
mod retry_tests {
    use std::cell::RefCell;
    thread_local! {
        static AFTER_CONTENTION: RefCell<Option<Box<dyn FnOnce()>>> = RefCell::new(None);
    }
    // Test-only scheduling barrier after a REAL failed OS rename. The release
    // build has neither this hook nor the extra call in the retry loop.
    pub(super) fn after_contention() {
        let hook = AFTER_CONTENTION.with(|cell| cell.borrow_mut().take());
        if let Some(hook) = hook {
            hook();
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_parent_swap_between_real_sharing_retries_is_reverified() {
        use super::*;
        use crate::test_support::{make_junction, Sandbox};
        use std::os::windows::fs::OpenOptionsExt;
        let sandbox = Sandbox::new("retry-parent-swap");
        let contained =
            ContainedFs::open(FsGrant::new(&sandbox.root, GrantMode::ReadWrite).expect("grant"));
        contained
            .stage_write("work/doc.txt", b"ORIGINAL")
            .and_then(|staged| staged.commit())
            .expect("seed");
        let staged = contained
            .stage_write("work/doc.txt", b"APPROVED")
            .expect("stage");
        let staging_name = staged
            .staging_path()
            .expect("stage path")
            .file_name()
            .unwrap()
            .to_owned();
        let held = OpenOptions::new()
            .read(true)
            .share_mode(0x1 | 0x2)
            .open(sandbox.root.join("work/doc.txt"))
            .expect("hold without delete sharing");
        let parent = sandbox.root.join("work");
        let displaced = sandbox.root.join("work-before-swap");
        let outside = sandbox.outside.clone();
        let outside_staging = outside.join(&staging_name);
        std::fs::write(outside.join("doc.txt"), b"OUTSIDE-ORIGINAL").expect("outside seed");
        let displaced_for_hook = displaced.clone();
        let moved = std::rc::Rc::new(std::cell::Cell::new(false));
        let moved_for_hook = moved.clone();
        AFTER_CONTENTION.with(|cell| {
            *cell.borrow_mut() = Some(Box::new(move || {
                drop(held);
                match std::fs::rename(&parent, &displaced_for_hook) {
                    Ok(()) => {
                        moved_for_hook.set(true);
                        assert!(make_junction(&parent, &outside));
                        std::fs::write(outside.join(&staging_name), b"OUTSIDE-STAGING")
                            .expect("plant stale stage name");
                    }
                    Err(error) if matches!(error.raw_os_error(), Some(5 | 32 | 33)) => (),
                    Err(error) => panic!("try to move parent after first contention: {error}"),
                }
            }))
        });
        let outcome = staged.commit();
        assert!(
            AFTER_CONTENTION.with(|cell| cell.borrow().is_none()),
            "the OS sharing retry barrier must have executed"
        );
        assert_eq!(
            std::fs::read(sandbox.outside.join("doc.txt")).unwrap(),
            b"OUTSIDE-ORIGINAL"
        );
        if !moved.get() {
            outcome.expect("publish in the parent that remained pinned");
            std::fs::rename(sandbox.root.join("work"), &displaced)
                .expect("the same rename succeeds once the stage no longer pins the parent");
            assert_eq!(std::fs::read(displaced.join("doc.txt")).unwrap(), b"APPROVED");
            assert!(!outside_staging.exists());
            return;
        }
        let refusal = outcome.expect_err("a retry cannot publish through the swapped parent");
        assert_eq!(refusal.code(), "path.reparse_point");
        assert_eq!(std::fs::read(&outside_staging).unwrap(), b"OUTSIDE-STAGING");
        assert_eq!(
            std::fs::read_dir(displaced).unwrap().count(),
            2,
            "real staged bytes survive for contained recovery"
        );
    }
}

#[cfg(test)]
mod read_swap_tests {
    use std::cell::RefCell;
    thread_local! {
        static BETWEEN: RefCell<Option<Box<dyn FnOnce()>>> = RefCell::new(None);
    }
    // Test-only scheduling barrier between the containment check and the open.
    pub(super) fn between_resolve_and_open() {
        let hook = BETWEEN.with(|cell| cell.borrow_mut().take());
        if let Some(hook) = hook {
            hook();
        }
    }

    /// Astra 3 Dec 2026, Z7: a folder swapped for a junction after the path
    /// was checked must not let `read` serve a file outside the granted root.
    #[cfg(windows)]
    #[test]
    fn a_parent_swapped_for_a_junction_after_the_check_reads_nothing_outside() {
        use super::*;
        use crate::test_support::{make_junction, Sandbox};
        let sandbox = Sandbox::new("read-parent-swap");
        std::fs::create_dir_all(sandbox.root.join("work")).unwrap();
        std::fs::write(sandbox.root.join("work").join("loot.txt"), b"INSIDE").unwrap();
        let contained = ContainedFs::open(FsGrant::new(&sandbox.root, GrantMode::ReadOnly).unwrap());
        let work = sandbox.root.join("work");
        let outside = sandbox.outside.clone();
        BETWEEN.with(|cell| {
            *cell.borrow_mut() = Some(Box::new(move || {
                std::fs::remove_dir_all(&work).unwrap();
                assert!(make_junction(&work, &outside), "junction");
            }))
        });
        let read = contained.read("work/loot.txt");
        assert!(
            !matches!(&read, Ok(bytes) if bytes.as_slice() == b"ORIGINAL-OUTSIDE-CONTENT"),
            "read served the file outside the root"
        );
        assert!(read.is_err(), "{read:?}");
    }
}
