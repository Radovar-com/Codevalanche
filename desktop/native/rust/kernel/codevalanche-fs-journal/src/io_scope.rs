//! Thread-scoped observation for journal maintenance. A writer command inherits the
//! caller's scope explicitly; unrelated requests on that thread keep the default.
use std::{
    cell::RefCell, fs, io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf}, sync::Arc,
};

pub trait Observer: Send + Sync {
    fn transfer(&self, phase: &str, path: &Path, offset: u64, write: bool, requested: usize,
        operation: &mut dyn FnMut(usize) -> io::Result<usize>) -> io::Result<usize>;
    fn replaced(&self, path: &Path);
    fn stage(&self, _temporary:&Path, _target:&Path) {}
    fn operation(&self, phase: &str, name: &'static str);
}

#[derive(Clone)]
pub struct Scope { observer: Arc<dyn Observer>, phase: String }
thread_local! { static ACTIVE: RefCell<Option<Scope>> = const { RefCell::new(None) }; }

impl Scope {
    pub fn new(observer: Arc<dyn Observer>, phase: &str) -> Self { Self { observer, phase: phase.to_owned() } }
    pub fn run<T>(scope: Option<Self>, f: impl FnOnce() -> T) -> T {
        struct Restore(Option<Scope>);
        impl Drop for Restore { fn drop(&mut self) { ACTIVE.with(|a| a.replace(self.0.take())); } }
        let _restore = Restore(ACTIVE.with(|a| a.replace(scope)));
        f()
    }
    pub fn current() -> Option<Self> { ACTIVE.with_borrow(Clone::clone) }
    pub fn phase<T>(phase: &str, f: impl FnOnce() -> T) -> T {
        let Some(mut scope) = Self::current() else { return f() };
        scope.phase = phase.to_owned();
        Self::run(Some(scope), f)
    }
    pub fn worker(&self) -> Self { Self::new(self.observer.clone(), &format!("writer.{}", self.phase)) }
}

pub fn operation(name: &'static str) {
    if let Some(scope) = Scope::current() { scope.observer.operation(&scope.phase, name); }
}

pub fn stage(temp:&Path,target:&Path) { if let Some(scope)=Scope::current() { scope.observer.stage(temp,target); } }

pub fn replaced(path: &Path) { if let Some(scope) = Scope::current() { scope.observer.replaced(path); } }

pub fn read_dir(path: impl AsRef<Path>) -> io::Result<fs::ReadDir> { operation("directory"); fs::read_dir(path) }
pub fn metadata(path: impl AsRef<Path>) -> io::Result<fs::Metadata> { operation("stat"); fs::metadata(path) }
pub fn symlink_metadata(path: impl AsRef<Path>) -> io::Result<fs::Metadata> { operation("stat"); fs::symlink_metadata(path) }
pub fn rename(from: impl AsRef<Path>, to: impl AsRef<Path>) -> io::Result<()> {
    operation("rename"); crate::atomic::move_entry(from.as_ref(), to.as_ref())?; replaced(to.as_ref()); Ok(())
}
pub fn remove_file(path: impl AsRef<Path>) -> io::Result<()> {
    operation("unlink"); fs::remove_file(&path)?; replaced(path.as_ref()); Ok(())
}

/// Wrap below any BufReader/BufWriter. An error following a short transfer
/// retains the successful byte count from each earlier system call.
pub struct Tracked<F> { file: F, position: u64, identity: Option<(PathBuf, Scope)> }

impl<F> Tracked<F> {
    pub fn new(file: F, path: &Path, position: u64) -> Self {
        Self { file, position, identity: Scope::current().map(|scope| (path.to_owned(), scope)) }
    }
    pub fn inner(&self) -> &F { &self.file }
    pub fn into_inner(self) -> F { self.file }
}
impl<F: Read> Read for Tracked<F> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let count = if let Some((path, scope)) = &self.identity {
            scope.observer.transfer(&scope.phase, path, self.position, false, buf.len(), &mut |n| self.file.read(&mut buf[..n]))
        } else { self.file.read(buf) }?;
        self.position += count as u64;
        Ok(count)
    }
}
impl<F: Write> Write for Tracked<F> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let count = if let Some((path, scope)) = &self.identity {
            scope.observer.transfer(&scope.phase, path, self.position, true, buf.len(), &mut |n| self.file.write(&buf[..n]))
        } else { self.file.write(buf) }?;
        self.position += count as u64;
        Ok(count)
    }
    fn flush(&mut self) -> io::Result<()> { self.file.flush() }
}
impl<F: Seek> Seek for Tracked<F> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        operation("seek");
        self.position = self.file.seek(pos)?;
        Ok(self.position)
    }
}
pub type File = Tracked<fs::File>;
impl File {
    pub fn open(path: impl AsRef<Path>) -> io::Result<Self> {
        operation("open");
        Ok(Self::new(fs::File::open(&path)?, path.as_ref(), 0))
    }
    pub fn metadata(&self) -> io::Result<fs::Metadata> { operation("stat"); self.file.metadata() }
    pub fn sync_all(&self) -> io::Result<()> { operation("sync"); self.file.sync_all() }
    pub fn set_len(&self, n: u64) -> io::Result<()> { operation("truncate"); self.file.set_len(n) }
}
pub fn read(path: impl AsRef<Path>) -> io::Result<Vec<u8>> {
    if Scope::current().is_none() { return fs::read(path); }
    let mut file = File::open(path)?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    Ok(bytes)
}
pub fn read_to_string(path: impl AsRef<Path>) -> io::Result<String> {
    String::from_utf8(read(path)?).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}
