//! The machine of the recorded Android pane: every port writes down what it was asked, in the
//! recording's words, and answers as the step's `script` says.
use codevalanche_device_preview::{
    android::{
        contracts::{Failure, Frame, Result, ERROR_CODES},
        deps::{Cancel, Deps, Discovery, Env, Grpc, Java, Ports, Process, Snapshot},
        service::{Acceptance, Host, Installer, Plan},
    },
    ordered::Json,
};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, Weak},
    time::Duration,
};

#[derive(Default)]
struct State {
    script: Value,
    calls: Vec<Value>,
    boots: u64,
    shots: u64,
    clock: u64,
    released: bool,
    emulator: Option<Arc<Gate>>,
}
#[derive(Default)]
struct Gate(Mutex<bool>, Condvar);
impl Gate {
    fn open(&self) {
        *self.0.lock().unwrap() = true;
        self.1.notify_all();
    }
    fn wait(&self) {
        let mut open = self.0.lock().unwrap();
        while !*open {
            open = self.1.wait(open).unwrap();
        }
    }
}

pub struct Machine {
    me: Weak<Machine>,
    folder: tempfile::TempDir,
    root: PathBuf,
    state: Mutex<State>,
    changed: Condvar,
}
fn failure(code: &str) -> Failure {
    Failure::new(ERROR_CODES.iter().find(|known| **known == code).unwrap_or_else(|| panic!("unknown code {code}")))
}
/// `45.0` and `45` are one number in the recording.
fn numbers(value: &Value) -> Value {
    match value {
        Value::Number(number) => number.as_f64().filter(|n| n.fract() == 0.0).map_or_else(|| value.clone(), |n| json!(n as i64)),
        Value::Array(items) => items.iter().map(numbers).collect(),
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, item)| (key.clone(), numbers(item))).collect()),
        _ => value.clone(),
    }
}
fn picture(given: &Value, sequence: u64) -> Frame {
    let size = |key: &str, usual: u64| given[key].as_u64().unwrap_or(usual) as u32;
    Frame { width: size("width", 1080), height: size("height", 2400), data_base64: "iVBORw0KGgo=".into(), sequence: given["sequence"].as_u64().unwrap_or(sequence) }
}

impl Machine {
    pub fn new() -> Arc<Self> {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("ws")).unwrap();
        Arc::new_cyclic(|me| Self { me: me.clone(), folder, root, state: Mutex::default(), changed: Condvar::new() })
    }
    pub fn root(&self) -> &Path {
        debug_assert!(self.folder.path().exists());
        &self.root
    }
    pub fn real(&self, text: &str) -> String {
        let root = self.root.to_str().unwrap();
        text.replace("$SDK", &format!("{root}/profile/android/sdk")).replace("$ROOT", root)
    }
    pub fn recorded(&self, text: &str) -> String {
        text.replace(self.root.to_str().unwrap(), "$ROOT")
    }
    pub fn next(&self, script: &Value) {
        let mut state = self.state.lock().unwrap();
        state.script = script.clone();
        state.calls.clear();
        state.boots = 0;
        state.released = false;
    }
    pub fn calls(&self) -> Vec<Value> {
        self.state.lock().unwrap().calls.clone()
    }
    /// Waits until the machine was asked this many things; fewer show in the comparison.
    pub fn asked_for(&self, count: usize, limit: Duration) {
        let state = self.state.lock().unwrap();
        drop(self.changed.wait_timeout_while(state, limit, |state| state.calls.len() < count).unwrap());
    }
    /// Forgets the pictures of a start that the recording did not have.
    pub fn no_pictures_yet(&self) {
        self.state.lock().unwrap().shots = 0;
    }
    pub fn crash(&self) {
        self.state.lock().unwrap().emulator.as_ref().expect("a running emulator").open();
    }
    pub fn release(&self) {
        self.state.lock().unwrap().released = true;
        self.changed.notify_all();
    }
    fn asked(&self, call: Value) {
        let call = serde_json::from_str(&self.recorded(&numbers(&call).to_string())).unwrap();
        self.state.lock().unwrap().calls.push(call);
        self.changed.notify_all();
    }
    fn script(&self, key: &str) -> Value {
        self.state.lock().unwrap().script[key].clone()
    }
    fn fails(&self, key: &str, what: &str) -> bool {
        self.script(key).as_array().is_some_and(|names| names.iter().any(|name| what.contains(name.as_str().unwrap())))
    }
}

struct Child {
    pid: u32,
    gone: Arc<Gate>,
    machine: Arc<Machine>,
}
impl Process for Child {
    fn pid(&self) -> u32 {
        self.pid
    }
    fn wait_exit(&self, limit: Option<Duration>) -> bool {
        // A child that is asked to leave by itself does not.
        if limit.is_none() {
            self.gone.wait();
        }
        limit.is_none()
    }
    fn kill(&self) {
        self.machine.asked(json!({"c":"kill","pid":self.pid}));
        self.gone.open();
    }
}

struct Control(Arc<Machine>);
impl Grpc for Control {
    fn call(&self, method: &str, request: &Value, cancel: Option<&Cancel>) -> Result<()> {
        let mut call = json!({"c":"grpc","method":method,"request":request,"signal":cancel.is_some()});
        if method == "setVmState" {
            call["par"] = json!(true);
        }
        self.0.asked(call);
        if self.0.fails("grpcFail", method) { Err(failure("transport")) } else { Ok(()) }
    }
    fn screenshot(&self, _: &Cancel) -> Result<Frame> {
        self.0.asked(json!({"c":"screenshot","signal":true}));
        if self.0.script("shotFails") == true {
            return Err(failure("transport"));
        }
        let given = self.0.script("frames")[0].clone();
        let mut state = self.0.state.lock().unwrap();
        state.shots += 1;
        Ok(picture(&given, state.shots - 1))
    }
    fn stream(&self, receive: &mut dyn FnMut(Frame), _: &Cancel) -> Result<()> {
        self.0.asked(json!({"c":"stream","signal":true}));
        for frame in self.0.script("streamFrames").as_array().into_iter().flatten() {
            receive(picture(frame, 0));
        }
        if self.0.script("streamFails") == true { Err(failure("transport")) } else { Ok(()) }
    }
    fn close(&self) {
        self.0.asked(json!({"c":"close"}));
    }
}

impl Deps for Machine {
    fn run(&self, executable: &str, args: &[String], env: &Env, cancel: Option<&Cancel>, stdin: &str) -> Result<String> {
        let line = args.join(" ");
        let mut call = json!({"c":"run","exe":executable,"args":args,"env":env,"stdin":stdin,"signal":cancel.is_some()});
        if line.ends_with("emu kill") {
            call["par"] = json!(true);
        }
        self.asked(call);
        if self.fails("runFail", &line) {
            return Err(Failure::Other);
        }
        if line == "-accel-check" {
            let said = self.script("accel");
            return match said.as_str() {
                Some("FAIL") => Err(Failure::Other),
                said => Ok(said.unwrap_or("KVM (version 12) is installed and usable.").to_owned()),
            };
        }
        if line.ends_with("sys.boot_completed") {
            let mut state = self.state.lock().unwrap();
            state.boots += 1;
            return Ok(if state.boots > state.script["bootAfter"].as_u64().unwrap_or(0) { "1" } else { "" }.into());
        }
        let out = self.script("out");
        let found = out.as_object().into_iter().flatten().find(|(part, _)| line.contains(part.as_str()));
        Ok(found.map_or(String::new(), |(_, text)| text.as_str().unwrap().to_owned()))
    }
    fn spawn(&self, executable: &str, args: &[String], env: &Env) -> Arc<dyn Process> {
        self.asked(json!({"c":"spawn","exe":executable,"args":args,"env":env}));
        let (gone, emulator) = (Arc::new(Gate::default()), executable.ends_with("emulator"));
        if emulator {
            self.state.lock().unwrap().emulator = Some(gone.clone());
        }
        let pid = match (emulator, self.script("noPid") == true) {
            (true, true) => 0,
            (true, false) => 4000,
            _ => 4001,
        };
        Arc::new(Child { pid, gone, machine: self.me.upgrade().unwrap() })
    }
    fn allocate(&self) -> Result<Ports> {
        self.asked(json!({"c":"allocate"}));
        if self.script("allocateFails") == true { Err(Failure::Other) } else { Ok(Ports { console: 5554, grpc: 41000, adb: 41001 }) }
    }
    fn discovery(&self, pid: u32, port: u32, avd: &str, _: &Cancel) -> Result<Discovery> {
        self.asked(json!({"c":"discovery","pid":pid,"grpcPort":port,"avd":avd}));
        if self.script("discoveryFails") == true { Err(failure("token")) } else { Ok(Discovery { token: "secret-token".into(), pid }) }
    }
    fn verify(&self, pids: &[u32], ports: &Ports) -> Result<bool> {
        self.asked(json!({"c":"verify","pids":pids,"ports":{"consolePort":ports.console,"grpcPort":ports.grpc,"adbPort":ports.adb}}));
        Ok(self.script("verify") != false)
    }
    fn connect(&self, port: u32, token: &str, proto: &Path) -> Result<Arc<dyn Grpc>> {
        self.asked(json!({"c":"connect","port":port,"token":token,"protoPath":proto}));
        match self.script("connectFails").as_str() {
            Some(code) => Err(failure(code)),
            None => Ok(Arc::new(Control(self.me.upgrade().unwrap()))),
        }
    }
    fn free_bytes(&self, _: &Path) -> Result<u64> {
        Ok(self.script("freeBytes").as_u64().unwrap_or(1 << 40))
    }
    fn java(&self, _: &Cancel) -> Result<Option<Java>> {
        self.asked(json!({"c":"java asked"}));
        Ok(None)
    }
    fn private_directory(&self, directory: &Path) -> Result<()> {
        self.asked(json!({"c":"private","dir":directory}));
        std::fs::create_dir_all(directory).map_err(|_| Failure::Other)
    }
    fn sleep(&self, ms: f64, cancel: Option<&Cancel>) -> Result<()> {
        self.asked(json!({"c":"sleep","ms":ms,"signal":cancel.is_some()}));
        Ok(())
    }
    fn snapshot_apk(&self, root: &Path, expected: &Path, apk: &str, directory: &Path, _: &Cancel) -> Result<Snapshot> {
        self.asked(json!({"c":"snapshot","root":root,"expectedRoot":expected,"apk":apk,"directory":directory}));
        if self.script("snapshotFails") == true {
            return Err(failure("apk"));
        }
        let machine = self.me.upgrade().unwrap();
        Ok(Snapshot { file: "/stage/app.apk".into(), dispose: Box::new(move || machine.asked(json!({"c":"dispose"}))) })
    }
}

impl Installer for Machine {
    fn plan(&self, directory: &Path, _: Option<&Cancel>) -> Result<Plan> {
        self.asked(json!({"c":"plan","dir":directory}));
        if self.script("planFails") == true {
            return Err(failure("catalogue"));
        }
        let plan = self.script("plan");
        let licences = plan["licences"].as_array().unwrap().iter().map(|one| one["hash"].as_str().unwrap().to_owned()).collect();
        Ok(Plan { id: plan["id"].as_str().unwrap().into(), licences, download_bytes: plan["downloadBytes"].as_u64().unwrap(), json: Json::from(plan) })
    }
    fn install(&self, plan: &Plan, acceptance: &Acceptance, _: &dyn Fn(&str, u64, u64), _: &Cancel) -> Result<()> {
        let script = self.state.lock().unwrap().script.clone();
        let accepted = json!({"action":"install","planId":acceptance.plan_id,"accepted":acceptance.accepted,"licences":acceptance.licences});
        self.asked(json!({"c":"install","plan":plan.id,"acceptance":accepted}));
        if script["gate"] == true {
            let state = self.state.lock().unwrap();
            drop(self.changed.wait_while(state, |state| !state.released).unwrap());
        }
        if let Some(code) = script["installFails"].as_str() {
            return Err(failure(code));
        }
        write_sdk(&self.root.join("profile/android/sdk"), &script["installBuildsSdk"]);
        Ok(())
    }
}

impl Host for Machine {
    fn workspace_root(&self, _: &str, _: &str, workspace_id: &str) -> Option<String> {
        (workspace_id == "ws-a").then(|| self.root.join("ws").to_str().unwrap().to_owned())
    }
    fn now_ms(&self) -> u64 {
        let mut state = self.state.lock().unwrap();
        state.clock += 1;
        1_000 + state.clock
    }
}

/// The SDK a `spec` describes: its two tools (unless it says one is missing) and its images.
pub fn write_sdk(root: &Path, spec: &Value) {
    if !spec.is_object() {
        return;
    }
    let mut files: Vec<PathBuf> = [("emulator", "emulator/emulator"), ("adb", "platform-tools/adb")]
        .iter()
        .filter(|(tool, _)| spec[*tool] != false)
        .map(|(_, file)| root.join(file))
        .collect();
    for image in spec["images"].as_array().unwrap() {
        let api = image[0].as_str().map_or_else(|| image[0].to_string(), str::to_owned);
        files.push(root.join(format!("system-images/android-{api}/google_apis/{}/source.properties", image[1].as_str().unwrap())));
    }
    for file in files {
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, "").unwrap();
    }
}
