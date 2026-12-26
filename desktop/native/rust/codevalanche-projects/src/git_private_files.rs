//! The files a private Git folder is made of: the folder itself, the copy of an
//! index and the lock Git takes to write one.
use super::super::{error, git_path, ProjectsError, ProjectsResult};
use super::unknown;
use codevalanche_fs_journal::atomic::{create_new_handle, move_entry, open_existing_for_write};
use std::{
    fs::File,
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    sync::Once,
    time::{Duration, SystemTime},
};

pub(super) const PREFIX: &str = "codevalanche-git-";

/// A folder this process made. Only the names written here, and the objects
/// Git adds, are ever removed, and never through a link.
pub(super) struct Owned {
    pub(super) path: PathBuf,
    pub(super) lock: Option<File>,
}
impl Owned {
    pub(super) fn create() -> ProjectsResult<Self> {
        static SWEEP: Once = Once::new();
        let parent = std::env::temp_dir();
        let mut tries = 0;
        let owned = loop {
            tries += 1;
            match Self::make(&parent) {
                // The sweep of another app looked at it before its name was in.
                Err(e) if e.kind() == ErrorKind::WouldBlock && tries < 5 => {}
                made => break made?,
            }
        };
        SWEEP.call_once(|| {
            std::thread::spawn(move || sweep(&parent));
        });
        Ok(owned)
    }
    fn make(parent: &Path) -> std::io::Result<Self> {
        let name = format!("{PREFIX}{}", uuid::Uuid::new_v4().simple());
        let path = parent.join(&name);
        #[allow(unused_mut)]
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&path)?;
        let mut owned = Self { path, lock: None };
        // The name goes in after the lock: a sweep never takes a folder that
        // is still being made.
        let mut lock = create_new_handle(&owned.path.join("owner"))?;
        lock.try_lock().map_err(std::io::Error::from)?;
        lock.write_all(name.as_bytes())?;
        owned.lock = Some(lock);
        for folder in ["refs", "info", "objects"] {
            std::fs::create_dir(owned.path.join(folder))?;
        }
        Ok(owned)
    }
}
impl Drop for Owned {
    fn drop(&mut self) {
        if !physical_folder(&self.path) {
            return;
        }
        remove_contents(&self.path);
        // While something could not be removed the name stays, so that the
        // sweep of the next start finds the folder.
        let empty = std::fs::read_dir(&self.path)
            .is_ok_and(|left| left.flatten().all(|e| e.file_name() == "owner"));
        drop(self.lock.take());
        if empty {
            let _ = std::fs::remove_file(self.path.join("owner"));
            let _ = std::fs::remove_dir(&self.path);
        }
    }
}
/// Windows refuses to move or remove a file while another program has it open,
/// often for a few milliseconds. Tried again for half a second.
pub(super) fn again<T>(act: impl Fn() -> std::io::Result<T>) -> std::io::Result<T> {
    for wait in [1, 10, 20, 40, 100, 300] {
        match act() {
            Err(e) if cfg!(windows) && [Some(5), Some(32), Some(33)].contains(&e.raw_os_error()) => {
                std::thread::sleep(Duration::from_millis(wait));
            }
            done => return done,
        }
    }
    act()
}
fn changed() -> ProjectsError {
    error("status_stale", "The workspace changed since this view was loaded. Refresh Changes and review again.")
}
/// The lock Git itself takes to write an index. Only one that was made here is
/// ever removed.
struct Lock {
    path: PathBuf,
    file: Option<File>,
    /// Until the file has become the index.
    held: bool,
}
impl Lock {
    fn take(index: &Path) -> ProjectsResult<Self> {
        let path = index.with_file_name("index.lock");
        match create_new_handle(&path) {
            Ok(file) => Ok(Self { path, file: Some(file), held: true }),
            // In the words of Git: a stopped Git, or this app, can have left it.
            Err(e) if e.kind() == ErrorKind::AlreadyExists => Err(ProjectsError::new(500, "git_command_failed", format!(
                "fatal: Unable to create '{}': File exists.\n\nAnother git process seems to be running in this repository, or the lock file may be stale",
                git_path(&path).replace(std::path::MAIN_SEPARATOR, "/"),
            ))),
            Err(e) => Err(e.into()),
        }
    }
}
impl Drop for Lock {
    fn drop(&mut self) {
        drop(self.file.take());
        if self.held {
            let _ = again(|| std::fs::remove_file(&self.path));
        }
    }
}

/// A copy of a project's index for one command, and an empty folder that can
/// stand for the project's files. A command that is stopped leaves the index
/// of the project as it was.
pub(in crate::git) struct Index {
    owned: Owned,
    at: PathBuf,
    before: Vec<u8>,
    lock: Option<Lock>,
    /// The date of the project's index when it was copied.
    pub(in crate::git) date: SystemTime,
}
impl Index {
    /// `locked`: no other Git writes the index, or commits it, until this is
    /// dropped or published.
    pub(in crate::git) fn copy(at: PathBuf, locked: bool) -> ProjectsResult<Self> {
        let lock = locked.then(|| Lock::take(&at)).transpose()?;
        let owned = Owned::create()?;
        let own = owned.path.join("index");
        let before = std::fs::read(&at)?;
        copy(&at, &own)?;
        let date = std::fs::metadata(&own)?.modified()?;
        Ok(Self { owned, at, before, lock, date })
    }
    pub(in crate::git) fn path(&self) -> PathBuf {
        self.owned.path.join("index")
    }
    pub(in crate::git) fn empty(&self) -> PathBuf {
        self.owned.path.join("info")
    }
    /// Puts the copy in the project's place with this date, under the lock of
    /// Git, unless something else changed the index meanwhile.
    pub(in crate::git) fn publish(mut self, date: SystemTime) -> ProjectsResult<()> {
        let new = std::fs::read(self.path())?;
        let mut lock = self.lock.take().map_or_else(|| Lock::take(&self.at), Ok)?;
        if let Some(mut file) = lock.file.take() {
            file.write_all(&new)?;
            file.set_permissions(std::fs::metadata(&self.at)?.permissions())?;
            file.set_modified(date)?;
        }
        if std::fs::read(&self.at)? != self.before {
            return Err(changed());
        }
        again(|| move_entry(&lock.path, &self.at))?;
        lock.held = false;
        Ok(())
    }
}
fn hexadecimal(name: &str) -> bool {
    name.bytes().all(|b| b.is_ascii_hexdigit())
}
/// Whether `path` is a folder in `top`. A link on the way is not followed and
/// not passed over in silence, so no repository is met twice.
pub(in crate::git) fn physical_inside(top: &Path, path: &str) -> ProjectsResult<bool> {
    let mut at = top.to_path_buf();
    for part in Path::new(path).components() {
        at.push(part);
        match std::fs::symlink_metadata(&at) {
            Ok(m) if codevalanche_platform::paths::is_link_or_reparse(&m) => {
                return Err(unknown("a link stands in the place of a repository inside it"));
            }
            Ok(m) if m.is_dir() => {}
            Ok(_) => return Ok(false),
            Err(e) if [ErrorKind::NotFound, ErrorKind::NotADirectory].contains(&e.kind()) => return Ok(false),
            Err(e) => return Err(e.into()),
        }
    }
    Ok(true)
}
fn physical_folder(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .is_ok_and(|m| m.is_dir() && !codevalanche_platform::paths::is_link_or_reparse(&m))
}
fn remove_contents(path: &Path) {
    if physical_folder(&path.join("info")) {
        for name in ["exclude", "attributes", "sparse-checkout", "grafts"] {
            let _ = std::fs::remove_file(path.join("info").join(name));
        }
    }
    for name in ["config", "HEAD", "index", "index.lock", "shallow"] {
        let _ = std::fs::remove_file(path.join(name));
    }
    for entry in std::fs::read_dir(path).into_iter().flatten().flatten() {
        // `sharedindex_` is one Git had not finished.
        if entry.file_name().to_string_lossy().starts_with("sharedindex") {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    let objects = path.join("objects");
    if physical_folder(&objects) {
        for folder in std::fs::read_dir(&objects).into_iter().flatten().flatten() {
            let name = folder.file_name().to_string_lossy().into_owned();
            if name.len() != 2 || !hexadecimal(&name) || !physical_folder(&folder.path()) {
                continue;
            }
            for file in std::fs::read_dir(folder.path()).into_iter().flatten().flatten() {
                let name = file.file_name().to_string_lossy().into_owned();
                if name.starts_with("tmp_obj_") || [38, 62].contains(&name.len()) && hexadecimal(&name) {
                    let _ = std::fs::remove_file(file.path());
                }
            }
            let _ = std::fs::remove_dir(folder.path());
        }
    }
    for folder in ["refs", "info", "objects"] {
        if physical_folder(&path.join(folder)) {
            let _ = std::fs::remove_dir(path.join(folder));
        }
    }
}
/// Removes what a stopped app left: a real folder with our name, holding that
/// name in a file nobody has locked. One without its name is taken only when
/// it is old, since it may be in the making. Anything else stays.
pub(in crate::git) fn sweep(parent: &Path) {
    for entry in std::fs::read_dir(parent).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        if !name.starts_with(PREFIX) || !physical_folder(&path) {
            continue;
        }
        let owner = path.join("owner");
        let old = |path: &Path| std::fs::symlink_metadata(path).ok().and_then(|m| m.modified().ok()?.elapsed().ok())
            .is_some_and(|age| age.as_secs() > 3600);
        if !std::fs::symlink_metadata(&owner).is_ok_and(|m| m.is_file()) {
            if old(&path) {
                // Only an empty folder goes.
                let _ = std::fs::remove_dir(&path);
            }
            continue;
        }
        let unnamed = old(&owner);
        let Ok(mut lock) = open_existing_for_write(&owner) else { continue };
        let mut said = String::new();
        if lock.try_lock().is_err() || lock.read_to_string(&mut said).is_err() || said != name && !(said.is_empty() && unnamed) {
            continue;
        }
        drop(Owned { path, lock: Some(lock) });
    }
}

/// `from`, with its date: Git compares the date of the index with the dates
/// of the files to find a change made in the same moment. Says whether what
/// it copied can name a repository inside this one (`may_nest`).
pub(super) fn copy(from: &Path, to: &Path) -> ProjectsResult<bool> {
    match std::fs::metadata(from) {
        Ok(m) if m.is_file() => {}
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        _ => return Err(unknown("one of its own files is not a readable file")),
    }
    let mut source = File::open(from)?;
    let modified = source.metadata()?.modified()?;
    let mut target = create_new_handle(to)?;
    // An index can be large: a piece at a time, with the end of the last one.
    let mut buffer = vec![0u8; 1 << 18];
    let (mut kept, mut nests) = (0, false);
    loop {
        crate::read_scope::check()?;
        let n = match source.read(&mut buffer[kept..]) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        };
        let end = kept + n;
        target.write_all(&buffer[kept..end])?;
        nests |= may_nest(&buffer[..end]);
        kept = end.min(3);
        buffer.copy_within(end - kept..end, 0);
    }
    target.set_modified(modified)?;
    Ok(nests)
}
/// Whether an index can name a repository inside this one: the mode of such an
/// entry, or of a folder kept as one entry.
fn may_nest(index: &[u8]) -> bool {
    index.windows(4).any(|w| w == [0, 0, 0xe0, 0] || w == [0, 0, 0x40, 0])
}
