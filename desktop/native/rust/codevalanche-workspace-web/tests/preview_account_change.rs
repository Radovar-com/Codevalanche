//! Audit 2026-11-07 (Voce / Browser / Preview): the live owner follows the
//! signed-in account every few seconds. When the account signs out or another
//! account signs in, the previous account's Preview servers and their proxy
//! ports must not keep running for the rest of the app's life.
use codevalanche_projects::{registry, ProjectsContext};
use codevalanche_workspace_web::{
    runtime::{BackendSelection, NativeWebRuntime},
    WebServices,
};
use codevalanche_workspace_web_core::*;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

struct Nodes;
impl NodeRuntimeProvider for Nodes {
    fn resolve(&self, _: NodePurpose, _: &AtomicBool) -> WebResult<NodeRuntime> {
        panic!("a static preview must not resolve Node")
    }
}
struct Model;
impl TextGeneration for Model {
    fn generate(
        &self,
        _: &ProjectsContext,
        _: GenerationKind,
        _: &str,
        _: &str,
        _: &str,
        _: &AtomicBool,
    ) -> WebResult<GeneratedText> {
        Err(ProjectsError::new(409, "model_not_configured", "fixture"))
    }
}
struct Guard;
impl RootGuard for Guard {
    fn check(&self, _: &ProjectsContext, root: &Path, _: Option<&str>) -> WebResult<()> {
        codevalanche_projects::fs::assert_physical_directory(root)
    }
}
struct Everyone;
impl codevalanche_projects::WorkspaceAuthorization for Everyone {
    fn authorize(&self, _: &ProjectsContext, _: &Value, _: &str) -> WebResult<()> {
        Ok(())
    }
}
/// The live session: admits while signed in, refuses once signed out.
struct Live {
    signed_out: AtomicBool,
}
impl Live {
    fn facts(&self) -> WebResult<TrustedRequestFacts> {
        if self.signed_out.load(Ordering::SeqCst) {
            return Err(ProjectsError::new(401, "native_session_changed", "Session changed."));
        }
        Ok(TrustedRequestFacts {
            request_id: "fixture".into(),
            auth_provider: "fixture-native".into(),
            entitlement_source: "fixture".into(),
        })
    }
}
impl NativeWebHost for Live {
    fn workspace_authorization(&self) -> Arc<dyn codevalanche_projects::WorkspaceAuthorization> {
        Arc::new(Everyone)
    }
    fn admit(
        &self,
        _: &Context,
        _: &Request,
        _: &RouteDefinition,
        _: &Params,
    ) -> WebResult<TrustedRequestFacts> {
        self.facts()
    }
    fn admit_background(&self, _: &Context, _: &str, _: &str) -> WebResult<TrustedRequestFacts> {
        self.facts()
    }
}

fn free_port_base() -> u16 {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(27300);
    loop {
        let base = NEXT.fetch_add(4, Ordering::Relaxed) as u16;
        let Ok(a) = std::net::TcpListener::bind(("127.0.0.1", base)) else {
            continue;
        };
        let Ok(b) = std::net::TcpListener::bind(("127.0.0.1", base + 1)) else {
            continue;
        };
        drop((a, b));
        return base;
    }
}

fn context(root: &Path, tenant: &str, owner: &str) -> Context {
    Context {
        projects: ProjectsContext {
            storage_root: root.join("storage"),
            profile_dir: root.join("profile"),
            home_dir: root.join("home"),
            tenant_id: tenant.into(),
            owner_id: owner.into(),
            now: "2026-11-07T20:00:00.000Z".into(),
            authorization: None,
        },
        processes: Arc::new(NativeProcessService),
        nodes: Arc::new(Nodes),
        github: None,
        git_executable: std::env::current_exe().unwrap(),
        secrets: None,
        environment: BTreeMap::from([
            (
                "CODEVALANCHE_WORKSPACE_PREVIEW_PORT_BASE".into(),
                free_port_base().to_string(),
            ),
            ("CODEVALANCHE_WORKSPACE_PREVIEW_PORT_COUNT".into(), "2".into()),
        ]),
        locale: "en".into(),
        desktop_launch_token: String::new(),
        github_import_root: None,
        root_guard: Arc::new(Guard),
        clock: Arc::new(SystemClock),
        generation: Arc::new(Model),
        default_model_id: None,
    }
}

fn scratch() -> tempfile::TempDir {
    let base = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(4)
        .expect("crate is four levels below the repository root")
        .join(".fn6-tools/tmp");
    fs::create_dir_all(&base).unwrap();
    tempfile::tempdir_in(base).unwrap()
}

/// Account A has a running static Preview; returns its workspace id and port.
fn running_preview(services: &WebServices, ctx: &Context) -> (String, u16) {
    fs::create_dir_all(&ctx.projects.home_dir).unwrap();
    fs::create_dir_all(&ctx.projects.profile_dir).unwrap();
    let m = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Account preview fixture","fidelityMode":"close"}),
    )
    .unwrap()["workspace"]
        .clone();
    let id = m["id"].as_str().unwrap().to_owned();
    fs::write(
        Path::new(m["rootDir"].as_str().unwrap()).join("index.html"),
        "<p>account-a</p>",
    )
    .unwrap();
    services.preview.start(ctx, &id, None, true).unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let session = services.preview.session(ctx, &id).unwrap();
        if session["status"] == "running" {
            return (id, session["port"].as_u64().unwrap() as u16);
        }
        assert!(Instant::now() < deadline, "preview never ran: {session}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn held(port: u16) -> bool {
    std::net::TcpListener::bind(("127.0.0.1", port)).is_err()
}

/// The listener is closed when disposal returns; on a loaded Windows machine
/// the endpoints of the proxy's last connections can keep the port bound for a
/// few milliseconds more. A Preview that was never retired holds it for good.
fn released(port: u16) -> bool {
    let deadline = Instant::now() + Duration::from_secs(2);
    while held(port) {
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}

#[test]
fn another_account_signing_in_retires_the_previous_accounts_preview() {
    let root = scratch();
    let a = context(root.path(), "tenant-a", "owner-a");
    let live = Live {
        signed_out: AtomicBool::new(false),
    };
    let services = Arc::new(WebServices::new());
    let (id, port) = running_preview(&services, &a);
    let mut runtime =
        NativeWebRuntime::start(a.clone(), services.clone(), &live, BackendSelection::Native)
            .unwrap()
            .unwrap();
    assert!(held(port));

    runtime
        .refresh_authority(context(root.path(), "tenant-b", "owner-b"), &live)
        .unwrap();

    assert!(
        released(port),
        "account A's Preview proxy still holds its port after account B signed in"
    );
    assert_eq!(services.preview.session(&a, &id).unwrap()["status"], "idle");
    runtime.shutdown().unwrap();
}

#[test]
fn signing_out_retires_the_accounts_preview() {
    let root = scratch();
    let a = context(root.path(), "tenant-a", "owner-a");
    let live = Live {
        signed_out: AtomicBool::new(false),
    };
    let services = Arc::new(WebServices::new());
    let (id, port) = running_preview(&services, &a);
    let mut runtime =
        NativeWebRuntime::start(a.clone(), services.clone(), &live, BackendSelection::Native)
            .unwrap()
            .unwrap();

    // `follow_account` re-presents the old identity once the jar is empty.
    live.signed_out.store(true, Ordering::SeqCst);
    assert!(runtime.refresh_authority(a.clone(), &live).is_err());

    assert!(
        released(port),
        "a signed-out account's Preview proxy still holds its port"
    );
    assert_eq!(services.preview.session(&a, &id).unwrap()["status"], "idle");
    runtime.shutdown().unwrap();
}

#[test]
fn the_same_account_refreshing_keeps_its_preview() {
    let root = scratch();
    let a = context(root.path(), "tenant-a", "owner-a");
    let live = Live {
        signed_out: AtomicBool::new(false),
    };
    let services = Arc::new(WebServices::new());
    let (id, port) = running_preview(&services, &a);
    let mut runtime =
        NativeWebRuntime::start(a.clone(), services.clone(), &live, BackendSelection::Native)
            .unwrap()
            .unwrap();
    runtime.refresh_authority(a.clone(), &live).unwrap();
    assert!(held(port));
    assert_eq!(services.preview.session(&a, &id).unwrap()["status"], "running");
    services.preview.stop(&a, &id, None).unwrap();
    assert!(released(port));
    runtime.shutdown().unwrap();
}
