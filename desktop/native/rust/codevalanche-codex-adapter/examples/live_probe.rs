//! Manual isolated CLI qualification. Credentials must be created by a separate
//! human login in the supplied test home; this example never copies credentials.
use codevalanche_agent_process::Launch;
use codevalanche_codex_adapter::{CodexEventAdapter, Session};
use serde_json::json;
use std::{
    collections::BTreeMap,
    path::PathBuf,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 6 {
        return Err("usage: live_probe HELPER CODEX WORKSPACE TEST_HOME RECORDING".into());
    }
    let workspace = PathBuf::from(&args[3]);
    let home = PathBuf::from(&args[4]);
    if !home.join("auth.json").is_file() {
        return Err("NERULAT: test home requires a separate human codex login".into());
    }
    let mut env = BTreeMap::new();
    const ALLOWED: &[&str] = &[
        "PATH",
        "SYSTEMROOT",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "PROCESSOR_ARCHITECTURE",
        "NUMBER_OF_PROCESSORS",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "REQUESTS_CA_BUNDLE",
        "LANG",
        "LC_ALL",
    ];
    for (key, value) in std::env::vars() {
        if ALLOWED.contains(&key.to_uppercase().as_str()) {
            env.insert(key, value);
        }
    }
    for key in [
        "CODEX_HOME",
        "HOME",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "TMP",
        "TEMP",
    ] {
        env.insert(key.into(), home.to_string_lossy().into_owned());
    }
    let launch = Launch {
        helper: args[1].clone().into(),
        executable: args[2].clone().into(),
        args: vec![
            "app-server".into(),
            "--stdio".into(),
            "-c".into(),
            "cli_auth_credentials_store=\"file\"".into(),
            "-c".into(),
            "check_for_update_on_startup=false".into(),
            "-c".into(),
            "analytics.enabled=false".into(),
            "-c".into(),
            "feedback.enabled=false".into(),
        ],
        cwd: workspace.clone(),
        env,
    };
    let mut session = Session::spawn(launch, true)?;
    session.request("initialize",json!({"clientInfo":{"name":"fn3a-native-qualification","version":"0.1.0"},"capabilities":{"experimentalApi":true,"requestAttestation":false}}),Some(Duration::from_secs(30)))?;
    session.notify("initialized")?;
    let account = session.request(
        "account/read",
        json!({"refreshToken":false}),
        Some(Duration::from_secs(30)),
    )?;
    if account["account"].is_null() {
        return Err("isolated CLI authentication unavailable".into());
    }
    let thread=session.request("thread/start",json!({"cwd":workspace,"approvalPolicy":"never","sandbox":"read-only","ephemeral":true,"experimentalRawEvents":false}),Some(Duration::from_secs(30)))?;
    let thread_id = thread["thread"]["id"].as_str().ok_or("missing thread id")?;
    let model = thread["model"].as_str().unwrap_or("native-default");
    let base_time = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as i64;
    let started = Instant::now();
    let mut adapter = CodexEventAdapter::new(model, "fn3a-isolated-test", Vec::new(), base_time);
    adapter.set_thread_id(thread_id);
    session.request("turn/start",json!({"threadId":thread_id,"input":[{"type":"text","text":"Return exactly FN3A_CODEX_OK. Do not use tools. This is an isolated adapter qualification."}]}),None)?;
    let mut notifications = Vec::new();
    loop {
        let now = started.elapsed().as_millis() as u64;
        let wait = adapter
            .deadline_ms()
            .map(|deadline| Duration::from_millis(deadline.saturating_sub(now)))
            .unwrap_or(Duration::from_secs(180));
        let event = match session.next_event(Some(wait)) {
            Err(error) if error.code == "timeout" && adapter.deadline_ms().is_some() => {
                adapter.advance(started.elapsed().as_millis() as u64);
                continue;
            }
            result => result?,
        };
        if event["kind"] == "server_request" {
            return Err("unexpected interactive request in text qualification".into());
        }
        if event["kind"] != "notification" {
            continue;
        }
        let at = started.elapsed().as_millis() as u64;
        adapter.push(
            event["method"].as_str().unwrap_or(""),
            event["params"].clone(),
            at,
        );
        notifications.push(json!({"method":event["method"],"params":event["params"],"at":at}));
        if adapter.state()["terminalSettled"] == true {
            break;
        }
    }
    session.dispose()?;
    for event in session.drain_events() {
        if event["kind"] == "notification" {
            let at = started.elapsed().as_millis() as u64;
            adapter.push(
                event["method"].as_str().unwrap_or(""),
                event["params"].clone(),
                at,
            );
            notifications.push(json!({"method":event["method"],"params":event["params"],"at":at}));
        }
    }
    let input = json!({"baseTimeMs":base_time,"model":model,"connection":"fn3a-isolated-test","initialThreadId":thread_id,"notifications":notifications});
    let snapshot = adapter.snapshot();
    let terminal = notifications.iter().rev().find(|e| {
        e["method"] == "turn/completed"
            && e["params"]["threadId"]
                .as_str()
                .is_none_or(|id| id == thread_id)
    });
    let status = terminal
        .and_then(|e| e["params"]["turn"]["status"].as_str())
        .unwrap_or("unknown");
    codevalanche_fs_journal::atomic::write_scratch_file(
        std::path::Path::new(&args[5]),
        &serde_json::to_vec_pretty(
            &json!({"input":input,"snapshot":snapshot,"closureConfirmed":session.closure_confirmed(),"status":status}),
        )?,
    )?;
    println!(
        "{}",
        json!({"notifications":notifications.len(),"emittedEvents":snapshot["events"].as_array().map(Vec::len),"closureConfirmed":session.closure_confirmed(),"status":status})
    );
    if status != "completed"
        || !snapshot["safe"]
            .as_str()
            .unwrap_or("")
            .contains("FN3A_CODEX_OK")
    {
        return Err("isolated CLI turn did not produce the qualification marker".into());
    }
    Ok(())
}
