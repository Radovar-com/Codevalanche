//! S4 harness: the real runtime, the production Claude actor and helper over a
//! fake Claude CLI (PowerShell) inside a kill-on-close Job. Included by
//! `tests/n10_s4_stop.rs` and `tests/n10_s4_count.rs`.

use codevalanche_agent_process::{HelperRunner, ProbeError, ProbeOutput};
use codevalanche_agent_runtime::{
    actors::{self, ActorAuthority, ActorResources, RunningActor},
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    runtime::{ActorFactory, NativeActorPlan, NativeRuntime},
    AgentContext, AgentResult,
};
use serde_json::json;
use std::{
    collections::BTreeMap,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        mpsc, Arc,
    },
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE, WAIT_TIMEOUT},
    System::Threading::{
        OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    },
};

/// One process, held by the handle opened when its pid was captured.
pub struct Held {
    pub label: String,
    pub pid: u32,
    handle: HANDLE,
}
// SAFETY: an owned kernel handle, usable from any thread.
unsafe impl Send for Held {}
unsafe impl Sync for Held {}
impl Held {
    pub fn open(label: &str, pid: u32) -> Option<Self> {
        // SAFETY: plain Win32 call; a null handle is checked below.
        let handle = unsafe {
            OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
        };
        (!handle.is_null()).then(|| Held { label: label.into(), pid, handle })
    }
    pub fn alive(&self) -> bool {
        // SAFETY: the handle is owned and open.
        unsafe { WaitForSingleObject(self.handle, 0) == WAIT_TIMEOUT }
    }
    pub fn kill(&self) {
        if self.alive() {
            // SAFETY: this test made the process and owns the handle.
            unsafe { TerminateProcess(self.handle, 1) };
        }
    }
}
impl Drop for Held {
    fn drop(&mut self) {
        // SAFETY: closed once, here.
        unsafe { CloseHandle(self.handle) };
    }
}

/// The host runner: the helper inside a kill-on-close Job (as the desktop's
/// contained child), closed when the actor's runner cancels it.
pub struct JobRunner(pub Arc<AtomicU32>);
impl HelperRunner for JobRunner {
    fn run(
        &self,
        command: &mut std::process::Command,
        _: Duration,
        _: usize,
        cancel: &AtomicBool,
        started: mpsc::SyncSender<Result<(), ProbeError>>,
    ) -> Result<ProbeOutput, ProbeError> {
        let mut child = codevalanche_process_supervisor::bounded_exchange::OwnedProcess::spawn(command)?;
        self.0.store(child.id(), Ordering::SeqCst);
        let mut out = child.take_stdout().ok_or(ProbeError::Io)?;
        let mut err = child.take_stderr().ok_or(ProbeError::Io)?;
        let out = std::thread::spawn(move || {
            let mut b = Vec::new();
            let _ = out.read_to_end(&mut b);
            b
        });
        let err = std::thread::spawn(move || {
            let mut b = Vec::new();
            let _ = err.read_to_end(&mut b);
        });
        let _ = started.send(Ok(()));
        let status = loop {
            if cancel.load(Ordering::Acquire) {
                break None;
            }
            match child.try_wait() {
                Ok(Some(status)) => break Some(status.success()),
                Ok(None) => std::thread::sleep(Duration::from_millis(10)),
                Err(_) => break Some(false),
            }
        };
        child.terminate();
        let stdout = out.join().unwrap_or_default();
        let _ = err.join();
        match status {
            Some(success) => Ok(ProbeOutput { success, stdout }),
            None => Err(ProbeError::Cancelled),
        }
    }
}

struct Custody;
impl ActorAuthority for Custody {
    fn before_setup(&self) -> std::io::Result<Box<dyn codevalanche_agent_process::SetupGuard>> {
        Ok(Box::new(()))
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

struct FakeCli {
    facts: ModelFacts,
    script: PathBuf,
    cwd: PathBuf,
}
/// P13: false makes the account's check fail (its key rotated) from then on.
pub static ACCOUNT_CURRENT: AtomicBool = AtomicBool::new(true);

impl ModelReservation for FakeCli {
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }
    fn assert_current(&self) -> AgentResult<()> {
        if ACCOUNT_CURRENT.load(Ordering::SeqCst) {
            Ok(())
        } else {
            Err(codevalanche_agent_runtime::AgentError::new(409, "claude_cli_credential_rotated", "rotated"))
        }
    }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
        let system = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let mut environment = BTreeMap::new();
        for name in ["SystemRoot", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA"] {
            if let Ok(value) = std::env::var(name) {
                environment.insert(name.to_owned(), value);
            }
        }
        environment.insert("PATH".into(), format!(r"{system}\System32;{system};{system}\System32\WindowsPowerShell\v1.0"));
        Ok(LaunchMaterial {
            executable: PathBuf::from(format!(r"{system}\System32\WindowsPowerShell\v1.0\powershell.exe")),
            args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]
                .into_iter()
                .map(str::to_owned)
                .chain([self.script.display().to_string()])
                .collect(),
            cwd: self.cwd.clone(),
            environment,
        })
    }
}

/// The production Claude actor over the fake CLI and the Job runner.
pub struct Turn {
    pub helper: PathBuf,
    pub script: PathBuf,
    pub cwd: PathBuf,
    pub helper_pid: Arc<AtomicU32>,
}
impl ActorFactory for Turn {
    fn start(&self, mut resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        resources.model = Arc::new(FakeCli {
            facts: resources.model.facts().clone(),
            script: self.script.clone(),
            cwd: self.cwd.clone(),
        });
        resources.authority = Arc::new(Custody);
        resources.runner = Arc::new(JobRunner(self.helper_pid.clone()));
        Ok(actors::claude::spawn(
            resources,
            actors::claude::ClaudeRun {
                helper: self.helper.clone(),
                launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":["claude"]}),
                collector_options: json!({}),
                initial_input: json!({"type":"user","message":{"role":"user","content":"Run the long command."}}),
                accepts_effort: true,
                mcp: None,
                parked: None,
                plugin: None,
            },
            4,
        ))
    }
}

pub fn helper() -> PathBuf {
    let exe = std::env::current_exe().unwrap();
    // In the profile folder; how far above the test it is depends on the Cargo version.
    exe.ancestors()
        .skip(1)
        .map(|dir| dir.join("codevalanche-agent-process-host.exe"))
        .find(|helper| helper.is_file())
        .unwrap_or_else(|| panic!("preparation: build codevalanche-agent-process-host first (above {})", exe.display()))
}

fn quote(p: &Path) -> String {
    p.display().to_string().replace('\'', "''")
}

/// How long the preparation may take before a case begins: a hosted machine can take minutes to
/// start a few PowerShells. No case measures anything during it.
pub const PREPARATION: Duration = Duration::from_secs(300);

/// `Say 'line'` for the scripts below: adds a line to the file the test is reading meanwhile.
/// `Add-Content` gives up when the file is open elsewhere, and its line is then never there.
fn say(file: &Path) -> String {
    format!(
        "function Say($line) {{ for(;;) {{ try {{ [IO.File]::AppendAllText('{}', $line + \"`r`n\"); return }} catch [IO.IOException] {{ Start-Sleep -Milliseconds 5 }} }} }}\r\n",
        quote(file)
    )
}

/// How the fake CLI ends its turn: `End` answers (the turn ends normally
/// while its long command keeps running), `Open` keeps the turn open.
#[derive(Clone, Copy, PartialEq)]
pub enum Mode {
    Open,
    /// Claude Code 2.1.336 acknowledges interrupt, then reports its interrupted turn.
    InterruptedResult,
    End,
    /// P13: the CLI reports a lost connection and never answers.
    Lost,
    /// P13: the CLI exits in the middle of the turn, without an answer.
    Crash,
}

pub struct Scenario {
    pub dir: tempfile::TempDir,
    pub pids: PathBuf,
    pub runtime: Arc<NativeRuntime>,
    pub ctx: AgentContext,
    pub run: String,
    pub helper_pid: Arc<AtomicU32>,
    _temp: tempfile::TempDir,
    made: std::sync::Mutex<Vec<Held>>,
}

impl Scenario {
    /// Starts one turn of the fake CLI. With `before_turn`, a process that
    /// is not the turn's (a preview left by an earlier turn) starts inside
    /// the actor's Job before the turn's first message is read.
    pub fn start(mode: Mode, before_turn: bool) -> Self {
        Self::start_with(mode, before_turn, None)
    }



    /// RV1 scenario 5: the turn's child starts a new grandchild every 20 ms
    /// (`waitfor.exe /T 600 <marker><n>`, found by that marker in its command
    /// line, and its pid written as `gc <pid>`), so one is being started while
    /// the Stop ends its parent.
    pub fn start_spawning(marker: &str) -> Self {
        Self::start_with(Mode::Open, false, Some(marker))
    }

    fn start_with(mode: Mode, before_turn: bool, spawning: Option<&str>) -> Self {
        let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
        let dir = tempfile::tempdir_in(root).unwrap();
        let pids = dir.path().join("pids.txt");
        let (cli, child, grandchild, older) = (
            dir.path().join("cli.ps1"),
            dir.path().join("child.ps1"),
            dir.path().join("grandchild.ps1"),
            dir.path().join("older.ps1"),
        );
        let ps = |file: &Path| format!("'-NoProfile','-ExecutionPolicy','Bypass','-File','\"{}\"'", quote(file));
        std::fs::write(&grandchild, format!(
            "{say}Say \"grandchild $PID\"\r\nStart-Sleep -Seconds 600\r\n",
            say = say(&pids))).unwrap();
        if let Some(marker) = spawning {
            std::fs::write(&child, format!(
                "{say}Say \"child $PID\"\r\n$w = Join-Path $env:SystemRoot 'System32\\waitfor.exe'\r\nfor($i=0; $i -lt 400; $i++){{ $g = Start-Process -PassThru -WindowStyle Hidden -FilePath $w -ArgumentList '/T','600',('{m}' + $i); Say ('gc ' + $g.Id); Start-Sleep -Milliseconds 20 }}\r\nStart-Sleep -Seconds 600\r\n",
                say = say(&pids), m = marker)).unwrap();
        } else {
            std::fs::write(&child, format!(
                "{say}Say \"child $PID\"\r\nStart-Process -WindowStyle Hidden -FilePath powershell.exe -ArgumentList {g} | Out-Null\r\nStart-Sleep -Seconds 600\r\n",
                say = say(&pids), g = ps(&grandchild))).unwrap();
        }
        std::fs::write(&older, format!(
            "{say}Say \"older $PID\"\r\nStart-Sleep -Seconds 600\r\n",
            say = say(&pids))).unwrap();
        let session = "11111111-1111-4111-8111-111111111111";
        let answer = if mode == Mode::End {
            format!(
                "  $deadline=(Get-Date).AddSeconds(300); while(-not ((Get-Content -LiteralPath '{p}' -ErrorAction SilentlyContinue) -match '^grandchild ') -and (Get-Date) -lt $deadline){{ Start-Sleep -Milliseconds 50 }}\r\n  $out.WriteLine('{{\"type\":\"assistant\",\"message\":{{\"id\":\"m1\",\"model\":\"fixture-model\",\"content\":[{{\"type\":\"text\",\"text\":\"started\"}}]}}}}'); $out.WriteLine('{{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"started\",\"session_id\":\"{session}\",\"usage\":{{\"input_tokens\":1,\"output_tokens\":2}}}}'); $out.Flush()\r\n",
                p = quote(&pids))
        } else if mode == Mode::InterruptedResult {
            r#"  $out.WriteLine('{"type":"assistant","session_id":"11111111-1111-4111-8111-111111111111","message":{"id":"m","model":"fixture-model","content":[{"type":"text","text":"in progress"}]}}')
  $out.Flush()
"#.into()
        } else if mode == Mode::Lost || mode == Mode::Crash {
            let then = if mode == Mode::Lost {
                "$out.WriteLine('{\"type\":\"system\",\"subtype\":\"api_retry\",\"attempt\":1,\"max_retries\":10,\"retry_delay_ms\":500,\"error_status\":null,\"error\":\"unknown\"}'); $out.Flush()"
            } else {
                "[Environment]::Exit(1)"
            };
            format!(
                "  $deadline=(Get-Date).AddSeconds(300); while(-not ((Get-Content -LiteralPath '{p}' -ErrorAction SilentlyContinue) -match '^grandchild ') -and (Get-Date) -lt $deadline){{ Start-Sleep -Milliseconds 50 }}\r\n  {then}\r\n",
                p = quote(&pids))
        } else {
            String::new()
        };
        let early = if before_turn {
            format!("Start-Process -NoNewWindow -FilePath powershell.exe -ArgumentList {o} | Out-Null\r\n$deadline=(Get-Date).AddSeconds(300); while(-not ((Get-Content -LiteralPath '{p}' -ErrorAction SilentlyContinue) -match '^older ') -and (Get-Date) -lt $deadline){{ Start-Sleep -Milliseconds 50 }}\r\n", o = ps(&older), p = quote(&pids))
        } else {
            String::new()
        };
        let interrupted = if mode == Mode::InterruptedResult {
            r#"if ($f.request.subtype -eq 'interrupt') {
                $out.WriteLine('{"type":"result","subtype":"error_during_execution","is_error":true,"session_id":"11111111-1111-4111-8111-111111111111","errors":["interrupted"]}')
                $out.Flush()
                Set-Content -LiteralPath (Join-Path $PSScriptRoot 'tail-sent') -Value $f.request_id
            }"#
        } else {
            ""
        };
        std::fs::write(&cli, format!(
            "$out=[Console]::Out\r\n{say}Say \"cli $PID\"\r\n{early}while(($line=[Console]::In.ReadLine()) -ne $null){{\r\n try {{ $f = $line | ConvertFrom-Json }} catch {{ continue }}\r\n if($f.type -eq 'control_request'){{ $out.WriteLine('{{\"type\":\"control_response\",\"response\":{{\"subtype\":\"success\",\"request_id\":\"' + $f.request_id + '\",\"response\":{{}}}}}}'); $out.Flush(); {interrupted}\r\n continue }}\r\n if($f.type -eq 'user'){{\r\n  $out.WriteLine('{{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"{session}\",\"model\":\"fixture-model\"}}'); $out.Flush()\r\n  Start-Sleep -Milliseconds 300\r\n  Start-Process -NoNewWindow -FilePath powershell.exe -ArgumentList {c} | Out-Null\r\n{answer} }}\r\n}}\r\nStart-Sleep -Seconds 600\r\n",
            say = say(&pids), c = ps(&child))).unwrap();

        let helper_pid = Arc::new(AtomicU32::new(0));
        let actor = Turn { helper: helper(), script: cli, cwd: dir.path().into(), helper_pid: helper_pid.clone() };
        let (temp, runtime, ctx, run, _) = crate::runtime_fixture::execution_fixture(Arc::new(actor), false);
        runtime.execute(&ctx, &run).unwrap();
        Scenario { dir, pids, runtime, ctx, run, helper_pid, _temp: temp, made: Default::default() }
    }

    /// Waits until every label wrote its pid, opens and keeps each one.
    pub fn capture(&self, labels: &[&str]) -> Vec<(String, u32)> {
        let began = Instant::now();
        loop {
            let text = std::fs::read_to_string(&self.pids).unwrap_or_default();
            let found: Vec<(String, u32)> = text
                .lines()
                .filter_map(|l| l.split_once(' ').and_then(|(a, b)| Some((a.trim().to_owned(), b.trim().parse().ok()?))))
                .collect();
            if labels.iter().all(|l| found.iter().any(|(f, _)| f == l)) || began.elapsed() > PREPARATION {
                let mut made = self.made.lock().unwrap();
                for (label, pid) in &found {
                    if !made.iter().any(|h| h.pid == *pid) {
                        if let Some(h) = Held::open(label, *pid) {
                            made.push(h);
                        }
                    }
                }
                if self.helper_pid.load(Ordering::SeqCst) != 0 && !made.iter().any(|h| h.label == "helper") {
                    if let Some(h) = Held::open("helper", self.helper_pid.load(Ordering::SeqCst)) {
                        made.push(h);
                    }
                }
                let ready = labels.iter().all(|l| made.iter().any(|h| h.label == *l && h.alive()));
                drop(made);
                assert!(
                    ready,
                    "preparation: not every process started within {PREPARATION:?} (seen {found:?}; run {}, running {}, helper pid {})\n{}",
                    self.status(),
                    self.running(),
                    self.helper_pid.load(Ordering::SeqCst),
                    self.started_so_far()
                );
                return found;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// For a preparation that failed: the last events of the run, the pid file as it is, and every process that runs one of
    /// this scenario's scripts or was started by the helper, with its age and what it waits for.
    fn started_so_far(&self) -> String {
        let file = std::fs::read(&self.pids).map(|b| String::from_utf8_lossy(&b).into_owned());
        let query = format!(
            "$now=Get-Date; Get-CimInstance Win32_Process | Where-Object {{ $_.ProcessId -eq {h} -or $_.ParentProcessId -eq {h} -or ($_.CommandLine -like '*{d}*' -and $_.ProcessId -ne $PID) }} | ForEach-Object {{ $t=(Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue).Threads | Group-Object WaitReason | ForEach-Object {{ $_.Name + '=' + $_.Count }}; '{{0}} parent {{1}} {{2}} {{3:n1}} s, cpu {{4:n1}} s, {{5}}' -f $_.ProcessId,$_.ParentProcessId,$_.Name,($now-$_.CreationDate).TotalSeconds,(($_.KernelModeTime+$_.UserModeTime)/1e7),($t -join ' ') }}",
            h = self.helper_pid.load(Ordering::SeqCst),
            d = self.dir.path().file_name().unwrap().to_string_lossy()
        );
        let listed = std::process::Command::new("powershell.exe").args(["-NoProfile", "-NonInteractive", "-Command", &query]).output();
        let events = self.runtime.store.read_run(&self.run).map(|events| {
            events.iter().rev().take(3).map(|e| format!("{e:?}").chars().take(600).collect::<String>()).collect::<Vec<_>>()
        });
        format!("last events, newest first: {events:#?}\npid file: {file:?}\nprocesses:\n{}", listed.map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_else(|e| e.to_string()))
    }

    /// The processes this scenario made, `label (pid)`, that are alive.
    pub fn alive(&self) -> Vec<String> {
        self.made.lock().unwrap().iter().filter(|h| h.alive()).map(|h| format!("{} ({})", h.label, h.pid)).collect()
    }

    pub fn is_alive(&self, label: &str) -> bool {
        self.made.lock().unwrap().iter().any(|h| h.label == label && h.alive())
    }

    /// Adopts a process this test started itself (outside every Job).
    pub fn adopt(&self, held: Held) {
        self.made.lock().unwrap().push(held);
    }

    pub fn running(&self) -> bool {
        self.runtime.execution_status(&self.ctx, &self.run).map(|s| s.running).unwrap_or(false)
    }

    pub fn status(&self) -> String {
        self.runtime
            .hosted_run_view(&self.run)
            .ok()
            .flatten()
            .map(|v| v.state["status"].as_str().unwrap_or("").to_owned())
            .unwrap_or_default()
    }

    /// Waits until the turn ended normally (the run is no longer running).
    pub fn wait_turn_end(&self) {
        let began = Instant::now();
        while self.running() {
            assert!(began.elapsed() < PREPARATION, "preparation: the turn did not end within {PREPARATION:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// The owner's Stop on the run (the button).
    pub fn owner_stop(&self) -> String {
        match self.runtime.cancel(&self.ctx, &self.run, "user") {
            Ok(_) => "ok".into(),
            Err(e) => e.code,
        }
    }

    /// The Coordinator's Stop (`Ports::cancel` of the desktop Missions
    /// composition): `request_cancel` with `autoCancelIfSafe`, and after the
    /// 5 s grace `abort_active_run`, only while the run still runs.
    pub fn missions_stop(&self, grace: Duration) -> (String, bool) {
        let asked = self.runtime.api_action(
            &self.ctx,
            &self.run,
            &json!({"action":"request_cancel","autoCancelIfSafe":true,"reason":"missions_stop"}),
        );
        let running = self.runtime.hosted_run_view(&self.run).ok().flatten().is_some_and(|v| v.running);
        if running {
            std::thread::sleep(grace);
            if self.runtime.hosted_run_view(&self.run).ok().flatten().is_some_and(|v| v.running) {
                self.runtime.abort_active_run(&self.run);
                return (asked.map(|_| "ok".into()).unwrap_or_else(|e| e.code), true);
            }
        }
        (asked.map(|_| "ok".into()).unwrap_or_else(|e| e.code), false)
    }
}
impl Drop for Scenario {
    fn drop(&mut self) {
        for h in self.made.lock().unwrap_or_else(|p| p.into_inner()).iter() {
            h.kill();
        }
    }
}


/// The live `waitfor.exe` processes whose command line holds `marker`
/// (test-side only: the product never finds a process by name).
pub fn by_marker(marker: &str) -> Vec<u32> {
    let system = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let query = format!("Get-CimInstance Win32_Process -Filter \"Name = 'waitfor.exe' and CommandLine like '%{marker}%'\" | ForEach-Object {{ $_.ProcessId }}");
    let out = std::process::Command::new(format!(r"{system}\System32\WindowsPowerShell\v1.0\powershell.exe"))
        .args(["-NoProfile", "-NonInteractive", "-Command", &query])
        .output()
        .unwrap();
    String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| l.trim().parse().ok()).collect()
}
