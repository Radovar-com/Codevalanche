//! Claude Code's first install, through Anthropic's own PowerShell installer.
//!
//! The installer puts the program at the official native location
//! (`~/.local/bin/claude.exe`); nothing here uses npm or Node. The host only installs where
//! nothing is installed, and accepts the result only when that exact path holds a regular file
//! that reports a version.

use super::*;

/// Anthropic's documented Windows installer command.
const OFFICIAL_INSTALL_COMMAND: &str = "irm https://claude.ai/install.ps1 | iex";

/// The program and arguments that run the official installer.
pub(super) fn official_installer_command() -> Result<(PathBuf, Vec<OsString>), String> {
    let root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| "cli_update_spawn_failed".to_string())?;
    let program = root
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    let args = [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        OFFICIAL_INSTALL_COMMAND,
    ]
    .map(OsString::from)
    .to_vec();
    Ok((program, args))
}

/// Runs the installer through the host's bounded, contained process runner.
pub(super) fn run_official_installer(
    deadline: Instant,
    containment: &HostProcessContainment,
) -> Result<(), String> {
    let (program, args) = official_installer_command()?;
    let mut command = Command::new(&program);
    command.args(args);
    run_bounded_process(
        &mut command,
        deadline,
        None,
        lock_verified_files(&[program])?,
        lock_verified_files(&[])?,
        containment,
        None,
    )
    .map(|_| ())
    .map_err(|error| match error {
        ProcessRunError::Timeout => "cli_update_command_timeout".to_string(),
        ProcessRunError::Spawn => "cli_update_spawn_failed".to_string(),
        ProcessRunError::Containment => "cli_update_process_containment_failed".to_string(),
        ProcessRunError::IdentityChanged => "cli_update_file_identity_changed".to_string(),
        ProcessRunError::Output | ProcessRunError::NonZeroExit(_) | ProcessRunError::Wait => {
            "cli_update_command_failed".to_string()
        }
    })
}

/// Installs Claude Code at its official native location and proves the result. `install` runs the
/// installer and `probe` reads the installed program's version; both are injected so the flow is
/// testable without a network or a Windows machine.
pub(super) fn run_claude_native_install(
    request: &UpdateRequest,
    home_dir: &Path,
    install: &mut dyn FnMut() -> Result<(), String>,
    probe: &dyn Fn(&Path) -> Result<String, String>,
) -> Result<UpdateResponse, String> {
    if request.operation != UpdateOperation::ClaudeNativeInstall || request.cli_id != "claude" {
        return Err("cli_update_request_invalid".to_string());
    }
    let target = Path::new(
        request
            .executable_path
            .as_deref()
            .ok_or_else(|| "cli_update_request_invalid".to_string())?,
    );
    let official = codevalanche_platform::paths::claude_native(&home_dir);
    if !target.is_absolute() || !home_dir.is_absolute() || !same_path(target, &official) {
        return Err("cli_update_executable_untrusted".to_string());
    }
    // Only where nothing is installed: an existing entry of any kind is the person's.
    if fs::symlink_metadata(&official).is_ok() {
        return Err("cli_update_request_invalid".to_string());
    }
    install()?;
    let installed = validate_native_claude_executable(&official.to_string_lossy(), home_dir)?;
    let version = probe(&installed)?;
    if !is_version(&version) {
        return Err("cli_update_version_probe_failed".to_string());
    }
    Ok(UpdateResponse {
        ok: true,
        before_version: "0.0.0".to_string(),
        after_version: version,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(path: &Path) -> UpdateRequest {
        UpdateRequest {
            schema: REQUEST_SCHEMA.to_string(),
            operation: UpdateOperation::ClaudeNativeInstall,
            cli_id: "claude".to_string(),
            executable_path: Some(path.display().to_string()),
            state_root: None,
            lease_id: None,
        }
    }

    fn official(home: &Path) -> PathBuf {
        home.join(".local")
            .join("bin")
            .join(if cfg!(windows) { "claude.exe" } else { "claude" })
    }

    #[test]
    fn the_installer_is_anthropics_own_powershell_command_and_nothing_else() {
        let (program, args) = official_installer_command().unwrap_or_else(|_| {
            // Off Windows there is no SystemRoot; the command shape is what matters.
            (PathBuf::new(), Vec::new())
        });
        if !args.is_empty() {
            assert!(program.ends_with("powershell.exe"));
            let text: Vec<String> = args.iter().map(|a| a.to_string_lossy().into_owned()).collect();
            assert_eq!(text.last().unwrap(), "irm https://claude.ai/install.ps1 | iex");
            assert!(!text.join(" ").contains("npm") && !text.join(" ").contains("node"));
        }
        assert_eq!(OFFICIAL_INSTALL_COMMAND, "irm https://claude.ai/install.ps1 | iex");
    }

    #[test]
    fn a_missing_claude_is_installed_at_the_official_path_and_proved_by_its_version() {
        let home = tempfile::tempdir().unwrap();
        let target = official(home.path());
        let mut ran = 0;
        let response = run_claude_native_install(
            &request(&target),
            home.path(),
            &mut || {
                ran += 1;
                fs::create_dir_all(target.parent().unwrap()).unwrap();
                fs::write(&target, b"native claude").unwrap();
                Ok(())
            },
            &|program| {
                assert_eq!(program, target.as_path());
                Ok("2.1.9".to_string())
            },
        )
        .unwrap();
        assert_eq!(ran, 1);
        assert!(response.ok);
        assert_eq!(response.before_version, "0.0.0");
        assert_eq!(response.after_version, "2.1.9");
    }

    #[test]
    fn an_existing_install_or_a_foreign_path_never_runs_the_installer() {
        let home = tempfile::tempdir().unwrap();
        let target = official(home.path());
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&target, b"the person's own claude").unwrap();
        let mut never = || -> Result<(), String> { panic!("the installer must not run") };
        assert_eq!(
            run_claude_native_install(&request(&target), home.path(), &mut never, &|_| Ok("1.0.0".into()))
                .unwrap_err(),
            "cli_update_request_invalid"
        );
        assert_eq!(fs::read(&target).unwrap(), b"the person's own claude");
        let elsewhere = home.path().join("elsewhere").join("claude");
        assert_eq!(
            run_claude_native_install(&request(&elsewhere), home.path(), &mut never, &|_| Ok("1.0.0".into()))
                .unwrap_err(),
            "cli_update_executable_untrusted"
        );
    }

    #[test]
    fn an_installer_that_leaves_no_program_or_no_version_is_a_failure() {
        let home = tempfile::tempdir().unwrap();
        let target = official(home.path());
        // Exits cleanly but installs nothing.
        assert_eq!(
            run_claude_native_install(&request(&target), home.path(), &mut || Ok(()), &|_| Ok("1.0.0".into()))
                .unwrap_err(),
            "cli_update_executable_unavailable"
        );
        // Installs a program that reports no version.
        let mut put = || {
            fs::create_dir_all(target.parent().unwrap()).unwrap();
            fs::write(&target, b"x").unwrap();
            Ok(())
        };
        assert_eq!(
            run_claude_native_install(&request(&target), home.path(), &mut put, &|_| Ok("not a version".into()))
                .unwrap_err(),
            "cli_update_version_probe_failed"
        );
        // The installer itself failing is forwarded as the host's own code.
        let home = tempfile::tempdir().unwrap();
        let target = official(home.path());
        assert_eq!(
            run_claude_native_install(
                &request(&target),
                home.path(),
                &mut || Err("cli_update_command_failed".to_string()),
                &|_| Ok("1.0.0".into())
            )
            .unwrap_err(),
            "cli_update_command_failed"
        );
    }
}
