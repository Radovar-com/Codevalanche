//! Claude Code's official native self-update: `claude.exe update` at the official install path.

use super::*;

/// The one command a native self-update runs, bound to the executable it was validated for.
#[derive(Debug)]
pub(super) struct PreparedUpdate {
    pub(super) program: PathBuf,
    pub(super) args: Vec<OsString>,
    pub(super) home_dir: PathBuf,
}

pub(super) fn resolve_home_dir() -> Result<PathBuf, String> {
    let name = codevalanche_platform::HOME_KEY;
    let value = std::env::var_os(name).ok_or_else(|| "cli_update_home_unavailable".to_string())?;
    let path = PathBuf::from(value);
    if !path.is_absolute() {
        return Err("cli_update_home_unavailable".to_string());
    }
    Ok(path)
}

pub(super) fn prepare_update(
    request: &UpdateRequest,
    home_dir: &Path,
) -> Result<PreparedUpdate, String> {
    if !cfg!(windows) {
        return Err("cli_update_unsupported_platform".to_string());
    }
    if request.operation != UpdateOperation::ClaudeNativeSelfUpdate {
        return Err("cli_update_request_invalid".to_string());
    }
    let executable = validate_native_claude_executable(
        request
            .executable_path
            .as_deref()
            .ok_or_else(|| "cli_update_request_invalid".to_string())?,
        home_dir,
    )?;
    Ok(PreparedUpdate {
        program: executable,
        args: vec!["update".into()],
        home_dir: home_dir.to_path_buf(),
    })
}

/// Runs the plan. When the update fails, `diagnostic` receives its exit code and
/// a sanitized stderr tail, so the failure can be told apart from outside the host.
pub(super) fn run_update(
    plan: &PreparedUpdate,
    deadline: Instant,
    containment: &HostProcessContainment,
    diagnostic: &mut Option<StepDiagnostic>,
) -> Result<(), String> {
    let mut command = Command::new(&plan.program);
    command.args(&plan.args);
    run_update_command(plan, command, deadline, containment, diagnostic)
}

/// `run_update` with the spawned command supplied, so a test runs a stub under
/// exactly the locks, containment and revalidation production uses.
pub(super) fn run_update_command(
    plan: &PreparedUpdate,
    mut command: Command,
    deadline: Instant,
    containment: &HostProcessContainment,
    diagnostic: &mut Option<StepDiagnostic>,
) -> Result<(), String> {
    let mut trace = ProcessTrace::default();
    let spawn_locks = lock_verified_files(std::slice::from_ref(&plan.program))?;
    let exit_locks = lock_verified_files(&[])?;
    // The executable is checked again under its lock: what runs is what was validated.
    validate_native_claude_executable(
        plan.program
            .to_str()
            .ok_or_else(|| "cli_update_executable_invalid".to_string())?,
        &plan.home_dir,
    )?;
    run_bounded_process(
        &mut command,
        deadline,
        None,
        spawn_locks,
        exit_locks,
        containment,
        Some(&mut trace),
    )
    .map(|_| ())
    .map_err(|error| {
        *diagnostic = Some(StepDiagnostic {
            step: "update",
            exit_code: trace.exit_code,
            stderr_tail: sanitize_stderr_tail(&trace.stderr_tail, &plan_redactions(plan)),
        });
        match error {
            ProcessRunError::Timeout => "cli_update_command_timeout".to_string(),
            ProcessRunError::Spawn => "cli_update_spawn_failed".to_string(),
            ProcessRunError::Containment => "cli_update_process_containment_failed".to_string(),
            ProcessRunError::IdentityChanged => "cli_update_file_identity_changed".to_string(),
            ProcessRunError::Output | ProcessRunError::NonZeroExit(_) | ProcessRunError::Wait => {
                "cli_update_command_failed".to_string()
            }
        }
    })
}
