//! Native test caller of the public engine-control ownership API. The Child
//! stays retained after its ContainmentJob is deliberately dropped.
use codevalanche_engine_control::contained_spawn;
use std::io::{self, BufRead, Read, Write};
use std::process::Command;
use std::sync::mpsc;
use std::time::{Duration, Instant};

fn run() -> io::Result<()> {
    let mut args = std::env::args_os().skip(1);
    let program = args
        .next()
        .ok_or_else(|| io::Error::other("missing child program"))?;
    let mut command = Command::new(program);
    command.args(args);
    // The Node caller gives this fixture an explicit non-secret OS environment.
    // Do not add environment values or native activity policy of our own.
    // No commit limit is passed since 7ad69acd3: the engine launch has none.
    let (mut child, job) = contained_spawn::spawn(&command)?;
    let mut job = Some(job);
    let root = child.id();
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("child stdout unavailable"))?;
    let (line_sender, line_receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let result = io::BufReader::new(stdout)
            .read_line(&mut line)
            .map(|_| line);
        let _ = line_sender.send(result);
    });
    if let Some(mut stderr) = child.stderr.take() {
        std::thread::spawn(move || {
            let _ = io::copy(&mut stderr, &mut io::stderr());
        });
    }
    let startup = line_receiver
        .recv_timeout(Duration::from_secs(20))
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "native child startup deadline"))??;
    let startup = startup.trim();
    if !startup.starts_with('{') || !startup.ends_with('}') {
        return Err(io::Error::other("native child emitted no startup identity"));
    }
    println!("{{\"scopeRootPid\":{root},\"startup\":{startup}}}");
    io::stdout().flush()?;

    let (release_sender, release_receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut byte = [0u8; 1];
        let result = io::stdin().read(&mut byte);
        let _ = release_sender.send(result);
    });
    release_receiver
        .recv_timeout(Duration::from_secs(20))
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "scope release deadline"))??;
    drop(job.take());
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if child.try_wait()?.is_some() {
            println!("{{\"scopeDropped\":true,\"exitObserved\":true,\"scopeRootPid\":{root}}}");
            io::stdout().flush()?;
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "child exit after job drop unconfirmed",
            ));
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn main() {
    if let Err(error) = run() {
        eprintln!("backing control scope fixture: {error}");
        std::process::exit(2);
    }
}
