//! The CLI update host: one request on stdin, one JSON answer on stdout.
//!
//! It runs the three updates Codevalanche performs on a person's CLIs, none of them through
//! npm or Node: Claude Code's own `update` at its official native path, Claude Code's first
//! install through Anthropic's installer, and Codex from its official GitHub release.

mod bounded_process;
mod claude_native_install;
mod cli_validation;
mod codex_release;
mod file_locks;
mod fs_helpers;
mod host_protocol;
mod native_update;
mod operation_guard;
mod redaction;

use bounded_process::*;
use cli_validation::*;
use codex_release::*;
use file_locks::*;
use fs_helpers::*;
use host_protocol::*;
use native_update::*;
use operation_guard::*;
use redaction::*;

use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::ffi::OsString;
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

const REQUEST_SCHEMA: &str = "codevalanche.cli-update.request@6";

const INNER_UPDATE_TIMEOUT: Duration = Duration::from_secs(9 * 60);

const PROCESS_POLL_INTERVAL: Duration = Duration::from_millis(25);

// Every locked identity counts against this budget; the host locks a handful of files, and
// the cap only makes an unbounded lock list fail closed.
const MAX_WINDOWS_IDENTITY_HANDLES: usize = 4096;

// The raw stderr tail is bounded while it is read; what leaves the host is bounded again,
// sanitized, and never more than a few lines.
const MAX_STDERR_CAPTURE_BYTES: usize = 16 * 1024;

const MAX_STDERR_TAIL_LINES: usize = 12;

const MAX_STDERR_TAIL_CHARS: usize = 1000;

// Once the step has exited and its job descendants are gone, the stderr pipe
// closes at once. This only bounds a pathological holder of the pipe.
const STDERR_DRAIN_GRACE: Duration = Duration::from_secs(2);

fn main() {
    let containment = HostProcessContainment::assign_current();
    let result = containment
        .as_ref()
        .map_err(|code| HostFailure::from(code.clone()))
        .and_then(|containment| {
            // The host takes no arguments: everything it acts on is in the request.
            if std::env::args_os().len() > 1 {
                return Err(HostFailure::from("cli_update_request_invalid".to_string()));
            }
            run(containment)
        });
    let (serialized, exit_code) = match result {
        Ok(response) => (serde_json::to_string(&response).expect("serialize"), 0),
        Err(failure) => (
            serde_json::to_string(&ErrorResponse {
                ok: false,
                code: failure.code,
                diagnostic: failure.diagnostic,
            })
            .expect("serialize"),
            2,
        ),
    };
    println!("{serialized}");
    let _ = std::io::stdout().flush();
    if let Ok(containment) = containment {
        // The process owns one request. Let OS process teardown close the last
        // kill-on-close Job handle after the response is flushed.
        std::mem::forget(containment);
    }
    std::process::exit(exit_code);
}

fn run(containment: &HostProcessContainment) -> Result<UpdateResponse, HostFailure> {
    let deadline = Instant::now()
        .checked_add(INNER_UPDATE_TIMEOUT)
        .ok_or_else(|| "cli_update_command_timeout".to_string())?;
    let mut bytes = Vec::new();
    std::io::stdin()
        .take(64 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "cli_update_request_read_failed".to_string())?;
    if bytes.len() > 64 * 1024 {
        return Err("cli_update_request_invalid".to_string().into());
    }
    let request = parse_update_request(&bytes)?;
    match request.operation {
        UpdateOperation::CodexReleaseUpdate => {
            let _operation_guard = acquire_cli_update_operation_guard(&request)?;
            Ok(run_codex_release(&request, deadline, containment)?)
        }
        UpdateOperation::ClaudeNativeInstall => {
            if !cfg!(windows) {
                return Err("cli_update_unsupported_platform".to_string().into());
            }
            let home_dir = resolve_home_dir()?;
            Ok(claude_native_install::run_claude_native_install(
                &request,
                &home_dir,
                &mut || claude_native_install::run_official_installer(deadline, containment),
                &|program| read_version(program, deadline, containment),
            )?)
        }
        UpdateOperation::ClaudeNativeSelfUpdate => {
            let home_dir = resolve_home_dir()?;
            let plan = prepare_update(&request, &home_dir)?;
            let before_version = read_version(&plan.program, deadline, containment)?;
            let mut diagnostic = None;
            run_update(&plan, deadline, containment, &mut diagnostic).map_err(|code| {
                HostFailure {
                    code,
                    diagnostic: diagnostic.take(),
                }
            })?;
            if Instant::now() >= deadline {
                return Err("cli_update_command_timeout".to_string().into());
            }
            // The update replaced the program, so the path is validated again before it is asked.
            let after_plan = prepare_update(&request, &home_dir)?;
            let after_version = read_version(&after_plan.program, deadline, containment)?;
            if compare_versions(&before_version, &after_version) != Some(Ordering::Less) {
                return Err("cli_update_version_unchanged".to_string().into());
            }
            Ok(UpdateResponse {
                ok: true,
                before_version,
                after_version,
            })
        }
    }
}

/// Codex: the official GitHub release for this platform, replacing the installed program.
fn run_codex_release(
    request: &UpdateRequest,
    deadline: Instant,
    containment: &HostProcessContainment,
) -> Result<UpdateResponse, String> {
    if !cfg!(windows) {
        return Err("cli_update_unsupported_platform".to_string());
    }
    let invalid = || "cli_update_request_invalid".to_string();
    let target = Path::new(request.executable_path.as_deref().ok_or_else(invalid)?);
    let state_root = Path::new(request.state_root.as_deref().ok_or_else(invalid)?);
    if !target.is_absolute()
        || !has_only_normal_path_components(target)
        || !target
            .file_name()
            .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("codex.exe"))
    {
        return Err("cli_update_executable_invalid".to_string());
    }
    let previous_dir = state_root.join("harnesses").join("previous").join("codex");
    let (assets, names) = windows_release(cfg!(target_arch = "aarch64"));
    run_release_update(
        &ReleaseSource::official(),
        target,
        &previous_dir,
        assets,
        names,
        deadline,
        &|program| read_version(program, deadline, containment),
    )
}

#[cfg(test)]
mod tests {
    include!("host_tests/native_tests.rs");
}
