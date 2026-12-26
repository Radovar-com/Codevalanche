//! What a CLI said last reaches an owner that reads late. On a busy PC the
//! helper can end before the app has read anything: Windows then reset the
//! connection, and the turn failed without its answer or its exit code.
//! The helper never waits for that reading: it ends even if nobody reads.
use codevalanche_agent_process::{read_frame, write_frame, Launch};
use std::{
    io::Read,
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus},
    sync::mpsc,
    time::Duration,
};

/// A helper that runs one shell line, and its owner's side of the connection.
fn start(windows: &str, unix: &str, cwd: &Path) -> (Child, TcpStream) {
    let helper = PathBuf::from(env!("CARGO_BIN_EXE_codevalanche-agent-process-host"));
    let (executable, args) = if cfg!(windows) {
        (std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".into()), ["/d", "/c", windows].map(String::from).to_vec())
    } else {
        ("/bin/sh".to_owned(), ["-c", unix].map(String::from).to_vec())
    };
    let env = ["PATH", "SystemRoot"].iter().filter_map(|name| Some(((*name).to_owned(), std::env::var(name).ok()?))).collect();
    let launch = Launch { helper: helper.clone(), executable: executable.into(), args, cwd: cwd.to_path_buf(), env };

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let port = listener.local_addr().unwrap().port().to_string();
    let process = Command::new(helper).args(["--agent-stdio", &port, &"07".repeat(32)]).spawn().unwrap();
    let (mut owner, _) = listener.accept().unwrap();
    let mut token = [0; 32];
    owner.read_exact(&mut token).unwrap();
    assert_eq!(token, [7; 32]);
    write_frame(&mut owner, 0, &serde_json::to_vec(&launch).unwrap()).unwrap();
    assert_eq!(read_frame(&mut owner).unwrap(), (0, b"ready".to_vec()));
    (process, owner)
}

fn ended(mut process: Child) -> ExitStatus {
    let (send, end) = mpsc::channel();
    std::thread::spawn(move || send.send(process.wait()));
    end.recv_timeout(Duration::from_secs(30)).expect("the helper was left waiting for its owner").unwrap()
}

#[test]
fn an_owner_that_reads_after_the_helper_ended_gets_the_last_output_and_the_exit() {
    let cwd = tempfile::tempdir().unwrap();
    let (process, mut owner) = start("echo last words& exit 3", "echo last words; exit 3", cwd.path());

    // Nobody has read a single line yet, and the helper ends all the same.
    assert!(ended(process).success());
    let mut said = String::new();
    let exit = loop {
        match read_frame(&mut owner).expect("what the CLI said last was lost with its helper") {
            (1, bytes) => said.push_str(&String::from_utf8_lossy(&bytes)),
            (3, code) => break i32::from_le_bytes(code.try_into().unwrap()),
            other => panic!("unexpected frame {other:?}"),
        }
    };
    assert_eq!((said.trim(), exit), ("last words", 3));
}

#[test]
fn a_helper_with_more_output_than_the_connection_holds_ends_with_an_owner_that_never_reads() {
    let cwd = tempfile::tempdir().unwrap();
    std::fs::write(cwd.path().join("long.txt"), vec![b'x'; 32 * 1024 * 1024]).unwrap();
    let (process, owner) = start("type long.txt", "cat long.txt", cwd.path());
    drop(owner);
    ended(process);
}
