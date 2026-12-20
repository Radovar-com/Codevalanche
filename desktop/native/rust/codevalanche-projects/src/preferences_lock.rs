//! The same heartbeat directory protocol used by the retained Settings writer.
use crate::{fs, ProjectsError, ProjectsResult};
use codevalanche_fs_journal::lock::{try_acquire_directory, DirectoryLockGuard};
use std::{
    path::Path,
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
pub struct SettingsLease {
    guard: Arc<Mutex<Option<DirectoryLockGuard>>>,
    stop: Option<mpsc::Sender<()>>,
    worker: Option<std::thread::JoinHandle<()>>,
    failure: Arc<Mutex<Option<String>>>,
}
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
impl SettingsLease {
    pub fn acquire(path: &Path) -> ProjectsResult<Self> {
        fs::assert_physical_directory(path.parent().unwrap())?;
        let started = Instant::now();
        let guard = loop {
            match try_acquire_directory(path, now(), 30_000)
                .map_err(|e| ProjectsError::new(500, "settings_write_failed", e.to_string()))?
            {
                Some(g) => break g,
                None => {
                    if started.elapsed() >= Duration::from_secs(15) {
                        return Err(ProjectsError::new(
                            409,
                            "settings_write_busy",
                            "settings_write_busy",
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
        };
        let guard = Arc::new(Mutex::new(Some(guard)));
        let failure = Arc::new(Mutex::new(None));
        let (sender, receiver) = mpsc::channel();
        let (g, f) = (guard.clone(), failure.clone());
        let worker = std::thread::spawn(move || loop {
            if receiver.recv_timeout(Duration::from_secs(10))
                != Err(mpsc::RecvTimeoutError::Timeout)
            {
                break;
            }
            if let Some(g) = g.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                if let Err(e) = g.heartbeat(now()) {
                    *f.lock().unwrap_or_else(|e| e.into_inner()) = Some(e.to_string());
                    break;
                }
            }
        });
        Ok(Self {
            guard,
            stop: Some(sender),
            worker: Some(worker),
            failure,
        })
    }
    pub fn check(&self) -> ProjectsResult<()> {
        if let Some(e) = self
            .failure
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        {
            return Err(ProjectsError::new(500, "settings_write_compromised", e));
        }
        Ok(())
    }
}
impl Drop for SettingsLease {
    fn drop(&mut self) {
        if let Some(s) = self.stop.take() {
            let _ = s.send(());
        }
        if let Some(t) = self.worker.take() {
            let _ = t.join();
        }
        if let Some(g) = self.guard.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = g.release();
        }
    }
}
