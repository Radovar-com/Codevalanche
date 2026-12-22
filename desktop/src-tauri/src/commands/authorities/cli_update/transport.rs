//! Closed host request serialization and execution.
use super::{
    bounded_host_diagnostic, executable_name, is_version_token, safe_error, HOST_RESPONSE_INVALID,
    HOST_SPAWN_FAILED, HOST_TIMEOUT, HOST_UNAVAILABLE, HOST_WRITE_FAILED, INSTALLER_ENV,
    MAX_STDOUT_BYTES, NATIVE_ONLY_ENV, REQUEST_INVALID, REQUEST_SCHEMA, SHARED_ENV,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;
/// `buildCliUpdateHostEnv`. The Codex release download is given neither `PATH`
/// nor any home directory: it writes only the program the request names.
pub fn build_host_env(
    source: &BTreeMap<String, String>,
    operation: &str,
) -> BTreeMap<String, String> {
    let names: Vec<&str> = if operation == "codex_release_update" {
        SHARED_ENV.to_vec()
    } else if operation == "claude_native_install" {
        // The installer is a PowerShell script: it needs the user's home and the shell's own
        // variables on top of the native list.
        NATIVE_ONLY_ENV
            .iter()
            .chain(SHARED_ENV)
            .chain(INSTALLER_ENV)
            .copied()
            .collect()
    } else {
        NATIVE_ONLY_ENV.iter().chain(SHARED_ENV).copied().collect()
    };
    let mut env = BTreeMap::new();
    for name in names {
        // Windows names are case-insensitive: without `SystemRoot`, however it is
        // spelled, Claude Code's updater has no network.
        let found = source.get(name).or_else(|| {
            let spelled = |key: &&String| cfg!(windows) && key.eq_ignore_ascii_case(name);
            source.keys().find(spelled).and_then(|key| source.get(key))
        });
        if let Some(value) = found.filter(|value| !value.is_empty()) {
            env.insert(name.to_owned(), value.clone());
        }
    }
    env
}

fn verify_host(candidate: &Path) -> Option<PathBuf> {
    if !candidate.is_absolute() {
        return None;
    }
    if !candidate
        .file_name()?
        .to_str()?
        .eq_ignore_ascii_case(executable_name())
    {
        return None;
    }
    let metadata = std::fs::symlink_metadata(candidate).ok()?;
    (metadata.is_file() && !metadata.file_type().is_symlink()).then(|| candidate.to_path_buf())
}

/// What the host is asked to do, already validated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostRequest {
    pub operation: String,
    pub cli_id: String,
    pub executable_path: String,
    pub state_root: Option<String>,
    pub lease_id: Option<String>,
}

impl HostRequest {
    pub fn to_wire(&self) -> Value {
        let mut request = serde_json::Map::new();
        request.insert("schema".into(), json!(REQUEST_SCHEMA));
        request.insert("operation".into(), json!(self.operation));
        request.insert("cliId".into(), json!(self.cli_id));
        request.insert("executablePath".into(), json!(self.executable_path));
        if let Some(root) = &self.state_root {
            request.insert("stateRoot".into(), json!(root));
        }
        if let Some(lease_id) = &self.lease_id {
            request.insert("leaseId".into(), json!(lease_id));
        }
        Value::Object(request)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostOutcome {
    Updated {
        before_version: String,
        after_version: String,
    },
    Refused(String),
}

/// Runs one closed native update host invocation.
///
/// CV-019 (security audit, 17 Oct 2026): the host is admitted only with the
/// exact bytes whose SHA-256 was compiled into this shell at build time
/// (`pinned_satellites::compiled_cli_update_host_sha256`). A shell built with
/// no pin runs no host.
pub fn run_update_host(
    host_path: Option<&Path>,
    request: &HostRequest,
    timeout: Duration,
) -> HostOutcome {
    run_update_host_with_pin(
        host_path,
        request,
        timeout,
        super::super::pinned_satellites::compiled_cli_update_host_sha256(),
    )
}

/// `run_update_host` with the expected host hash supplied by the caller.
/// Production always passes the compiled pin; tests pass a fixture's hash.
pub(crate) fn run_update_host_with_pin(
    host_path: Option<&Path>,
    request: &HostRequest,
    timeout: Duration,
    expected_sha256: Option<&str>,
) -> HostOutcome {
    let native = request.operation == "claude_native_self_update" && request.cli_id == "claude";
    // Codex from its official GitHub release: closed to the one CLI, and it always carries the
    // state root and lease the host's operation guard requires.
    let codex = request.operation == "codex_release_update" && request.cli_id == "codex";
    // Claude Code's first install through Anthropic's own installer: the same closed shape as the
    // native update (no state root or lease), on the official location only.
    let native_install = request.operation == "claude_native_install" && request.cli_id == "claude";
    // No "revert" (owner, 11 Oct 2026: no revert anywhere): the shell never
    // asks the host to restore a previous version.
    let native = native || native_install;
    if (!native && !codex)
        || (codex
            && (request.state_root.is_none()
                || request.lease_id.is_none()
                || request
                    .state_root
                    .as_deref()
                    .is_some_and(|root| !Path::new(root).is_absolute())))
        || (native && (request.state_root.is_some() || request.lease_id.is_some()))
        || !Path::new(&request.executable_path).is_absolute()
    {
        return HostOutcome::Refused(REQUEST_INVALID.to_owned());
    }
    let response = match run_host_request(host_path, request, timeout, expected_sha256) {
        Ok(value) => value,
        Err(code) => return HostOutcome::Refused(code),
    };
    let before = response.get("beforeVersion").and_then(Value::as_str);
    let after = response.get("afterVersion").and_then(Value::as_str);
    match (response.get("ok"), before, after) {
        (Some(ok), Some(before), Some(after))
            if ok == &json!(true) && is_version_token(before) && is_version_token(after) =>
        {
            HostOutcome::Updated {
                before_version: before.to_owned(),
                after_version: after.to_owned(),
            }
        }
        // A success shape missing either version is NOT a success: without both
        // there is nothing to recheck against.
        _ => {
            let code = safe_error(
                response.get("code").and_then(Value::as_str),
                HOST_RESPONSE_INVALID,
            );
            // The one place the host's own account of a failed update can be kept.
            crate::logging::warn(
                "cli update host refused",
                Some(json!({
                    "cliId": request.cli_id,
                    "operation": request.operation,
                    "code": code,
                    "diagnostic": bounded_host_diagnostic(&response),
                })),
            );
            HostOutcome::Refused(code)
        }
    }
}

fn run_host_request(
    host_path: Option<&Path>,
    request: &HostRequest,
    timeout: Duration,
    expected_sha256: Option<&str>,
) -> Result<Value, String> {
    let Some(host) = host_path.and_then(verify_host) else {
        return Err(HOST_UNAVAILABLE.to_owned());
    };
    // CV-019: hashed through a handle that denies writers, deletion and
    // renaming, and held until the host has exited, so the bytes that matched
    // the compiled pin are the bytes Windows runs.
    let _pinned = match super::super::pinned_satellites::open_pinned_executable(
        &host,
        expected_sha256,
    ) {
        Ok(pinned) => pinned,
        Err(refusal) => {
            crate::logging::warn(
                "cli update host refused before spawn",
                Some(json!({ "reason": format!("{refusal:?}") })),
            );
            return Err(HOST_UNAVAILABLE.to_owned());
        }
    };

    let env = build_host_env(&std::env::vars().collect(), &request.operation);
    let mut command = Command::new(&host);
    command
        .env_clear()
        .envs(&env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let Ok(mut child) = codevalanche_platform::spawn_background(&mut command) else {
        return Err(HOST_SPAWN_FAILED.to_owned());
    };

    let payload = request.to_wire().to_string();
    let written = child
        .stdin
        .take()
        .and_then(|mut stdin| stdin.write_all(payload.as_bytes()).ok());
    if written.is_none() {
        let _ = child.kill();
        let _ = child.wait();
        return Err(HOST_WRITE_FAILED.to_owned());
    }

    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(HOST_RESPONSE_INVALID.to_owned());
    };
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buffer = Vec::new();
        let outcome = stdout
            .take(MAX_STDOUT_BYTES as u64 + 1)
            .read_to_end(&mut buffer);
        let _ = sender.send(outcome.map(|_| buffer));
    });
    let collected = match receiver.recv_timeout(timeout) {
        Ok(Ok(buffer)) if buffer.len() <= MAX_STDOUT_BYTES => buffer,
        Ok(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(HOST_RESPONSE_INVALID.to_owned());
        }
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(HOST_TIMEOUT.to_owned());
        }
    };
    let _ = child.wait();

    let response: Value =
        serde_json::from_slice(collected.as_slice().trim_ascii()).unwrap_or(Value::Null);
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::super::*;
    use super::super::test_support::fixture_path;
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn the_host_wire_carries_only_the_native_fields() {
        let native = HostRequest {
            operation: "claude_native_self_update".to_owned(),
            cli_id: "claude".to_owned(),
            executable_path: fixture_path("C:\\tools\\claude.exe"),
            state_root: None,
            lease_id: None,
        }
        .to_wire();
        assert_eq!(native["schema"], json!("codevalanche.cli-update.request@6"));
        assert_eq!(
            native
                .as_object()
                .expect("object")
                .keys()
                .cloned()
                .collect::<std::collections::BTreeSet<_>>(),
            ["cliId", "executablePath", "operation", "schema"]
                .map(str::to_owned)
                .into_iter()
                .collect()
        );
    }

    #[test]
    fn the_host_client_refuses_a_request_it_cannot_honour() {
        let directory = tempdir().expect("tempdir");
        let staged = directory.path().join(executable_name());
        std::fs::write(&staged, b"stand-in").expect("write");

        // An operation this client does not implement.
        assert_eq!(
            run_update_host(
                Some(&staged),
                &HostRequest {
                    operation: "codevalanche_release".to_owned(),
                    cli_id: "claude".to_owned(),
                    executable_path: fixture_path("C:\\tools\\claude.exe"),
                    state_root: None,
                    lease_id: None,
                },
                Duration::from_secs(5)
            ),
            HostOutcome::Refused(REQUEST_INVALID.to_owned())
        );
        // A relative executable path.
        assert_eq!(
            run_update_host(
                Some(&staged),
                &HostRequest {
                    operation: "claude_native_self_update".to_owned(),
                    cli_id: "claude".to_owned(),
                    executable_path: "claude.exe".to_owned(),
                    state_root: None,
                    lease_id: None,
                },
                Duration::from_secs(5)
            ),
            HostOutcome::Refused(REQUEST_INVALID.to_owned())
        );
        // An npm route is not an operation any more, and a native update never
        // carries the Codex release's state root.
        for (operation, state_root) in [
            ("claude_npm_global", None),
            ("update", None),
            ("recover_pending", Some(fixture_path("C:\\state"))),
            ("claude_native_self_update", Some(fixture_path("C:\\state"))),
        ] {
            assert_eq!(
                run_update_host(
                    Some(&staged),
                    &HostRequest {
                        operation: operation.to_owned(),
                        cli_id: "claude".to_owned(),
                        executable_path: fixture_path("C:\\tools\\claude.exe"),
                        state_root,
                        lease_id: None,
                    },
                    Duration::from_secs(5)
                ),
                HostOutcome::Refused(REQUEST_INVALID.to_owned()),
                "{operation}"
            );
        }
        // And with no host staged at all.
        assert_eq!(
            run_update_host(
                None,
                &HostRequest {
                    operation: "claude_native_self_update".to_owned(),
                    cli_id: "claude".to_owned(),
                    executable_path: fixture_path("C:\\tools\\claude.exe"),
                    state_root: None,
                    lease_id: None,
                },
                Duration::from_secs(5)
            ),
            HostOutcome::Refused(HOST_UNAVAILABLE.to_owned())
        );
    }

    /// CV-019: a host whose bytes are not the pinned ones never runs, even when
    /// its name and location are exactly right; neither does any host in a
    /// shell built with no pin.
    #[test]
    fn cv019_a_host_that_is_not_the_pinned_build_is_refused_before_spawn() {
        let directory = tempdir().expect("tempdir");
        let staged = directory.path().join(executable_name());
        let genuine = b"MZ stand-in for the pinned host build".to_vec();
        std::fs::write(&staged, &genuine).expect("write");
        let request = HostRequest {
            operation: "claude_native_self_update".to_owned(),
            cli_id: "claude".to_owned(),
            executable_path: fixture_path(r"C:\tools\claude.exe"),
            state_root: None,
            lease_id: None,
        };
        let refused = HostOutcome::Refused(HOST_UNAVAILABLE.to_owned());
        let other_build = "0".repeat(64);
        assert_eq!(
            run_update_host_with_pin(Some(&staged), &request, Duration::from_secs(5), Some(&other_build)),
            refused
        );
        assert_eq!(
            run_update_host_with_pin(Some(&staged), &request, Duration::from_secs(5), None),
            refused
        );
        assert_eq!(
            run_update_host_with_pin(Some(&staged), &request, Duration::from_secs(5), Some("not-a-hash")),
            refused
        );
        // The admitted bytes are held: while admitted, nobody swaps the host.
        let pin = super::super::super::pinned_satellites::sha256_hex_of_reader(&mut genuine.as_slice())
            .expect("hash");
        let held = super::super::super::pinned_satellites::open_pinned_executable(&staged, Some(&pin))
            .expect("admitted");
        #[cfg(windows)]
        assert!(std::fs::write(&staged, b"swapped").is_err());
        drop(held);
    }

    /// LIVE, and deliberately NOT an update.
    ///
    /// Drives the real `codevalanche-cli-update-host.exe` with a request naming
    /// an executable that is not Claude, so the host must REFUSE. That proves
    /// the wire and the refusal forwarding without touching the owner's actual
    /// CLI installation — running a real self-update from a test would mutate
    /// this machine's tooling.
    ///
    /// Point `CODEVALANCHE_CLI_UPDATE_HOST_EXE` at the built binary.
    #[test]
    fn a_real_host_refuses_an_executable_that_is_not_the_cli() {
        let Ok(exe) = std::env::var("CODEVALANCHE_CLI_UPDATE_HOST_EXE") else {
            return;
        };
        let directory = tempdir().expect("tempdir");
        let decoy = directory.path().join("not-claude.exe");
        std::fs::write(&decoy, b"not a cli").expect("decoy");

        let pin = super::super::super::pinned_satellites::sha256_hex_of_reader(
            &mut std::fs::File::open(&exe).expect("host"),
        )
        .expect("hash");
        let outcome = run_update_host_with_pin(
            Some(Path::new(&exe)),
            &HostRequest {
                operation: "claude_native_self_update".to_owned(),
                cli_id: "claude".to_owned(),
                executable_path: decoy.to_string_lossy().into_owned(),
                state_root: None,
                lease_id: None,
            },
            Duration::from_secs(60),
            Some(&pin),
        );
        match outcome {
            HostOutcome::Refused(code) => {
                // The host's own reason, forwarded verbatim. It refuses because
                // the named executable is not a Claude install it trusts — the
                // check that stops this surface being an arbitrary-binary runner.
                assert_eq!(code, "cli_update_executable_untrusted");
                // A refusal code, never free text from a subprocess.
                assert_eq!(safe_error(Some(&code), FAILED), code, "unsafe code {code}");
            }
            HostOutcome::Updated { .. } => {
                panic!("the host reported updating a file that is not the CLI")
            }
        }
        // The decoy is still exactly what the test wrote.
        assert_eq!(std::fs::read(&decoy).expect("decoy"), b"not a cli");
    }

    /// What the host says about a failed update reaches main.log, and only in a
    /// bounded shape: a known step, an i32 exit code, a stderr tail with control
    /// characters gone.
    #[test]
    fn a_host_step_diagnostic_is_bounded_before_it_is_logged() {
        let response = json!({
            "ok": false,
            "code": "cli_update_command_failed",
            "diagnostic": {
                "step": "update",
                "exitCode": 1,
                "stderrTail": "update failed\nwriting <home>\\.local\\bin\u{1b}[0m",
                "command": "anything",
            },
        });
        let bounded = bounded_host_diagnostic(&response).expect("diagnostic");
        assert_eq!(bounded["step"], "update");
        assert_eq!(bounded["exitCode"], 1);
        assert_eq!(bounded["stderrTail"], "update failed\nwriting <home>\\.local\\bin[0m");
        assert!(
            bounded.get("command").is_none(),
            "an undeclared field was kept"
        );

        // A step this host never runs, or an exit code that is not an i32, is
        // not carried as if it were.
        for retired in ["shell", "install", "pack"] {
            let mut foreign = response.clone();
            foreign["diagnostic"]["step"] = json!(retired);
            assert!(bounded_host_diagnostic(&foreign).is_none(), "{retired}");
        }
        let mut huge_exit = response.clone();
        huge_exit["diagnostic"]["exitCode"] = json!(i64::MAX);
        assert_eq!(
            bounded_host_diagnostic(&huge_exit).expect("diagnostic")["exitCode"],
            Value::Null
        );
        let mut flood = response.clone();
        flood["diagnostic"]["stderrTail"] = json!("x".repeat(50_000));
        let flooded = bounded_host_diagnostic(&flood).expect("diagnostic");
        assert_eq!(
            flooded["stderrTail"]
                .as_str()
                .expect("tail")
                .chars()
                .count(),
            MAX_DIAGNOSTIC_TAIL_CHARS
        );
        // No diagnostic at all is the ordinary case for a refusal before spawn.
        assert!(bounded_host_diagnostic(&json!({ "ok": false, "code": "x" })).is_none());
    }
}
