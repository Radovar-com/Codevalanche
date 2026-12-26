//! Owned Whisper process handles; no request can nominate an external PID.
use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use codevalanche_loopback_http::port_owner::{self, Ownership};
use rand::{rngs::OsRng, RngCore};
use std::{
    io::Read,
    net::TcpListener,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::Instant,
};
#[path = "process_path.rs"]
mod best_path;
#[path = "process_sockets.rs"]
mod sockets;
/// How long an engine that gave up its port may take to finish exiting.
const EXIT_GRACE: Duration = Duration::from_secs(1);
/// A start somebody called off: Stop, or the host retired.
const START_CANCELED: &str = "The local speech engine start was canceled.";
#[derive(Default)]
struct StopCompletion {
    active: Mutex<bool>,
    completed: Condvar,
}
struct StopPermit<'a>(&'a StopCompletion);
impl StopCompletion {
    fn enter(&self) -> StopPermit<'_> {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        while *active {
            active = self
                .completed
                .wait(active)
                .unwrap_or_else(|e| e.into_inner());
        }
        *active = true;
        // This permit records in-progress cleanup; it holds no mutex during I/O.
        StopPermit(self)
    }
}
impl Drop for StopPermit<'_> {
    fn drop(&mut self) {
        *self.0.active.lock().unwrap_or_else(|e| e.into_inner()) = false;
        self.0.completed.notify_all();
    }
}
#[derive(Clone)]
pub struct Running {
    pub pid: u32,
    pub port: u16,
    pub base_url: String,
    pub model_id: String,
    pub engine: Value,
}
/// Whether the spawned process is the only holder of its listening port.
fn holds_port(info: &Running) -> bool {
    port_owner::ownership(info.pid, info.port).is_owned()
}
struct Owned {
    child: Mutex<Child>,
    info: Running,
    capture: Arc<Mutex<String>>,
    ready: AtomicBool,
    published: AtomicBool,
    engine: Mutex<Value>,
    stopped: AtomicBool,
    stop_completion: StopCompletion,
    stop_ms: u64,
    private_key: String,
    #[cfg(windows)]
    job: JobObject,
}
impl Owned {
    fn alive(&self) -> bool {
        self.child
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .try_wait()
            .ok()
            .is_some_and(|v| v.is_none())
    }
    /// Whether the process ends without being asked, within `limit`.
    fn exits_by_itself(&self, limit: Duration) -> bool {
        let start = Instant::now();
        while self.alive() {
            if start.elapsed() >= limit {
                return false;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        true
    }
    fn stop(&self) -> Result<()> {
        let _completion = self.stop_completion.enter();
        // This flag is a cancellation request, never proof that exit completed.
        self.stopped.store(true, Ordering::Release);
        #[cfg(test)]
        tests::before_kill(self.info.pid);
        #[cfg(windows)]
        self.job.terminate();
        let mut child = self.child.lock().unwrap_or_else(|e| e.into_inner());
        if child.try_wait()?.is_some() {
            return Ok(());
        }
        let _ = child.kill();
        let start = Instant::now();
        while start.elapsed() < Duration::from_millis(self.stop_ms) {
            if child.try_wait()?.is_some() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        Err(refusal(
            "engine-start-failed",
            format!(
                "The local speech engine (process {}) did not stop within {}ms.",
                self.info.pid, self.stop_ms
            ),
        ))
    }
    fn output(&self) -> String {
        let mut text = self
            .capture
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .replace(&self.private_key, "[private-key]");
        for length in (8..self.private_key.len()).rev() {
            if text.ends_with(&self.private_key[..length]) {
                text.truncate(text.len() - length);
                text.push_str("[private-key]");
                break;
            }
        }
        text
    }
}
impl Drop for Owned {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}
pub struct ProcessHost {
    config: Arc<VoiceConfig>,
    current: Mutex<Option<Arc<Owned>>>,
    last_gpu: Mutex<Option<(String, String, Arc<Owned>)>>,
    retired: AtomicBool,
    stop_completion: StopCompletion,
}
impl ProcessHost {
    pub fn new(config: Arc<VoiceConfig>) -> Self {
        Self {
            config,
            current: Mutex::new(None),
            last_gpu: Mutex::new(None),
            retired: AtomicBool::new(false),
            stop_completion: StopCompletion::default(),
        }
    }
    pub(super) fn retire(&self) -> Result<()> {
        self.retired.store(true, Ordering::Release);
        let starting = self
            .current
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .filter(|owned| !owned.published.load(Ordering::Acquire))
            .cloned();
        if let Some(owned) = starting {
            owned.stop()?;
        }
        Ok(())
    }
    pub fn running(&self) -> Option<Running> {
        let mut current = self.current.lock().unwrap_or_else(|e| e.into_inner());
        let Some(owned) = current.as_ref() else {
            return None;
        };
        if !owned.alive() {
            current.take();
            return None;
        }
        // The access key travels in this URL: it is handed out only while the
        // process this host spawned still holds the listening socket.
        if owned.published.load(Ordering::Acquire) && !holds_port(&owned.info) {
            if let Some(owned) = current.take() {
                // A process that is exiting loses its port a moment before it is
                // gone. Stopped in that moment, its crash would pass for a stop
                // somebody asked for, and the GPU would be tried again.
                if !owned.exits_by_itself(EXIT_GRACE) {
                    let _ = owned.stop();
                }
            }
            return None;
        }
        owned.published.load(Ordering::Acquire).then(|| {
            let mut info = owned.info.clone();
            info.engine = owned
                .engine
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            info
        })
    }
    pub fn stop(&self) -> Result<bool> {
        let _completion = self.stop_completion.enter();
        let owned = self
            .current
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(owned) = owned {
            if let Err(error) = owned.stop() {
                // Retain this exact handle for a cleanup retry. Spawn registration
                // shares the completion gate, so it cannot replace it meanwhile.
                *self.current.lock().unwrap_or_else(|e| e.into_inner()) = Some(owned);
                return Err(error);
            }
            Ok(true)
        } else {
            Ok(false)
        }
    }
    pub fn executable(&self) -> Result<PathBuf> {
        let Some(package) = &self.config.whisper_package else {
            return Err(refusal("engine-unavailable", no_binary_message()));
        };
        verify_package(package)?;
        Ok(package.executable.clone())
    }
    pub fn start(
        &self,
        exe: &Path,
        model: &Path,
        id: &str,
        cancel: &AtomicBool,
    ) -> Result<Running> {
        if self.retired.load(Ordering::Acquire) {
            return Err(retired_error());
        }
        best_path::start(self, exe, model, id, cancel)
    }
    fn spawn(
        &self,
        exe: &Path,
        model: &Path,
        id: &str,
        cancel: &AtomicBool,
        extra: &[String],
        environment: &BTreeMap<String, String>,
    ) -> Result<Arc<Owned>> {
        if self.retired.load(Ordering::Acquire) || cancel.load(Ordering::Acquire) {
            return Err(refusal("engine-start-failed", START_CANCELED));
        }
        if !exe.is_absolute() || !model.is_absolute() {
            return Err(refusal(
                "engine-start-failed",
                "The local speech engine requires absolute executable and model paths.",
            ));
        }
        let mut bytes = [0u8; 32];
        OsRng.fill_bytes(&mut bytes);
        let key = URL_SAFE_NO_PAD.encode(bytes);
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let port = listener.local_addr()?.port();
        drop(listener);
        let argv = build_argv(
            model,
            "127.0.0.1",
            port,
            &key,
            self.config.engine_options.logical_processors,
            self.config.engine_options.vad_model.as_deref(),
            extra,
        )?;
        let environment = environment_checked(environment)?;
        let mut command = Command::new(exe);
        command
            .args(&argv)
            .env_clear()
            .envs(environment)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(parent) = exe.parent() {
            command.current_dir(parent);
        }
        codevalanche_platform::launch::hide_console(&mut command);
        let publication = self.stop_completion.enter();
        if self.retired.load(Ordering::Acquire) || cancel.load(Ordering::Acquire) {
            return Err(refusal("engine-start-failed", START_CANCELED));
        }
        let mut child = command.spawn().map_err(|e| {
            refusal(
                "engine-start-failed",
                format!(
                    "The local speech engine could not be started from \"{}\": {e}",
                    exe.display()
                ),
            )
        })?;
        let capture = Arc::new(Mutex::new(String::new()));
        for pipe in [
            child
                .stdout
                .take()
                .map(|p| Box::new(p) as Box<dyn Read + Send>),
            child
                .stderr
                .take()
                .map(|p| Box::new(p) as Box<dyn Read + Send>),
        ]
        .into_iter()
        .flatten()
        {
            let capture = capture.clone();
            let key = key.clone();
            std::thread::spawn(move || {
                let mut pipe = pipe;
                let mut buffer = [0u8; 1024];
                loop {
                    let count = match pipe.read(&mut buffer) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    let text =
                        String::from_utf8_lossy(&buffer[..count]).replace(&key, "[private-key]");
                    let mut out = capture.lock().unwrap_or_else(|e| e.into_inner());
                    let left = 4096usize.saturating_sub(out.encode_utf16().count());
                    if left > 0 {
                        let mut n = 0;
                        out.extend(text.chars().take_while(|c| {
                            n += c.len_utf16();
                            n <= left
                        }));
                    }
                }
            });
        }
        #[cfg(windows)]
        let job = match JobObject::attach(&child) {
            Ok(job) => job,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
        };
        let owned = Arc::new(Owned {
            info: Running {
                pid: child.id(),
                port,
                base_url: format!("http://127.0.0.1:{port}/_k/{key}/v1"),
                model_id: id.into(),
                engine: Value::Null,
            },
            child: Mutex::new(child),
            capture,
            ready: AtomicBool::new(false),
            published: AtomicBool::new(false),
            engine: Mutex::new(Value::Null),
            stopped: AtomicBool::new(false),
            stop_completion: StopCompletion::default(),
            stop_ms: self.config.engine_options.stop_timeout_ms,
            private_key: key,
            #[cfg(windows)]
            job,
        });
        *self.current.lock().unwrap_or_else(|e| e.into_inner()) = Some(owned.clone());
        drop(publication);
        let started = Instant::now();
        let timeout = Duration::from_millis(self.config.engine_options.readiness_timeout_ms);
        while started.elapsed() < timeout {
            if cancel.load(Ordering::Acquire)
                || self.retired.load(Ordering::Acquire)
                || owned.stopped.load(Ordering::Acquire)
            {
                let _ = owned.stop();
                return Err(refusal("engine-start-failed", START_CANCELED));
            }
            if !owned.alive() {
                let status = owned
                    .child
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .try_wait()?
                    .and_then(|s| s.code())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| "null".into());
                return Err(refusal("engine-start-failed",format!("The local speech engine exited during startup (code {status}, signal null): {}",if owned.output().trim().is_empty(){"no output".into()}else{owned.output().trim().to_string()})));
            }
            // The access key is part of the probe's URL: nothing is sent until
            // the process this host spawned is the one holding the port. A
            // port someone else holds ends the start, never a probe.
            match port_owner::ownership(owned.info.pid, port) {
                Ownership::Owned => {}
                Ownership::NotListening => {
                    std::thread::sleep(Duration::from_millis(self.config.engine_options.poll_ms.max(1)));
                    continue;
                }
                Ownership::Foreign | Ownership::Unobservable => {
                    let _ = owned.stop();
                    return Err(refusal(
                        "engine-start-failed",
                        format!("The speech engine (process {}) does not hold port {port}, so nothing was sent to it.", owned.info.pid),
                    ));
                }
            }
            if transport::probe(
                &format!("{}/", owned.info.base_url),
                Duration::from_secs(2).min(timeout.saturating_sub(started.elapsed())),
                cancel,
            )
            .unwrap_or(false)
            {
                if owned.stopped.load(Ordering::Acquire) || !owned.alive() {
                    continue;
                }
                if let Err(e) = sockets::assert_loopback(owned.info.pid, port) {
                    let _ = owned.stop();
                    return Err(e);
                }
                owned.ready.store(true, Ordering::Release);
                return Ok(owned);
            }
            std::thread::sleep(Duration::from_millis(
                self.config.engine_options.poll_ms.max(1),
            ));
        }
        let _ = owned.stop();
        Err(refusal(
            "engine-start-failed",
            format!(
                "The local speech engine did not become ready within {}ms: {}",
                self.config.engine_options.readiness_timeout_ms,
                if owned.output().trim().is_empty() {
                    "no output".into()
                } else {
                    owned.output().trim().to_string()
                }
            ),
        ))
    }
}
pub fn validate_operator(base: &str) -> Result<()> {
    let url = url::Url::parse(base).map_err(|_| {
        refusal(
            "engine-unavailable",
            "The configured local speech endpoint is not a literal loopback HTTP URL.",
        )
    })?;
    let host = url.host_str().unwrap_or("").trim_matches(['[', ']']);
    if url.scheme() != "http"
        || !url.username().is_empty()
        || url.password().is_some()
        || host.parse::<std::net::IpAddr>().is_err_and(|_| true)
        || !host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
    {
        return Err(refusal("engine-unavailable","The configured local speech endpoint is refused because it is not a literal loopback HTTP URL."));
    }
    Ok(())
}
pub fn build_argv(
    model: &Path,
    host: &str,
    port: u16,
    key: &str,
    logical: usize,
    vad: Option<&Path>,
    extra: &[String],
) -> Result<Vec<String>> {
    if !model.is_absolute() {
        return Err(refusal("engine-start-failed",format!("The local speech engine requires an absolute model path; \"{}\" is relative and is refused. A relative path resolves against whatever working directory the process happened to inherit.",model.display())));
    }
    if host
        .parse::<std::net::IpAddr>()
        .ok()
        .is_none_or(|ip| !ip.is_loopback())
        || port == 0
    {
        return Err(refusal(
            "engine-start-failed",
            "Voice engine may only bind a loopback address before process start.",
        ));
    }
    if key.len() != 43
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(refusal(
            "engine-start-failed",
            "The local speech engine's access key must be a fresh 256-bit base64url key.",
        ));
    }
    let threads = logical.saturating_sub(2).clamp(2, 16);
    let mut argv = vec![
        "--model".into(),
        model.to_string_lossy().into_owned(),
        "--host".into(),
        host.into(),
        "--port".into(),
        port.to_string(),
        "--request-path".into(),
        format!("/_k/{key}/v1/audio"),
        "--inference-path".into(),
        "/transcriptions".into(),
        "--language".into(),
        "auto".into(),
        "--threads".into(),
        threads.to_string(),
    ];
    if let Some(vad) = vad {
        if !vad.is_absolute() {
            return Err(refusal(
                "engine-start-failed",
                "The speech engine's VAD model path must be absolute.",
            ));
        }
        argv.extend([
            "--vad".into(),
            "--vad-model".into(),
            vad.to_string_lossy().into_owned(),
        ]);
    }
    for token in extra {
        let flag = token.split('=').next().unwrap_or("");
        if [
            "--model",
            "-m",
            "--host",
            "--port",
            "--request-path",
            "--inference-path",
            "--threads",
            "-t",
            "--language",
            "-l",
            "--translate",
            "-tr",
        ]
        .contains(&flag)
        {
            return Err(refusal("engine-start-failed",format!("\"{flag}\" is set by Codevalanche and may not be declared again; an argv that declares it twice leaves the bind address, the port or the weights to the engine's own parser to disambiguate.")));
        }
        argv.push(token.clone())
    }
    Ok(argv)
}
pub fn environment_checked(
    environment: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>> {
    const NAMES: &[&str] = &[
        "CUDA_VISIBLE_DEVICES",
        "GGML_VK_VISIBLE_DEVICES",
        "HIP_VISIBLE_DEVICES",
        "NUMBER_OF_PROCESSORS",
        "PATH",
        "SystemRoot",
        "TEMP",
        "TMP",
        "windir",
        "GGML_BACKEND_PATH",
    ];
    let mut result = BTreeMap::new();
    for (name, value) in environment {
        let canonical=NAMES.iter().find(|allowed|allowed.eq_ignore_ascii_case(name.trim())).ok_or_else(||refusal("engine-start-failed",format!("The local speech engine may not be handed the environment variable \"{name}\"; only {} may be declared for it.",NAMES.join(", "))))?;
        result.insert((*canonical).into(), value.clone());
    }
    Ok(result)
}
fn no_binary_message() -> String {
    format!("Codevalanche cannot start the local speech engine: no whisper server executable is configured and none is packaged with this build. Set CODEVALANCHE_VOICE_WHISPER_SERVER to its absolute path, or run a build that ships resources/runtime/whisper-server. Candidates, in resolution order:\n  - [env] $CODEVALANCHE_VOICE_WHISPER_SERVER: not set\n  - [packaged] {}: this process has no packaged resources path",PathBuf::from("<resourcesPath>").join("runtime").join("whisper-server").join(codevalanche_platform::executable!("whisper-server")).display())
}
fn verify_package(package: &super::super::WhisperPackage) -> Result<()> {
    if !package.executable.is_absolute() || !package.manifest.is_absolute() {
        return Err(refusal(
            "engine-unavailable",
            "The packaged speech runtime and its manifest must use absolute paths.",
        ));
    }
    let root = package
        .manifest
        .parent()
        .ok_or_else(|| refusal("engine-unavailable", "Invalid speech package root."))?;
    let name = codevalanche_platform::executable!("whisper-server");
    let manifest:Value=serde_json::from_slice(&std::fs::read(&package.manifest).map_err(|e|refusal("engine-unavailable",format!("Codevalanche refused the packaged speech runtime because its manifest could not be read: {e}")))?).map_err(|e|refusal("engine-unavailable",format!("Codevalanche refused the packaged speech runtime because its manifest could not be read: {e}")))?;
    let files=manifest["files"].as_object().filter(|_|manifest["schema"]=="codevalanche.whisper-server.package@1"&&manifest["exeFile"]==name&&manifest["exeSha256"].is_string()).ok_or_else(||refusal("engine-unavailable","Codevalanche refused the packaged speech runtime because its manifest shape is invalid."))?;
    let expected = root.join(name).canonicalize()?;
    let actual = package.executable.canonicalize()?;
    let same = if cfg!(windows) {
        expected
            .to_string_lossy()
            .eq_ignore_ascii_case(&actual.to_string_lossy())
    } else {
        expected == actual
    };
    if !same {
        return Err(refusal("engine-unavailable","Codevalanche refused the packaged speech runtime because its executable is not manifest-bound."));
    }
    if files.get(name) != manifest.get("exeSha256") {
        return Err(refusal("engine-unavailable","Codevalanche refused the packaged speech runtime because its executable hash is inconsistent."));
    }
    for (name, digest) in files {
        if name.is_empty()
            || name.contains(['/', '\\'])
            || matches!(name.as_str(), "." | "..")
            || digest.as_str().is_none_or(|s| {
                s.len() != 64
                    || !s
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
        {
            return Err(refusal("engine-unavailable","Codevalanche refused the packaged speech runtime because a manifest file entry is invalid."));
        }
        let path = fs::path(root, name, false)?;
        let meta = std::fs::symlink_metadata(&path)?;
        if !fs::verified(root, name, meta.len(), digest.as_str().unwrap())? {
            return Err(refusal("engine-unavailable",format!("Codevalanche refused the packaged speech runtime because {name} failed its hash check.")));
        }
    }
    Ok(())
}
#[cfg(windows)]
struct JobObject(windows_sys::Win32::Foundation::HANDLE);
#[cfg(windows)]
unsafe impl Send for JobObject {}
#[cfg(windows)]
unsafe impl Sync for JobObject {}
#[cfg(windows)]
impl JobObject {
    fn attach(child: &Child) -> Result<Self> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::{Foundation::CloseHandle, System::JobObjects::*};
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err(std::io::Error::last_os_error().into());
            }
            let mut limits = std::mem::zeroed::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as _,
                std::mem::size_of_val(&limits) as u32,
            ) == 0
                || AssignProcessToJobObject(job, child.as_raw_handle() as _) == 0
            {
                let error = std::io::Error::last_os_error();
                CloseHandle(job);
                return Err(error.into());
            }
            Ok(Self(job))
        }
    }
    fn terminate(&self) {
        unsafe {
            windows_sys::Win32::System::JobObjects::TerminateJobObject(self.0, 1);
        }
    }
}
#[cfg(windows)]
impl Drop for JobObject {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

#[cfg(test)]
#[path = "../../../../../../tests/voice/fn4-voice-engine-process-lifecycle.rs"]
mod tests;

#[cfg(test)]
mod ownership_tests {
    use super::{holds_port, Running};
    use std::net::TcpListener;

    fn running(pid: u32, port: u16) -> Running {
        Running { pid, port, base_url: String::new(), model_id: String::new(), engine: serde_json::Value::Null }
    }

    /// The access-key URL is handed out only while the spawned pid is the one
    /// holding the port: a program that took the port gets nothing.
    #[test]
    fn the_key_url_goes_only_to_the_process_that_holds_the_port() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(holds_port(&running(std::process::id(), port)), "the holder is the listener's own pid");
        // A real, different process (a bare pid+1 can be one of this process's own threads).
        let mut other = std::process::Command::new("sleep").arg("30").spawn().expect("a second process");
        assert!(!holds_port(&running(other.id(), port)), "another process does not hold this port");
        let _ = other.kill();
        let _ = other.wait();
        drop(listener);
        assert!(!holds_port(&running(std::process::id(), port)), "nobody holds a port nobody listens on");
    }
}
