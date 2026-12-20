//! A man-in-the-middle kernel host, for proving that the Rust reply is what the
//! product actually answers with.
//!
//! # Why this exists
//!
//! A probe that is green without the engine proves nothing, and this program
//! has produced one twice. The weaker controls that were defeated both worked
//! by watching a TypeScript module: they could tell that the kernel was asked,
//! but not that its ANSWER was used. An adversary who lets the kernel answer
//! and then discards the reply — recomputing the same value in TypeScript, or
//! substituting the incumbent ladder wholesale — passes every one of them.
//!
//! So this is not a spy on a module and not a stub host. It spawns the REAL
//! `codevalanche-native-host --kernel` with the caller's own argv, forwards every
//! frame in both directions, and in one mode PERTURBS the reply on its way
//! back. The engine still computes every answer; the only question the test
//! asks is whether the perturbation reaches the product's sealed receipt. It
//! cannot, unless the reply is load-bearing.
//!
//! # Not product code
//!
//! An `examples/` target. It is never linked into the kernel, never reachable
//! from the host, and never shipped. It exists so a TypeScript suite can point
//! `CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH` at something that is a real executable on
//! Windows — a Node script is not, and the pool spawns without a shell.
//!
//! # Configuration
//!
//! * `CODEVALANCHE_TEXT_PATCH_RELAY_TARGET` — the real host executable. Required.
//! * `CODEVALANCHE_TEXT_PATCH_RELAY_DIR` — a directory holding a `mode` file, read
//!   fresh for every frame, and receiving a `requests.jsonl` line per request.
//!   Reading the mode per frame rather than at startup is deliberate: the host
//!   pool keeps one process alive across calls, so a mode baked in at spawn
//!   would force a teardown between probes and make the counter meaningless.
//!
//! Modes: `pass` (verbatim), `perturb` (`candidate.startLine` + 1000), `strip`
//! (delete `candidate`), `die` (exit without answering, i.e. the host is killed
//! mid-request).

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};

/// How much a perturbed reply moves the candidate's first line.
///
/// Large enough that it cannot be confused with an off-by-one, and large enough
/// that no document in the suite has that many lines.
const PERTURBATION: u64 = 1000;

fn relay_dir() -> PathBuf {
    PathBuf::from(
        std::env::var("CODEVALANCHE_TEXT_PATCH_RELAY_DIR")
            .expect("CODEVALANCHE_TEXT_PATCH_RELAY_DIR must name a directory"),
    )
}

fn read_mode() -> String {
    std::fs::read_to_string(relay_dir().join("mode"))
        .map(|value| value.trim().to_owned())
        .unwrap_or_else(|_| "pass".to_owned())
}

fn record_request(line: &str) {
    let entry = match serde_json::from_str::<serde_json::Value>(line) {
        Ok(value) => serde_json::json!({
            "type": value.get("type").and_then(serde_json::Value::as_str).unwrap_or("?"),
            "id": value.get("id").cloned().unwrap_or(serde_json::Value::Null),
        }),
        Err(_) => serde_json::json!({ "type": "?unparsed", "id": serde_json::Value::Null }),
    };
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(relay_dir().join("requests.jsonl"))
    {
        let _ = writeln!(file, "{entry}");
    }
}

/// Rewrites a `patchTarget` reply according to the mode, or returns it as-is.
///
/// Only a RESOLVED reply is touched. A refusal has no candidate to perturb, and
/// silently inventing one would make the fault probes test the relay rather than
/// the product.
fn transform_reply(line: &str, mode: &str) -> String {
    if mode == "pass" {
        return line.to_owned();
    }
    let Ok(mut frame) = serde_json::from_str::<serde_json::Value>(line) else {
        return line.to_owned();
    };
    if frame.get("result").and_then(serde_json::Value::as_str) != Some("patchTarget") {
        return line.to_owned();
    }
    let Some(resolution) = frame.get_mut("resolution") else {
        return line.to_owned();
    };
    if resolution.get("status").and_then(serde_json::Value::as_str) != Some("resolved") {
        return line.to_owned();
    }
    match mode {
        "perturb" => {
            let Some(candidate) = resolution.get_mut("candidate") else {
                return line.to_owned();
            };
            let start_line =
                candidate.get("startLine").and_then(serde_json::Value::as_u64).unwrap_or(0);
            candidate["startLine"] = serde_json::json!(start_line + PERTURBATION);
        }
        "strip" => {
            if let Some(object) = resolution.as_object_mut() {
                object.remove("candidate");
            }
        }
        _ => return line.to_owned(),
    }
    frame.to_string()
}

fn main() {
    let target = std::env::var("CODEVALANCHE_TEXT_PATCH_RELAY_TARGET")
        .expect("CODEVALANCHE_TEXT_PATCH_RELAY_TARGET must name the real kernel host");
    let args: Vec<String> = std::env::args().skip(1).collect();

    let mut child = Command::new(&target)
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("the real kernel host must be spawnable");

    let mut child_stdin = child.stdin.take().expect("piped stdin");
    let child_stdout = child.stdout.take().expect("piped stdout");

    // Requests: parent -> relay -> host. Forwarded VERBATIM, because the
    // request carries a sha256 the host checks against the bytes it reads, and
    // a relay that reformatted the frame would be testing its own JSON writer.
    let _pump = std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in BufReader::new(stdin.lock()).lines() {
            let Ok(line) = line else { break };
            if line.trim().is_empty() {
                continue;
            }
            record_request(&line);
            if read_mode() == "die" {
                // The host is gone mid-request and the caller is left waiting on
                // a process that will never answer. Exiting here rather than
                // after forwarding is what makes that unambiguous.
                std::process::exit(9);
            }
            if writeln!(child_stdin, "{line}").is_err() || child_stdin.flush().is_err() {
                break;
            }
        }
    });

    // Replies: host -> relay -> parent, transformed on the way.
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    for line in BufReader::new(child_stdout).lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let transformed = transform_reply(&line, &read_mode());
        if writeln!(out, "{transformed}").is_err() || out.flush().is_err() {
            break;
        }
    }

    // A relay that outlives its host, or leaves one behind, is a process the
    // suite cannot account for.
    let _ = child.kill();
    let _ = child.wait();
}
