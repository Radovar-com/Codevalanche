//! n10 final gate probe p02, realigned to Maintainer's native rule (15 Nov 2026,
//! CONFLICTE-REGULA-NATIVA row A, accepted by the integrator 12:27Z). It runs
//! on the run's real path with a real git repository and a real remote:
//! - a project on "ask" (`default`): the push request is the CLI's own card
//!   (`approval.requested` carrying the harness's `nativeRequest`, never an
//!   app card), it is there before anything leaves, "No" leaves the remote
//!   unchanged, "Yes" pushes;
//! - full access (`bypassPermissions`): the mode reaches the CLI as its own
//!   Bypass, the CLI asks nothing (as the real Claude Code on Bypass), the push
//!   reaches the remote and the app adds no card; Git never opens a sign-in
//!   window (a remote that wants a password fails at once instead of asking);
//! - what the CLI still asks on Bypass (a protected path) is forwarded to the
//!   owner, never answered by the app (1.1.70 review #3).
include!("support/run_runtime.rs");

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

struct FixtureCliModel(ModelFacts, PathBuf);
impl ModelReservation for FixtureCliModel {
    fn facts(&self) -> &ModelFacts {
        &self.0
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        Ok(LaunchMaterial { executable: self.1.join("fixture-cli"), args: args.to_vec(), cwd: self.1.clone(), environment: Default::default() })
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
struct FixtureCliAi(PathBuf);
impl NativeAiPort for FixtureCliAi {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        panic!("admission must not invoke model")
    }
    fn acquire(&self, _: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        Ok(ModelAdmission::Ready(Arc::new(FixtureCliModel(
            ModelFacts {
                choice: request.choice.clone(),
                account: Value::Null,
                bound_usage: BoundUsage::Unknown,
                model: Value::Null,
                connection: Value::Null,
                credential_generation: "fixture".into(),
            },
            self.0.clone(),
        ))))
    }
}
struct ClaudeMode(Arc<Owners>, &'static str);
impl ActorPlanOwner for ClaudeMode {
    fn observe_result(&self, c: &AgentContext, s: &RunScope, r: &NativeToolRequest, m: &dyn ModelReservation, a: &ActorResult) -> AgentResult<()> {
        self.0.observe_result(c, s, r, m, a)
    }
    fn prepare(&self, _: &AgentContext, _: &RunScope, _: &dyn ModelReservation, _: &NativeToolRequest) -> AgentResult<NativeActorPlan> {
        Ok(NativeActorPlan::Claude(codevalanche_agent_runtime::actors::claude::ClaudeRun {
            helper: self.0.root.join("helper"),
            launch_options: json!({"model": "claude-sonnet-4-5", "permissionMode": self.1}),
            collector_options: json!({}),
            initial_input: json!({}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        }))
    }
}

fn git(dir: &Path, env: &BTreeMap<String, String>, args: &[&str]) -> std::process::Output {
    Command::new("git").current_dir(dir).args(args).env_clear().envs(env).output().unwrap()
}

/// The environment a person's machine gives git, with no Git variables of the test runner and no
/// system or global config (so no credential helper answers in Git's place).
fn plain_env(home: &Path) -> BTreeMap<String, String> {
    let mut env: BTreeMap<String, String> = std::env::vars().filter(|(k, _)| !k.starts_with("GIT_") && k != "GCM_INTERACTIVE").collect();
    for (k, v) in [("GIT_AUTHOR_NAME", "T"), ("GIT_AUTHOR_EMAIL", "t@example.com"), ("GIT_COMMITTER_NAME", "T"), ("GIT_COMMITTER_EMAIL", "t@example.com"), ("GIT_CONFIG_NOSYSTEM", "1")] {
        env.insert(k.into(), v.into());
    }
    env.insert("HOME".into(), home.display().to_string());
    env.insert("USERPROFILE".into(), home.display().to_string());
    env
}

/// A project folder with one commit on `main` and an empty bare remote `origin`.
struct Project {
    work: PathBuf,
    remote: PathBuf,
    plain: BTreeMap<String, String>,
    /// The run's folder, removed with the project.
    _folder: Option<tempfile::TempDir>,
}
impl Project {
    fn new(dir: &Path) -> Self {
        let plain = plain_env(dir);
        let (remote, work) = (dir.join("remote.git"), dir.join("work"));
        assert!(git(dir, &plain, &["init", "-q", "--bare", remote.to_str().unwrap()]).status.success());
        assert!(git(dir, &plain, &["init", "-q", "-b", "main", work.to_str().unwrap()]).status.success());
        assert!(git(&work, &plain, &["commit", "-q", "--allow-empty", "-m", "x"]).status.success());
        assert!(git(&work, &plain, &["remote", "add", "origin", remote.to_str().unwrap()]).status.success());
        Self { work, remote, plain, _folder: None }
    }
    fn remote_refs(&self) -> String {
        String::from_utf8_lossy(&git(&self.work, &self.plain, &["ls-remote", self.remote.to_str().unwrap()]).stdout).into_owned()
    }
    /// The environment the app launches the agent's CLI with (the run's real launch step).
    fn launched_env(&self) -> BTreeMap<String, String> {
        LaunchMaterial { executable: PathBuf::from("agent"), args: vec![], cwd: self.work.clone(), environment: self.plain.clone() }
            .into_launch(self.work.join("codevalanche-agent-process-host"))
            .env
    }
}

/// The CLI: asks once to use `tool` with `input` (by default Bash with `git push -q origin main`),
/// and runs the push only when the answer it receives allows it, as Claude Code does. Reports the
/// answer and git's outcome. Launched on Bypass it asks nothing, as the real Claude Code, runs the
/// tool and reports `{"mode", "asked": false}`, unless `asks_on_full` (what it still asks there).
struct CliPushes {
    tool: &'static str,
    input: Value,
    asks_on_full: bool,
    /// The project's folder and the launched environment, known once the fixture made the folder.
    project: Arc<std::sync::OnceLock<(PathBuf, BTreeMap<String, String>)>>,
    report: Mutex<std::sync::mpsc::Sender<(Value, Option<std::process::Output>)>>,
}
impl ActorFactory for CliPushes {
    fn start(&self, resources: ActorResources, plan: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel::<ActorCompletion>();
        let (project, report) = (self.project.clone(), self.report.lock().unwrap().clone());
        let (tool, input) = (self.tool, self.input.clone());
        let mode = match &plan {
            NativeActorPlan::Claude(run) => run.launch_options["permissionMode"].as_str().unwrap_or("").to_owned(),
            _ => String::new(),
        };
        let bypass = mode == "bypassPermissions" && !self.asks_on_full;
        std::thread::spawn(move || {
            let _keep = done;
            std::thread::sleep(Duration::from_millis(50));
            if bypass {
                let (work, env) = project.get().expect("the project exists");
                let ran = (tool == "Bash").then(|| git(work, env, &["push", "-q", "origin", "main"]));
                let _ = report.send((json!({"mode": mode, "asked": false}), ran));
                while inbox.commands.recv_timeout(Duration::from_secs(30)).is_ok() {}
                return;
            }
            let _ = resources.sink.commit(json!({"kind": "native_request", "id": "q1", "method": "can_use_tool",
                "params": {"tool_name": tool, "input": input, "tool_use_id": "tu1"}}));
            while let Ok(envelope) = inbox.commands.recv_timeout(Duration::from_secs(30)) {
                if let codevalanche_agent_runtime::actors::ControlCommand::Respond { id, result, .. } = envelope.command {
                    let _ = envelope.reply.try_send(codevalanche_agent_runtime::actors::ControlReply::Accepted);
                    let (work, env) = project.get().expect("the project exists");
                    let ran = (result["behavior"] == "allow" && tool == "Bash").then(|| git(work, env, &["push", "-q", "origin", "main"]));
                    let _ = report.send((json!({"id": id, "result": result}), ran));
                }
            }
        });
        Ok(RunningActor { handle, completion })
    }
}

type Report = std::sync::mpsc::Receiver<(Value, Option<std::process::Output>)>;

/// A run of the CLI in a project on `mode`, on the run's real path; the project is the run's folder.
fn run_in(mode: &'static str) -> (Project, Arc<NativeRuntime>, AgentContext, String, Report) {
    run_asking(mode, "Bash", json!({"command": "git push -q origin main"}))
}

fn run_asking(mode: &'static str, tool: &'static str, input: Value) -> (Project, Arc<NativeRuntime>, AgentContext, String, Report) {
    run_cli(mode, tool, input, false)
}

fn run_cli(mode: &'static str, tool: &'static str, input: Value, asks_on_full: bool) -> (Project, Arc<NativeRuntime>, AgentContext, String, Report) {
    let (sender, report) = std::sync::mpsc::channel();
    let slot = Arc::new(std::sync::OnceLock::new());
    let cli = CliPushes { tool, input, asks_on_full, project: slot.clone(), report: Mutex::new(sender) };
    let (temp, mut rt, mut ctx, _, log) = execution_fixture(Arc::new(cli), false);
    let root = temp.path().to_path_buf();
    let mut project = Project::new(&root);
    project._folder = Some(temp);
    slot.set((project.work.clone(), project.launched_env())).unwrap();
    ctx.request_id = format!("request_p02_{mode}");
    let owners = Arc::new(Owners { log, root: root.clone() });
    let services = &mut Arc::get_mut(&mut rt).expect("not yet shared").services;
    services.plans = Arc::new(ClaudeMode(owners, mode));
    services.ai = Arc::new(FixtureCliAi(root.clone()));
    let run = rt.admit(&ctx, &json!({"action": "start_run", "serverRunId": format!("run_p02_{mode}"),
        "workspace": {"id": "workspace_fixture", "rootRef": format!("local:{}", root.display()), "conversationId": "conversation_p02"},
        "acceptedPrompt": "Push it"})).unwrap().run_id;
    let input = json!({"prompt": "Push it", "displayPrompt": "Push it", "selectedModelId": "fixture:claude-sonnet-4-5",
        "modelChoice": {"connectionId": "fixture", "driverId": "fixture", "modelId": "claude-sonnet-4-5", "harnessId": "claude-code"}});
    rt.request_tool(&ctx, &run, &json!({"capabilityId": "external_agent.run", "providerId": "external-agent", "toolInput": input})).unwrap();
    rt.execute(&ctx, &run).unwrap();
    (project, rt, ctx, run, report)
}

fn cards(rt: &NativeRuntime, run: &str) -> Vec<Value> {
    rt.store.read_run(run).unwrap().into_iter().filter(|e| e["kind"] == "approval.requested").map(|e| e["payload"].clone()).collect()
}

fn wait_card(rt: &NativeRuntime, run: &str) -> Value {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(card) = cards(rt, run).pop() {
            return card;
        }
        assert!(Instant::now() < deadline, "p02 (regula nativă): pe ask, cardul CLI-ului trebuie să apară");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// On "ask", the card is the CLI's own and comes before the push; "No" leaves the remote as it
/// was, "Yes" pushes. Each answer goes to the CLI, which alone decides what runs.
#[test]
fn n10_p02_on_ask_the_push_card_is_the_clis_own_no_keeps_the_remote_yes_pushes() {
    for (grant, pushes) in [("deny", false), ("auto", true)] {
        let (project, rt, ctx, run, report) = run_in("default");
        let card = wait_card(&rt, &run);
        assert!(card["nativeRequest"].is_object(), "p02 (regula nativă): cererea de push e a CLI-ului, nu a aplicației: {card}");
        assert!(card["nativeRequest"]["ownerApproval"].is_null(), "p02 (regula nativă): niciun card de push al aplicației: {card}");
        assert!(card["nativeRequest"].to_string().contains("git push -q origin main"), "p02: cardul arată comanda CLI-ului: {card}");
        assert!(project.remote_refs().is_empty(), "p02 (regula nativă): cererea apare înainte de efect, remote-ul e încă gol");
        assert!(report.try_recv().is_err(), "p02 (regula nativă): aplicația nu răspunde în locul omului pe ask");
        rt.approve(&ctx, &run, &json!({"approvalId": card["approvalId"], "scope": card["scope"], "grant": grant})).unwrap();
        let (answer, ran) = report.recv_timeout(Duration::from_secs(10)).expect("p02: răspunsul omului ajunge la CLI");
        assert_eq!(answer["id"], "q1");
        assert_eq!(answer["result"]["behavior"] == "allow", pushes, "p02 {grant}: {answer}");
        if pushes {
            let ran = ran.expect("p02: la Da, CLI-ul face push-ul");
            assert!(ran.status.success(), "p02: {}", String::from_utf8_lossy(&ran.stderr));
            assert!(project.remote_refs().contains("refs/heads/main"), "p02 (regula nativă): la Da, push-ul ajunge pe remote");
        } else {
            assert!(ran.is_none(), "p02: la Nu, CLI-ul nu rulează push-ul");
            assert!(project.remote_refs().is_empty(), "p02 (regula nativă): la Nu, remote-ul rămâne neschimbat");
        }
        assert_eq!(cards(&rt, &run).len(), 1, "p02 (regula nativă): un singur card, al CLI-ului");
    }
}

/// On full access the CLI is launched on its own Bypass, asks nothing (as the real Claude Code),
/// and the push reaches the remote with no card at all.
#[test]
fn n10_p02_on_full_the_push_reaches_the_remote_with_no_card() {
    let (project, rt, _ctx, run, report) = run_in("bypassPermissions");
    let (answer, ran) = report.recv_timeout(Duration::from_secs(10)).expect("p02 (regula nativă): pe full, CLI-ul lucrează fără om");
    assert_eq!(answer, json!({"mode": "bypassPermissions", "asked": false}), "p02 (regula nativă): Full ajunge la CLI ca Bypass: {answer}");
    let ran = ran.expect("p02: CLI-ul face push-ul");
    assert!(ran.status.success(), "p02: {}", String::from_utf8_lossy(&ran.stderr));
    assert!(project.remote_refs().contains("refs/heads/main"), "p02 (regula nativă): pe full, push-ul ajunge pe remote");
    assert!(cards(&rt, &run).is_empty(), "p02 (regula nativă): pe full, niciun card");
}

/// A remote that wants a password: with the environment the app launches the CLI with, Git fails
/// at once and says it will not ask, instead of opening a sign-in window or waiting at a prompt.
#[test]
fn n10_p02_on_full_git_never_opens_a_sign_in_window() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let mut stream = stream;
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buf = [0u8; 4096];
            let _ = std::io::Read::read(&mut stream, &mut buf);
            let _ = std::io::Write::write_all(&mut stream,
                b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"p02\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        }
    });
    let temp = tempfile::tempdir().unwrap();
    let project = Project::new(temp.path());
    let env = project.launched_env();
    assert_eq!(env.get("GIT_TERMINAL_PROMPT").map(String::as_str), Some("0"), "p02 (regula nativă): nicio fereastră de login Git");
    assert_eq!(env.get("GCM_INTERACTIVE").map(String::as_str), Some("Never"), "p02 (regula nativă): nicio fereastră de login GCM");
    let url = format!("http://127.0.0.1:{port}/o/r.git");
    let began = Instant::now();
    let pushed = Command::new("git").current_dir(&project.work).args(["push", "-q", &url, "main"])
        .env_clear().envs(&env).stdin(std::process::Stdio::null()).output().unwrap();
    let said = String::from_utf8_lossy(&pushed.stderr);
    assert!(!pushed.status.success(), "p02: remote-ul cere parolă, push-ul nu are cum reuși: {said}");
    assert!(said.contains("terminal prompts disabled"), "p02 (regula nativă): Git nu cere login, spune de ce: {said}");
    assert!(began.elapsed() < Duration::from_secs(20), "p02 (regula nativă): fără așteptare la o fereastră de login");
}

/// X11 realigned (CONFLICTE-REGULA-NATIVA row G): a tool nobody knows (an MCP server the app never
/// heard of) is answered as in the CLI. Full access: no card, the CLI gets "allow". Ask: the card
/// is the harness's own, unchanged, and the person's "No" reaches the CLI.
#[test]
fn n10_x11_an_unknown_tool_on_full_has_no_card_and_on_ask_the_harnesss_card() {
    let tool = "mcp__n10_nobody_knows__do_it";
    let (_project, rt, _ctx, run, report) = run_asking("bypassPermissions", tool, json!({"what": "x"}));
    let (answer, _) = report.recv_timeout(Duration::from_secs(10)).expect("X11 (regula nativă): pe full, CLI-ul lucrează fără om");
    assert_eq!(answer, json!({"mode": "bypassPermissions", "asked": false}), "X11 (regula nativă): pe full, CLI-ul nu întreabă: {answer}");
    assert!(cards(&rt, &run).is_empty(), "X11 (regula nativă): pe full, niciun card pentru o unealtă necunoscută");
    let (_project, rt, ctx, run, report) = run_asking("default", tool, json!({"what": "x"}));
    let card = wait_card(&rt, &run);
    assert!(card["nativeRequest"].is_object() && card["nativeRequest"]["ownerApproval"].is_null(),
        "X11 (regula nativă): pe ask, cardul e al harness-ului: {card}");
    assert!(card["nativeRequest"].to_string().contains(tool), "X11: cardul numește unealta: {card}");
    assert!(report.try_recv().is_err(), "X11 (regula nativă): pe ask, aplicația nu răspunde în locul omului");
    rt.approve(&ctx, &run, &json!({"approvalId": card["approvalId"], "scope": card["scope"], "grant": "deny"})).unwrap();
    let (answer, _) = report.recv_timeout(Duration::from_secs(10)).expect("X11: răspunsul omului ajunge la CLI");
    assert_ne!(answer["result"]["behavior"], "allow", "X11: la Nu, CLI-ul nu primește permisiunea: {answer}");
}

/// 1.1.70 review #3: what Claude Code still asks on Bypass (a protected path, an explicit `ask`
/// rule) its own terminal asks too, so the app forwards it as the CLI's card and never answers it
/// in the owner's place; the owner's "No" reaches the CLI.
#[test]
fn n10_p02_on_full_what_the_cli_still_asks_is_forwarded_not_answered() {
    let (project, rt, ctx, run, report) = run_cli("bypassPermissions", "Bash", json!({"command": "git push -q origin main"}), true);
    let card = wait_card(&rt, &run);
    assert!(card["nativeRequest"].is_object() && card["nativeRequest"]["ownerApproval"].is_null(), "review #3: cardul e al CLI-ului: {card}");
    assert!(report.recv_timeout(Duration::from_millis(300)).is_err(), "review #3: pe Bypass, aplicația nu răspunde în locul omului");
    assert!(project.remote_refs().is_empty(), "review #3: nimic n-a plecat înainte de răspunsul omului");
    rt.approve(&ctx, &run, &json!({"approvalId": card["approvalId"], "scope": card["scope"], "grant": "deny"})).unwrap();
    let (answer, ran) = report.recv_timeout(Duration::from_secs(10)).expect("review #3: răspunsul omului ajunge la CLI");
    assert_ne!(answer["result"]["behavior"], "allow", "{answer}");
    assert!(ran.is_none() && project.remote_refs().is_empty());
}
