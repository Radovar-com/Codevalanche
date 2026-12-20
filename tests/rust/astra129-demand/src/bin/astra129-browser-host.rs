//! Headless evidence host for the production proxy/supervisor/static modules.
//! It deliberately does not claim to be a Tauri/WebView installation.
use astra129_demand::{contained_process::spawn_contained, proxy::{AuthenticatedProxy,ProxyConfig,studio_static::StaticStudio,cookies::{SessionAuthority,SessionCookieJar}},sidecar_supervisor::{SidecarSupervisor,SidecarLaunch,SupervisedChild,SupervisorPolicy,demand::DemandConfig}};
use serde_json::json;
use std::{collections::BTreeMap,fs,io::{Read,Write},net::{TcpListener,TcpStream},path::{Path,PathBuf},sync::{Arc,atomic::{AtomicBool,Ordering}},thread,time::{Duration,Instant}};
struct PrivateControlFile(PathBuf);
impl Drop for PrivateControlFile { fn drop(&mut self) {let _=fs::remove_file(&self.0);} }
fn option(name:&str)->Option<String>{let args:Vec<_>=std::env::args().collect();args.windows(2).find(|p|p[0]==name).map(|p|p[1].clone())}
fn private_write(path:&Path,value:&serde_json::Value)->Result<(),Box<dyn std::error::Error>>{
    let staging=path.with_extension("tmp");
    let mut options=fs::OpenOptions::new();options.create(true).truncate(true).write(true);
    #[cfg(unix)] {use std::os::unix::fs::OpenOptionsExt;options.mode(0o600);}
    options.open(&staging)?.write_all(value.to_string().as_bytes())?;fs::rename(staging,path)?;Ok(())
}
// CreateProcessW neither searches PATH nor appends .exe, so Windows needs the
// resolved node.exe; POSIX keeps the bare name for the spawn to resolve.
fn default_node()->PathBuf{
    #[cfg(windows)]
    if let Some(found)=std::env::var_os("PATH").and_then(|path|std::env::split_paths(&path).map(|dir|dir.join("node.exe")).find(|candidate|candidate.is_file())){return found;}
    PathBuf::from("node")
}
// Node cannot load a main module from a \\?\ path (it lstat()s "C:"), so the
// canonical root is handed to it in the drive-letter form, as dunce does in the app.
fn without_verbatim_prefix(path:PathBuf)->PathBuf{
    #[cfg(windows)]
    if let Some(plain)=path.to_str().and_then(|text|text.strip_prefix(r"\\?\")).filter(|text|!text.starts_with(r"UNC\")){return PathBuf::from(plain);}
    path
}
fn main()->Result<(),Box<dyn std::error::Error>>{
    let server_root=without_verbatim_prefix(PathBuf::from(option("--server-root").ok_or("server root required")?).canonicalize()?);
    let control=PathBuf::from(option("--control-file").ok_or("control file required")?);
    let node=option("--node").map(PathBuf::from).unwrap_or_else(default_node);
    let token=std::env::var("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN")?;
    let secret=std::env::var("CODEVALANCHE_SESSION_SECRET")?;
    let reservation=TcpListener::bind("127.0.0.1:0")?;let address=reservation.local_addr()?;drop(reservation);
    let origin=format!("http://{address}");
    let mut env:BTreeMap<String,String>=std::env::vars().collect();
    env.insert("PORT".into(),address.port().to_string());env.insert("HOSTNAME".into(),"127.0.0.1".into());env.insert("NODE_ENV".into(),"production".into());
    let observe_node = std::env::args().any(|arg|arg == "--observe-node");
    let admission = std::env::var("CODEVALANCHE_DESKTOP_ADMISSION_SECRET").ok().filter(|v|!v.trim().is_empty()).unwrap_or_else(astra129_demand::sidecar::random_secret_hex);
    env.insert("CODEVALANCHE_DESKTOP_ADMISSION_SECRET".into(),admission.clone());
    let launch_token=token.clone();let server=server_root.join("server.js");
    let launch:SidecarLaunch=Arc::new(move |stop|{
        let mut child=spawn_contained(Path::new(&node),&[server.to_string_lossy().into_owned()],&server_root,&env).map_err(|_|"evidence_node_spawn_failed".to_owned())?;
        let deadline=Instant::now()+Duration::from_secs(60);
        while Instant::now()<deadline && !stop.load(Ordering::Acquire){
            if child.exit_code().is_some(){return Err("evidence_node_exited_before_ready".into());}
            if let Ok(mut socket)=TcpStream::connect_timeout(&address,Duration::from_millis(200)){
                let _=socket.set_read_timeout(Some(Duration::from_millis(500)));
                let _=socket.write_all(format!("GET /api/health HTTP/1.1\r\nHost: {address}\r\nx-codevalanche-desktop-launch-token: {launch_token}\r\nConnection: close\r\n\r\n").as_bytes());
                let mut head=[0;128];if socket.read(&mut head).is_ok_and(|n|n>0 && String::from_utf8_lossy(&head[..n]).starts_with("HTTP/1.1 200")){return Ok(Box::new(child) as Box<dyn SupervisedChild>);}
            }
            thread::sleep(Duration::from_millis(25));
        }
        child.terminate();Err("evidence_node_readiness_timeout".into())
    });
    let legacy=std::env::args().any(|a|a=="--legacy");
    let config=DemandConfig{enabled:true,idle_timeout:Duration::from_secs(option("--idle-seconds").and_then(|s|s.parse().ok()).unwrap_or(300)),wait_timeout:Duration::from_secs(65)};
    let mut supervisor=if legacy {let stop=AtomicBool::new(false);let child=launch(&stop)?;SidecarSupervisor::adopt(child,launch)}else{SidecarSupervisor::dormant(launch,SupervisorPolicy::default(),config)};
    let jar=Arc::new(SessionCookieJar::new(if std::env::var("ASTRA129_FIXTURE_SESSION_COOKIE").is_ok(){SessionAuthority::Accounts}else{SessionAuthority::local_owner(secret)}));
    if let Ok(cookie)=std::env::var("ASTRA129_FIXTURE_SESSION_COOKIE"){jar.adopt(cookie,None);}
    let static_studio=if legacy {None}else{option("--static-root").map(|p|StaticStudio::load(Path::new(&p)).map(Arc::new)).transpose()?};
    // Astra 132: the same native state channel the shell enables with Node on demand.
    let notifications=if legacy {None}else{
        let env:std::collections::BTreeMap<String,String>=std::env::vars().collect();
        env.get("CODEVALANCHE_DESKTOP_SETTINGS_PATH").and_then(|settings|astra129_demand::proxy::state_notifications::StateNotifications::for_profile(&env,Path::new(settings)).ok())
    };
    let proxy=AuthenticatedProxy::start(ProxyConfig::new(&origin,token.clone()).supervised_by(supervisor.status()).with_node_demand(supervisor.node_demand()).with_static_studio(static_studio).with_state_notifications(notifications),jar)?;
    if let Some(demand)=supervisor.node_demand(){astra129_demand::sidecar_supervisor::demand_registry::register(&origin,&demand);}
    let census = Arc::new(std::sync::Mutex::new(serde_json::Value::Null));
    if observe_node {
        if let Some(demand) = supervisor.node_demand() {
            let origin = origin.clone(); let census = census.clone();
            demand.set_observer(Arc::new(move || {
                let result = astra129_demand::request_node_census(&origin,&token,&admission);
                let Ok(result) = result else { return astra129_demand::sidecar_supervisor::demand::IdleObservation::Unknown; };
                if result.status != 200 {return astra129_demand::sidecar_supervisor::demand::IdleObservation::Unknown;}
                let Some(body) = result.body else {return astra129_demand::sidecar_supervisor::demand::IdleObservation::Unknown;};
                if let Ok(mut latest) = census.lock() {*latest = body.clone();}
                // This fixture instantiates no native agent/PTY authorities.
                // It is not an installed-app activity or memory measurement.
                astra129_demand::combine_headless_census(&body)
            }));
        }
    }
    supervisor.start_demand_monitor();
    private_write(&control,&json!({"origin":proxy.origin(),"bootstrapUrl":proxy.bootstrap_url("/studio"),"hostCapability":astra129_demand::host_capability(proxy.origin()),"nodePid":supervisor.pid()}))?;
    let _private_control = PrivateControlFile(control.clone());
    let stop=Arc::new(AtomicBool::new(false));let stopped=stop.clone();
    thread::spawn(move ||{let mut command=String::new();let _=std::io::stdin().read_line(&mut command);stopped.store(true,Ordering::Release);});
    while !stop.load(Ordering::Acquire){
        if let Some(path)=option("--state-file") {let snapshot=supervisor.snapshot();private_write(Path::new(&path),&json!({"phase":supervisor.node_demand().map(|d|format!("{:?}",d.phase())),"nodePid":supervisor.pid(),"restartAttempt":snapshot.restart_attempt,"restartsTotal":snapshot.restarts_total,"nodeCensus":census.lock().ok().map(|v|v.clone()),"nativeProducerCoverage":"not-instantiated-headless-host"}))?;}
        thread::sleep(Duration::from_millis(25));
    }
    drop(proxy);supervisor.shutdown();let _=fs::remove_file(control);Ok(())
}
