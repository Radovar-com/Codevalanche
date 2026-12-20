#![cfg(test)]
// Compiled only for tests (`#[cfg(test)] mod fakes` in android/mod.rs); said here too, so the gates read it as test code.
//! A machine that is not there: the Android pane's [`Deps`], installer and host
//! as fakes, with a private SDK on disk that has exactly what the pane looks for.
use super::{
    contracts::{Failure, Frame, Result},
    deps::{Cancel, Deps, Discovery, Env, Grpc, Java, Ports, Process, Snapshot},
    service::{Acceptance, Host, Installer, Plan, Service, ServiceConfig},
};
use serde_json::Value;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Condvar, Mutex,
    },
    time::Duration,
};

pub const WHPX_USABLE: &str = "accel:\n0\nWHPX(10.0.26200) is installed and usable.\naccel";
pub const WHPX_OFF: &str = "accel:\n1\nWHPX is not installed or is not usable on this machine.\naccel";

pub struct FakeProcess {
    pid: u32,
    gone: Arc<(Mutex<bool>, Condvar)>,
}
impl Process for FakeProcess {
    fn pid(&self) -> u32 {
        self.pid
    }
    fn wait_exit(&self, limit: Option<Duration>) -> bool {
        let (lock, done) = &*self.gone;
        let mut gone = lock.lock().unwrap();
        match limit {
            None => {
                while !*gone {
                    gone = done.wait(gone).unwrap();
                }
                true
            }
            Some(limit) => *done.wait_timeout_while(gone, limit, |gone| !*gone).unwrap().0,
        }
    }
    fn kill(&self) {
        let (lock, done) = &*self.gone;
        *lock.lock().unwrap() = true;
        done.notify_all();
    }
}

#[derive(Default)]
pub struct FakeGrpc {
    pub calls: Mutex<Vec<(String, Value)>>,
}
impl Grpc for FakeGrpc {
    fn call(&self, method: &str, request: &Value, _: Option<&Cancel>) -> Result<()> {
        self.calls.lock().unwrap().push((method.to_owned(), request.clone()));
        Ok(())
    }
    fn screenshot(&self, _: &Cancel) -> Result<Frame> {
        Ok(Frame { width: 1080, height: 2400, data_base64: "iVBORw0KGgoFAKE".into(), sequence: 1 })
    }
    fn stream(&self, _: &mut dyn FnMut(Frame), cancel: &Cancel) -> Result<()> {
        while !cancel.is_set() {
            std::thread::sleep(Duration::from_millis(5));
        }
        Err(Failure::Other)
    }
    fn close(&self) {}
}

pub struct FakeDeps {
    pub accel: Mutex<String>,
    pub runs: Mutex<Vec<(String, Vec<String>)>>,
    pub spawned: Mutex<Vec<(String, Vec<String>)>>,
    pub java_asked: AtomicU64,
    pub grpc: Arc<FakeGrpc>,
    next_pid: AtomicU64,
}
impl Default for FakeDeps {
    fn default() -> Self {
        Self {
            accel: Mutex::new(WHPX_USABLE.into()),
            runs: Mutex::default(),
            spawned: Mutex::default(),
            java_asked: AtomicU64::new(0),
            grpc: Arc::default(),
            next_pid: AtomicU64::new(4100),
        }
    }
}
impl FakeDeps {
    pub fn ran(&self, needle: &str) -> bool {
        self.runs.lock().unwrap().iter().any(|(_, args)| args.iter().any(|arg| arg == needle))
    }
}
impl Deps for FakeDeps {
    fn run(&self, executable: &str, args: &[String], _: &Env, _: Option<&Cancel>, _: &str) -> Result<String> {
        self.runs.lock().unwrap().push((executable.to_owned(), args.to_vec()));
        if args.first().map(String::as_str) == Some("-accel-check") {
            return Ok(self.accel.lock().unwrap().clone());
        }
        if args.iter().any(|arg| arg == "sys.boot_completed") {
            return Ok("1".into());
        }
        Ok(String::new())
    }
    fn spawn(&self, executable: &str, args: &[String], _: &Env) -> Arc<dyn Process> {
        self.spawned.lock().unwrap().push((executable.to_owned(), args.to_vec()));
        Arc::new(FakeProcess { pid: self.next_pid.fetch_add(1, Ordering::SeqCst) as u32, gone: Arc::default() })
    }
    fn allocate(&self) -> Result<Ports> {
        Ok(Ports { console: 5554, grpc: 9000, adb: 9001 })
    }
    fn discovery(&self, pid: u32, _: u32, _: &str, _: &Cancel) -> Result<Discovery> {
        Ok(Discovery { token: "token".into(), pid })
    }
    fn verify(&self, _: &[u32], _: &Ports) -> Result<bool> {
        Ok(true)
    }
    fn connect(&self, _: u32, _: &str, _: &Path) -> Result<Arc<dyn Grpc>> {
        Ok(self.grpc.clone())
    }
    fn free_bytes(&self, _: &Path) -> Result<u64> {
        Ok(1 << 40)
    }
    fn java(&self, _: &Cancel) -> Result<Option<Java>> {
        self.java_asked.fetch_add(1, Ordering::SeqCst);
        Ok(None)
    }
    fn private_directory(&self, directory: &Path) -> Result<()> {
        std::fs::create_dir_all(directory).map_err(|_| Failure::Other)
    }
    fn sleep(&self, _: f64, _: Option<&Cancel>) -> Result<()> {
        Ok(())
    }
    fn snapshot_apk(&self, root: &Path, _: &Path, apk: &str, _: &Path, _: &Cancel) -> Result<Snapshot> {
        let file = root.join(apk);
        if !file.is_file() {
            return Err(Failure::new("apk"));
        }
        Ok(Snapshot { file, dispose: Box::new(|| {}) })
    }
}

pub struct NoInstaller;
impl Installer for NoInstaller {
    fn plan(&self, _: &Path, _: Option<&Cancel>) -> Result<Plan> {
        Err(Failure::new("catalogue"))
    }
    fn install(&self, _: &Plan, _: &Acceptance, _: &dyn Fn(&str, u64, u64), _: &Cancel) -> Result<()> {
        Err(Failure::new("download"))
    }
}

pub struct FakeHost {
    pub roots: HashMap<String, PathBuf>,
    pub clock: AtomicU64,
}
impl Host for FakeHost {
    fn workspace_root(&self, _: &str, _: &str, workspace_id: &str) -> Option<String> {
        self.roots.get(workspace_id).map(|root| root.to_string_lossy().into_owned())
    }
    fn now_ms(&self) -> u64 {
        self.clock.fetch_add(1, Ordering::SeqCst)
    }
}

/// An SDK with an emulator, adb and the images named (`android-35;google_apis;x86_64`).
pub fn write_sdk(root: &Path, images: &[&str]) {
    let suffix = if cfg!(windows) { ".exe" } else { "" };
    for tool in [format!("emulator/emulator{suffix}"), format!("platform-tools/adb{suffix}")] {
        let path = root.join(tool);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        codevalanche_fs_journal::atomic::write_scratch_file(&path, b"").unwrap();
    }
    for image in images {
        let path = image.split(';').fold(root.join("system-images"), |path, part| path.join(part)).join("source.properties");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        codevalanche_fs_journal::atomic::write_scratch_file(&path, b"Pkg.Revision=1\n").unwrap();
    }
}

pub struct World {
    pub dir: tempfile::TempDir,
    pub deps: Arc<FakeDeps>,
    pub service: Arc<Service>,
}
impl World {
    pub fn project(&self, workspace: &str) -> PathBuf {
        self.dir.path().join("projects").join(workspace)
    }
}

/// A profile whose private SDK holds `images` (none: no SDK at all), and the
/// projects `web` (a static page) and `mobile` (an Expo app).
pub fn world(images: Option<&[&str]>) -> World {
    let dir = tempfile::tempdir().unwrap();
    let profile = dir.path().join("profile").join("android");
    if let Some(images) = images {
        write_sdk(&profile.join("sdk"), images);
    }
    let mut roots = HashMap::new();
    for (name, file, body) in [("web", "index.html", "<!doctype html>"), ("mobile", "app.json", r#"{"expo":{"name":"demo"}}"#)] {
        let root = dir.path().join("projects").join(name);
        std::fs::create_dir_all(&root).unwrap();
        codevalanche_fs_journal::atomic::write_scratch_file(&root.join(file), body.as_bytes()).unwrap();
        roots.insert(name.to_owned(), root);
    }
    let deps = Arc::new(FakeDeps::default());
    let service = Service::new(
        deps.clone(),
        Arc::new(NoInstaller),
        Arc::new(FakeHost { roots, clock: AtomicU64::new(1_000) }),
        ServiceConfig { root: profile, env: HashMap::new(), base_env: Env::new(), home: dir.path().join("home"), windows: cfg!(windows), arm64: false },
    );
    World { dir, deps, service }
}
