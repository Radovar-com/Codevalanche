use super::*;
use crate::io_scope::{Observer, Scope};
use std::{io, sync::Arc};

// Allow a real short write, then fail the next syscall without filling the volume.
struct FullDisk;

impl Observer for FullDisk {
    fn transfer(
        &self,
        _: &str,
        _: &Path,
        offset: u64,
        write: bool,
        requested: usize,
        transfer: &mut dyn FnMut(usize) -> io::Result<usize>,
    ) -> io::Result<usize> {
        if write && offset >= 3 {
            Err(io::ErrorKind::StorageFull.into())
        } else {
            transfer(requested.min(3))
        }
    }

    fn replaced(&self, _: &Path) {}
    fn operation(&self, _: &str, _: &'static str) {}
}

#[test]
fn short_write_then_full_disk_never_publishes_a_prefix() {
    let scratch = Scratch::new("disk-full");
    let target = scratch.join("document-ț.txt");
    replace_file(&target, b"old\r\n").unwrap();
    let mut writer = AtomicWrite::begin_writable(&target, &durable(), &FsLimits::DEFAULT).unwrap();
    let err = Scope::run(Some(Scope::new(Arc::new(FullDisk), "save")), || {
        writer.write_all(b"new document\r\n")
    })
    .unwrap_err();
    assert_eq!(err.os_detail, Some(io::Error::from(io::ErrorKind::StorageFull).to_string()));
    assert_eq!(fs::read(writer.temp_path()).unwrap(), b"new");
    let published = writer.commit_writable();
    assert_eq!(fs::read(&target).unwrap(), b"old\r\n");
    assert!(published.is_err());
    assert!(scratch.staging_leftovers().is_empty());
    replace_file(&target, b"retry\r\n").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"retry\r\n");
}

#[test]
fn interrupted_stream_cannot_publish_buffered_json() {
    let scratch = Scratch::new("producer-stop");
    let target = scratch.join("preferences.json");
    replace_file(&target, br#"{"zoom":1}"#).unwrap();
    let mut writer = AtomicWrite::begin(&target, &durable(), &FsLimits::DEFAULT).unwrap();
    let interrupted = AtomicPayload::Stream(Box::new(|output| {
        output.write_all(br#"{"zoom":"#)?;
        Err(io::Error::from(io::ErrorKind::Interrupted))
    }));
    let error = writer.fill(interrupted, io::Error::other, |err| err).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::Interrupted);
    let sealed = writer.prepare();
    let published = writer.commit();
    assert_eq!(fs::read(&target).unwrap(), br#"{"zoom":1}"#);
    assert!(sealed.is_err() && published.is_err());
    assert!(scratch.staging_leftovers().is_empty());
}

#[test]
fn workspace_full_disk_preserves_document_and_new_file_absence() {
    let scratch = Scratch::new("workspace-full");
    let target = scratch.join("buget ță.md");
    let new_file = scratch.join("nou.md");
    let before = b"\xef\xbb\xbf# old\r\n";
    fs::write(&target, before).unwrap();
    for file in [&target, &new_file] {
        let saved = Scope::run(Some(Scope::new(Arc::new(FullDisk), "document")), || {
            write_workspace_file(file, b"not published")
        });
        assert_eq!(fs::read(&target).unwrap(), before);
        assert!(saved.is_err());
        assert!(!new_file.exists());
        assert!(scratch.staging_leftovers().is_empty());
    }
    write_workspace_file(&target, b"after\r\n").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"after\r\n");
}

#[test]
fn workspace_never_splits_or_mutates_a_multiple_link_file() {
    let scratch = Scratch::new("workspace-links");
    let target = scratch.join("linked.txt");
    let alias = scratch.join("original.txt");
    fs::write(&alias, b"kept").unwrap();
    fs::hard_link(&alias, &target).unwrap();
    let result = write_workspace_file(&target, b"lost");
    assert_eq!(fs::read(&alias).unwrap(), b"kept");
    assert_eq!(fs::read(&target).unwrap(), b"kept");
    assert!(result.is_err());
}

#[cfg(windows)]
#[test]
fn workspace_locked_destination_stays_intact_until_retry() {
    use std::os::windows::fs::OpenOptionsExt;
    let scratch = Scratch::new("workspace-busy");
    let target = scratch.join("document.txt");
    fs::write(&target, b"first").unwrap();
    let lock = OpenOptions::new().read(true).share_mode(3).open(&target).unwrap();
    let result = write_workspace_file(&target, b"second");
    assert_eq!(fs::read(&target).unwrap(), b"first");
    assert!(result.is_err());
    assert!(scratch.staging_leftovers().is_empty());
    drop(lock);
    write_workspace_file(&target, b"second").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"second");
}

#[cfg(windows)]
#[test]
fn workspace_preserves_hidden_and_system_and_respects_readonly() {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    let scratch = Scratch::new("workspace-attributes");
    let target = scratch.join("preferences.ini");
    const ATTRIBUTES: u32 = 0x02 | 0x04;
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .attributes(ATTRIBUTES)
        .open(&target)
        .unwrap()
        .write_all(b"old")
        .unwrap();
    assert_eq!(fs::metadata(&target).unwrap().file_attributes() & ATTRIBUTES, ATTRIBUTES);
    write_workspace_file(&target, b"new").unwrap();
    assert_eq!(fs::metadata(&target).unwrap().file_attributes() & ATTRIBUTES, ATTRIBUTES);
    set_read_only(&target).unwrap();
    assert!(write_workspace_file(&target, b"other").is_err());
    assert_eq!(fs::read(&target).unwrap(), b"new");
    assert!(fs::metadata(&target).unwrap().permissions().readonly());
}

#[test]
fn refused_replacement_never_unlinks_a_concurrent_winner() {
    let scratch = Scratch::new("rename-refused");
    let target = scratch.join("document.txt");
    let stage = scratch.join("stage");
    fs::write(&target, b"winner").unwrap();
    // A non-replacing filesystem returns AlreadyExists. Lose the staging
    // file before the error handler runs, as can happen on a detached volume.
    let refusal = io::ErrorKind::AlreadyExists.into();
    assert!(publish::handle_replace_failure(&stage, &target, refusal).is_err());
    assert_eq!(fs::read(&target).unwrap(), b"winner");
}

#[test]
fn streamed_copy_preserves_a_long_name_and_readonly_target_on_failure() {
    let scratch = Scratch::new("copy-long");
    let target = scratch.join(&format!("{}.dat", "x".repeat(242)));
    let source = scratch.join("source");
    fs::write(&source, b"complete").unwrap();
    fs::write(&target, b"old").unwrap();
    assert_eq!(copy_file_streaming(&source, &target).unwrap(), 8);
    assert_eq!(fs::read(&target).unwrap(), b"complete");
    set_read_only(&target).unwrap();
    let result = Scope::run(Some(Scope::new(Arc::new(FullDisk), "copy")), || {
        copy_file_streaming(&source, &target)
    });
    assert!(result.is_err());
    assert!(fs::metadata(&target).unwrap().permissions().readonly());
    assert_eq!(fs::read(&target).unwrap(), b"complete");
    assert_eq!(scratch.entries().len(), 2);
}

#[test]
fn atomic_copy_does_not_buffer_the_entire_source() {
    struct Largest(std::sync::atomic::AtomicUsize);
    impl Observer for Largest {
        fn transfer(
            &self,
            _: &str,
            _: &Path,
            _: u64,
            write: bool,
            requested: usize,
            transfer: &mut dyn FnMut(usize) -> io::Result<usize>,
        ) -> io::Result<usize> {
            if write {
                self.0.fetch_max(requested, Ordering::Relaxed);
            }
            transfer(requested)
        }
        fn replaced(&self, _: &Path) {}
        fn operation(&self, _: &str, _: &'static str) {}
    }
    let scratch = Scratch::new("copy-memory");
    let source = scratch.join("source");
    let target = scratch.join("folder/target");
    let bytes = vec![23; 4194305];
    fs::write(&source, &bytes).unwrap();
    let largest = Arc::new(Largest(0.into()));
    Scope::run(Some(Scope::new(largest.clone(), "copy")), || {
        copy_file_atomic(&source, &target).unwrap();
    });
    let count = largest.0.load(Ordering::Relaxed);
    assert!((1..=1048576).contains(&count), "largest transfer {count}");
    assert_eq!(fs::read(&target).unwrap(), bytes);
}

#[test]
fn parallel_record_replacements_finish_with_no_refusals_or_residue() {
    let scratch = Scratch::new("parallel-json");
    let path = scratch.join("home/session.json");
    let start = std::sync::Barrier::new(8);
    let failures = std::sync::Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for writer in 0..8 {
            let (path, start, failures) = (&path, &start, &failures);
            scope.spawn(move || {
                let pad = "x".repeat(4000);
                start.wait();
                for n in 0..40 {
                    let bytes = format!(r#"{{"writer":{writer},"n":{n},"pad":"{pad}"}}"#);
                    if let Err(error) = replace_file(path, bytes.as_bytes()) {
                        failures.lock().unwrap().push(error);
                    }
                }
            });
        }
    });
    let last: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(last["pad"].as_str().unwrap(), "x".repeat(4000));
    let failures = failures.into_inner().unwrap();
    assert!(failures.is_empty(), "{} failures: {:?}", failures.len(), failures.first());
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
}

#[test]
fn retained_writable_save_cannot_leave_readonly_staging_residue() {
    let scratch = Scratch::new("retained-readonly");
    let target = scratch.join("document.json");
    fs::write(&target, b"old").unwrap();
    set_read_only(&target).unwrap();
    let result = AtomicWrite::begin_under(&scratch.path, &target, &durable(), &FsLimits::DEFAULT)
        .and_then(|mut stage| {
            stage.write_all(b"new")?;
            stage.commit_writable()
        });
    assert!(result.is_err());
    assert_eq!(fs::read(&target).unwrap(), b"old");
    assert!(fs::metadata(&target).unwrap().permissions().readonly());
    assert!(scratch.staging_leftovers().is_empty(), "{:?}", scratch.entries());
}

#[test]
fn atomic_copy_never_publishes_two_generations_of_the_same_length() {
    const LENGTH: usize = 512 * 1024;
    struct Rewrite(PathBuf);
    impl Observer for Rewrite {
        fn transfer(
            &self,
            _: &str,
            _: &Path,
            offset: u64,
            write: bool,
            requested: usize,
            transfer: &mut dyn FnMut(usize) -> io::Result<usize>,
        ) -> io::Result<usize> {
            let count = transfer(requested)?;
            if write && offset == 0 {
                match OpenOptions::new().write(true).open(&self.0) {
                    Ok(mut source) => {
                        source.write_all(&vec![2; LENGTH])?;
                        source.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(60))?;
                    }
                    Err(error) if cfg!(windows) && error.raw_os_error() == Some(32) => {}
                    Err(error) => return Err(error),
                }
            }
            Ok(count)
        }
        fn replaced(&self, _: &Path) {}
        fn operation(&self, _: &str, _: &'static str) {}
    }
    let scratch = Scratch::new("copy-changed");
    let source = scratch.join("source");
    let target = scratch.join("target");
    fs::write(&source, vec![1; LENGTH]).unwrap();
    fs::write(&target, b"old").unwrap();
    let observer = Scope::new(Arc::new(Rewrite(source.clone())), "copy");
    let result = Scope::run(Some(observer), || copy_file_atomic(&source, &target));
    let saved = fs::read(&target).unwrap();
    match result {
        Ok(()) => {
            assert_eq!(saved.len(), LENGTH);
            assert!(saved.iter().all(|byte| *byte == 1), "source changed during copy");
        }
        Err(error) => {
            assert_eq!(error.code, FsErrorCode::StaleBaseline);
            assert_eq!(saved, b"old");
        }
    }
    assert!(scratch.staging_leftovers().is_empty());
}

#[test]
fn a_published_stage_leaves_one_name_and_a_taken_name_is_refused() {
    let scratch = Scratch::new("publish-staged");
    let (staged, target) = (scratch.join("turns.tmp"), scratch.join("turns.jsonl"));
    fs::write(&staged, b"first").unwrap();
    publish_staged_no_replace(&staged, &target).unwrap();
    assert!(!staged.exists(), "the staged name must not stay beside the published one");
    fs::write(&staged, b"second").unwrap();
    let refused = publish_staged_no_replace(&staged, &target).unwrap_err();
    assert_eq!(refused.kind(), io::ErrorKind::AlreadyExists);
    assert_eq!(fs::read(&target).unwrap(), b"first");
    assert_eq!(fs::read(&staged).unwrap(), b"second");
}
