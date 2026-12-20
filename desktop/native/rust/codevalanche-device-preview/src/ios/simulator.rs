//! `readIosSimulatorStatus` and the part of `iosSimulatorEngine.ts` it uses:
//! whether Apple's simulator can be listed. Off macOS nothing is run; on macOS
//! one probe is shared by every request for a minute.
use crate::{js, ordered::Json};
use serde_json::Value;
use std::sync::Mutex;

#[derive(Clone, Debug, PartialEq)]
pub struct Device {
    pub udid: String,
    pub name: String,
    pub state: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Status {
    pub available: bool,
    pub devices: Vec<Device>,
}

impl Status {
    /// `{ available, devices: [{ udid, name, state, isAvailable }] }` as `JSON.stringify` prints it.
    pub fn json(&self) -> String {
        let devices = self
            .devices
            .iter()
            .map(|device| {
                Json::object()
                    .with("udid", device.udid.as_str())
                    .with("name", device.name.as_str())
                    .with("state", device.state.as_str())
                    .with("isAvailable", true)
            })
            .collect::<Vec<_>>();
        Json::object().with("available", self.available).with("devices", Json::Array(devices)).render()
    }
}

/// `execFile(file, args)`: the output, or any failure (a timeout, a bigger
/// output than 2 MiB and a non-zero exit all end the same way).
pub trait Exec: Send + Sync {
    fn run(&self, file: &str, args: &[&str]) -> Result<String, ()>;
}

fn uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

/// `String(value)` of the shapes a JSON document can hold.
fn printed(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) => "null".into(),
        Some(Value::Array(items)) => items.iter().map(|item| if item.is_null() { String::new() } else { printed(Some(item)) }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(other) => other.to_string(),
    }
}

fn list(exec: &dyn Exec) -> Result<Vec<Device>, ()> {
    let developer = exec.run("/usr/bin/xcode-select", &["--print-path"])?;
    let developer = js::trim(&developer);
    if !developer.starts_with('/') || !developer.ends_with(".app/Contents/Developer") {
        return Err(());
    }
    let executable = exec.run("/usr/bin/xcrun", &["--find", "simctl"])?;
    if js::trim(&executable) != format!("{developer}/usr/bin/simctl") {
        return Err(());
    }
    let payload: Value = serde_json::from_str(&exec.run("/usr/bin/xcrun", &["simctl", "list", "devices", "available", "--json"])?).map_err(|_| ())?;
    if payload.is_null() {
        return Err(());
    }
    let mut devices = Vec::new();
    if let Some(runtimes) = payload.get("devices").filter(|value| !value.is_null()).and_then(Value::as_object) {
        for (runtime, value) in runtimes {
            if !runtime.contains(".iOS-") {
                continue;
            }
            for device in value.as_array().into_iter().flatten() {
                let udid = device.get("udid").and_then(Value::as_str);
                let name = device.get("name").and_then(Value::as_str);
                if device.get("isAvailable") == Some(&Value::Bool(true)) {
                    if let (Some(udid), Some(name)) = (udid.filter(|udid| uuid(udid)), name) {
                        // simctl also emits dataPath/logPath (/Users/<name>/...): only the four fields leave this module.
                        devices.push(Device { udid: udid.into(), name: name.into(), state: printed(device.get("state")) });
                    }
                }
            }
        }
    }
    Ok(devices)
}

/// The cached probe.
#[derive(Default)]
pub struct Probe {
    cache: Mutex<Option<(u64, Status)>>,
}

impl Probe {
    pub fn read(&self, darwin: bool, now_ms: u64, exec: &dyn Exec) -> Status {
        if !darwin {
            return Status::default();
        }
        let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, status)) = cache.as_ref() {
            if now_ms.saturating_sub(*at) < 60_000 && now_ms >= *at {
                return status.clone();
            }
        }
        let status = match list(exec) {
            Ok(devices) => Status { available: true, devices },
            Err(()) => Status::default(),
        };
        *cache = Some((now_ms, status.clone()));
        status
    }
}

/// The system's own `execFile`: a 90 s limit and a 2 MiB output cap.
pub struct SystemExec;

impl Exec for SystemExec {
    fn run(&self, file: &str, args: &[&str]) -> Result<String, ()> {
        use std::{io::Read, process::Stdio, time::{Duration, Instant}};
        let mut child = std::process::Command::new(file).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|_| ())?;
        let mut stdout = child.stdout.take().ok_or(())?;
        let reader = std::thread::spawn(move || {
            let mut out = Vec::new();
            let mut chunk = [0u8; 8192];
            loop {
                match stdout.read(&mut chunk) {
                    Ok(0) => break Ok(out),
                    Ok(read) => {
                        out.extend_from_slice(&chunk[..read]);
                        if out.len() > 2 * 1024 * 1024 {
                            break Err(());
                        }
                    }
                    Err(_) => break Err(()),
                }
            }
        });
        let started = Instant::now();
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Some(status),
                Ok(None) if started.elapsed() < Duration::from_secs(90) && !reader.is_finished() => std::thread::sleep(Duration::from_millis(20)),
                _ => break None,
            }
        };
        let Some(status) = status else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(());
        };
        let out = reader.join().map_err(|_| ())??;
        if !status.success() {
            return Err(());
        }
        String::from_utf8(out).map_err(|_| ())
    }
}
