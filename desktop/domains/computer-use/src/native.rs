//! One lazy native dispatch thread. Windows COM objects are created and dropped on it.
use crate::model::*;
use codevalanche_computer_use_host::{
    ComputerUseBackend, ComputerUseGrantStore, ComputerUseHost, NativeControl, run_ndjson,
};
use codevalanche_computer_use_protocol::*;
use std::{
    io::Cursor,
    path::PathBuf,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc,
    },
    time::Duration,
};

type EventListener = Arc<dyn Fn(ComputerUseResponse) + Send + Sync>;
type Factory = Box<dyn FnOnce() -> Result<Box<dyn Driver>> + Send>;
trait Driver {
    fn control(&self) -> NativeControl;
    /// Entries left out of the last answer because they could not be read.
    fn skipped(&self) -> usize;
    fn request(
        &mut self,
        envelope: RequestEnvelope,
    ) -> Result<(ResponseEnvelope, Vec<ComputerUseResponse>)>;
    fn poll(&mut self) -> Vec<ComputerUseResponse>;
    fn shutdown(&mut self);
}
/// The host, and how many unreadable entries the last answer left out.
struct HostDriver<B: ComputerUseBackend>(ComputerUseHost<B>, usize);
impl<B: ComputerUseBackend> Driver for HostDriver<B> {
    fn control(&self) -> NativeControl {
        self.0.control_port()
    }
    fn skipped(&self) -> usize {
        self.1
    }
    fn request(
        &mut self,
        envelope: RequestEnvelope,
    ) -> Result<(ResponseEnvelope, Vec<ComputerUseResponse>)> {
        // Reuse the native library's canonical owner checks and policy receipts.
        // These memory buffers never cross a process or language boundary.
        let id = envelope.request_id.clone();
        let mut bytes = serde_json::to_vec(&envelope).map_err(|_| {
            error(
                ComputerUseErrorCode::RequestInvalid,
                "computer_use_request_invalid",
            )
        })?;
        bytes.push(b'\n');
        let mut output = Vec::new();
        run_ndjson(Cursor::new(bytes), &mut output, &mut self.0).map_err(|_| {
            error(
                ComputerUseErrorCode::Unavailable,
                "computer_use_native_dispatch_failed",
            )
        })?;
        let mut reply = None;
        let mut events = Vec::new();
        let mut skipped = 0;
        for line in output.split(|v| *v == b'\n').filter(|s| !s.is_empty()) {
            let Some((frame, dropped)) = read_frame(line) else {
                // A host event nobody waits for is dropped alone; the reply
                // itself must be readable.
                if frame_request_id(line).as_deref() == Some(id.as_str()) {
                    return Err(error(
                        ComputerUseErrorCode::Unavailable,
                        "computer_use_native_response_invalid",
                    ));
                }
                skipped += 1;
                continue;
            };
            skipped += dropped;
            if frame.request_id == id {
                reply = Some(frame)
            } else {
                events.push(frame.response)
            }
        }
        self.1 = skipped;
        reply.map(|r| (r, events)).ok_or_else(|| {
            error(
                ComputerUseErrorCode::Unavailable,
                "computer_use_native_response_missing",
            )
        })
    }
    fn poll(&mut self) -> Vec<ComputerUseResponse> {
        self.0.poll_emergency_stop();
        self.0.take_host_events()
    }
    fn shutdown(&mut self) {
        let _ = self.0.try_shutdown();
    }
}
struct Command {
    envelope: RequestEnvelope,
    admission: Arc<AtomicBool>,
    reply: mpsc::SyncSender<Result<ResponseEnvelope>>,
}
struct Inner {
    factory: Mutex<Option<Factory>>,
    sender: Mutex<Option<mpsc::Sender<Command>>>,
    control: OnceLock<NativeControl>,
    listener: Mutex<Option<EventListener>>,
    skipped: AtomicUsize,
    timeout: Duration,
}
#[derive(Clone)]
pub struct NativeHost(Arc<Inner>);
impl NativeHost {
    /// The factory runs at first enabled request, on the permanent native thread.
    pub fn with_backend<B: ComputerUseBackend + 'static>(
        factory: impl FnOnce() -> Result<ComputerUseHost<B>> + Send + 'static,
    ) -> Self {
        Self(Arc::new(Inner {
            factory: Mutex::new(Some(Box::new(move || Ok(Box::new(HostDriver(factory()?, 0)))))),
            sender: Mutex::new(None),
            control: OnceLock::new(),
            listener: Mutex::new(None),
            skipped: AtomicUsize::new(0),
            timeout: Duration::from_secs(30),
        }))
    }
    #[cfg(windows)]
    pub fn windows(grants_path: PathBuf, lease_root: PathBuf) -> Self {
        Self::with_backend(move || {
            let backend = codevalanche_computer_use_host::WindowsBackend::new()?;
            let port = backend.control_port();
            let store = ComputerUseGrantStore::load(grants_path)?;
            Ok(ComputerUseHost::new(backend, store)
                .with_lease_root(lease_root)
                .with_control_port(port))
        })
    }
    /// macOS: the same in-process host the packaged host executable runs
    /// there (`codevalanche-computer-use-host` main: `MacosBackend`, the
    /// grant store and the lease root, no priority control pipe).
    #[cfg(target_os = "macos")]
    pub fn windows(grants_path: PathBuf, lease_root: PathBuf) -> Self {
        Self::with_backend(move || {
            let backend = codevalanche_computer_use_host::MacosBackend::new()?;
            let store = ComputerUseGrantStore::load(grants_path)?;
            Ok(ComputerUseHost::new(backend, store).with_lease_root(lease_root))
        })
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    pub fn windows(_grants_path: PathBuf, _lease_root: PathBuf) -> Self {
        Self::with_backend(move || {
            Ok(ComputerUseHost::new(
                codevalanche_computer_use_host::UnavailableBackend::new(),
                ComputerUseGrantStore::empty(PathBuf::new()),
            ))
        })
    }
    pub fn control(&self) -> Option<NativeControl> {
        self.0.control.get().cloned()
    }
    /// How many windows, apps or host events the last answer left out
    /// because they could not be read back (each one is skipped alone).
    pub fn take_skipped_entries(&self) -> usize {
        self.0.skipped.swap(0, Ordering::AcqRel)
    }
    pub fn is_started(&self) -> bool {
        self.0.control.get().is_some()
    }
    /// Set before sharing this host with its runtime.
    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        if let Some(inner) = Arc::get_mut(&mut self.0) {
            inner.timeout = timeout.max(Duration::from_millis(1));
        }
        self
    }
    pub(crate) fn on_event(&self, listener: EventListener) {
        *self.0.listener.lock().unwrap_or_else(|e| e.into_inner()) = Some(listener);
    }
    pub(crate) fn request(
        &self,
        envelope: RequestEnvelope,
        admission: Arc<AtomicBool>,
    ) -> Result<ResponseEnvelope> {
        let sender = {
            let mut slot = self.0.sender.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(sender) = slot.as_ref() {
                sender.clone()
            } else {
                let factory = self
                    .0
                    .factory
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take()
                    .ok_or_else(|| {
                        error(
                            ComputerUseErrorCode::Unavailable,
                            "computer_use_native_host_unavailable",
                        )
                    })?;
                let (sender, receiver) = mpsc::channel::<Command>();
                let inner = Arc::downgrade(&self.0);
                std::thread::Builder::new()
                    .name("computer-use-native".into())
                    .spawn(move || {
                        let mut driver = match factory() {
                            Ok(driver) => driver,
                            Err(e) => {
                                if let Ok(command) = receiver.recv() {
                                    let _ = command.reply.send(Err(e));
                                }
                                return;
                            }
                        };
                        if let Some(inner) = inner.upgrade() {
                            let _ = inner.control.set(driver.control());
                        }
                        loop {
                            match receiver.recv_timeout(Duration::from_millis(40)) {
                                Ok(command) => {
                                    if !command.admission.load(Ordering::Acquire) {
                                        let _ = command.reply.send(Err(error(
                                            ComputerUseErrorCode::Interrupted,
                                            "computer_use_admission_retired",
                                        )));
                                        continue;
                                    }
                                    let answer = driver.request(command.envelope);
                                    if let Some(inner) = inner.upgrade() {
                                        inner.skipped.store(driver.skipped(), Ordering::Release);
                                    }
                                    match answer {
                                        Ok((reply, events)) => {
                                            deliver(&inner, events);
                                            let _ = command.reply.send(Ok(reply));
                                        }
                                        Err(e) => {
                                            let _ = command.reply.send(Err(e));
                                        }
                                    }
                                }
                                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                                Err(mpsc::RecvTimeoutError::Timeout) => {}
                            }
                            deliver(&inner, driver.poll());
                        }
                        driver.shutdown();
                    })
                    .map_err(|_| {
                        error(
                            ComputerUseErrorCode::Unavailable,
                            "computer_use_native_thread_unavailable",
                        )
                    })?;
                *slot = Some(sender.clone());
                sender
            }
        };
        let (reply, receiver) = mpsc::sync_channel(1);
        sender
            .send(Command {
                envelope,
                admission,
                reply,
            })
            .map_err(|_| {
                error(
                    ComputerUseErrorCode::Unavailable,
                    "computer_use_native_host_exited",
                )
            })?;
        receiver.recv_timeout(self.0.timeout).map_err(|_| {
            error(
                ComputerUseErrorCode::Unavailable,
                "computer_use_native_outcome_unknown",
            )
        })?
    }
}
fn deliver(inner: &std::sync::Weak<Inner>, events: Vec<ComputerUseResponse>) {
    let listener = inner
        .upgrade()
        .and_then(|i| i.listener.lock().ok().and_then(|s| s.clone()));
    if let Some(listener) = listener {
        for event in events {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| listener(event)));
        }
    }
}

/// Reads one answer line. When the whole line cannot be read, a list answer
/// (`apps`, `windows`) is read again without the entries that cannot be read,
/// so one strange window never hides every other one. Returns the frame and
/// how many entries were left out.
fn read_frame(line: &[u8]) -> Option<(ResponseEnvelope, usize)> {
    if let Ok(frame) = serde_json::from_slice::<ResponseEnvelope>(line) {
        return Some((frame, 0));
    }
    let mut value: serde_json::Value = serde_json::from_slice(line).ok()?;
    let response = value.get_mut("response")?;
    let mut dropped = 0;
    match response.get("type").and_then(|t| t.as_str()) {
        Some("windows") => {
            dropped += keep_readable::<Target>(response.get_mut("windows")?)?;
        }
        Some("apps") => {
            for app in response.get_mut("apps")?.as_array_mut()?.iter_mut() {
                if let Some(windows) = app.get_mut("windows") {
                    dropped += keep_readable::<Target>(windows).unwrap_or(0);
                }
            }
            dropped += keep_readable::<Application>(response.get_mut("apps")?)?;
        }
        _ => return None,
    }
    let frame = serde_json::from_value::<ResponseEnvelope>(value).ok()?;
    Some((frame, dropped))
}
fn keep_readable<T: serde::de::DeserializeOwned>(list: &mut serde_json::Value) -> Option<usize> {
    let items = list.as_array_mut()?;
    let before = items.len();
    items.retain(|item| serde_json::from_value::<T>(item.clone()).is_ok());
    Some(before - items.len())
}
fn frame_request_id(line: &[u8]) -> Option<String> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Id {
        request_id: String,
    }
    serde_json::from_slice::<Id>(line).ok().map(|id| id.request_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(id: &str, scale: &str) -> String {
        format!(
            r#"{{"id":"{id}","appId":"app-1","title":"t","bounds":{{"x":0,"y":0,"width":10,"height":10}},"scaleFactor":{scale},"controlTier":"full"}}"#
        )
    }

    #[test]
    fn one_unreadable_window_is_left_out_not_the_whole_list() {
        // A non-finite number is written as null and cannot be read back.
        let line = format!(
            r#"{{"protocolVersion":"{PROTOCOL_VERSION}","requestId":"r","response":{{"type":"windows","windows":[{},{},{}]}}}}"#,
            window("w1", "1.0"),
            window("w2", "null"),
            window("w3", "1.5")
        );
        let (frame, dropped) = read_frame(line.as_bytes()).unwrap();
        assert_eq!(dropped, 1);
        let ComputerUseResponse::Windows { windows } = frame.response else {
            panic!("windows expected");
        };
        let ids: Vec<_> = windows.iter().map(|w| w.id.as_str()).collect();
        assert_eq!(ids, ["w1", "w3"]);
    }

    #[test]
    fn an_app_keeps_its_readable_windows() {
        let line = format!(
            r#"{{"protocolVersion":"{PROTOCOL_VERSION}","requestId":"r","response":{{"type":"apps","apps":[{{"id":"app-1","identity":{{"canonicalId":"c","digest":"d"}},"displayName":"Notepad.exe","isRunning":true,"windows":[{},{}]}},{{"id":"broken"}}]}}}}"#,
            window("w1", "null"),
            window("w2", "2")
        );
        let (frame, dropped) = read_frame(line.as_bytes()).unwrap();
        assert_eq!(dropped, 2);
        let ComputerUseResponse::Apps { apps } = frame.response else {
            panic!("apps expected");
        };
        assert_eq!(apps.len(), 1);
        let ids: Vec<_> = apps[0].windows.iter().map(|w| w.id.as_str()).collect();
        assert_eq!(ids, ["w2"]);
    }

    #[test]
    fn other_unreadable_answers_still_fail() {
        let line = format!(
            r#"{{"protocolVersion":"{PROTOCOL_VERSION}","requestId":"r","response":{{"type":"session_started","session":{{}}}}}}"#
        );
        assert!(read_frame(line.as_bytes()).is_none());
        assert_eq!(frame_request_id(line.as_bytes()).as_deref(), Some("r"));
        assert!(read_frame(b"not json").is_none());
    }
}
