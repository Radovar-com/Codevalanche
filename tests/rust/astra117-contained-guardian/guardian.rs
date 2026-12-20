#![cfg(unix)]
#[path = "../../../desktop/src-tauri/src/contained_process.rs"]
mod contained_process;
use contained_process::create_contained_guardian_piped;
use serde_json::json;
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    path::PathBuf,
    time::{Duration, Instant},
};
struct Fixture {
    base: PathBuf,
    helper: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let base =
            std::env::temp_dir().join(format!("cv-contained-guardian-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&base).unwrap();
        let helper = std::env::var_os("CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                let mut current = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
                loop {
                    let candidate = current
                        .join("desktop/native/rust/target/release/codevalanche-process-supervisor");
                    if candidate.is_file() {
                        break candidate;
                    }
                    if !current.pop() {
                        panic!("prepare native process supervisor first")
                    }
                }
            });
        Self { base, helper }
    }
    fn launch(&self, script: &str, profile: PathBuf) -> serde_json::Value {
        json!({"format":"codevalanche.agent-turn-guardian-launch/v1","workspaceRoot":self.base,"stateBase":profile,"custody":null,"ownerPid":std::process::id(),"controllerPid":std::process::id(),"resumeRequired":true,"executable":"/bin/sh","args":["-c",script],"cwd":self.base,"attemptId":uuid::Uuid::new_v4(),"processIdentity":uuid::Uuid::new_v4()})
    }
    fn env(&self) -> BTreeMap<String, String> {
        BTreeMap::from([
            ("PATH".into(), "/usr/bin:/bin".into()),
            (
                "MARKER".into(),
                self.base.join("marker").to_string_lossy().into_owned(),
            ),
            ("EXACT_VAR".into(), "diacritice șț".into()),
        ])
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}
fn until(mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !condition() {
        assert!(Instant::now() < deadline, "target did not reach checkpoint");
        std::thread::sleep(Duration::from_millis(5));
    }
}
#[test]
fn native_resume_barrier_preserves_stdio_env_and_exposes_actual_cli_pid() {
    let f = Fixture::new();
    let launch=f.launch("printf '%s' \"$EXACT_VAR\" > \"$MARKER\"; read line; printf 'got:%s' \"$line\"; printf 'warning' >&2; exit 7",f.base.join("profile"));
    let mut piped = create_contained_guardian_piped(&f.helper, &launch, &f.env()).unwrap();
    let launcher = piped.child.pid;
    std::thread::sleep(Duration::from_millis(80));
    assert!(!f.base.join("marker").exists());
    piped.child.resume().unwrap();
    assert_ne!(
        piped.child.pid, launcher,
        "public PID must be actual CLI, not guardian"
    );
    until(|| f.base.join("marker").exists());
    assert_eq!(
        fs::read_to_string(f.base.join("marker")).unwrap(),
        "diacritice șț"
    );
    piped.stdin.write_all(b"exact input\n").unwrap();
    drop(piped.stdin);
    until(|| piped.child.exit_code().is_some());
    let receipt = piped
        .child
        .terminate_and_confirm_empty(Duration::from_secs(5))
        .unwrap();
    assert_eq!(receipt.root_pid(), piped.child.pid);
    assert_eq!(piped.child.exit_code(), Some(7));
    let (mut out, mut err) = (String::new(), String::new());
    piped.stdout.read_to_string(&mut out).unwrap();
    piped.stderr.read_to_string(&mut err).unwrap();
    assert_eq!(out, "got:exact input");
    assert_eq!(err, "warning");
}
#[test]
fn native_cancellation_before_resume_never_runs_official_target() {
    let f = Fixture::new();
    let launch = f.launch("printf forbidden > \"$MARKER\"", f.base.join("profile"));
    let mut piped = create_contained_guardian_piped(&f.helper, &launch, &f.env()).unwrap();
    piped
        .child
        .terminate_and_confirm_empty(Duration::from_secs(5))
        .unwrap();
    assert!(!f.base.join("marker").exists());
}
#[test]
fn missing_target_never_started_is_proven_only_after_scoped_full_closure() {
    let f = Fixture::new();
    let mut launch = f.launch("", f.base.join("profile"));
    launch["executable"] = json!(f.base.join("missing-cli"));
    launch["args"] = json!([]);
    let mut piped = create_contained_guardian_piped(&f.helper, &launch, &f.env()).unwrap();
    assert!(!piped.child.never_started_confirmed());
    assert!(piped.child.resume().is_err());
    piped
        .child
        .terminate_and_confirm_empty(Duration::from_secs(5))
        .unwrap();
    assert!(piped.child.never_started_confirmed());
    assert!(!f.base.join("marker").exists());
}
#[test]
fn no_capture_mode_needs_no_profile_disk_writes() {
    let f = Fixture::new();
    let broken = f.base.join("not-a-directory");
    fs::write(&broken, b"storage unavailable").unwrap();
    let launch = f.launch("printf preserved > \"$MARKER\"; exit 0", broken);
    let mut piped = create_contained_guardian_piped(&f.helper, &launch, &f.env()).unwrap();
    piped.child.resume().unwrap();
    until(|| piped.child.exit_code().is_some());
    piped
        .child
        .terminate_and_confirm_empty(Duration::from_secs(5))
        .unwrap();
    assert_eq!(fs::read(f.base.join("marker")).unwrap(), b"preserved");
}
#[cfg(target_os = "linux")]
#[test]
fn native_stop_waits_for_setsid_descendant_full_tree_closure() {
    let f = Fixture::new();
    let launch=f.launch("setsid /bin/sh -c 'while :; do printf x >> \"$MARKER\"; sleep 0.01; done' & while :; do sleep 1; done",f.base.join("profile"));
    let mut piped = create_contained_guardian_piped(&f.helper, &launch, &f.env()).unwrap();
    piped.child.resume().unwrap();
    until(|| f.base.join("marker").exists());
    piped
        .child
        .terminate_and_confirm_empty(Duration::from_secs(5))
        .unwrap();
    let bytes = fs::read(f.base.join("marker")).unwrap();
    std::thread::sleep(Duration::from_millis(80));
    assert_eq!(fs::read(f.base.join("marker")).unwrap(), bytes);
}
