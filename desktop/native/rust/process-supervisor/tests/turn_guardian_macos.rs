//! Run on a real logged-in macOS desktop. These exercise launchd and the actual
//! kernel coalition; a cross-compilation cannot verify this contract.
#![cfg(target_os = "macos")]

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};

static NEXT: AtomicU64 = AtomicU64::new(0);
struct Fixture {
    base: PathBuf,
    root: PathBuf,
    record: PathBuf,
    proof: PathBuf,
    launch: PathBuf,
    ticket: String,
    attempt: String,
    identity: String,
}
impl Fixture {
    fn new() -> Self {
        let serial = NEXT.fetch_add(1, Ordering::SeqCst);
        let base =
            std::env::temp_dir().join(format!("cv-mac-guardian-{}-{serial}", std::process::id()));
        let root = base.join("folder fără git");
        fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let profile = base.join("profile");
        let key = format!("{:x}", Sha256::digest(root.to_string_lossy().as_bytes()));
        let custody = profile.join("agent-turns").join(key).join("custody");
        fs::create_dir_all(&custody).unwrap();
        let id = (u64::from(std::process::id()) << 20) + serial * 4;
        let fixture = Self {
            root,
            record: custody.join("turn.json"),
            proof: custody.join("turn.closed.json"),
            launch: base.join("launch.json"),
            base,
            ticket: format!("00000000-0000-4000-8000-{id:012x}"),
            attempt: format!("00000000-0000-4000-8000-{:012x}", id + 1),
            identity: format!("00000000-0000-4000-8000-{:012x}", id + 2),
        };
        fs::write(
            &fixture.record,
            serde_json::to_vec(&json!({
                "format":"codevalanche.agent-turn-custody/v1", "workspaceRoot":fixture.root,
                "turnId":"turn", "binding":fixture.binding(), "ticket":fixture.ticket,
                "kind":"guardian", "owner":{"pid":std::process::id(),"birth":"test-owner"},
                "phase":"prepared", "attempts":[]
            }))
            .unwrap(),
        )
        .unwrap();
        fixture
    }
    fn binding(&self) -> Value {
        json!({"generation":"gen-1","operationId":"op-1","runId":"run-1","requestSha256":"a".repeat(64)})
    }
    fn read(&self, path: &PathBuf) -> Value {
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
    }
    fn launch(&self, executable: &str, args: Value) {
        fs::write(&self.launch, serde_json::to_vec(&json!({
            "format":"codevalanche.agent-turn-guardian-launch/v1", "workspaceRoot":self.root,
            "stateBase":self.base.join("profile"),
            "custody":{"turnId":"turn","binding":self.binding(),"ticket":self.ticket,"kind":"guardian"},
            "ownerPid":std::process::id(), "executable":executable, "args":args, "cwd":self.root,
            "attemptId":self.attempt, "processIdentity":self.identity
        })).unwrap()).unwrap();
    }
    fn owner(&self) -> Child {
        let script = r#"const {spawn}=require('node:child_process');const fs=require('node:fs');const launch=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));const record=JSON.parse(fs.readFileSync(process.argv[3],'utf8'));launch.ownerPid=process.pid;record.owner.pid=process.pid;fs.writeFileSync(process.argv[2],JSON.stringify(launch));fs.writeFileSync(process.argv[3],JSON.stringify(record));const child=spawn(process.argv[1],['--agent-turn-guardian',process.argv[2]],{stdio:['ignore','inherit','inherit','pipe'],detached:true,env:process.env});child.unref();child.once('exit',code=>process.exit(code??99));setInterval(()=>{},1000);"#;
        Command::new("node")
            .args([
                "-e",
                script,
                env!("CARGO_BIN_EXE_codevalanche-process-supervisor"),
                self.launch.to_str().unwrap(),
                self.record.to_str().unwrap(),
            ])
            .env("CV_GUARDIAN_TEST_VALUE", "șir cu spații")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap()
    }
    fn observe(&self) -> std::process::Output {
        let query = self.base.join("observe.json");
        fs::write(&query, serde_json::to_vec(&json!({
            "format":"codevalanche.agent-turn-guardian-observe/v1", "workspaceRoot":self.root,
            "stateBase":self.base.join("profile"),
            "custody":{"turnId":"turn","binding":self.binding(),"ticket":self.ticket,"kind":"guardian"}
        })).unwrap()).unwrap();
        Command::new(env!("CARGO_BIN_EXE_codevalanche-process-supervisor"))
            .args(["--agent-turn-observe", query.to_str().unwrap()])
            .output()
            .unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}
fn until(description: &str, mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !condition() {
        assert!(Instant::now() < deadline, "timed out: {description}");
        std::thread::sleep(Duration::from_millis(10));
    }
}
fn node_executable() -> String {
    let output = Command::new("node")
        .args(["-p", "process.execPath"])
        .output()
        .unwrap();
    assert!(output.status.success());
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

#[test]
fn launchd_preserves_official_argv_environment_io_and_exit() {
    let fixture = Fixture::new();
    fixture.launch(
        "/bin/sh",
        json!([
            "-c",
            "printf '%s' \"$CV_GUARDIAN_TEST_VALUE\"; printf stderr >&2; exit 7"
        ]),
    );
    let output = fixture.owner().wait_with_output().unwrap();
    assert_eq!(
        output.status.code(),
        Some(7),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, "șir cu spații".as_bytes());
    assert_eq!(output.stderr, b"stderr");
    assert!(!fixture.launch.exists());
    let observed = fixture.observe();
    assert!(
        observed.status.success(),
        "{}",
        String::from_utf8_lossy(&observed.stderr)
    );
    assert_eq!(fixture.read(&fixture.proof)["proofToken"], fixture.ticket);
    assert_eq!(
        fixture.read(&fixture.record)["attempts"][0]["phase"],
        "closed"
    );
}

#[test]
fn controller_does_not_keep_the_real_clis_stdin_open_after_target_exit() {
    let fixture = Fixture::new();
    let target="process.stdin.once('data',data=>{require('node:fs').writeFileSync('received',data);require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},10000)'],{detached:true,stdio:'ignore'}).unref();process.exit(0)});";
    fixture.launch(&node_executable(), json!(["-e", target]));
    let script = r#"const {spawn}=require('node:child_process');const fs=require('node:fs');const launch=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));const record=JSON.parse(fs.readFileSync(process.argv[3],'utf8'));launch.ownerPid=process.pid;record.owner.pid=process.pid;fs.writeFileSync(process.argv[2],JSON.stringify(launch));fs.writeFileSync(process.argv[3],JSON.stringify(record));const child=spawn(process.argv[1],['--agent-turn-guardian',process.argv[2]],{stdio:['pipe','inherit','inherit','pipe'],detached:true,env:process.env});let wrote=false,probed=false;child.stdin.on('error',error=>{fs.writeFileSync(process.argv[4],error.code);child.stdio[3].destroy();});const timer=setInterval(()=>{const r=JSON.parse(fs.readFileSync(process.argv[3],'utf8'));const a=r.attempts[0];if(a?.targetReady&&!wrote){wrote=true;child.stdin.write('exact input\n');}if(a?.targetExitCode===0&&!probed){probed=true;child.stdin.write('after exit');}},10);child.once('exit',()=>{clearInterval(timer);process.exit(0)});setTimeout(()=>{child.stdio[3].destroy();process.exit(99)},15000).unref();"#;
    let marker = fixture.root.join("input-error");
    let output = Command::new("node")
        .args([
            "-e",
            script,
            env!("CARGO_BIN_EXE_codevalanche-process-supervisor"),
            fixture.launch.to_str().unwrap(),
            fixture.record.to_str().unwrap(),
            marker.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert_eq!(
        output.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        fs::read(fixture.root.join("received")).unwrap(),
        b"exact input\n"
    );
    assert_eq!(
        fs::read_to_string(marker).unwrap(),
        "EPIPE",
        "helper must not retain the CLI input read end"
    );
}

#[test]
fn controller_and_owner_sigkill_reconcile_a_double_detached_live_writer() {
    let fixture = Fixture::new();
    let writer = "const fs=require('node:fs');fs.writeFileSync('writer.pid',String(process.pid));setInterval(()=>fs.appendFileSync('writes','x'),10);";
    let middle = format!("require('node:child_process').spawn(process.execPath,['-e',{}],{{detached:true,stdio:'ignore'}}).unref();", serde_json::to_string(writer).unwrap());
    let cli = format!("require('node:child_process').spawn(process.execPath,['-e',{}],{{detached:true,stdio:'ignore'}}).unref();", serde_json::to_string(&middle).unwrap());
    fixture.launch(&node_executable(), json!(["-e", cli]));
    let mut owner = fixture.owner();
    let writes = fixture.root.join("writes");
    until("CLI exited while double-detached descendant writes", || {
        fs::metadata(&writes).is_ok_and(|m| m.len() > 3)
            && fixture.read(&fixture.record)["attempts"][0]["targetExitCode"] == 0
    });
    let live = fixture.observe();
    assert!(
        live.status.success(),
        "{}",
        String::from_utf8_lossy(&live.stderr)
    );
    assert!(
        !fixture.proof.exists(),
        "a live owner and writer cannot yield closure"
    );
    let before = fs::metadata(&writes).unwrap().len();
    until("read-only observe leaves live writer running", || {
        fs::metadata(&writes).unwrap().len() > before
    });
    let guardian = fixture.read(&fixture.record)["attempts"][0]["pid"]
        .as_u64()
        .unwrap() as i32;
    // SAFETY: this is the currently active helper in this isolated test. The
    // production recovery path uses immutable coalition/audit-token identity.
    assert_eq!(unsafe { libc::kill(guardian, libc::SIGKILL) }, 0);
    owner.kill().unwrap();
    owner.wait().unwrap();
    let recovered = fixture.observe();
    assert!(
        recovered.status.success(),
        "{}",
        String::from_utf8_lossy(&recovered.stderr)
    );
    assert_eq!(
        fixture.read(&fixture.proof)["attempts"][0]["processIdentity"],
        fixture.identity
    );
    let final_size = fs::metadata(&writes).unwrap().len();
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(
        fs::metadata(&writes).unwrap().len(),
        final_size,
        "certificate requires every writer stopped"
    );
}
