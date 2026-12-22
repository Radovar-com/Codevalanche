//! A stand-in Claude Code for the usage probe tests, on every platform. It
//! logs every stdin line beside itself (`stdin.log`), answers the first one
//! with a hook notice and the `get_usage` reply read from `answer.json`, and
//! stays until stdin closes, as Claude Code does. With a `closing.lock` beside it,
//! it then still has work to finish, as a CLI saving its renewed login does: it
//! waits for that lock and leaves `closed.log` when done. It holds `running.lock`
//! for as long as it runs.
use std::io::{BufRead, Write};
fn main() {
    let dir = std::env::current_exe().unwrap().parent().unwrap().to_path_buf();
    let running = std::fs::File::create(dir.join("running.lock")).unwrap();
    running.lock().unwrap();
    let answer = std::fs::read_to_string(dir.join("answer.json")).unwrap();
    let mut log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("stdin.log"))
        .unwrap();
    let stdin = std::io::stdin();
    let mut lines = stdin.lock().lines();
    let first = lines.next().and_then(Result::ok).unwrap_or_default();
    writeln!(log, "{first}").unwrap();
    log.flush().unwrap();
    let mut out = std::io::stdout();
    writeln!(out, r#"{{"type":"system","subtype":"hook_started"}}"#).unwrap();
    writeln!(
        out,
        r#"{{"type":"control_response","response":{{"subtype":"success","request_id":"codevalanche-usage","response":{}}}}}"#,
        answer.trim()
    )
    .unwrap();
    out.flush().unwrap();
    for line in lines.map_while(Result::ok) {
        writeln!(log, "{line}").unwrap();
        log.flush().unwrap();
    }
    if let Ok(closing) = std::fs::File::open(dir.join("closing.lock")) {
        closing.lock().unwrap();
    }
    writeln!(out, r#"{{"type":"system","subtype":"closing"}}"#).unwrap();
    out.flush().unwrap();
    std::fs::write(dir.join("closed.log"), "done").unwrap();
}
