#![cfg(target_os = "linux")]

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};
static NEXT: AtomicU64 = AtomicU64::new(0);
const TICKET: &str = "00000000-0000-4000-8000-000000000001";
const ATTEMPT: &str = "00000000-0000-4000-8000-000000000002";
const IDENTITY: &str = "00000000-0000-4000-8000-000000000003";
struct Fixture {
    base: PathBuf,
    root: PathBuf,
    launch: PathBuf,
    record: PathBuf,
    proof: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let base = std::env::temp_dir().join(format!(
            "cv-guardian-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        let root = base.join("folder fără git");
        fs::create_dir_all(&root).unwrap();
        let profile = base.join("profile");
        let key = format!(
            "{:x}",
            Sha256::digest(root.canonicalize().unwrap().to_string_lossy().as_bytes())
        );
        let custody = profile.join("agent-turns").join(key).join("custody");
        fs::create_dir_all(&custody).unwrap();
        let record = custody.join("run-1.json");
        let proof = custody.join("run-1.closed.json");
        let launch = base.join("launch.json");
        let fixture = Self {
            base,
            root,
            record,
            proof,
            launch,
        };
        fixture.prepare();
        fixture
    }
    fn binding(&self) -> Value {
        json!({"generation":"gen-1","operationId":"op-1","runId":"run-1","requestSha256":"a".repeat(64)})
    }
    fn prepare(&self) {
        fs::write(&self.record,serde_json::to_vec(&json!({"format":"codevalanche.agent-turn-custody/v1","workspaceRoot":self.root,"turnId":"run-1","binding":self.binding(),"ticket":TICKET,"kind":"guardian","owner":{"pid":std::process::id(),"birth":"test-owner"},"phase":"prepared","attempts":[]})).unwrap()).unwrap();
    }
    fn launch(&self, args: Value) {
        fs::write(&self.launch,serde_json::to_vec(&json!({"format":"codevalanche.agent-turn-guardian-launch/v1","workspaceRoot":self.root,"stateBase":self.base.join("profile"),"custody":{"turnId":"run-1","binding":self.binding(),"ticket":TICKET,"kind":"guardian"},"ownerPid":std::process::id(),"executable":"/bin/sh","args":args,"cwd":self.root,"attemptId":ATTEMPT,"processIdentity":IDENTITY})).unwrap()).unwrap();
    }
    fn owner(&self) -> std::process::Child {
        self.owner_with_input(Stdio::null())
    }
    fn owner_with_input(&self, input: Stdio) -> std::process::Child {
        let script = r#"const {spawn}=require('node:child_process');const fs=require('node:fs');const launch=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));const record=JSON.parse(fs.readFileSync(process.argv[3],'utf8'));launch.ownerPid=process.pid;record.owner.pid=process.pid;fs.writeFileSync(process.argv[2],JSON.stringify(launch));fs.writeFileSync(process.argv[3],JSON.stringify(record));const child=spawn(process.argv[1],['--agent-turn-guardian',process.argv[2]],{stdio:['inherit','inherit','inherit','pipe'],detached:true,env:process.env});child.unref();child.once('exit',code=>process.exit(code??99));setInterval(()=>{},1000);"#;
        Command::new("node")
            .args([
                "-e",
                script,
                env!("CARGO_BIN_EXE_codevalanche-process-supervisor"),
                self.launch.to_str().unwrap(),
                self.record.to_str().unwrap(),
            ])
            .stdin(input)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("CV_GUARDIAN_TEST_VALUE", "unchanged env")
            .spawn()
            .unwrap()
    }
    fn read(&self, path: &Path) -> Value {
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}
fn until(description: &str, mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !condition() {
        assert!(Instant::now() < deadline, "timed out: {description}");
        std::thread::sleep(Duration::from_millis(10));
    }
}
fn alive(pid: u32) -> bool {
    fs::read_to_string(format!("/proc/{pid}/stat"))
        .is_ok_and(|s| !s[s.rfind(')').unwrap() + 2..].starts_with("Z "))
}

#[test]
fn official_target_argv_env_io_and_exit_are_unchanged_and_closure_is_durable() {
    let fixture = Fixture::new();
    fixture.launch(json!([
        "-c",
        "printf '%s' \"$CV_GUARDIAN_TEST_VALUE\"; printf stderr >&2; exit 7"
    ]));
    let output = fixture.owner().wait_with_output().unwrap();
    assert_eq!(
        output.status.code(),
        Some(7),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, b"unchanged env");
    assert_eq!(output.stderr, b"stderr");
    assert!(
        !fixture.launch.exists(),
        "launch arguments must not remain on disk while a provider runs"
    );
    let query = fixture.base.join("observe.json");
    fs::write(&query,serde_json::to_vec(&json!({"format":"codevalanche.agent-turn-guardian-observe/v1","stateBase":fixture.base.join("profile"),"workspaceRoot":fixture.root,"custody":{"turnId":"run-1","binding":fixture.binding(),"ticket":TICKET,"kind":"guardian"}})).unwrap()).unwrap();
    assert!(
        Command::new(env!("CARGO_BIN_EXE_codevalanche-process-supervisor"))
            .args(["--agent-turn-observe", query.to_str().unwrap()])
            .output()
            .unwrap()
            .status
            .success()
    );
    let proof = fixture.read(&fixture.proof);
    assert_eq!(proof["format"], "codevalanche.agent-turn-closure/v1");
    assert_eq!(proof["binding"], fixture.binding());
    assert_eq!(proof["proofToken"], TICKET);
    assert_eq!(proof["attempts"][0]["processIdentity"], IDENTITY);
    assert_eq!(fixture.read(&fixture.record)["phase"], "closed");
}

#[test]
fn the_official_target_reads_its_input_and_its_arguments_byte_for_byte() {
    use std::io::Write;
    let fixture = Fixture::new();
    fixture.launch(json!(["-c", "printf '%s|%s|' \"$1\" \"$2\"; pwd -P; cat", "official-target", "arg with spaces", "șir"]));
    let mut owner = fixture.owner_with_input(Stdio::piped());
    owner.stdin.take().unwrap().write_all("exact bytes șț\n".as_bytes()).unwrap();
    let output = owner.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(0), "{}", String::from_utf8_lossy(&output.stderr));
    let folder = fixture.root.canonicalize().unwrap();
    assert_eq!(String::from_utf8(output.stdout).unwrap(), format!("arg with spaces|șir|{}\nexact bytes șț\n", folder.display()));
}

/// The record itself is replaced while the CLI runs: its own exit code still arrives, and nothing claims a proven closure.
#[test]
fn a_record_destroyed_while_the_target_runs_keeps_its_exit_and_proves_nothing() {
    let fixture = Fixture::new();
    fixture.launch(json!(["-c", "rm \"$1\" && mkdir \"$1\"; exit 23", "official-target", fixture.record]));
    let output = fixture.owner().wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(23), "{}", String::from_utf8_lossy(&output.stderr));
    assert!(fixture.record.is_dir());
    assert!(!fixture.proof.exists());
}

#[test]
fn an_agent_runs_in_its_own_copy_under_the_profile_and_nowhere_else_in_it() {
    let fixture = Fixture::new();
    let worktrees = fixture.base.join("profile").join("worktrees");
    let copy = worktrees.join("0123456789ab").join("ba9876543210");
    fs::create_dir_all(&copy).unwrap();
    let run_in = |cwd: &Path| {
        fixture.prepare();
        fixture.launch(json!(["-c", "pwd -P"]));
        let mut launch = fixture.read(&fixture.launch);
        launch["cwd"] = json!(cwd);
        fs::write(&fixture.launch, serde_json::to_vec(&launch).unwrap()).unwrap();
        fixture.owner().wait_with_output().unwrap()
    };
    let refused = run_in(&worktrees);
    assert!(!refused.status.success());
    assert!(String::from_utf8_lossy(&refused.stderr).contains("guardian_workspace_mismatch"));
    let output = run_in(&copy);
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        copy.canonicalize().unwrap().to_str().unwrap()
    );
}

#[test]
fn owner_sigkill_reaps_a_setsid_descendant_and_never_proves_only_root_exit() {
    let fixture = Fixture::new();
    let daemon = fixture.root.join("daemon.pid");
    let writes = fixture.root.join("writes");
    fixture.launch(json!(["-c","setsid /bin/sh -c 'echo $$ > daemon.pid; while :; do printf x >> writes; sleep 0.02; done' </dev/null >/dev/null 2>&1 & exit 0"]));
    let mut owner = fixture.owner();
    until("detached descendant alive", || {
        daemon.exists() && writes.exists()
    });
    let pid = fs::read_to_string(&daemon)
        .unwrap()
        .trim()
        .parse::<u32>()
        .unwrap();
    until("root has exited and descendant still writes", || {
        fs::metadata(&writes).unwrap().len() > 5
    });
    assert!(alive(pid));
    assert!(
        !fixture.proof.exists(),
        "the exited CLI root is not proof that all writers are gone"
    );
    assert_eq!(fixture.read(&fixture.record)["phase"], "armed");
    owner.kill().unwrap();
    owner.wait().unwrap();
    let guardian_pid = fixture.read(&fixture.record)["attempts"][0]["pid"]
        .as_u64()
        .unwrap() as u32;
    until("full descendant closure or helper exit", || {
        fixture.proof.exists() || !alive(guardian_pid)
    });
    if !fixture.proof.exists() {
        use std::io::Read;
        let mut error = String::new();
        owner
            .stderr
            .take()
            .unwrap()
            .read_to_string(&mut error)
            .unwrap();
        panic!(
            "guardian stopped without proof: {error}; record={}",
            fixture.read(&fixture.record)
        );
    }
    assert!(
        !alive(pid),
        "the setsid descendant must be reaped before proof publication"
    );
    let length = fs::metadata(&writes).unwrap().len();
    std::thread::sleep(Duration::from_millis(150));
    assert_eq!(fs::metadata(&writes).unwrap().len(), length);
    assert_eq!(fixture.read(&fixture.record)["phase"], "closed");
}

#[test]
fn a_wrong_ticket_refuses_before_any_target_can_write() {
    let fixture = Fixture::new();
    fixture.launch(json!(["-c", "touch forbidden"]));
    let mut launch = fixture.read(&fixture.launch);
    launch["custody"]["ticket"] = json!("00000000-0000-4000-8000-000000000009");
    fs::write(&fixture.launch, serde_json::to_vec(&launch).unwrap()).unwrap();
    let output = fixture.owner().wait_with_output().unwrap();
    assert_ne!(output.status.code(), Some(0));
    assert!(!fixture.root.join("forbidden").exists());
    assert!(!fixture.proof.exists());
    assert_eq!(fixture.read(&fixture.record)["phase"], "prepared");
}

#[test]
fn observation_checks_the_exact_birth_and_never_confuses_a_reused_owner_pid() {
    let fixture = Fixture::new();
    fixture.launch(json!(["-c", "exit 0"]));
    assert_eq!(
        fixture.owner().wait_with_output().unwrap().status.code(),
        Some(0)
    );
    let query = fixture.base.join("observe.json");
    let custody =
        json!({"turnId":"run-1","binding":fixture.binding(),"ticket":TICKET,"kind":"guardian"});
    fs::write(&query,serde_json::to_vec(&json!({"format":"codevalanche.agent-turn-guardian-observe/v1","stateBase":fixture.base.join("profile"),"workspaceRoot":fixture.root,"custody":custody})).unwrap()).unwrap();
    let observe = || {
        let output = Command::new(env!("CARGO_BIN_EXE_codevalanche-process-supervisor"))
            .args(["--agent-turn-observe", query.to_str().unwrap()])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    };
    let seen = observe();
    assert_eq!(seen["ownerDead"], true);
    assert_eq!(seen["proofToken"], TICKET);
    let pid = std::process::id();
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
    let ticks = stat[stat.rfind(')').unwrap() + 1..]
        .split_whitespace()
        .nth(19)
        .unwrap();
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap();
    let mut record = fixture.read(&fixture.record);
    record["owner"] = json!({"pid":pid,"birth":format!("linux:{}:{ticks}",boot.trim())});
    fs::write(&fixture.record, serde_json::to_vec(&record).unwrap()).unwrap();
    assert_eq!(
        observe()["ownerDead"],
        false,
        "closed writers do not prove the logical owner died"
    );
    record["owner"]["birth"] = json!(format!("linux:{}:0", boot.trim()));
    fs::write(&fixture.record, serde_json::to_vec(&record).unwrap()).unwrap();
    assert_eq!(
        observe()["ownerDead"],
        true,
        "same PID with a different kernel birth is a different process"
    );
}

/// 25 Dec 2026, a power cut while an agent worked: its guardian died with it, the attempt stayed armed, and every later
/// message in that project was refused. Another boot proves the end; a dead guardian in this boot does not.
#[test]
fn an_attempt_cut_by_a_power_failure_is_closed_after_the_computer_starts_again() {
    let this_boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap();
    for (boot, closed) in [("00000000-1111-4222-8333-444444444444", true), (this_boot.trim(), false), ("not-a-boot", false)] {
        let fixture = Fixture::new();
        let mut record = fixture.read(&fixture.record);
        record["phase"] = json!("armed");
        record["owner"] = json!({"pid":u32::MAX,"birth":format!("linux:{boot}:7")});
        record["attempts"] = json!([{"attemptId":ATTEMPT,"processIdentity":IDENTITY,"pid":u32::MAX,"phase":"armed"}]);
        fs::write(&fixture.record, serde_json::to_vec(&record).unwrap()).unwrap();
        let query = fixture.base.join("observe.json");
        fs::write(&query,serde_json::to_vec(&json!({"format":"codevalanche.agent-turn-guardian-observe/v1","stateBase":fixture.base.join("profile"),"workspaceRoot":fixture.root,"custody":{"turnId":"run-1","binding":fixture.binding(),"ticket":TICKET,"kind":"guardian"}})).unwrap()).unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_codevalanche-process-supervisor"))
            .args(["--agent-turn-observe", query.to_str().unwrap()])
            .output()
            .unwrap();
        let seen: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(seen["ownerDead"], true, "{boot}");
        assert_eq!(seen["proofToken"] == TICKET, closed, "{boot}: {seen}");
        assert_eq!(fixture.proof.exists(), closed, "{boot}");
        let kept = fixture.read(&fixture.record);
        assert_eq!(kept["attempts"][0]["phase"], if closed { "closed" } else { "armed" }, "{boot}");
    }
}

#[test]
fn proof_storage_failure_does_not_change_the_official_target_result() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new();
    fixture.launch(json!([
        "-c",
        "printf before; while [ ! -f go ]; do sleep 0.01; done; printf after; exit 7"
    ]));
    let owner = fixture.owner();
    until("guardian armed", || {
        fixture.read(&fixture.record)["phase"] == "armed"
    });
    let directory = fixture.record.parent().unwrap();
    fs::set_permissions(directory, fs::Permissions::from_mode(0o500)).unwrap();
    fs::write(fixture.root.join("go"), b"go").unwrap();
    let output = owner.wait_with_output().unwrap();
    fs::set_permissions(directory, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(
        output.status.code(),
        Some(7),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, b"beforeafter");
    assert!(!fixture.proof.exists());
}

#[test]
fn uncontrolled_writer_scope_cannot_be_sealed_from_an_empty_attempt_list() {
    let fixture = Fixture::new();
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap();
    let mut record = fixture.read(&fixture.record);
    record["phase"] = json!("uncontrolled");
    record["owner"] = json!({"pid":u32::MAX,"birth":format!("linux:{}:0",boot.trim())});
    fs::write(&fixture.record, serde_json::to_vec(&record).unwrap()).unwrap();
    let query = fixture.base.join("observe.json");
    fs::write(&query,serde_json::to_vec(&json!({"format":"codevalanche.agent-turn-guardian-observe/v1","stateBase":fixture.base.join("profile"),"workspaceRoot":fixture.root,"custody":{"turnId":"run-1","binding":fixture.binding(),"ticket":TICKET,"kind":"guardian"}})).unwrap()).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_codevalanche-process-supervisor"))
        .args(["--agent-turn-observe", query.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(
        !output.status.success(),
        "unknown writers must never receive a closure proof: {}",
        String::from_utf8_lossy(&output.stdout)
    );
    assert!(!fixture.proof.exists());
    assert_eq!(fixture.read(&fixture.record)["phase"], "uncontrolled");
}

#[test]
fn retries_remain_possible_until_producer_finish_seals_the_whole_scope() {
    let fixture = Fixture::new();
    fixture.launch(json!(["-c", "printf first; exit 3"]));
    let query = fixture.base.join("seal.json");
    fs::write(&query,serde_json::to_vec(&json!({"format":"codevalanche.agent-turn-guardian-observe/v1","stateBase":fixture.base.join("profile"),"workspaceRoot":fixture.root,"custody":{"turnId":"run-1","binding":fixture.binding(),"ticket":TICKET,"kind":"guardian"},"sealCurrent":true,"attemptId":"00000000-0000-4000-8000-000000000004","processIdentity":"00000000-0000-4000-8000-000000000005"})).unwrap()).unwrap();
    let script = r#"const {spawn,spawnSync}=require('node:child_process');const fs=require('node:fs');const exe=process.argv[1],path=process.argv[2],recordPath=process.argv[3],query=process.argv[4];const launch=JSON.parse(fs.readFileSync(path,'utf8'));const record=JSON.parse(fs.readFileSync(recordPath,'utf8'));launch.ownerPid=process.pid;record.owner.pid=process.pid;fs.writeFileSync(recordPath,JSON.stringify(record));function run(config,onExit){fs.writeFileSync(path,JSON.stringify(config));const child=spawn(exe,['--agent-turn-guardian',path],{stdio:['ignore','inherit','inherit','pipe'],detached:true,env:process.env});child.once('exit',onExit);return child}run(launch,code=>{if(code!==3)process.exit(91);run({...launch,args:['-c','printf second; exit 7'],attemptId:'00000000-0000-4000-8000-000000000004',processIdentity:'00000000-0000-4000-8000-000000000005'},next=>{if(next!==7)process.exit(92);const sealed=spawnSync(exe,['--agent-turn-observe',query],{encoding:'utf8'});if(sealed.status!==0)process.exit(93);const proof=JSON.parse(sealed.stdout);if(proof.ownerDead!==false||proof.attemptClosed!==true||!proof.proofToken)process.exit(94);process.exit(7)})});setInterval(()=>{},1000);"#;
    let output = Command::new("node")
        .args([
            "-e",
            script,
            env!("CARGO_BIN_EXE_codevalanche-process-supervisor"),
            fixture.launch.to_str().unwrap(),
            fixture.record.to_str().unwrap(),
            query.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert_eq!(
        output.status.code(),
        Some(7),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, b"firstsecond");
    let record = fixture.read(&fixture.record);
    assert_eq!(record["phase"], "closed");
    assert_eq!(record["attempts"].as_array().unwrap().len(), 2);
    assert_eq!(
        fixture.read(&fixture.proof)["attempts"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn a_closed_record_recovers_a_kill_between_record_and_certificate_publication() {
    let fixture = Fixture::new();
    fixture.launch(json!(["-c", "exit 0"]));
    assert_eq!(
        fixture.owner().wait_with_output().unwrap().status.code(),
        Some(0)
    );
    let query = fixture.base.join("observe.json");
    fs::write(&query,serde_json::to_vec(&json!({"format":"codevalanche.agent-turn-guardian-observe/v1","stateBase":fixture.base.join("profile"),"workspaceRoot":fixture.root,"custody":{"turnId":"run-1","binding":fixture.binding(),"ticket":TICKET,"kind":"guardian"}})).unwrap()).unwrap();
    let observe = || {
        Command::new(env!("CARGO_BIN_EXE_codevalanche-process-supervisor"))
            .args(["--agent-turn-observe", query.to_str().unwrap()])
            .output()
            .unwrap()
    };
    assert!(observe().status.success());
    fs::remove_file(&fixture.proof).unwrap();
    let restored = observe();
    assert!(
        restored.status.success(),
        "{}",
        String::from_utf8_lossy(&restored.stderr)
    );
    assert_eq!(fixture.read(&fixture.proof)["proofToken"], TICKET);
}

#[test]
fn valid_official_argv_is_not_limited_by_json_escape_expansion() {
    let fixture = Fixture::new();
    let argument = "\n".repeat(65536);
    fixture.launch(json!([
        "-c",
        "printf '%s' \"$1$2\"",
        "official-target",
        argument,
        argument
    ]));
    let output = fixture.owner().wait_with_output().unwrap();
    assert_eq!(
        output.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, vec![b'\n'; 131072]);
}

#[test]
fn transient_custody_keeps_execution_available_and_only_acks_real_tree_closure() {
    let fixture = Fixture::new();
    fixture.launch(json!([
        "-c",
        "printf $$ > target.pid; printf unchanged; exit 7"
    ]));
    let mut launch = fixture.read(&fixture.launch);
    launch["custody"] = Value::Null;
    launch.as_object_mut().unwrap().remove("stateBase");
    fs::write(&fixture.launch, serde_json::to_vec(&launch).unwrap()).unwrap();
    let frames = fixture.base.join("frames.json");
    let before = fs::read(&fixture.record).unwrap();
    let script = r#"const{spawn}=require('node:child_process');const fs=require('node:fs');const launch=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));launch.ownerPid=process.pid;fs.writeFileSync(process.argv[2],JSON.stringify(launch));const child=spawn(process.argv[1],['--agent-turn-guardian',process.argv[2]],{stdio:['ignore','inherit','inherit','pipe','ignore','pipe'],detached:true,env:process.env});let frames='';child.stdio[5].on('data',data=>frames+=data);child.once('close',code=>{fs.writeFileSync(process.argv[3],JSON.stringify(frames.trim().split('\n').filter(Boolean).map(JSON.parse)));process.exit(code??99)});setInterval(()=>{},1000);"#;
    let output = Command::new("node")
        .args([
            "-e",
            script,
            env!("CARGO_BIN_EXE_codevalanche-process-supervisor"),
            fixture.launch.to_str().unwrap(),
            frames.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert_eq!(
        output.status.code(),
        Some(7),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, b"unchanged");
    assert_eq!(fs::read(&fixture.record).unwrap(), before);
    assert!(!fixture.proof.exists());
    let frames: Vec<Value> = serde_json::from_slice(&fs::read(&frames).unwrap()).unwrap();
    let started = frames
        .iter()
        .find(|frame| frame["event"] == "targetStarted")
        .unwrap();
    assert_eq!(
        started["pid"].as_u64(),
        Some(
            fs::read_to_string(fixture.root.join("target.pid"))
                .unwrap()
                .trim()
                .parse::<u64>()
                .unwrap()
        )
    );
    assert!(frames
        .iter()
        .any(|frame| frame["event"] == "targetExited" && frame["exitCode"] == 7));
    let contained = frames.last().unwrap();
    assert_eq!(contained["event"], "contained");
    assert_eq!(contained["attemptId"], ATTEMPT);
    assert_eq!(contained["processIdentity"], IDENTITY);
}

struct NativeChild {
    child: Option<std::process::Child>,
    owner: Option<std::os::unix::net::UnixStream>,
    resume: std::os::unix::net::UnixStream,
}
impl NativeChild {
    fn finish(mut self) -> std::process::Output {
        self.child.take().unwrap().wait_with_output().unwrap()
    }
}
impl Drop for NativeChild {
    fn drop(&mut self) {
        self.owner.take();
        if let Some(mut child) = self.child.take() {
            for _ in 0..200 {
                if child.try_wait().ok().flatten().is_some() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}
fn physical_birth(pid: u32) -> String {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
    let ticks = stat[stat.rfind(')').unwrap() + 1..]
        .split_whitespace()
        .nth(19)
        .unwrap();
    format!(
        "linux:{}:{ticks}",
        fs::read_to_string("/proc/sys/kernel/random/boot_id")
            .unwrap()
            .trim()
    )
}
fn native_child(fixture: &Fixture, owner_pid: u32) -> NativeChild {
    native_child_with_birth(fixture, owner_pid, None)
}
fn native_child_with_birth(
    fixture: &Fixture,
    owner_pid: u32,
    controller_birth: Option<&str>,
) -> NativeChild {
    use std::os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::{net::UnixStream, process::CommandExt},
    };
    let mut launch = fixture.read(&fixture.launch);
    launch["ownerPid"] = json!(owner_pid);
    launch["controllerPid"] = json!(std::process::id());
    launch["resumeRequired"] = json!(true);
    fs::write(&fixture.launch, serde_json::to_vec(&launch).unwrap()).unwrap();
    let mut record = fixture.read(&fixture.record);
    record["owner"] = json!({"pid":owner_pid,"birth":physical_birth(owner_pid)});
    record["controllerPid"] = json!(std::process::id());
    record["controllerBirth"] = json!(controller_birth
        .map(str::to_owned)
        .unwrap_or_else(|| physical_birth(std::process::id())));
    fs::write(&fixture.record, serde_json::to_vec(&record).unwrap()).unwrap();
    let (owner, remote_owner) = UnixStream::pair().unwrap();
    let (resume, remote_resume) = UnixStream::pair().unwrap();
    let first = unsafe { libc::fcntl(remote_owner.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 10) };
    let second = unsafe { libc::fcntl(remote_resume.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 10) };
    assert!(first >= 10 && second >= 10);
    let first = unsafe { OwnedFd::from_raw_fd(first) };
    let second = unsafe { OwnedFd::from_raw_fd(second) };
    let (a, b) = (first.as_raw_fd(), second.as_raw_fd());
    let mut command = Command::new(env!("CARGO_BIN_EXE_codevalanche-process-supervisor"));
    command
        .args(["--agent-turn-guardian", fixture.launch.to_str().unwrap()])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    unsafe {
        command.pre_exec(move || {
            if libc::dup2(a, 3) < 0 || libc::dup2(b, 4) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = command.spawn().unwrap();
    NativeChild {
        child: Some(child),
        owner: Some(owner),
        resume,
    }
}
#[test]
fn native_resume_barrier_prevents_any_target_write_and_reports_the_real_cli_pid() {
    use std::io::Write;
    let fixture = Fixture::new();
    fixture.launch(json!([
        "-c",
        "printf $$ > target.pid; printf exact; exit 7"
    ]));
    let mut child = native_child(&fixture, std::process::id());
    until("native attempt armed", || {
        fixture.read(&fixture.record)["phase"] == "armed"
            || child.child.as_mut().unwrap().try_wait().unwrap().is_some()
    });
    assert_eq!(fixture.read(&fixture.record)["phase"], "armed");
    assert!(
        !fixture.root.join("target.pid").exists(),
        "CLI must remain unexecuted until native resume"
    );
    child.resume.write_all(&[1]).unwrap();
    let output = child.finish();
    assert_eq!(
        output.status.code(),
        Some(7),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, b"exact");
    let record = fixture.read(&fixture.record);
    let actual = fs::read_to_string(fixture.root.join("target.pid"))
        .unwrap()
        .parse::<u64>()
        .unwrap();
    assert_eq!(record["attempts"][0]["targetPid"].as_u64(), Some(actual));
    assert_eq!(record["attempts"][0]["targetReady"], true);
    assert_eq!(record["attempts"][0]["targetExitCode"], 7);
    assert_ne!(record["attempts"][0]["pid"].as_u64(), Some(actual));
}
#[test]
fn native_controller_survival_does_not_hide_the_logical_owners_death() {
    use std::io::Write;
    let fixture = Fixture::new();
    let mut owner = Command::new("node")
        .args(["-e", "setInterval(()=>{},1000)"])
        .spawn()
        .unwrap();
    fixture.launch(json!([
        "-c",
        "printf $$ > target.pid; while :; do printf x >> writes; sleep 0.02; done"
    ]));
    let mut child = native_child(&fixture, owner.id());
    child.resume.write_all(&[1]).unwrap();
    until("native target writes", || {
        fixture.root.join("writes").exists()
            || child.child.as_mut().unwrap().try_wait().unwrap().is_some()
    });
    assert!(fixture.root.join("writes").exists());
    let pid = fs::read_to_string(fixture.root.join("target.pid"))
        .unwrap()
        .parse::<u32>()
        .unwrap();
    owner.kill().unwrap();
    owner.wait().unwrap();
    until("logical owner death closes exact tree", || {
        fixture.proof.exists() || child.child.as_mut().unwrap().try_wait().unwrap().is_some()
    });
    assert!(fixture.proof.exists());
    assert!(!alive(pid));
    let output = child.finish();
    assert_eq!(output.status.code(), Some(137));
}

#[test]
fn native_writer_handoff_observes_the_current_physical_owner_without_killing_an_adopted_turn() {
    use std::io::Write;
    let fixture = Fixture::new();
    let mut previous = Command::new("node")
        .args(["-e", "setInterval(()=>{},1000)"])
        .spawn()
        .unwrap();
    let mut next = Command::new("node")
        .args(["-e", "setInterval(()=>{},1000)"])
        .spawn()
        .unwrap();
    fixture.launch(json!([
        "-c",
        "printf $$ > target.pid; while :; do printf x >> writes; sleep 0.02; done"
    ]));
    let mut child = native_child(&fixture, previous.id());
    child.resume.write_all(&[1]).unwrap();
    until("original target writes", || {
        fixture.root.join("writes").exists()
    });
    let pid = fs::read_to_string(fixture.root.join("target.pid"))
        .unwrap()
        .parse::<u32>()
        .unwrap();
    let jobs = fixture.record.parent().unwrap().join("jobs");
    fs::create_dir(&jobs).unwrap();
    let mut binding = fixture.binding();
    binding["runId"] = json!("adopted-run");
    fs::write(
        jobs.join(format!("{IDENTITY}.json")),
        serde_json::to_vec(&json!({
            "format":"codevalanche.agent-turn-job-owner/v1","workspaceRoot":fixture.root,
            "processIdentity":IDENTITY,"owner":{"pid":next.id(),"birth":physical_birth(next.id())},
            "turnId":"adopted-run","binding":binding
        }))
        .unwrap(),
    )
    .unwrap();
    previous.kill().unwrap();
    previous.wait().unwrap();
    std::thread::sleep(Duration::from_millis(100));
    assert!(
        alive(pid),
        "the current owner retains the adopted official CLI"
    );
    assert!(!fixture.proof.exists());
    next.kill().unwrap();
    next.wait().unwrap();
    until("current owner loss closes adopted tree", || {
        fixture.proof.exists() || child.child.as_mut().unwrap().try_wait().unwrap().is_some()
    });
    assert!(fixture.proof.exists());
    assert!(!alive(pid));
    assert_eq!(child.finish().status.code(), Some(137));
}

#[test]
fn an_authenticated_native_controller_can_seal_an_empty_scope_without_treating_its_live_owner_as_dead(
) {
    let fixture = Fixture::new();
    let mut owner = Command::new("node")
        .args(["-e", "setInterval(()=>{},1000)"])
        .spawn()
        .unwrap();
    fixture.launch(json!(["-c", "exit 0"]));
    let mut record = fixture.read(&fixture.record);
    record["owner"] = json!({"pid":owner.id(),"birth":physical_birth(owner.id())});
    record["controllerPid"] = json!(std::process::id());
    record["controllerBirth"] = json!(physical_birth(std::process::id()));
    fs::write(&fixture.record, serde_json::to_vec(&record).unwrap()).unwrap();
    let query = fixture.base.join("observe-native.json");
    fs::write(&query,serde_json::to_vec(&json!({"format":"codevalanche.agent-turn-guardian-observe/v1","workspaceRoot":fixture.root,"stateBase":fixture.base.join("profile"),"custody":{"turnId":"run-1","binding":fixture.binding(),"ticket":TICKET,"kind":"guardian"},"sealCurrent":true})).unwrap()).unwrap();
    let observed = Command::new(env!("CARGO_BIN_EXE_codevalanche-process-supervisor"))
        .args(["--agent-turn-observe", query.to_str().unwrap()])
        .output()
        .unwrap();
    owner.kill().unwrap();
    owner.wait().unwrap();
    assert!(
        observed.status.success(),
        "{}",
        String::from_utf8_lossy(&observed.stderr)
    );
    let result: Value = serde_json::from_slice(&observed.stdout).unwrap();
    assert_eq!(result["ownerDead"], false);
    assert_eq!(result["proofToken"], TICKET);
}

#[test]
fn native_transient_launch_configuration_can_remain_in_a_private_pipe() {
    let fixture = Fixture::new();
    fixture.launch(json!(["-c", "printf memory-only; exit 7"]));
    let mut launch = fixture.read(&fixture.launch);
    launch["custody"] = Value::Null;
    launch["resumeRequired"] = json!(true);
    launch.as_object_mut().unwrap().remove("stateBase");
    fs::remove_file(&fixture.launch).unwrap();
    let script = r#"const{spawn}=require('node:child_process');const launch=JSON.parse(process.argv[2]);launch.ownerPid=process.pid;const child=spawn(process.argv[1],['--agent-turn-guardian','@6'],{stdio:['ignore','inherit','inherit','pipe','pipe','pipe','pipe'],detached:true,env:process.env});child.stdio[6].end(JSON.stringify(launch));child.stdio[4].end(Buffer.from([1]));child.stdio[5].resume();child.once('close',code=>process.exit(code??99));setInterval(()=>{},1000);"#;
    let before = fs::read(&fixture.record).unwrap();
    let output = Command::new("node")
        .args([
            "-e",
            script,
            env!("CARGO_BIN_EXE_codevalanche-process-supervisor"),
            &launch.to_string(),
        ])
        .output()
        .unwrap();
    assert_eq!(
        output.status.code(),
        Some(7),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, b"memory-only");
    assert!(!fixture.launch.exists());
    assert_eq!(fs::read(&fixture.record).unwrap(), before);
    assert!(!fixture.proof.exists());
}

#[test]
fn a_reused_controller_pid_cannot_borrow_a_native_launch_ticket() {
    use std::io::Write;
    let fixture = Fixture::new();
    let mut owner = Command::new("node")
        .args(["-e", "setInterval(()=>{},1000)"])
        .spawn()
        .unwrap();
    fixture.launch(json!(["-c", "printf forbidden > writes; exit 0"]));
    let mut child = native_child_with_birth(&fixture, owner.id(), Some("linux:other-boot:1"));
    let _ = child.resume.write_all(&[1]);
    let output = child.finish();
    owner.kill().unwrap();
    owner.wait().unwrap();
    assert_eq!(output.status.code(), Some(74));
    assert!(!fixture.root.join("writes").exists());
    assert!(!fixture.proof.exists());
    assert_eq!(fixture.read(&fixture.record)["attempts"], json!([]));
}

#[test]
fn a_prelaunch_custody_failure_acknowledges_that_no_official_target_started() {
    let fixture = Fixture::new();
    fixture.launch(json!(["-c", "printf forbidden > writes"]));
    let mut record = fixture.read(&fixture.record);
    record["phase"] = json!("uncontrolled");
    fs::write(&fixture.record, serde_json::to_vec(&record).unwrap()).unwrap();
    let frames = fixture.base.join("failure-frames.json");
    let script = r#"const{spawn}=require('node:child_process');const fs=require('node:fs');const launch=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));launch.ownerPid=process.pid;fs.writeFileSync(process.argv[2],JSON.stringify(launch));const record=JSON.parse(fs.readFileSync(process.argv[4],'utf8'));record.owner.pid=process.pid;fs.writeFileSync(process.argv[4],JSON.stringify(record));const child=spawn(process.argv[1],['--agent-turn-guardian',process.argv[2]],{stdio:['ignore','inherit','inherit','pipe','ignore','pipe'],env:process.env});let frames='';child.stdio[5].on('data',data=>frames+=data);child.once('close',code=>{fs.writeFileSync(process.argv[3],JSON.stringify(frames.trim().split('\n').filter(Boolean).map(JSON.parse)));process.exit(code??99)});setInterval(()=>{},1000);"#;
    let output = Command::new("node")
        .args([
            "-e",
            script,
            env!("CARGO_BIN_EXE_codevalanche-process-supervisor"),
            fixture.launch.to_str().unwrap(),
            frames.to_str().unwrap(),
            fixture.record.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(74));
    assert!(!fixture.root.join("writes").exists());
    let frames: Vec<Value> = serde_json::from_slice(&fs::read(frames).unwrap()).unwrap();
    assert!(frames.iter().any(|frame| frame["format"]
        == "codevalanche.agent-turn-guardian-live/v1"
        && frame["event"] == "targetLaunchFailed"
        && frame["noTargetStarted"] == true
        && frame["attemptId"] == ATTEMPT
        && frame["processIdentity"] == IDENTITY));
    assert!(!frames.iter().any(|frame| frame["event"] == "targetStarted"));
}

#[test]
fn distinct_official_cli_attempts_can_run_in_parallel_under_one_turn_scope() {
    let fixture = Fixture::new();
    fixture.launch(json!([
        "-c",
        "printf first > first; while :; do sleep 0.02; done"
    ]));
    let script = r#"const{spawn}=require('node:child_process');const fs=require('node:fs');const launch=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));launch.ownerPid=process.pid;fs.writeFileSync(process.argv[2],JSON.stringify(launch));const record=JSON.parse(fs.readFileSync(process.argv[3],'utf8'));record.owner.pid=process.pid;fs.writeFileSync(process.argv[3],JSON.stringify(record));const opts={stdio:['ignore','inherit','inherit','pipe'],env:process.env};const first=spawn(process.argv[1],['--agent-turn-guardian',process.argv[2]],opts);const poll=setInterval(()=>{if(!fs.existsSync(launch.cwd+'/first'))return;clearInterval(poll);launch.attemptId='00000000-0000-4000-8000-000000000004';launch.processIdentity='00000000-0000-4000-8000-000000000005';launch.args=['-c','printf second > second; exit 0'];const file=process.argv[2]+'.second';fs.writeFileSync(file,JSON.stringify(launch));const second=spawn(process.argv[1],['--agent-turn-guardian',file],opts);second.once('close',code=>{first.stdio[3].destroy();first.once('close',()=>process.exit(code??99));});},5);setTimeout(()=>process.exit(98),5000).unref();"#;
    let output = Command::new("node")
        .args([
            "-e",
            script,
            env!("CARGO_BIN_EXE_codevalanche-process-supervisor"),
            fixture.launch.to_str().unwrap(),
            fixture.record.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert_eq!(
        output.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(fs::read(fixture.root.join("first")).unwrap(), b"first");
    assert_eq!(fs::read(fixture.root.join("second")).unwrap(), b"second");
    let query = fixture.base.join("parallel-observe.json");
    fs::write(&query,serde_json::to_vec(&json!({"format":"codevalanche.agent-turn-guardian-observe/v1","workspaceRoot":fixture.root,"stateBase":fixture.base.join("profile"),"custody":{"turnId":"run-1","binding":fixture.binding(),"ticket":TICKET,"kind":"guardian"}})).unwrap()).unwrap();
    let observed = Command::new(env!("CARGO_BIN_EXE_codevalanche-process-supervisor"))
        .args(["--agent-turn-observe", query.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(
        observed.status.success(),
        "{}",
        String::from_utf8_lossy(&observed.stderr)
    );
    assert_eq!(
        fixture.read(&fixture.proof)["attempts"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn a_logical_owner_cannot_replace_the_recorded_native_controller_with_itself() {
    let fixture = Fixture::new();
    fixture.launch(json!(["-c", "printf forbidden > writes"]));
    let mut record = fixture.read(&fixture.record);
    record["controllerPid"] = json!(std::process::id());
    record["controllerBirth"] = json!(physical_birth(std::process::id()));
    fs::write(&fixture.record, serde_json::to_vec(&record).unwrap()).unwrap();
    let output = fixture.owner().wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(74));
    assert!(!fixture.root.join("writes").exists());
    assert_eq!(fixture.read(&fixture.record)["attempts"], json!([]));
}
#[test]
fn a_dead_physical_native_controller_can_seal_closed_scope_with_a_live_logical_owner() {
    let fixture = Fixture::new();
    fixture.launch(json!(["-c", "exit 0"]));
    let mut controller = Command::new("node")
        .args(["-e", "setInterval(()=>{},1000)"])
        .spawn()
        .unwrap();
    let controller_birth = physical_birth(controller.id());
    let mut owner = Command::new("node")
        .args(["-e", "setInterval(()=>{},1000)"])
        .spawn()
        .unwrap();
    let mut record = fixture.read(&fixture.record);
    record["owner"] = json!({"pid":owner.id(),"birth":physical_birth(owner.id())});
    record["controllerPid"] = json!(controller.id());
    record["controllerBirth"] = json!(controller_birth);
    fs::write(&fixture.record, serde_json::to_vec(&record).unwrap()).unwrap();
    controller.kill().unwrap();
    controller.wait().unwrap();
    let query = fixture.base.join("old-native-observe.json");
    fs::write(&query,serde_json::to_vec(&json!({"format":"codevalanche.agent-turn-guardian-observe/v1","workspaceRoot":fixture.root,"stateBase":fixture.base.join("profile"),"custody":{"turnId":"run-1","binding":fixture.binding(),"ticket":TICKET,"kind":"guardian"},"sealCurrent":true})).unwrap()).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_codevalanche-process-supervisor"))
        .args(["--agent-turn-observe", query.to_str().unwrap()])
        .output()
        .unwrap();
    owner.kill().unwrap();
    owner.wait().unwrap();
    assert!(output.status.success());
    let result: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(result["ownerDead"], false);
    assert_eq!(result["proofToken"], TICKET);
}

#[test]
fn controller_loss_before_launch_preserves_the_surviving_logical_owners_physical_identity() {
    let fixture = Fixture::new();
    fixture.launch(json!(["-c", "printf forbidden > writes"]));
    let mut actor = Command::new("node")
        .args(["-e", "setInterval(()=>{},1000)"])
        .spawn()
        .unwrap();
    let actor_birth = physical_birth(actor.id());
    let started = fixture.base.join("stopped-guardian.pid");
    let script = r#"const{spawn}=require('node:child_process');const fs=require('node:fs');const launch=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));const record=JSON.parse(fs.readFileSync(process.argv[3],'utf8'));const stat=fs.readFileSync('/proc/self/stat','utf8');const birth='linux:'+fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim()+':'+stat.slice(stat.lastIndexOf(')')+1).trim().split(/\s+/)[19];launch.ownerPid=Number(process.argv[5]);launch.controllerPid=process.pid;record.owner={pid:launch.ownerPid,birth:process.argv[6]};record.controllerPid=process.pid;record.controllerBirth=birth;fs.writeFileSync(process.argv[2],JSON.stringify(launch));fs.writeFileSync(process.argv[3],JSON.stringify(record));const child=spawn('/bin/sh',['-c','kill -STOP $$; exec "$1" "$2" "$3"','guardian-before-exec',process.argv[1],'--agent-turn-guardian',process.argv[2]],{stdio:['ignore','ignore','inherit','pipe'],env:process.env});fs.writeFileSync(process.argv[4],String(child.pid));setInterval(()=>{},1000);"#;
    let mut controller = Command::new("node")
        .args([
            "-e",
            script,
            env!("CARGO_BIN_EXE_codevalanche-process-supervisor"),
            fixture.launch.to_str().unwrap(),
            fixture.record.to_str().unwrap(),
            started.to_str().unwrap(),
            &actor.id().to_string(),
            &actor_birth,
        ])
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    until("guardian stopped before exec", || started.exists());
    let pid = fs::read_to_string(started).unwrap().parse::<u32>().unwrap();
    until("guardian kernel stop", || {
        fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| {
            stat[stat.rfind(')').unwrap() + 1..]
                .split_whitespace()
                .next()
                == Some("T")
        })
    });
    let turns = codevalanche_fs_journal::turn::TurnStore::open(
        &fixture.root,
        &fixture.base.join("profile"),
    )
    .unwrap();
    turns
        .begin_with_owner("prelaunch-native", 1, actor.id())
        .unwrap();
    controller.kill().unwrap();
    controller.wait().unwrap();
    assert_eq!(unsafe { libc::kill(pid as i32, libc::SIGCONT) }, 0);
    until("never-launched attempt closed", || {
        fixture.read(&fixture.record)["attempts"]
            .as_array()
            .is_some_and(|a| a.len() == 1 && a[0]["phase"] == "closed")
    });
    let query = fixture.base.join("prelaunch-loss-observe.json");
    fs::write(&query,serde_json::to_vec(&json!({"format":"codevalanche.agent-turn-guardian-observe/v1","workspaceRoot":fixture.root,"stateBase":fixture.base.join("profile"),"custody":{"turnId":"run-1","binding":fixture.binding(),"ticket":TICKET,"kind":"guardian"},"sealCurrent":true})).unwrap()).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_codevalanche-process-supervisor"))
        .args(["--agent-turn-observe", query.to_str().unwrap()])
        .output()
        .unwrap();
    let current_birth = fixture.read(&fixture.record)["owner"]["birth"].clone();
    let actor_alive = alive(actor.id());
    let ordinary = turns.recover(3).unwrap();
    actor.kill().unwrap();
    actor.wait().unwrap();
    assert_eq!(
        ordinary.active,
        vec!["prelaunch-native"],
        "ordinary physical closure alone cannot retire a live logical producer"
    );
    assert!(ordinary.interrupted.is_empty());
    assert!(actor_alive);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let observed: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        observed["ownerDead"], false,
        "controller loss cannot become a forged claim of logical owner death"
    );
    assert_eq!(current_birth, actor_birth);
    assert!(!fixture.root.join("writes").exists());
    assert_ne!(
        fixture.read(&fixture.proof)["producerRevoked"],
        true,
        "native generation revocation needs its authenticated authority"
    );
}

#[test]
fn full_metadata_quota_before_arm_produces_only_a_no_target_ack() {
    let fixture = Fixture::new();
    fixture.launch(json!(["-c", "printf forbidden > writes"]));
    let jobs = fixture.record.parent().unwrap().join("jobs");
    fs::create_dir(&jobs).unwrap();
    std::fs::File::create(jobs.join("quota-padding.bin"))
        .unwrap()
        .set_len(128 * 1024 * 1024)
        .unwrap();
    let frames = fixture.base.join("quota-frames.json");
    let script = r#"const{spawn}=require('node:child_process');const fs=require('node:fs');const launch=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));const record=JSON.parse(fs.readFileSync(process.argv[3],'utf8'));launch.ownerPid=process.pid;record.owner.pid=process.pid;fs.writeFileSync(process.argv[2],JSON.stringify(launch));fs.writeFileSync(process.argv[3],JSON.stringify(record));const child=spawn(process.argv[1],['--agent-turn-guardian',process.argv[2]],{stdio:['ignore','inherit','inherit','pipe','ignore','pipe'],env:process.env});let frames='';child.stdio[5].on('data',data=>frames+=data);child.once('close',code=>{fs.writeFileSync(process.argv[4],JSON.stringify(frames.trim().split('\n').filter(Boolean).map(JSON.parse)));process.exit(code??99)});setInterval(()=>{},1000);"#;
    let output = Command::new("node")
        .args([
            "-e",
            script,
            env!("CARGO_BIN_EXE_codevalanche-process-supervisor"),
            fixture.launch.to_str().unwrap(),
            fixture.record.to_str().unwrap(),
            frames.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(74));
    assert!(!fixture.root.join("writes").exists());
    assert!(!fixture.proof.exists());
    let frames: Vec<Value> = serde_json::from_slice(&fs::read(frames).unwrap()).unwrap();
    assert!(frames
        .iter()
        .any(|frame| frame["event"] == "targetLaunchFailed" && frame["noTargetStarted"] == true));
    assert!(!frames.iter().any(|frame| frame["event"] == "targetStarted"));
}
#[test]
fn exhausted_metadata_quota_after_cli_start_preserves_exit_and_withholds_proof() {
    let fixture = Fixture::new();
    let padding = fixture.record.parent().unwrap().join("quota-padding.bin");
    fixture.launch(json!([
        "-c",
        "truncate -s 134217728 \"$1\"; printf exact-exit; exit 7",
        "official-target",
        padding
    ]));
    let output = fixture.owner().wait_with_output().unwrap();
    assert_eq!(
        output.status.code(),
        Some(7),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, b"exact-exit");
    let query = fixture.base.join("quota-observe.json");
    fs::write(&query,serde_json::to_vec(&json!({"format":"codevalanche.agent-turn-guardian-observe/v1","workspaceRoot":fixture.root,"stateBase":fixture.base.join("profile"),"custody":{"turnId":"run-1","binding":fixture.binding(),"ticket":TICKET,"kind":"guardian"}})).unwrap()).unwrap();
    let _observed = Command::new(env!("CARGO_BIN_EXE_codevalanche-process-supervisor"))
        .args(["--agent-turn-observe", query.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(
        !fixture.proof.exists(),
        "no closure certificate may exceed the aggregate metadata budget"
    );
}

/// How many times every thread of a process went to sleep so far.
fn sleeps(pid: u32) -> u64 {
    fs::read_dir(format!("/proc/{pid}/task"))
        .unwrap()
        .map(|task| {
            let status = fs::read_to_string(task.unwrap().path().join("status")).unwrap();
            let line = status.lines().find(|line| line.starts_with("voluntary_ctxt_switches:")).unwrap();
            line.rsplit('\t').next().unwrap().trim().parse::<u64>().unwrap()
        })
        .sum()
}

#[test]
fn a_waiting_agent_leaves_the_processor_alone_and_every_end_is_still_seen_at_once() {
    use std::io::Write;
    // The provider's own end, a left-behind process, the lifetime pipe and the owner.
    for ending in ["target", "descendant", "pipe", "owner"] {
        let fixture = Fixture::new();
        let mut owner = Command::new("sleep").arg("60").spawn().unwrap();
        fixture.launch(json!(["-c", if ending == "descendant" {
            "setsid sleep 60 & printf $! > last.pid; exit 0"
        } else {
            "printf $$ > last.pid; exec sleep 60"
        }]));
        let mut child = native_child(&fixture, owner.id());
        child.resume.write_all(&[1]).unwrap();
        let last = fixture.root.join("last.pid");
        until("the agent is up", || fs::read_to_string(&last).is_ok_and(|pid| !pid.is_empty()));
        let settled = Instant::now();
        until("its start is over", || settled.elapsed() >= Duration::from_millis(500));
        let last = fs::read_to_string(&last).unwrap().parse::<u32>().unwrap();
        let guardian = child.child.as_ref().unwrap().id();

        let before = sleeps(guardian);
        let counted = Instant::now();
        until("two seconds were counted", || counted.elapsed() >= Duration::from_secs(2));
        let woken = sleeps(guardian) - before;
        assert!(woken <= 20, "{ending}: a guardian with nothing to do woke {woken} times in two seconds");

        let asked = Instant::now();
        match ending {
            "pipe" => drop(child.owner.take()),
            "owner" => {
                owner.kill().unwrap();
                owner.wait().unwrap();
            }
            // SAFETY: the test's own sleeping process.
            _ => assert_eq!(unsafe { libc::kill(last as i32, libc::SIGKILL) }, 0),
        }
        until("the agent ended", || child.child.as_mut().unwrap().try_wait().unwrap().is_some());
        let took = asked.elapsed();
        assert!(took < Duration::from_millis(200), "{ending}: its end was seen after {took:?}");
        assert!(!alive(last), "{ending}");
        let _ = owner.kill();
        let _ = owner.wait();
        child.finish();
    }
}
