//! The handoff process: its job frame, arguments, bounded run and receipt.

use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HandoffAction {
    Open,
    Install,
}

impl HandoffAction {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Install => "install",
        }
    }
}

#[derive(Serialize)]
struct LegacyOperationIdentity<'a> {
    job: &'a VerificationJob,
    action: HandoffAction,
    rollback: bool,
}

/// SHA-256 over the exact insertion-order bytes the retired CommonJS gate used:
/// `JSON.stringify({ job, action, rollback })`.
pub fn legacy_operation_id(job: &VerificationJob, action: HandoffAction, rollback: bool) -> String {
    let canonical = serde_json::to_vec(&LegacyOperationIdentity {
        job,
        action,
        rollback,
    })
    .expect("the closed verification job is serializable");
    let mut hasher = Sha256::new();
    hasher.update(canonical);
    format!("{:x}", hasher.finalize())
}

pub fn serialize_job_frame(job: &VerificationJob) -> Result<Vec<u8>, &'static str> {
    let mut frame = serde_json::to_vec(job).map_err(|_| "update_handoff_job_unserializable")?;
    if frame.is_empty() || frame.len() > MAX_HANDOFF_FRAME_BYTES {
        return Err("update_handoff_job_unserializable");
    }
    // JSON string escaping means a literal LF here can only be a second frame,
    // never data in a field.
    if frame.contains(&b'\n') || frame.contains(&b'\r') {
        return Err("update_handoff_job_unserializable");
    }
    frame.push(b'\n');
    Ok(frame)
}

pub fn handoff_receipt_path(
    package_path: &Path,
    operation_id: &str,
) -> Result<PathBuf, &'static str> {
    if !is_lowercase_sha256(operation_id) {
        return Err("update_handoff_operation_id_invalid");
    }
    let parent = package_path
        .parent()
        .ok_or("update_handoff_receipt_path_invalid")?;
    Ok(parent.join(format!(".codevalanche-handoff-{operation_id}.json")))
}

pub fn handoff_arguments(
    action: HandoffAction,
    rollback: bool,
    receipt_path: &Path,
    operation_id: &str,
    reconcile: bool,
) -> Vec<String> {
    let mut arguments = vec!["--handoff".to_owned(), action.as_str().to_owned()];
    if rollback {
        arguments.push("--allow-recorded-rollback".to_owned());
    }
    arguments.extend([
        "--receipt".to_owned(),
        receipt_path.to_string_lossy().into_owned(),
        "--operation-id".to_owned(),
        operation_id.to_owned(),
    ]);
    if reconcile {
        arguments.push("--reconcile-handoff".to_owned());
    }
    arguments
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandoffInvocation {
    pub executable_path: PathBuf,
    pub arguments: Vec<String>,
    pub stdin_frame: Vec<u8>,
    pub receipt_path: PathBuf,
    pub operation_id: String,
    pub reconcile: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessOutput {
    pub exit_code: Option<i32>,
    pub stdout: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SpawnedHandoff {
    pub updater_verification: Value,
    pub identity: Value,
    pub process_id: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub enum NativeHandoffOutcome {
    Spawned(SpawnedHandoff),
    Pending,
    Refused(String),
}

fn receipt_target_is_exact(package_path: &Path, receipt_path: &Path, operation_id: &str) -> bool {
    let Ok(expected) = handoff_receipt_path(package_path, operation_id) else {
        return false;
    };
    if expected != receipt_path || !receipt_path.is_absolute() {
        return false;
    }
    let Some(package_parent) = package_path.parent() else {
        return false;
    };
    let Some(receipt_parent) = receipt_path.parent() else {
        return false;
    };
    let parents_match = dunce::canonicalize(package_parent)
        .ok()
        .zip(dunce::canonicalize(receipt_parent).ok())
        .is_some_and(|(package, receipt)| package == receipt);
    if !parents_match {
        return false;
    }
    match fs::symlink_metadata(receipt_path) {
        Ok(_) => {
            is_regular_single_link(receipt_path)
                && dunce::canonicalize(receipt_path)
                    .ok()
                    .is_some_and(|canonical| canonical == receipt_path)
        }
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

fn make_invocation(
    executable_path: &Path,
    job: &VerificationJob,
    action: HandoffAction,
    rollback: bool,
    receipt_path: &Path,
    operation_id: &str,
    reconcile: bool,
) -> Result<HandoffInvocation, &'static str> {
    Ok(HandoffInvocation {
        executable_path: executable_path.to_path_buf(),
        arguments: handoff_arguments(action, rollback, receipt_path, operation_id, reconcile),
        stdin_frame: serialize_job_frame(job)?,
        receipt_path: receipt_path.to_path_buf(),
        operation_id: operation_id.to_owned(),
        reconcile,
    })
}

/// Runs at most one native spawn attempt. If that attempt loses its stdout after
/// the satellite durably claims the operation, a second call is reconciliation
/// only; it can never create another installer process.
pub fn execute_native_handoff<F>(
    staged: &StagedInstaller,
    verifier_path: &Path,
    current_version: &str,
    trusted: &TrustedSignerPins,
    action: HandoffAction,
    rollback: bool,
    runner: &F,
) -> Result<NativeHandoffOutcome, &'static str>
where
    F: Fn(&HandoffInvocation) -> ProcessOutput + ?Sized,
{
    if rollback && action != HandoffAction::Install {
        return Err(HANDOFF_REFUSED);
    }
    let job = build_verification_job(staged, current_version, trusted)?;
    let operation_id = legacy_operation_id(&job, action, rollback);
    let receipt_path = handoff_receipt_path(&staged.package_path, &operation_id)?;
    if !receipt_target_is_exact(&staged.package_path, &receipt_path, &operation_id) {
        return Err("update_handoff_receipt_path_invalid");
    }
    let reconcile = receipt_path.exists();
    let first = make_invocation(
        verifier_path,
        &job,
        action,
        rollback,
        &receipt_path,
        &operation_id,
        reconcile,
    )?;
    publisher_allows_installer(staged)?;
    let first_output = runner(&first);
    match parse_handoff_output(
        &first_output,
        action,
        staged.size_bytes,
        rollback,
        verifier_path,
    ) {
        Ok(outcome) => return Ok(outcome),
        Err(error) if reconcile => return Err(error),
        Err(error) if !receipt_path.exists() => {
            return if first_output.exit_code.is_none() {
                Err(HANDOFF_SPAWN_FAILED)
            } else {
                Err(error)
            }
        }
        Err(_) => {}
    }

    if !receipt_target_is_exact(&staged.package_path, &receipt_path, &operation_id) {
        return Err("update_handoff_receipt_path_invalid");
    }
    let reconciliation = make_invocation(
        verifier_path,
        &job,
        action,
        rollback,
        &receipt_path,
        &operation_id,
        true,
    )?;
    let reconciled = runner(&reconciliation);
    parse_handoff_output(
        &reconciled,
        action,
        staged.size_bytes,
        rollback,
        verifier_path,
    )
}

pub(super) fn run_process_bounded(
    executable: &Path,
    arguments: &[String],
    stdin_frame: &[u8],
    timeout: std::time::Duration,
) -> ProcessOutput {
    use std::process::{Command, Stdio};

    let mut command = Command::new(executable);
    command
        .args(arguments)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    codevalanche_platform::launch::hide_console(&mut command);
    match super::super::account_auth::run_command_bounded(
        &mut command,
        stdin_frame,
        MAX_HANDOFF_STDOUT_BYTES,
        timeout,
    ) {
        Ok(output) => ProcessOutput {
            exit_code: output.exit_code,
            stdout: output.stdout,
        },
        Err(_) => ProcessOutput {
            exit_code: None,
            stdout: Vec::new(),
        },
    }
}

/// The production runner. `expected_sha256` is the verifier hash compiled into
/// this shell (`pinned_satellites::compiled_updater_verifier_sha256`).
pub fn production_handoff_runner(
    timeout: std::time::Duration,
    expected_sha256: Option<String>,
) -> HandoffRunner {
    std::sync::Arc::new(move |invocation| {
        let Some(_locked) =
            lock_packaged_verifier(&invocation.executable_path, expected_sha256.as_deref())
        else {
            return ProcessOutput {
                exit_code: None,
                stdout: Vec::new(),
            };
        };
        run_process_bounded(
            &invocation.executable_path,
            &invocation.arguments,
            &invocation.stdin_frame,
            timeout,
        )
    })
}
