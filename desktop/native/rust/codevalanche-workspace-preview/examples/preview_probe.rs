//! Permanent D3/D4 test probe. Only the explicitly marked synthetic fixture is accepted.
use codevalanche_projects::{registry, ProjectsContext};
use codevalanche_workspace_preview::{PreviewAuthority, PreviewService, WorkspaceDevServer};
use codevalanche_workspace_web_core::*;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    io::{self, BufRead, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

struct Guard;
impl RootGuard for Guard {
    fn check(&self, _: &ProjectsContext, root: &Path, _: Option<&str>) -> WebResult<()> {
        codevalanche_projects::fs::assert_physical_directory(root)
    }
}
struct NoGeneration;
impl TextGeneration for NoGeneration {
    fn generate(
        &self,
        _: &ProjectsContext,
        _: GenerationKind,
        _: &str,
        _: &str,
        _: &str,
        _: &AtomicBool,
    ) -> WebResult<GeneratedText> {
        panic!("preview fixture never calls an AI")
    }
}
struct CountProcesses(Arc<AtomicUsize>);
impl ProcessService for CountProcesses {
    fn run(&self, _: &CommandSpec, _: &AtomicBool) -> WebResult<CommandOutput> {
        panic!("fixture dependencies must already be installed")
    }
    fn spawn(&self, spec: &CommandSpec, log: &Path) -> WebResult<Box<dyn RunningProcess>> {
        self.0.fetch_add(1, Ordering::Relaxed);
        NativeProcessService.spawn(spec, log)
    }
}
struct Authority {
    port: Option<u16>,
    root: PathBuf,
}
impl PreviewAuthority for Authority {
    fn workspace_dev_servers(
        &self,
        _: &Context,
        _: &str,
        root: &Path,
    ) -> WebResult<Vec<WorkspaceDevServer>> {
        assert_eq!(
            fs::canonicalize(root).unwrap(),
            fs::canonicalize(&self.root).unwrap()
        );
        Ok(self
            .port
            .map(|port| WorkspaceDevServer { port })
            .into_iter()
            .collect())
    }
    fn human_control(&self, _: &Context, _: &str, _: &str) -> WebResult<()> {
        Ok(())
    }
    fn dispose_browser_sessions(&self, _: &Context, _: &str) -> WebResult<()> {
        Ok(())
    }
}
fn main() {
    if let Err(error) = run() {
        eprintln!("PREVIEW_PROBE_FAILED {error}");
        std::process::exit(1);
    }
}
fn run() -> Result<(), String> {
    let root = fs::canonicalize(
        std::env::var_os("SOL1122_VITE_ROOT").ok_or("SOL1122_VITE_ROOT required")?,
    )
    .map_err(|e| e.to_string())?;
    let package: Value =
        serde_json::from_slice(&fs::read(root.join("package.json")).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    if package["name"] != "sol1122-preview-fixture" {
        return Err("explicit synthetic Vite fixture required".into());
    }
    let parent = root
        .parent()
        .ok_or("fixture parent required")?
        .join(format!("preview-state-{}", std::process::id()));
    let projects = ProjectsContext {
        storage_root: parent.join("storage"),
        profile_dir: parent.join("profile"),
        home_dir: parent.join("home"),
        tenant_id: "preview-fixture-tenant".into(),
        owner_id: "preview-fixture-user".into(),
        now: "2026-11-04T12:00:00.000Z".into(),
        authorization: None,
    };
    for path in [
        &projects.storage_root,
        &projects.profile_dir,
        &projects.home_dir,
    ] {
        fs::create_dir_all(path).map_err(|e| e.to_string())?;
    }
    let manifest = registry::handle(
        &projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Preview D3 D4 fixture","fidelityMode":"close","rootDir":root}),
    )
    .map_err(|e| e.message)?["workspace"]
        .clone();
    let node = PathBuf::from(
        std::env::var_os("SOL1122_PREVIEW_NODE").ok_or("SOL1122_PREVIEW_NODE required")?,
    );
    let mut environment = BTreeMap::new();
    environment.insert(
        "PATH".into(),
        node.parent()
            .ok_or("Node parent required")?
            .to_string_lossy()
            .into_owned(),
    );
    #[cfg(windows)]
    for key in ["SystemRoot", "WINDIR"] {
        if let Ok(value) = std::env::var(key) {
            environment.insert(key.into(), value);
        }
    }
    let count = Arc::new(AtomicUsize::new(0));
    let ctx = Context {
        projects,
        processes: Arc::new(CountProcesses(count.clone())),
        nodes: Arc::new(HumanNodeProvider {
            input: serde_json::from_value(
                json!({"framework":"vite","candidatePaths":[node],"env":environment,"locale":"en"}),
            )
            .map_err(|e| e.to_string())?,
        }),
        github: None,
        git_executable: PathBuf::new(),
        secrets: None,
        environment,
        locale: "en".into(),
        desktop_launch_token: "synthetic-preview-token".into(),
        github_import_root: None,
        root_guard: Arc::new(Guard),
        clock: Arc::new(SystemClock),
        generation: Arc::new(NoGeneration),
        default_model_id: None,
    };
    let port = std::env::var("SOL1122_AGENT_SERVER_PORT")
        .ok()
        .and_then(|port| port.parse::<u16>().ok());
    let service = PreviewService::with_authority(Arc::new(Authority { port, root }));
    let id = manifest["id"].as_str().ok_or("fixture workspace missing")?;
    service
        .start(&ctx, id, None, false)
        .map_err(|e| e.message)?;
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        let session = service.session(&ctx, id).map_err(|e| e.message)?;
        match session["status"].as_str() {
            Some("running") => {
                println!(
                    "PREVIEW_READY {}",
                    json!({"session":session,"previewSpawns":count.load(Ordering::Relaxed)})
                );
                io::stdout().flush().map_err(|e| e.to_string())?;
                break;
            }
            Some("failed" | "stopped") => return Err(format!("{session}")),
            _ => (),
        }
        if Instant::now() >= deadline {
            return Err("preview fixture startup timed out".into());
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    for line in io::stdin().lock().lines() {
        if line.map_err(|e| e.to_string())? == "stop" {
            break;
        }
    }
    service.stop(&ctx, id, None).map_err(|e| e.message)?;
    println!("PREVIEW_STOPPED");
    Ok(())
}
