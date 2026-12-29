//! The recorded life of the removed TypeScript MCP broker, played again against the shipped one with
//! the same fake server (`mcp-broker-fake.mjs`, run by Node). Only synthetic secrets.
#[path = "../../../../../tests/support/frozen.rs"]
mod frozen;
use frozen::Frozen;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

const LIMIT: Duration = Duration::from_secs(20);

fn node() -> PathBuf {
    std::env::var_os("CODEVALANCHE_TEST_NODE").map_or_else(|| "node".into(), PathBuf::from)
}
fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-agent-runtime").join(name)
}
struct Running(Child);
impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
impl Running {
    fn left(&mut self) -> Value {
        let deadline = Instant::now() + LIMIT;
        loop {
            if let Some(status) = self.0.try_wait().unwrap() {
                return json!(status.code());
            }
            assert!(Instant::now() < deadline, "the broker outlived its reason to run");
            std::thread::park_timeout(Duration::from_millis(10));
        }
    }
}
fn lines(from: impl Read + Send + 'static) -> Receiver<String> {
    let (send, receive) = channel();
    std::thread::spawn(move || {
        for line in BufReader::new(from).lines().map_while(Result::ok) {
            if send.send(line).is_err() {
                return;
            }
        }
    });
    receive
}
fn requests(log: &Path) -> Vec<Value> {
    let text = std::fs::read_to_string(log).unwrap_or_default();
    // A line that the server is still writing is read the next time.
    text.split_inclusive('\n').filter(|line| line.ends_with('\n')).map(|line| serde_json::from_str(line).unwrap()).collect()
}

fn play(scenario: &Value) -> Value {
    let folder = tempfile::tempdir().unwrap();
    let (file, log) = (folder.path().join("server.json"), folder.path().join("requests.log"));
    let hosted = scenario["type"] == "http";
    let mut server = None;
    // Node does not start on Windows without SYSTEMROOT; the app always passes it on there.
    let inherited: &[&str] = if cfg!(windows) { &["HOME", "LANG", "PATH", "SYSTEMROOT"] } else { &["HOME", "LANG", "PATH"] };
    let mut config = if hosted {
        let mut child = Command::new(node()).arg(fixture("mcp-broker-fake.mjs")).arg("http").arg(&log).stdout(Stdio::piped()).spawn().unwrap();
        let port = lines(child.stdout.take().unwrap()).recv_timeout(LIMIT).unwrap();
        server = Some(Running(child));
        json!({"type":"http","url":format!("http://127.0.0.1:{port}{}", scenario["path"].as_str().unwrap()),
            "headers":{"Authorization":"Bearer synthetic-secret-broker-0002","X-Team":"synthetic-secret-broker-0003"}})
    } else {
        json!({"type":"stdio","command":node(),"args":[fixture("mcp-broker-fake.mjs"),"stdio"],
            "inheritedEnvNames":inherited,"env":{"FAKE_TOKEN":"synthetic-secret-broker-0001"}})
    };
    if scenario["config"] == "oversize" {
        config["padding"] = json!("x".repeat(2 * 1024 * 1024));
    }
    std::fs::write(&file, config.to_string()).unwrap();
    #[cfg(unix)]
    if scenario["config"] == "symlink" {
        let real = folder.path().join("real.json");
        std::fs::rename(&file, &real).unwrap();
        std::os::unix::fs::symlink(&real, &file).unwrap();
    }
    let mut run = Running(
        Command::new(env!("CARGO_BIN_EXE_codevalanche-claude-permission-bridge"))
            .arg("--codevalanche-mcp-private-broker")
            .arg(&file)
            .envs([("HOME", "/home/oracle"), ("LANG", "C"), ("GITHUB_TOKEN", "ambient"), ("NODE_OPTIONS_PRIVATE", "ambient")])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut stdin = run.0.stdin.take();
    let (out, err) = (lines(run.0.stdout.take().unwrap()), lines(run.0.stderr.take().unwrap()));
    let (mut stdout, mut last) = (Vec::new(), Value::Null);
    for step in scenario["steps"].as_array().unwrap() {
        let message = step.get("send").map(Value::to_string).or_else(|| step["raw"].as_str().map(str::to_owned));
        if let Some(message) = message {
            last = step["send"].clone();
            // A message that stays unfinished has no line end. A broker that left already refuses the write.
            let end = if step["close"] == true { "" } else { "\n" };
            let _ = write!(stdin.as_mut().unwrap(), "{message}{end}");
        }
        while stdout.len() < step["expect"].as_u64().unwrap_or(0) as usize {
            stdout.push(out.recv_timeout(LIMIT).unwrap_or_else(|error| panic!("{}: {error}, after {stdout:#?}", scenario["name"])));
        }
        if step["remove"] == true {
            std::fs::remove_file(&file).unwrap();
        }
        // The recorder slept until the server had the message; its log says when that is.
        if hosted && step.get("sleep").is_some() {
            let deadline = Instant::now() + LIMIT;
            while !requests(&log).iter().any(|request| request["body"] == last && request["url"] != "/legacy") {
                assert!(Instant::now() < deadline, "{}: the server never got {last}", scenario["name"]);
                std::thread::park_timeout(Duration::from_millis(10));
            }
        }
        if step["close"] == true {
            stdin.take();
        }
    }
    let code = run.left();
    let rest = |from: Receiver<String>| {
        let mut all = Vec::new();
        loop {
            match from.recv_timeout(LIMIT) {
                Ok(line) => all.push(line),
                Err(RecvTimeoutError::Disconnected) => return all,
                Err(RecvTimeoutError::Timeout) => panic!("the broker's output stayed open"),
            }
        }
    };
    stdout.extend(rest(out));
    let unavailable = rest(err).iter().any(|line| line.contains("unavailable"));
    drop(server);
    if cfg!(windows) {
        // The recording was made on Linux, without the name added above. Windows reads names in any
        // case, and some machines spell these two as `Path` and `SystemRoot`.
        let as_recorded = |line: &String| line.replace("\"Path\"", "\"PATH\"").replace(",\"SystemRoot\"", "").replace(",\"SYSTEMROOT\"", "");
        stdout.iter_mut().for_each(|line| *line = as_recorded(line));
    }
    json!({"stdout":stdout,"exitCode":code,"unavailable":unavailable,"requests":requests(&log)})
}

#[test]
fn the_shipped_broker_lives_as_the_recorded_one() {
    let recording: Value = serde_json::from_slice(&std::fs::read(fixture("mcp-broker-node.json")).unwrap()).unwrap();
    let mut frozen = Frozen::default();
    for scenario in recording["scenarios"].as_array().unwrap() {
        if cfg!(not(unix)) && scenario["config"] == "symlink" {
            continue;
        }
        frozen.fields(scenario["name"].as_str().unwrap(), Some(&scenario["result"]), Some(&play(scenario)));
    }
    frozen.same();
}
