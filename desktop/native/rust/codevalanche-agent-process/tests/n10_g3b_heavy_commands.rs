//! G3b opt-in build serialization. Native Windows .cmd programs, spaced paths,
//! two checkout folders and physical process/file observations. No agent CLI.
#![cfg(windows)]

use std::os::windows::process::CommandExt;
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Child, Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};

const HELPER: &str = env!("CARGO_BIN_EXE_codevalanche-agent-process-host");

struct Lab {
    root: PathBuf,
    program: PathBuf,
    shim: PathBuf,
}
impl Lab {
    fn new() -> Self {
        let base = std::env::var_os("FN3_TEST_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        fs::create_dir_all(&base).unwrap();
        let root = tempfile::Builder::new()
            .prefix("g3b commands with spaces ")
            .tempdir_in(base)
            .unwrap()
            .keep();
        for name in ["copy one", "copy two", "program files", "shim directory"] {
            fs::create_dir(root.join(name)).unwrap();
        }
        let program = root.join("program files/fake build.cmd");
        fs::write(&program, "@echo off\r\n\"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -NoLogo -NoProfile -NonInteractive -File \"%~dp0build program.ps1\" %*\r\nexit /b %errorlevel%\r\n").unwrap();
        fs::write(root.join("program files/build program.ps1"), r#"param([string]$Name, [string]$Payload)
$ErrorActionPreference='Stop'
$root=$env:N10_G3B_ROOT
$active=$null
try { $active=[IO.File]::Open((Join-Path $root 'observed-active'), 'OpenOrCreate', 'ReadWrite', 'None') }
catch { [IO.File]::WriteAllText((Join-Path $root ($Name+'.overlap')), 'overlap'); exit 31 }
try {
 [IO.File]::WriteAllText((Join-Path $root ($Name+'.start')), [DateTime]::UtcNow.Ticks.ToString())
 [Console]::WriteLine($Payload)
 [Console]::Error.WriteLine('native-stderr')
 [IO.File]::WriteAllText((Join-Path $root ($Name+'.cwd')), [Environment]::CurrentDirectory)
 $deadline=[DateTime]::UtcNow.AddSeconds(15)
 while(-not [IO.File]::Exists((Join-Path $root ($Name+'.release')))) {
  if([DateTime]::UtcNow -gt $deadline) { exit 32 }
  Start-Sleep -Milliseconds 20
 }
 [IO.File]::WriteAllText((Join-Path $root ($Name+'.end')), [DateTime]::UtcNow.Ticks.ToString())
} finally { if($active) { $active.Dispose() } }
if($Payload -eq 'exit three') { exit 3 }
exit 0
"#).unwrap();
        let shim = root.join("shim directory/fakebuild.exe");
        // The temp folder and the build output may be on different drives, where a hard link is refused.
        fs::hard_link(HELPER, &shim).or_else(|_| fs::copy(HELPER, &shim).map(|_| ())).unwrap();
        fs::write(root.join("shim directory/codevalanche-heavy.json"), serde_json::to_vec(&serde_json::json!({
            "version": 1, "lockFile": root.join("heavy-jobs.lock"),
            "commands": {"fakebuild": program},
            "waitingMessage": "Waiting for another build.", "timeoutMessage": "The build waited for 30 minutes.",
            "failedMessage": "The selected build could not start."
        })).unwrap()).unwrap();
        Self {
            root,
            program,
            shim,
        }
    }
    fn command(&self, executable: &Path, name: &str, payload: &str, copy: &str) -> Command {
        let mut c = Command::new(executable);
        c.args([name, payload])
            .current_dir(self.root.join(copy))
            .env("N10_G3B_ROOT", &self.root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(0x08000000);
        c
    }
    fn release(&self, name: &str) {
        fs::write(self.root.join(format!("{name}.release")), b"release").unwrap();
    }
    fn wait(&self, name: &str, kind: &str) -> bool {
        let until = Instant::now() + Duration::from_secs(10);
        while Instant::now() < until {
            if self.root.join(format!("{name}.{kind}")).is_file() {
                return true;
            }
            thread::sleep(Duration::from_millis(10));
        }
        false
    }
}

// No PID lookup or kill. Release only the fake programs created by this lab;
// their own bounded wait also ends if an assertion unwinds.
struct Running<'a> {
    lab: &'a Lab,
    name: &'static str,
    child: Option<Child>,
}
impl<'a> Running<'a> {
    fn spawn(lab: &'a Lab, program: &Path, name: &'static str, payload: &str, copy: &str) -> Self {
        Self {
            lab,
            name,
            child: Some(lab.command(program, name, payload, copy).spawn().unwrap()),
        }
    }
    fn finish(mut self) -> Output {
        self.lab.release(self.name);
        self.child.take().unwrap().wait_with_output().unwrap()
    }
}
impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.lab.release(self.name);
        if let Some(mut c) = self.child.take() {
            let _ = c.wait();
        }
    }
}

#[test]
fn n10_g3b_14_shim_serialises_two_builds() {
    // Witness: the same two native programs overlap without an opt-in shim.
    let control = Lab::new();
    let first = Running::spawn(
        &control,
        &control.program,
        "one",
        "value with spaces",
        "copy one",
    );
    assert!(
        control.wait("one", "start"),
        "the native .cmd control did not start"
    );
    let second = Running::spawn(
        &control,
        &control.program,
        "two",
        "value with spaces",
        "copy two",
    );
    assert!(
        control.wait("two", "overlap"),
        "control did not observe concurrent native builds"
    );
    assert_eq!(second.finish().status.code(), Some(31));
    assert!(first.finish().status.success());
    eprintln!("G3B_CONTROL native .cmd builds overlapped in two spaced checkout folders");

    let lab = Lab::new();
    let first = Running::spawn(&lab, &lab.shim, "one", "value with spaces", "copy one");
    assert!(
        lab.wait("one", "start"),
        "the opt-in shim did not launch the native .cmd program"
    );
    let second = Running::spawn(&lab, &lab.shim, "two", "value with spaces", "copy two");
    // The physical build observer fails a concurrent program immediately.
    thread::sleep(Duration::from_millis(750));
    assert!(
        !lab.root.join("two.overlap").exists(),
        "the shim let a second build overlap"
    );
    let out1 = first.finish();
    assert!(
        lab.wait("two", "start"),
        "the second build never acquired the released lock"
    );
    let out2 = second.finish();
    assert!(
        out1.status.success() && out2.status.success(),
        "first={out1:?}; second={out2:?}"
    );
    assert!(!lab.root.join("two.overlap").exists());
    let ticks = |p: &str| {
        fs::read_to_string(lab.root.join(p))
            .unwrap()
            .parse::<u64>()
            .unwrap()
    };
    assert!(
        ticks("two.start") >= ticks("one.end"),
        "the second native build started before the first ended"
    );
    for (out, copy) in [(&out1, "copy one"), (&out2, "copy two")] {
        assert_eq!(
            String::from_utf8_lossy(&out.stdout).trim(),
            "value with spaces"
        );
        assert!(String::from_utf8_lossy(&out.stderr).contains("native-stderr"));
        let name = if copy == "copy one" { "one" } else { "two" };
        assert_eq!(
            fs::read_to_string(lab.root.join(format!("{name}.cwd"))).unwrap(),
            lab.root.join(copy).to_string_lossy()
        );
    }
    eprintln!(
        "G3B_SERIALIZED firstEnd={} secondStart={}",
        ticks("one.end"),
        ticks("two.start")
    );
}

#[test]
fn n10_g3b_16_shim_passes_exit_code_and_output() {
    let lab = Lab::new();
    lab.release("one");
    let out = lab
        .command(&lab.shim, "one", "exit three", "copy one")
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(3), "{out:?}");
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "exit three");
    assert_eq!(String::from_utf8_lossy(&out.stderr).trim(), "native-stderr");
}

/// RV4 G3b-F2: when the lock stays taken past the wait budget (30 minutes in
/// the app; 1 second here through the lab-only maxWaitSec), the shim says so
/// in one line, runs the real program without the lock and returns its code.
#[test]
fn n10_g3b_f2_shim_runs_the_program_after_the_wait_and_returns_its_code() {
    let lab = Lab::new();
    let manifest = lab.root.join("shim directory/codevalanche-heavy.json");
    let mut config: serde_json::Value = serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
    config["maxWaitSec"] = 1.into();
    fs::write(&manifest, serde_json::to_vec(&config).unwrap()).unwrap();
    let held = fs::OpenOptions::new().read(true).write(true).create(true).truncate(false)
        .open(lab.root.join("heavy-jobs.lock")).unwrap();
    held.try_lock().expect("the test holds the build lock");
    lab.release("one");
    let out = lab.command(&lab.shim, "one", "exit three", "copy one").output().unwrap();
    assert_eq!(out.status.code(), Some(3), "the program's own code, never a shim failure: {out:?}");
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "exit three");
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(stderr.matches("The build waited for 30 minutes.").count(), 1, "{stderr}");
    assert!(stderr.contains("native-stderr"), "{stderr}");
    drop(held);
}

#[test]
fn n10_g3b_installed_cmd_runs_from_spaced_paths() {
    use codevalanche_agent_process::heavy_commands::{install, Messages};
    let lab = Lab::new();
    lab.release("one");
    let mut env = std::env::vars().collect::<std::collections::BTreeMap<_, _>>();
    env.retain(|k, _| !k.eq_ignore_ascii_case("PATH"));
    env.insert(
        "PATH".into(),
        lab.root
            .join("program files")
            .to_string_lossy()
            .into_owned(),
    );
    let dir = install(
        Path::new(HELPER),
        &lab.root.join("installed shims"),
        &lab.root.join("install.lock"),
        &["fake build.cmd".into()],
        &mut env,
        Messages {
            waiting_message: "Waiting.".into(),
            timeout_message: "Timed out.".into(),
            failed_message: "Cannot start.".into(),
        },
    )
    .unwrap()
    .unwrap();
    let out = lab
        .command(
            &dir.join("fake build.cmd"),
            "one",
            "value with spaces",
            "copy one",
        )
        .envs(env)
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    assert_eq!(
        String::from_utf8_lossy(&out.stdout).trim(),
        "value with spaces"
    );
    assert_eq!(
        fs::read_to_string(lab.root.join("one.cwd")).unwrap(),
        lab.root.join("copy one").to_string_lossy()
    );
}
