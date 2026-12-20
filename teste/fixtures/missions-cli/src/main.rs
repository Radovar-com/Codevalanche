mod journal;
mod protocol;
mod scenario;
mod t404;

use journal::Journal;
use protocol::{Output, Server, IDENTITY};
use scenario::{Scenario, SCENARIO_DIRECTORY_ENV};
use std::ffi::OsStr;
use std::io::{self, BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::Duration;
use t404::Witness;

const MAX_LINE_BYTES: u64 = 8 * 1024 * 1024;
const FIXTURE_CRASH: u8 = 71;
const BARRIER_POLL: Duration = Duration::from_millis(20);

enum Input {
    Line(Vec<u8>),
    Idle,
    Eof,
}

fn read_line(input: &mut impl BufRead) -> io::Result<Input> {
    let mut line = Vec::new();
    if input.take(MAX_LINE_BYTES + 1).read_until(b'\n', &mut line)? == 0 {
        return Ok(Input::Eof);
    }
    if line.len() as u64 > MAX_LINE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "protocol line is too large",
        ));
    }
    Ok(Input::Line(line))
}

#[cfg(test)]
fn run(
    mut input: impl BufRead,
    output: impl Write,
    scenario: &Scenario,
    directory: Option<&Path>,
    journal: &mut Journal<impl Write>,
) -> io::Result<ExitCode> {
    let server = Server::new(std::process::id());
    run_loop(|| read_line(&mut input), output, scenario, directory, journal, server)
}

/// Reads stdin on its own thread, so the loop also wakes every
/// `BARRIER_POLL` for a filesystem barrier or a request that expires.
fn run_barriers(
    server: Server,
    output: impl Write,
    scenario: &Scenario,
    directory: &Path,
    journal: &mut Journal<impl Write>,
) -> io::Result<ExitCode> {
    // The server stays responsive to stdin while the filesystem barrier can
    // advance even when the caller is waiting for the next stdout frame.
    let (sender, receiver) = mpsc::sync_channel(1);
    thread::Builder::new().name("mission-barrier-stdin".into()).spawn(move || {
        let mut input = io::stdin().lock();
        loop {
            let next = read_line(&mut input);
            let done = !matches!(&next, Ok(Input::Line(_)));
            if sender.send(next).is_err() || done {
                break;
            }
        }
    })?;
    let next = || match receiver.recv_timeout(BARRIER_POLL) {
        Ok(input) => input,
        Err(RecvTimeoutError::Timeout) => Ok(Input::Idle),
        Err(RecvTimeoutError::Disconnected) => Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "mission barrier input thread disconnected",
        )),
    };
    run_loop(next, output, scenario, Some(directory), journal, server)
}

fn run_loop(
    mut next: impl FnMut() -> io::Result<Input>,
    mut output: impl Write,
    scenario: &Scenario,
    directory: Option<&Path>,
    journal: &mut Journal<impl Write>,
    mut server: Server,
) -> io::Result<ExitCode> {
    let pid = std::process::id();
    let mut witness: Option<Witness> = None;
    loop {
        let frame = match next()? {
            Input::Line(line) => serde_json::from_slice(&line).ok(),
            Input::Idle => None,
            Input::Eof => {
                journal.exit("eof")?;
                return Ok(ExitCode::SUCCESS);
            }
        };
        let mut events = vec![];
        if let Some(frame) = &frame {
            if let Some(directory) = directory {
                server.set_quota_released(scenario.quota_released(directory));
            }
            events = server.handle(frame, scenario);
        }
        if let Some(directory) = directory {
            events.extend(server.poll_barrier(directory, &scenario.scenario_id)?);
        }
        events.extend(server.poll_timers(std::time::Instant::now()));
        for event in events {
            match event {
                Output::Frame(reply) => {
                    if let Some(frame) = &frame {
                        journal.observe_reply(frame, &reply)?;
                    }
                    writeln!(output, "{reply}")?;
                }
                Output::Witness(turn_id, event) => {
                    if witness.is_none() {
                        let directory = directory.ok_or_else(|| {
                            io::Error::new(io::ErrorKind::InvalidInput, "mission barrier requires its scenario directory")
                        })?;
                        witness = Some(Witness::create(directory, pid)?);
                    }
                    witness.as_mut().unwrap().record(scenario, &turn_id, event)?;
                }
                Output::Malformed => output.write_all(b"{invalid-json\n")?,
                Output::Crash => {
                    journal.exit("crash")?;
                    return Ok(ExitCode::from(FIXTURE_CRASH));
                }
                Output::Close => {
                    journal.exit("interrupt")?;
                    return Ok(ExitCode::SUCCESS);
                }
            }
            output.flush()?;
        }
    }
}

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.len() == 1 && args[0] == OsStr::new("--playlist-identity") {
        println!("{IDENTITY}");
        return ExitCode::SUCCESS;
    }
    // Production's admitted launch may append app-server configuration arguments.
    // This fixture uses the runner's scenario file as its sole configuration;
    // of the launch it keeps only the deletion guard's session hook (Full mode).
    if args.first().map(|arg| arg.as_os_str()) != Some(OsStr::new("app-server")) {
        eprintln!("mission CLI fixture expects app-server or --playlist-identity");
        return ExitCode::FAILURE;
    }
    let session_hook = match protocol::hooks::session_hook(&args[1..]) {
        Ok(hook) => hook,
        Err(error) => {
            eprintln!("mission CLI fixture: {error}");
            return ExitCode::FAILURE;
        }
    };
    let workdir = std::env::current_dir().unwrap_or_default();
    let Some(directory) = std::env::var_os(SCENARIO_DIRECTORY_ENV).map(PathBuf::from) else {
        eprintln!("mission CLI fixture requires a runner-owned scenario directory");
        return ExitCode::FAILURE;
    };
    let result = Scenario::read_from(&directory).and_then(|(scenario, directory)| {
        let mut journal = Journal::create(&directory, &scenario, std::process::id())?;
        let output = io::stdout().lock();
        let server = Server::new(std::process::id()).with_launch(session_hook.clone(), workdir.clone());
        let result = if t404::supports_worker_barrier(&scenario.scenario_id) || scenario.timed() {
            run_barriers(server, output, &scenario, &directory, &mut journal)
        } else {
            let mut input = io::stdin().lock();
            run_loop(|| read_line(&mut input), output, &scenario, Some(&directory), &mut journal, server)
        };
        if result.is_err() {
            journal.exit("io_error")?;
        }
        result
    });
    match result {
        Ok(code) => code,
        Err(error) => {
            eprintln!("mission CLI fixture: {error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use scenario::Mode;
    use serde_json::{json, Value};

    fn transcript(mode: Mode) -> (ExitCode, String) {
        transcript_for("T401", mode)
    }

    fn transcript_for(scenario_id: &str, mode: Mode) -> (ExitCode, String) {
        let thread = format!("mission-fixture-thread-{}-1", std::process::id());
        let input = [
            json!({"id": 1, "method": "initialize"}),
            json!({"id": 2, "method": "thread/start"}),
            json!({"id": 3, "method": "turn/start", "params": {"threadId": thread}}),
        ]
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n")
            + "\n";
        let mut output = Vec::new();
        let scenario = Scenario {
            run_id: "qa-unit".into(),
            scenario_id: scenario_id.into(),
            mode,
            rules: vec![],
            workers: vec![],
        };
        let mut journal = Journal::new(io::sink(), &scenario, std::process::id());
        let status = run(input.as_bytes(), &mut output, &scenario, None, &mut journal).unwrap();
        (status, String::from_utf8(output).unwrap())
    }

    #[test]
    fn crash_flushes_the_ack_before_returning_a_failure_exit() {
        let (status, output) = transcript(Mode::Crash);
        assert_eq!(status, ExitCode::from(71));
        let frames: Vec<Value> = output
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(frames.len(), 3);
        assert_eq!(frames[2]["id"], 3);
        assert!(frames[2]["result"]["turn"]["id"].is_string());
    }

    #[test]
    fn t802_flushes_one_partial_delta_before_the_failure_exit() {
        let mode: Mode = serde_json::from_str(r#""crash_mid_turn""#)
            .expect("T802 requires the crash_mid_turn fixture mode");
        let (status, output) = transcript_for("T802", mode);
        assert_eq!(status, ExitCode::from(FIXTURE_CRASH));
        let frames: Vec<Value> = output
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();

        // Initialize, thread/start, turn/start ACK, and a delta. No item or
        // turn completion may follow the delta before the process exits.
        assert_eq!(frames.len(), 4);
        let ack = &frames[2];
        assert_eq!(ack["id"], 3);
        let turn_id = ack["result"]["turn"]["id"].as_str().unwrap();
        let delta = &frames[3];
        assert_eq!(delta["method"], "item/agentMessage/delta");
        assert_eq!(delta["params"]["threadId"], frames[1]["result"]["thread"]["id"]);
        assert_eq!(delta["params"]["turnId"], turn_id);
        assert!(delta["params"]["itemId"].as_str().is_some_and(|id| !id.is_empty()));
        assert_eq!(delta["params"]["delta"], "QA_T802_PARTIAL");
    }

    #[test]
    fn malformed_stdout_has_exactly_one_invalid_line_and_keeps_json_framing() {
        let (status, output) = transcript(Mode::InvalidJson);
        assert_eq!(status, ExitCode::SUCCESS);
        let lines: Vec<_> = output.lines().collect();
        assert_eq!(lines[3], "{invalid-json");
        assert!(serde_json::from_str::<Value>(lines[3]).is_err());
        for line in lines
            .iter()
            .enumerate()
            .filter_map(|(index, line)| (index != 3).then_some(line))
        {
            assert!(serde_json::from_str::<Value>(line).is_ok());
        }
        let last: Value = serde_json::from_str(lines.last().unwrap()).unwrap();
        assert_eq!(last["method"], "turn/completed");
    }
}
