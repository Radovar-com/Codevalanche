//! Typed NDJSON bridge used by the background-run soak.
//!
//! This executable contains no PTY, replay, transcript, or redaction logic. It
//! exposes the production `PtyAuthorityImpl` to a killable Node orchestrator so
//! the soak can retain its three-process renderer-detach topology after the
//! Electron authority was deleted.

use std::io::{self, BufRead, BufWriter, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use codevalanche_desktop_shell::commands::authorities::{pty, pty_redaction, workspace_roots};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Debug, Deserialize)]
struct InvokeRequest {
    id: Value,
    path: String,
    #[serde(default)]
    request: Value,
}

fn required_path_argument(name: &str) -> Result<PathBuf, String> {
    let mut arguments = std::env::args_os().skip(1);
    while let Some(argument) = arguments.next() {
        if argument == name {
            return arguments
                .next()
                .map(PathBuf::from)
                .ok_or_else(|| format!("missing value for {name}"));
        }
    }
    Err(format!("missing required argument {name}"))
}

fn write_frame(output: &Arc<Mutex<BufWriter<io::Stdout>>>, frame: &Value) -> io::Result<()> {
    let mut output = output
        .lock()
        .map_err(|_| io::Error::other("stdout lock poisoned"))?;
    serde_json::to_writer(&mut *output, frame)?;
    output.write_all(b"\n")?;
    output.flush()
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let host_dir = required_path_argument("--host-dir")?;
    let transcript_root = required_path_argument("--transcript-root")?;
    // The tree this soak may root a session in. Defaults to the transcript
    // root's own volume so an existing harness invocation keeps working.
    let soak_root = required_path_argument("--workspace-root").unwrap_or_else(|_| {
        std::env::current_dir()
            .ok()
            .and_then(|cwd| cwd.ancestors().last().map(std::path::Path::to_path_buf))
            .unwrap_or_else(|| PathBuf::from("/"))
    });
    let output = Arc::new(Mutex::new(BufWriter::new(io::stdout())));
    let event_output = output.clone();

    let authority = pty::PtyAuthorityImpl::new(pty::PtyConfig {
        transcript_root: Some(transcript_root),
        packaged_native_dir: Some(host_dir),
        frame_sink: Arc::new(move |value| {
            let _ = write_frame(
                &event_output,
                &json!({
                    "type": "event",
                    "channel": "pty.subscribe",
                    "value": value,
                }),
            );
        }),
        redactor_factory: pty_redaction::production_redactor_factory(),
         // A soak harness runs unattended against a directory it was pointed
        // at on the command line. It admits that tree; the production
        // containment is proven in the unit tests, not here. (There is no
        // approval prompt to answer since the owner decision of 7 Oct 2026.)
        workspace_roots: Arc::new(workspace_roots::WorkspaceRootRegistry::new(soak_root)),
    });

    for line in io::stdin().lock().lines() {
        let line = match line {
            Ok(line) => line,
            Err(error) => {
                write_frame(
                    &output,
                    &json!({ "type": "fault", "id": Value::Null, "error": error.to_string() }),
                )?;
                break;
            }
        };
        let request: InvokeRequest = match serde_json::from_str(&line) {
            Ok(request) => request,
            Err(_) => {
                write_frame(
                    &output,
                    &json!({ "type": "fault", "id": Value::Null, "error": "invalid_json" }),
                )?;
                continue;
            }
        };
        let value = authority.invoke(&request.path, &request.request);
        write_frame(
            &output,
            &json!({ "type": "response", "id": request.id, "value": value }),
        )?;
    }

    authority.shutdown();
    Ok(())
}
