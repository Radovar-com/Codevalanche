//! `codevalancheAndroidRuntime.ts`: one private emulator for one conversation.
//! The start sequence, the crash watch, the action queue and the shutdown are
//! Node's, replayed against Node's own call sequences with fake [`Deps`].
use super::{
    contracts::{validate_action, Action, Binding, Failure, Frame, Result, Sdk, Status},
    deps::{Cancel, Deps, Env, Grpc, Ports, Process},
    sdk,
};
use crate::ordered::Json;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex},
    time::Duration,
};

pub struct Config {
    pub directory: PathBuf,
    pub workspace_root: PathBuf,
    pub binding: Binding,
    /// `androidChildEnvironment()` of the process environment.
    pub base_env: Env,
    pub arm64: bool,
}

struct Inner {
    state: Status,
    sdk: Option<Sdk>,
    ports: Option<Ports>,
    emulator: Option<Arc<dyn Process>>,
    adb: Option<Arc<dyn Process>>,
    grpc: Option<Arc<dyn Grpc>>,
    controller: Cancel,
    starting: bool,
    stopping: bool,
    generation: u64,
    env: Env,
    last_frame: Option<Frame>,
    workspace_canonical: PathBuf,
}

pub struct Runtime {
    deps: Arc<dyn Deps>,
    config: Config,
    inner: Mutex<Inner>,
    start_done: Condvar,
    queue: Mutex<()>,
}

fn js_number(value: f64) -> String {
    if value.fract() == 0.0 { format!("{}", value as i64) } else { value.to_string() }
}

impl Runtime {
    pub fn new(deps: Arc<dyn Deps>, config: Config) -> Arc<Self> {
        let mut env = config.base_env.clone();
        env.insert("ANDROID_AVD_HOME".into(), config.directory.join("avds").to_string_lossy().into_owned());
        env.insert("ANDROID_USER_HOME".into(), config.directory.join("home").to_string_lossy().into_owned());
        env.insert("ANDROID_EMULATOR_HOME".into(), config.directory.join("home").to_string_lossy().into_owned());
        let inner = Inner {
            state: Status::idle(),
            sdk: None,
            ports: None,
            emulator: None,
            adb: None,
            grpc: None,
            controller: Cancel::new(),
            starting: false,
            stopping: false,
            generation: 0,
            env,
            last_frame: None,
            workspace_canonical: PathBuf::new(),
        };
        Arc::new(Self { deps, config, inner: Mutex::new(inner), start_done: Condvar::new(), queue: Mutex::new(()) })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn status(&self) -> Status {
        self.lock().state.clone()
    }

    /// The project folder this device belongs to.
    pub fn workspace_root(&self) -> &Path {
        &self.config.workspace_root
    }

    fn adb_command(&self, args: &[&str], cancel: Option<&Cancel>) -> Result<String> {
        let (adb, ports, env) = {
            let inner = self.lock();
            match (&inner.sdk, &inner.ports) {
                (Some(sdk), Some(ports)) => (sdk.adb.clone(), *ports, inner.env.clone()),
                _ => return Err(Failure::new("unavailable")),
            }
        };
        let mut full: Vec<String> =
            ["-H", "127.0.0.1", "-P"].iter().map(|s| s.to_string()).chain([ports.adb.to_string(), "-s".into(), format!("emulator-{}", ports.console)]).collect();
        full.extend(args.iter().map(|s| s.to_string()));
        self.deps.run(&adb, &full, &env, cancel, "")
    }

    fn cleanup(&self) {
        let (controller, grpc, emulator, adb) = {
            let mut inner = self.lock();
            inner.stopping = true;
            (inner.controller.clone(), inner.grpc.clone(), inner.emulator.clone(), inner.adb.clone())
        };
        controller.abort();
        let deadline = Cancel::timeout(Duration::from_millis(700));
        let (done, wait) = std::sync::mpsc::channel::<()>();
        let mut workers = Vec::new();
        if let Some(grpc) = grpc.clone() {
            let (done, deadline) = (done.clone(), deadline.clone());
            workers.push(std::thread::spawn(move || {
                let _ = grpc.call("setVmState", &json!({"state": 5}), Some(&deadline));
                let _ = done.send(());
            }));
        }
        let kill_emulator = emulator.is_some();
        let this_deadline = deadline.clone();
        let expected = workers.len() + usize::from(kill_emulator);
        std::thread::scope(|scope| {
            if kill_emulator {
                let done = done.clone();
                scope.spawn(move || {
                    let _ = self.adb_command(&["emu", "kill"], Some(&this_deadline));
                    let _ = done.send(());
                });
            }
            let limit = std::time::Instant::now() + Duration::from_millis(800);
            for _ in 0..expected {
                if wait.recv_timeout(limit.saturating_duration_since(std::time::Instant::now())).is_err() {
                    break;
                }
            }
        });
        for worker in workers {
            let _ = worker.join();
        }
        if let Some(grpc) = &grpc {
            grpc.close();
        }
        for child in [emulator, adb].into_iter().flatten() {
            child.wait_exit(Some(Duration::from_millis(250)));
            child.kill();
        }
        let mut inner = self.lock();
        inner.grpc = None;
        inner.emulator = None;
        inner.adb = None;
        inner.last_frame = None;
        inner.ports = None;
        inner.stopping = false;
    }

    pub fn start(self: &Arc<Self>, selected: &Sdk, accepted: bool) -> Result<()> {
        if !accepted {
            return Err(Failure::new("consent"));
        }
        let (own_generation, signal, controller) = {
            let mut inner = self.lock();
            if inner.state.phase() == "running" {
                return Ok(());
            }
            if inner.starting || inner.stopping {
                return Err(Failure::new("busy"));
            }
            inner.sdk = Some(selected.clone());
            inner.controller = Cancel::new();
            inner.generation += 1;
            inner.state = Status::starting(&selected.root);
            inner.starting = true;
            let controller = inner.controller.clone();
            (inner.generation, Cancel::any(&[&controller]).with_timeout(Duration::from_secs(180)), controller)
        };
        let _ = controller;
        let outcome = self.start_sequence(selected, own_generation, &signal);
        match outcome {
            Ok(()) => {
                let mut inner = self.lock();
                inner.starting = false;
                self.start_done.notify_all();
                Ok(())
            }
            Err(error) => {
                self.cleanup();
                let mut inner = self.lock();
                inner.state = Status::error(error.code().unwrap_or("boot"));
                inner.starting = false;
                self.start_done.notify_all();
                Err(if error.code().is_some() { error } else { Failure::new("boot") })
            }
        }
    }

    fn start_sequence(self: &Arc<Self>, selected: &Sdk, own_generation: u64, signal: &Cancel) -> Result<()> {
        let directory = self.config.directory.clone();
        let deps = &self.deps;
        sdk::assert_space(deps.free_bytes(&directory)? as f64, sdk::DEVICE_REQUIRED_BYTES as f64)?;
        // Without Windows' verbatim prefix: the APK snapshot compares it with a handle's final path.
        let canonical = sdk::realpath(&self.config.workspace_root).ok_or(Failure::Other)?;
        self.lock().workspace_canonical = canonical;
        let env = self.lock().env.clone();
        let acceleration = deps.run(&selected.emulator, &["-accel-check".to_owned()], &env, Some(signal), "").map_err(|_| Failure::new("acceleration"))?;
        if !sdk::acceleration_usable(&acceleration) {
            return Err(Failure::new("acceleration"));
        }
        deps.private_directory(&directory)?;
        std::fs::create_dir_all(env.get("ANDROID_AVD_HOME").ok_or(Failure::Other)?).map_err(|_| Failure::Other)?;
        std::fs::create_dir_all(env.get("ANDROID_USER_HOME").ok_or(Failure::Other)?).map_err(|_| Failure::Other)?;
        let abi = if self.config.arm64 { "arm64-v8a" } else { "x86_64" };
        let image = selected.images.iter().find(|item| item.abi == abi).ok_or(Failure::new("sdk_missing"))?;
        let identity = serde_json::to_string(&json!([{"workspaceId": self.config.binding.workspace_id, "conversationId": self.config.binding.conversation_id}, image.id])).expect("json");
        let digest = Sha256::digest(identity.as_bytes());
        let avd = format!("codevalanche_{}", &digest.iter().map(|b| format!("{b:02x}")).collect::<String>()[..20]);
        {
            let mut inner = self.lock();
            inner.env.insert("ANDROID_HOME".into(), selected.root.clone());
            inner.env.insert("ANDROID_SDK_ROOT".into(), selected.root.clone());
        }
        let avd_home = PathBuf::from(env.get("ANDROID_AVD_HOME").ok_or(Failure::Other)?);
        if std::fs::metadata(avd_home.join(format!("{avd}.avd")).join("config.ini")).is_err() {
            // The two text files `avdmanager create avd -d pixel_8` writes, written here: making
            // the device needs neither Java nor the SDK's command-line tools.
            write_avd(&avd_home, &avd, image)?;
        }
        signal.check()?;
        let ports = deps.allocate()?;
        let (env, adb_socket) = {
            let mut inner = self.lock();
            inner.ports = Some(ports);
            let socket = format!("tcp:127.0.0.1:{}", ports.adb);
            inner.env.insert("ADB_SERVER_SOCKET".into(), socket.clone());
            inner.env.insert("ANDROID_ADB_SERVER_PORT".into(), ports.adb.to_string());
            (inner.env.clone(), socket)
        };
        let adb = deps.spawn(&selected.adb, &["-L".to_owned(), adb_socket, "nodaemon".into(), "server".into()], &env);
        self.lock().adb = Some(adb.clone());
        let emulator = deps.spawn(&selected.emulator, &sdk::emulator_arguments(&avd, ports.console, ports.grpc)?, &env);
        self.lock().emulator = Some(emulator.clone());
        {
            let (this, owned) = (self.clone(), emulator.clone());
            std::thread::spawn(move || {
                owned.wait_exit(None);
                let crashed = {
                    let mut inner = this.lock();
                    let current = inner.emulator.as_ref().is_some_and(|current| Arc::ptr_eq(current, &owned));
                    if !inner.stopping && inner.generation == own_generation && current {
                        inner.state = Status::error("crashed");
                        true
                    } else {
                        false
                    }
                };
                if crashed {
                    this.cleanup();
                }
            });
        }
        if emulator.pid() == 0 || adb.pid() == 0 {
            return Err(Failure::new("boot"));
        }
        let discovery = deps.discovery(emulator.pid(), ports.grpc, &avd, signal)?;
        if !deps.verify(&[emulator.pid(), adb.pid()], &ports)? {
            return Err(Failure::new("ports"));
        }
        let proto = Path::new(&selected.root).join("emulator").join("lib").join("emulator_controller.proto");
        let grpc = deps.connect(ports.grpc, &discovery.token, &proto)?;
        self.lock().grpc = Some(grpc.clone());
        let mut booted = false;
        for _ in 0..180 {
            signal.check()?;
            if self.adb_command(&["shell", "getprop", "sys.boot_completed"], Some(signal)).unwrap_or_default() == "1" {
                booted = true;
                break;
            }
            deps.sleep(1000.0, Some(signal))?;
        }
        if !booted {
            return Err(Failure::new("boot"));
        }
        let frame = grpc.screenshot(signal)?;
        let device = format!("Pixel 8 · {}", if image.api >= 35.0 && image.api <= 37.0 { format!("Android {}", js_number(image.api - 20.0)) } else { format!("API {}", js_number(image.api)) });
        let mut inner = self.lock();
        inner.last_frame = Some(frame);
        inner.state = Status::running(&selected.root, &image.id, &device);
        Ok(())
    }

    /// One action, after the ones queued before it.
    pub fn action(&self, raw: &Value, authorize: &dyn Fn() -> Result<()>, signal: Option<&Cancel>) -> Result<Json> {
        let _turn = self.queue.lock().unwrap_or_else(|p| p.into_inner());
        self.perform(raw, authorize, signal)
    }

    fn perform(&self, raw: &Value, authorize: &dyn Fn() -> Result<()>, signal: Option<&Cancel>) -> Result<Json> {
        let action = validate_action(raw)?;
        if let Some(signal) = signal {
            signal.check()?;
        }
        authorize()?;
        let (transport, controller) = {
            let inner = self.lock();
            match (&inner.grpc, inner.state.phase()) {
                (Some(grpc), "running") => (grpc.clone(), inner.controller.clone()),
                _ => return Err(Failure::new(static_code(inner.state.error_code().unwrap_or("unavailable")))),
            }
        };
        let combined = match signal {
            Some(signal) => Cancel::any(&[&controller, signal]),
            None => controller.clone(),
        };
        let permitted = || -> Result<()> {
            combined.check()?;
            authorize()?;
            let inner = self.lock();
            let same = inner.grpc.as_ref().is_some_and(|current| Arc::ptr_eq(current, &transport));
            if !same || inner.state.phase() != "running" {
                return Err(Failure::new("unavailable"));
            }
            Ok(())
        };
        match action.action.as_str() {
            "screenshot" => {
                let frame = transport.screenshot(&combined)?;
                self.lock().last_frame = Some(frame.clone());
                Ok(frame.json())
            }
            "logs" => {
                permitted()?;
                let logs = self.adb_command(&["logcat", "-d", "-t", "120"], Some(&combined))?;
                let units: Vec<u16> = logs.encode_utf16().collect();
                let tail = &units[units.len().saturating_sub(32_000)..];
                Ok(Json::object().with("logs", String::from_utf16_lossy(tail)))
            }
            "install" => {
                let (workspace, canonical) = (self.config.workspace_root.clone(), self.lock().workspace_canonical.clone());
                let snapshot = self.deps.snapshot_apk(&workspace, &canonical, action.apk.as_deref().unwrap_or(""), &self.config.directory.join("apk-staging"), &combined)?;
                let outcome = (|| {
                    permitted()?;
                    self.adb_command(&["install", "-r", &snapshot.file.to_string_lossy()], Some(&combined))?;
                    Ok(Json::object().with("installed", true))
                })();
                (snapshot.dispose)();
                outcome
            }
            "launch" => self.launch(&action, &combined, &permitted),
            "rotate" => {
                permitted()?;
                let (height, width) = self.lock().last_frame.as_ref().map_or((1, 0), |f| (f.height, f.width));
                let landscape = height > width;
                transport.call("setPhysicalModel", &json!({"target": 1, "value": {"data": [0, 0, if landscape { 90 } else { 0 }]}, "interpolation": 1}), Some(&combined))?;
                Ok(Json::object().with("rotated", true))
            }
            "key" => {
                permitted()?;
                let key = action.key.as_deref().unwrap_or("");
                transport.call("sendKey", &json!({"eventType": 2, "key": if key == "Home" { "GoHome" } else { key }}), Some(&combined))?;
                Ok(Json::object().with("sent", true))
            }
            "type" => {
                permitted()?;
                transport.call("setClipboard", &json!({"text": action.text.as_deref().unwrap_or("")}), Some(&combined))?;
                permitted()?;
                transport.call("sendKey", &json!({"codeType": 0, "eventType": 0, "keyCode": 0xe0}), Some(&combined))?;
                let pressed = (|| {
                    permitted()?;
                    transport.call("sendKey", &json!({"codeType": 0, "eventType": 2, "keyCode": 0x19}), Some(&combined))
                })();
                let _ = transport.call("sendKey", &json!({"codeType": 0, "eventType": 1, "keyCode": 0xe0}), None);
                pressed?;
                Ok(Json::object().with("typed", true))
            }
            _ => self.touch(&action, &transport, &combined, &permitted),
        }
    }

    fn launch(&self, action: &Action, combined: &Cancel, permitted: &dyn Fn() -> Result<()>) -> Result<Json> {
        let target = action.url.as_deref().map(|text| url::Url::parse(text).map_err(|_| Failure::Other)).transpose()?;
        let reverse = target.as_ref().and_then(|target| {
            let host = target.host_str().unwrap_or("");
            ["127.0.0.1", "localhost", "[::1]"].contains(&host).then(|| {
                format!("tcp:{}", target.port().map_or_else(|| if target.scheme() == "https" { "443".to_owned() } else { "80".to_owned() }, |port| port.to_string()))
            })
        });
        let mut forwarded = false;
        let outcome = (|| -> Result<()> {
            if let Some(reverse) = &reverse {
                permitted()?;
                self.adb_command(&["reverse", reverse, reverse], Some(combined))?;
                forwarded = true;
            }
            permitted()?;
            match &action.url {
                Some(url) => self.adb_command(
                    &["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", url, "-n", "com.android.chrome/com.google.android.apps.chrome.Main"],
                    Some(combined),
                )?,
                None => self.adb_command(&["shell", "am", "start", "-n", action.component.as_deref().unwrap_or("")], Some(combined))?,
            };
            Ok(())
        })();
        match outcome {
            Ok(()) => Ok(Json::object().with("launched", true)),
            Err(error) => {
                if forwarded {
                    let _ = self.adb_command(&["reverse", "--remove", reverse.as_deref().unwrap_or("")], None);
                }
                Err(error)
            }
        }
    }

    fn touch(&self, action: &Action, transport: &Arc<dyn Grpc>, combined: &Cancel, permitted: &dyn Fn() -> Result<()>) -> Result<Json> {
        let frame = transport.screenshot(combined)?;
        self.lock().last_frame = Some(frame.clone());
        let mut points = vec![(action.x.unwrap_or(f64::NAN), action.y.unwrap_or(f64::NAN))];
        if action.action == "swipe" {
            points.push((action.x2.unwrap_or(f64::NAN), action.y2.unwrap_or(f64::NAN)));
        }
        if points.iter().any(|(x, y)| *x >= f64::from(frame.width) || *y >= f64::from(frame.height)) {
            return Err(Failure::new("input"));
        }
        let duration = action.duration.unwrap_or(350.0).max(50.0).min(2000.0);
        let steps = if action.action == "swipe" { 12 } else { 1 };
        let (x0, y0) = (action.x.unwrap(), action.y.unwrap());
        let (mut x, mut y) = (x0, y0);
        let outcome = (|| -> Result<()> {
            for step in 0..steps {
                permitted()?;
                let fraction = if steps == 1 { 0.0 } else { f64::from(step) / f64::from(steps - 1) };
                x = js_round(x0 + (action.x2.unwrap_or(x0) - x0) * fraction);
                y = js_round(y0 + (action.y2.unwrap_or(y0) - y0) * fraction);
                transport.call("sendTouch", &json!({"touches": [{"x": x, "y": y, "identifier": 0, "pressure": 1}]}), Some(combined))?;
                self.deps.sleep(if steps == 1 { 45.0 } else { duration / f64::from(steps) }, Some(combined))?;
            }
            Ok(())
        })();
        let _ = transport.call("sendTouch", &json!({"touches": [{"x": x, "y": y, "identifier": 0, "pressure": 0}]}), None);
        outcome?;
        Ok(Json::object().with("sent", true))
    }

    pub fn stream(&self, receive: &mut dyn FnMut(Frame), signal: Option<&Cancel>) -> Result<()> {
        let (grpc, controller) = {
            let inner = self.lock();
            match (&inner.grpc, inner.state.phase()) {
                (Some(grpc), "running") => (grpc.clone(), inner.controller.clone()),
                _ => return Err(Failure::new("unavailable")),
            }
        };
        let cancel = match signal {
            Some(signal) => Cancel::any(&[signal, &controller]),
            None => controller,
        };
        grpc.stream(
            &mut |frame| {
                self.lock().last_frame = Some(frame.clone());
                receive(frame);
            },
            &cancel,
        )
    }

    pub fn stop(&self) {
        let controller = {
            let mut inner = self.lock();
            inner.generation += 1;
            inner.controller.clone()
        };
        controller.abort();
        {
            let mut inner = self.lock();
            while inner.starting {
                inner = self.start_done.wait(inner).unwrap_or_else(|p| p.into_inner());
            }
        }
        drop(self.queue.lock().unwrap_or_else(|p| p.into_inner()));
        self.cleanup();
        self.lock().state = Status::idle();
    }
}

/// The Pixel 8 profile `avdmanager create avd -d pixel_8` writes, for one image.
pub fn avd_config(avd: &str, image: &super::contracts::Image) -> Result<String> {
    let (api, tag, abi) = sdk::image_parts(&image.id).ok_or(Failure::new("sdk_missing"))?;
    if abi != image.abi {
        return Err(Failure::new("sdk_missing"));
    }
    let separator = std::path::MAIN_SEPARATOR;
    let display = match tag {
        "google_apis_playstore" => "Google Play",
        "default" => "Default Android System Image",
        _ => "Google APIs",
    };
    let rows: Vec<(&str, String)> = vec![
        ("AvdId", avd.into()),
        ("PlayStore.enabled", (tag == "google_apis_playstore").to_string()),
        ("abi.type", abi.into()),
        ("avd.ini.displayname", "Pixel 8".into()),
        ("avd.ini.encoding", "UTF-8".into()),
        ("disk.dataPartition.size", "6G".into()),
        ("hw.accelerometer", "yes".into()),
        ("hw.audioInput", "no".into()),
        ("hw.battery", "yes".into()),
        ("hw.camera.back", "none".into()),
        ("hw.camera.front", "none".into()),
        ("hw.cpu.arch", if abi == "x86_64" { "x86_64" } else { "arm64" }.into()),
        ("hw.cpu.ncore", "4".into()),
        ("hw.dPad", "no".into()),
        ("hw.device.manufacturer", "Google".into()),
        ("hw.device.name", "pixel_8".into()),
        ("hw.gps", "yes".into()),
        ("hw.gpu.enabled", "yes".into()),
        ("hw.gpu.mode", "auto".into()),
        ("hw.initialOrientation", "Portrait".into()),
        ("hw.keyboard", "yes".into()),
        ("hw.lcd.density", "420".into()),
        ("hw.lcd.height", "2400".into()),
        ("hw.lcd.width", "1080".into()),
        ("hw.mainKeys", "no".into()),
        ("hw.ramSize", "2048".into()),
        ("hw.sdCard", "no".into()),
        ("hw.sensors.orientation", "yes".into()),
        ("hw.sensors.proximity", "yes".into()),
        ("hw.trackBall", "no".into()),
        ("image.sysdir.1", format!("system-images{separator}{api}{separator}{tag}{separator}{abi}{separator}")),
        ("runtime.network.latency", "none".into()),
        ("runtime.network.speed", "full".into()),
        ("showDeviceFrame", "no".into()),
        ("tag.display", display.into()),
        ("tag.id", tag.into()),
        ("vm.heapSize", "256".into()),
    ];
    Ok(rows.into_iter().map(|(key, value)| format!("{key}={value}\n")).collect())
}

/// `<avd home>/<name>.ini` (where the device is) and `<avd home>/<name>.avd/config.ini`.
pub fn write_avd(avd_home: &Path, avd: &str, image: &super::contracts::Image) -> Result<()> {
    let config = avd_config(avd, image)?;
    let (api, _, _) = sdk::image_parts(&image.id).ok_or(Failure::new("sdk_missing"))?;
    let directory = avd_home.join(format!("{avd}.avd"));
    std::fs::create_dir_all(&directory).map_err(|_| Failure::Other)?;
    let pointer = format!("avd.ini.encoding=UTF-8\npath={}\npath.rel=avd{}{avd}.avd\ntarget={api}\n", directory.to_string_lossy(), std::path::MAIN_SEPARATOR);
    codevalanche_fs_journal::atomic::replace_file(&avd_home.join(format!("{avd}.ini")), pointer.as_bytes()).map_err(|_| Failure::Other)?;
    // config.ini last: its presence is what says the device exists.
    codevalanche_fs_journal::atomic::replace_file(&directory.join("config.ini"), config.as_bytes()).map_err(|_| Failure::Other)
}

/// `Math.round`: halves go up.
fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

fn static_code(code: &str) -> &'static str {
    super::contracts::ERROR_CODES.iter().find(|known| **known == code).copied().unwrap_or("unavailable")
}
