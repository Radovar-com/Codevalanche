// Extends the Astra129 evidence host with the production native gate option.
//! Headless evidence host for the production proxy/supervisor/static modules.
//! It deliberately does not claim to be a Tauri/WebView installation.
use astra129_demand as codevalanche_desktop_shell;
use codevalanche_desktop_shell::{
    contained_process::spawn_contained,
    proxy::{
        cookies::{SessionAuthority, SessionCookieJar},
        studio_static::StaticStudio,
        AuthenticatedProxy, ProxyConfig,
    },
    sidecar_supervisor::{
        demand::DemandConfig, SidecarLaunch, SidecarSupervisor, SupervisedChild, SupervisorPolicy,
    },
};
use serde_json::json;
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};
struct PrivateControlFile(PathBuf);
fn portable_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    if let Some(value) = path.to_str().and_then(|value| value.strip_prefix(r"\\?\")) {
        return PathBuf::from(value);
    }
    path
}
impl Drop for PrivateControlFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}
fn option(name: &str) -> Option<String> {
    let args: Vec<_> = std::env::args().collect();
    args.windows(2).find(|p| p[0] == name).map(|p| p[1].clone())
}
fn private_write(path: &Path, value: &serde_json::Value) -> Result<(), Box<dyn std::error::Error>> {
    let staging = path.with_extension("tmp");
    let mut options = fs::OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(&staging)?
        .write_all(value.to_string().as_bytes())?;
    fs::rename(staging, path)?;
    Ok(())
}
/// The lifecycle control's part in live state, which this host does not
/// instantiate: `POST /begin {"generation"}` installs a generation in the
/// proxy's register as the shell's bootstrap does, and `POST /callback` hands
/// a live-state message the evidence front already verified to
/// `handle_callback`. Loopback only; the front signs the answer.
fn live_state_receiver(proxy_origin: &str) -> Result<String, Box<dyn std::error::Error>> {
    use codevalanche_desktop_shell::proxy::http_ingress::live_state::register_for;
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let address = listener.local_addr()?;
    let live = register_for(proxy_origin);
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let live = live.clone();
            thread::spawn(move || {
                let _ = serve_live_state(stream, &live);
            });
        }
    });
    Ok(format!("http://{address}"))
}
fn serve_live_state(
    mut stream: TcpStream,
    live: &codevalanche_desktop_shell::proxy::http_ingress::live_state::LiveStateRegister,
) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut bytes = Vec::new();
    let mut chunk = [0; 8192];
    let (head_end, length) = loop {
        let read = stream.read(&mut chunk)?;
        if read == 0 {
            return Ok(());
        }
        bytes.extend_from_slice(&chunk[..read]);
        if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&bytes[..end]).to_ascii_lowercase();
            let length = head
                .lines()
                .find_map(|line| line.strip_prefix("content-length:"))
                .and_then(|value| value.trim().parse::<usize>().ok())
                .unwrap_or(0);
            break (end + 4, length);
        }
        if bytes.len() > 262_144 {
            return Ok(());
        }
    };
    while bytes.len() < head_end + length {
        let read = stream.read(&mut chunk)?;
        if read == 0 {
            return Ok(());
        }
        bytes.extend_from_slice(&chunk[..read]);
    }
    let request_line = String::from_utf8_lossy(&bytes[..head_end])
        .lines()
        .next()
        .unwrap_or("")
        .to_owned();
    let body = &bytes[head_end..head_end + length];
    let (status, answer) = if request_line.starts_with("POST /begin ") {
        match serde_json::from_slice::<serde_json::Value>(body)
            .ok()
            .and_then(|v| v["generation"].as_str().map(str::to_owned))
        {
            Some(generation) => {
                live.begin_generation(&generation);
                (200, json!({"ok":true,"readByProxy":live.read_by_proxy()}))
            }
            None => (400, json!({"ok":false})),
        }
    } else if request_line.starts_with("POST /callback ") {
        live.handle_callback(body, Instant::now())
            .unwrap_or((400, json!({"ok":false,"error":"not_live_state"})))
    } else {
        (404, json!({"ok":false}))
    };
    let text = answer.to_string();
    write!(
        stream,
        "HTTP/1.1 {status} OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}",
        text.len()
    )
}
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let server_root =
        PathBuf::from(option("--server-root").ok_or("server root required")?).canonicalize()?;
    let server_root = portable_path(server_root);
    let control = PathBuf::from(option("--control-file").ok_or("control file required")?);
    let node = option("--node").unwrap_or_else(|| "node".into());
    let token = std::env::var("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN")?;
    let secret = std::env::var("CODEVALANCHE_SESSION_SECRET")?;
    let reservation = TcpListener::bind("127.0.0.1:0")?;
    let address = reservation.local_addr()?;
    drop(reservation);
    let origin = format!("http://{address}");
    let mut env: BTreeMap<String, String> = std::env::vars().collect();
    env.insert("PORT".into(), address.port().to_string());
    env.insert("HOSTNAME".into(), "127.0.0.1".into());
    env.insert("NODE_ENV".into(), "production".into());
    let observe_node = std::env::args().any(|arg| arg == "--observe-node");
    let admission = std::env::var("CODEVALANCHE_DESKTOP_ADMISSION_SECRET")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(codevalanche_desktop_shell::sidecar::random_secret_hex);
    env.insert(
        "CODEVALANCHE_DESKTOP_ADMISSION_SECRET".into(),
        admission.clone(),
    );
    use codevalanche_desktop_shell::proxy::http_ingress::{
        declare_mirror_reader, HttpIngress, NativeRoutesConfig, FLAG, NATIVE_ROUTES_FLAG,
    };
    declare_mirror_reader(
        &mut env,
        std::env::var(FLAG).ok().as_deref(),
        std::env::var(NATIVE_ROUTES_FLAG).ok().as_deref(),
    );
    // The same builder bootstrap uses, from this process's environment.
    let http_ingress =
        HttpIngress::from_values(std::env::var(FLAG).ok().as_deref(), &env).map(|ingress| {
            ingress.with_native_routes(NativeRoutesConfig::from_values(
                std::env::var(NATIVE_ROUTES_FLAG).ok().as_deref(),
                &env,
                Some(&server_root),
            ))
        });
    let native_counters = http_ingress.clone();
    let launch_token = token.clone();
    let server = server_root.join("server.js");
    let launch: SidecarLaunch = Arc::new(move |stop| {
        let mut child = spawn_contained(
            Path::new(&node),
            &[server.to_string_lossy().into_owned()],
            &server_root,
            &env,
        )
        .map_err(|_| "evidence_node_spawn_failed".to_owned())?;
        let deadline = Instant::now() + Duration::from_secs(60);
        while Instant::now() < deadline && !stop.load(Ordering::Acquire) {
            if child.exit_code().is_some() {
                return Err("evidence_node_exited_before_ready".into());
            }
            if let Ok(mut socket) = TcpStream::connect_timeout(&address, Duration::from_millis(200))
            {
                let _ = socket.set_read_timeout(Some(Duration::from_millis(500)));
                let _=socket.write_all(format!("GET /api/health HTTP/1.1\r\nHost: {address}\r\nx-codevalanche-desktop-launch-token: {launch_token}\r\nConnection: close\r\n\r\n").as_bytes());
                let mut head = [0; 128];
                if socket.read(&mut head).is_ok_and(|n| {
                    n > 0 && String::from_utf8_lossy(&head[..n]).starts_with("HTTP/1.1 200")
                }) {
                    return Ok(Box::new(child) as Box<dyn SupervisedChild>);
                }
            }
            thread::sleep(Duration::from_millis(25));
        }
        child.terminate();
        Err("evidence_node_readiness_timeout".into())
    });
    let legacy = std::env::args().any(|a| a == "--legacy");
    let config = DemandConfig {
        enabled: true,
        idle_timeout: Duration::from_secs(
            option("--idle-seconds")
                .and_then(|s| s.parse().ok())
                .unwrap_or(300),
        ),
        wait_timeout: Duration::from_secs(65),
    };
    let mut supervisor = if legacy {
        let stop = AtomicBool::new(false);
        let child = launch(&stop)?;
        SidecarSupervisor::adopt(child, launch)
    } else {
        SidecarSupervisor::dormant(launch, SupervisorPolicy::default(), config)
    };
    let jar = Arc::new(SessionCookieJar::new(
        if std::env::var("ASTRA129_FIXTURE_SESSION_COOKIE").is_ok() {
            SessionAuthority::Accounts
        } else {
            SessionAuthority::local_owner(secret)
        },
    ));
    if let Ok(cookie) = std::env::var("ASTRA129_FIXTURE_SESSION_COOKIE") {
        jar.adopt(cookie, None);
    }
    let static_studio = if legacy {
        None
    } else {
        option("--static-root")
            .map(|p| StaticStudio::load(Path::new(&p)).map(Arc::new))
            .transpose()?
    };
    let proxy = AuthenticatedProxy::start(
        ProxyConfig::new(&origin, token.clone())
            .supervised_by(supervisor.status())
            .with_node_demand(supervisor.node_demand())
            .with_static_studio(static_studio)
            .with_http_ingress(http_ingress),
        jar,
    )?;
    if let Some(demand) = supervisor.node_demand() {
        codevalanche_desktop_shell::sidecar_supervisor::demand_registry::register(&origin, &demand);
    }
    let live_state_origin = live_state_receiver(proxy.origin())?;
    let census = Arc::new(std::sync::Mutex::new(serde_json::Value::Null));
    if observe_node {
        if let Some(demand) = supervisor.node_demand() {
            let origin = origin.clone();
            let census = census.clone();
            demand.set_observer(Arc::new(move || {
                let result = codevalanche_desktop_shell::request_node_census(&origin,&token,&admission);
                let Ok(result) = result else { return codevalanche_desktop_shell::sidecar_supervisor::demand::IdleObservation::Unknown; };
                if result.status != 200 {return codevalanche_desktop_shell::sidecar_supervisor::demand::IdleObservation::Unknown;}
                let Some(body) = result.body else {return codevalanche_desktop_shell::sidecar_supervisor::demand::IdleObservation::Unknown;};
                if let Ok(mut latest) = census.lock() {*latest = body.clone();}
                // This fixture instantiates no native agent/PTY authorities.
                // It is not an installed-app activity or memory measurement.
                codevalanche_desktop_shell::combine_headless_census(&body)
            }));
        }
    }
    supervisor.start_demand_monitor();
    private_write(
        &control,
        &json!({"origin":proxy.origin(),"liveStateOrigin":live_state_origin,"bootstrapUrl":proxy.bootstrap_url("/studio"),"hostCapability":codevalanche_desktop_shell::host_capability(proxy.origin()),"nodePid":supervisor.pid()}),
    )?;
    let _private_control = PrivateControlFile(control.clone());
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = stop.clone();
    thread::spawn(move || {
        let mut command = String::new();
        let _ = std::io::stdin().read_line(&mut command);
        stopped.store(true, Ordering::Release);
    });
    while !stop.load(Ordering::Acquire) {
        if let Some(path) = option("--state-file") {
            let snapshot = supervisor.snapshot();
            let native_routes = native_counters
                .as_ref()
                .and_then(|ingress| ingress.native_routes())
                .map(|native| json!({"relays":native.relays.snapshot(),"answers":native.answers.snapshot()}));
            private_write(
                Path::new(&path),
                &json!({"phase":supervisor.node_demand().map(|d|format!("{:?}",d.phase())),"nodePid":supervisor.pid(),"restartAttempt":snapshot.restart_attempt,"restartsTotal":snapshot.restarts_total,"nodeCensus":census.lock().ok().map(|v|v.clone()),"nativeProducerCoverage":"not-instantiated-headless-host","nativeRoutes":native_routes}),
            )?;
        }
        thread::sleep(Duration::from_millis(25));
    }
    drop(proxy);
    supervisor.shutdown();
    let _ = fs::remove_file(control);
    Ok(())
}
