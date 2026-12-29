use codevalanche_claude_permission_bridge::{Action, BridgeSession};
use std::io::{self, BufRead, Write};
use std::sync::{Arc, Mutex};

fn main() {
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    if args.get(1).is_some_and(|a| a == codevalanche_claude_permission_bridge::broker::FLAG) {
        std::process::exit(codevalanche_claude_permission_bridge::broker::run(args.get(2).map(|a| a.as_os_str())));
    }
    let session = if args.get(1).is_some_and(|a| a == codevalanche_claude_permission_bridge::real_browser::codex::FLAG) {
        let session = args.get(2).and_then(|path| {
            codevalanche_claude_permission_bridge::real_browser::codex::session(std::path::Path::new(path))
        });
        let Some(session) = session else { std::process::exit(2) };
        session
    } else {
        BridgeSession::new(&std::env::vars().collect())
    };
    let output = Arc::new(Mutex::new(io::stdout()));
    let mut workers = Vec::new();
    for line in io::stdin().lock().lines().map_while(Result::ok) {
        let action = session.prepare(&line);
        let session = session.clone();
        let output = output.clone();
        let background = matches!(action, Action::Post { .. } | Action::Cancel(_));
        let work = move || {
            if let Some(value) = session.execute(action) {
                let mut output = output.lock().unwrap();
                let _ = writeln!(output, "{value}");
                let _ = output.flush();
            }
        };
        if background {
            workers.push(std::thread::spawn(work));
        } else {
            work();
        }
        workers.retain(|worker| !worker.is_finished());
    }
    for worker in workers {
        let _ = worker.join();
    }
}
