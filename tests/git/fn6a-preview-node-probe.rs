//! Test-only JSON adapter and controlled --version child. Never shipped as an
//! application executable; Cargo builds this example only for the git test lane.
use codevalanche_preview_node::{discover_with_cancellation, NodeDiscoveryInput};
use serde::Deserialize;
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc,
};
use std::time::Duration;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    input: NodeDiscoveryInput,
    #[serde(default)]
    cancel_after_ms: Option<u64>,
}

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(2);
    }
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    match std::env::args().nth(1).as_deref() {
        Some("--version") => return fixture(),
        Some("--fixture-child") => {
            write_env_file(
                "FN6A_NODE_FIXTURE_CHILD_PID_FILE",
                &std::process::id().to_string(),
            )?;
            std::thread::sleep(Duration::from_secs(5));
            write_env_file(
                "FN6A_NODE_FIXTURE_CHILD_MARKER",
                "descendant escaped cleanup",
            )?;
            return Ok(());
        }
        Some(_) => return Err("unknown test adapter argument".into()),
        None => {}
    }
    let mut input = String::new();
    std::io::stdin()
        .take(512 * 1024 + 1)
        .read_to_string(&mut input)?;
    if input.len() > 512 * 1024 {
        return Err("test adapter input limit".into());
    }
    let request: Request = serde_json::from_str(&input)?;
    let cancelled = Arc::new(AtomicBool::new(request.cancel_after_ms == Some(0)));
    let (done_tx, done_rx) = mpsc::channel();
    let timer = request
        .cancel_after_ms
        .filter(|delay| *delay > 0)
        .map(|delay| {
            let cancelled = Arc::clone(&cancelled);
            std::thread::spawn(move || {
                if done_rx
                    .recv_timeout(Duration::from_millis(delay.min(10_000)))
                    .is_err()
                {
                    cancelled.store(true, Ordering::Release);
                }
            })
        });
    let result = discover_with_cancellation(&request.input, &cancelled);
    let _ = done_tx.send(());
    if let Some(timer) = timer {
        timer
            .join()
            .map_err(|_| "test cancellation timer panicked")?;
    }
    println!("{}", serde_json::to_string(&result)?);
    Ok(())
}

fn write_env_file(key: &str, contents: &str) -> std::io::Result<()> {
    if let Some(path) = std::env::var_os(key) {
        std::fs::write(path, contents)?;
    }
    Ok(())
}

fn fixture() -> Result<(), Box<dyn std::error::Error>> {
    write_env_file(
        "FN6A_NODE_FIXTURE_PID_FILE",
        &std::process::id().to_string(),
    )?;
    match std::env::var("FN6A_NODE_FIXTURE_MODE").as_deref() {
        Ok("old") => println!("v18.20.8"),
        Ok("malformed") => println!("noise v24.18.1"),
        Ok("nonzero") => std::process::exit(3),
        Ok("overflow") => {
            std::io::stdout().write_all(&vec![b'v'; 8_192])?;
        }
        Ok("slow") => std::thread::sleep(Duration::from_secs(10)),
        Ok("descendant") => {
            let mut command = Command::new(std::env::current_exe()?);
            command
                .arg("--fixture-child")
                .env_clear()
                .stdin(Stdio::null())
                // Explicitly hold the version pipe on POSIX too. Windows also
                // propagates some inheritable handles despite redirected stdio.
                .stdout(Stdio::inherit())
                .stderr(Stdio::null());
            for key in [
                "SystemRoot",
                "FN6A_NODE_FIXTURE_CHILD_PID_FILE",
                "FN6A_NODE_FIXTURE_CHILD_MARKER",
            ] {
                if let Some(value) = std::env::var_os(key) {
                    command.env(key, value);
                }
            }
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
            }
            let _child = command.spawn()?;
            let pid_file = std::env::var_os("FN6A_NODE_FIXTURE_CHILD_PID_FILE")
                .ok_or("missing child PID file")?;
            let started = std::time::Instant::now();
            while !std::path::Path::new(&pid_file).is_file() {
                if started.elapsed() > Duration::from_secs(1) {
                    return Err("fixture descendant did not start".into());
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            println!("v24.18.1");
        }
        _ => println!("v24.18.1"),
    }
    Ok(())
}
