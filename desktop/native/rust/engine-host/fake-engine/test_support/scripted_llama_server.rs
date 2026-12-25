//! llama-server's place in the tests that script its answers in JavaScript.
//!
//! The engine host sends its credential only to a port held by the very process it started. A
//! `.cmd` that opens Node is never that process, so this program holds the port itself and passes
//! every byte on to the script, which listens on a port of its own. It lives and dies with the
//! script: a scripted crash is a crash of the engine.
//!
//! The host starts an engine with a clean environment, so what to run is read from
//! `<state root>/fake/engine.json`; this program is `<state root>/runtime-packs/payloads/<pack>/`.

use std::io;
use std::net::{Shutdown, TcpListener, TcpStream};
use std::process::{Command, Stdio};
use std::thread;

fn main() {
    let program = std::env::current_exe().expect("own path");
    let state_root = program
        .ancestors()
        .nth(4)
        .expect("inside a test runtime pack");
    let folder = state_root.join("fake");
    let plan = std::fs::read(folder.join("engine.json")).expect("engine.json");
    let plan: serde_json::Value = serde_json::from_slice(&plan).expect("engine.json is JSON");

    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let port_at = args
        .iter()
        .position(|arg| arg == "--port")
        .expect("--port required")
        + 1;
    let port: u16 = args[port_at].parse().expect("port must be numeric");
    let outside = TcpListener::bind(("127.0.0.1", port)).expect("bind failed");
    let script_port = TcpListener::bind(("127.0.0.1", 0))
        .and_then(|free| free.local_addr())
        .expect("a free port for the script")
        .port();
    args[port_at] = script_port.to_string();

    let mut script = Command::new(plan["node"].as_str().expect("node"));
    script
        .arg(plan["script"].as_str().expect("script"))
        .args(&args)
        .env("L10B_FAKE_DIR", &folder)
        .stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        script.creation_flags(CREATE_NO_WINDOW);
    }
    let mut script = script.spawn().expect("the script starts");
    thread::spawn(move || {
        for caller in outside.incoming().flatten() {
            // A script that does not listen yet leaves the caller without an answer: not ready.
            if let Ok(inside) = TcpStream::connect(("127.0.0.1", script_port)) {
                relay(caller, inside);
            }
        }
    });
    let ended = script.wait().expect("the script is waited for");
    std::process::exit(ended.code().unwrap_or(1));
}

fn relay(caller: TcpStream, inside: TcpStream) {
    let (Ok(from_caller), Ok(to_script)) = (caller.try_clone(), inside.try_clone()) else {
        return;
    };
    thread::spawn(move || pass_on(from_caller, to_script, Shutdown::Write));
    thread::spawn(move || pass_on(inside, caller, Shutdown::Both));
}

/// Passes bytes on until one side ends, then closes both as far as `end` says.
fn pass_on(mut from: TcpStream, mut to: TcpStream, end: Shutdown) {
    let _ = to.set_nodelay(true);
    let failed = io::copy(&mut from, &mut to).is_err();
    let _ = to.shutdown(if failed { Shutdown::Both } else { end });
    if failed || end == Shutdown::Both {
        let _ = from.shutdown(Shutdown::Both);
    }
}
