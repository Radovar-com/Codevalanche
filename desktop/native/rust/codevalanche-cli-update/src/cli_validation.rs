//! Validating the official Claude executable and reading a CLI's version.

use super::*;

pub(super) fn validate_native_claude_executable(
    value: &str,
    home_dir: &Path,
) -> Result<PathBuf, String> {
    let input = Path::new(value);
    if !input.is_absolute() || !home_dir.is_absolute() {
        return Err("cli_update_executable_invalid".to_string());
    }
    let expected = codevalanche_platform::executable!("claude");
    let official = home_dir.join(".local").join("bin").join(expected);
    if !same_path(input, &official) {
        return Err("cli_update_executable_untrusted".to_string());
    }
    let entry =
        fs::symlink_metadata(input).map_err(|_| "cli_update_executable_unavailable".to_string())?;
    if !cfg!(windows) && entry.file_type().is_symlink() {
        return claude_version_behind_launcher(input, home_dir);
    }
    if !entry.is_file() || entry.file_type().is_symlink() {
        return Err("cli_update_executable_untrusted".to_string());
    }
    let canonical =
        fs::canonicalize(input).map_err(|_| "cli_update_executable_unavailable".to_string())?;
    let canonical_official =
        fs::canonicalize(&official).map_err(|_| "cli_update_executable_unavailable".to_string())?;
    if !same_path(&canonical, &canonical_official) || !same_path(&canonical, &official) {
        return Err("cli_update_executable_untrusted".to_string());
    }
    Ok(input.to_path_buf())
}

/// Off Windows Anthropic's installer keeps each version in `~/.local/share/claude/versions` and
/// makes `~/.local/bin/claude` a link to one of them. The answer is the program itself.
fn claude_version_behind_launcher(launcher: &Path, home_dir: &Path) -> Result<PathBuf, String> {
    let unavailable = |_| "cli_update_executable_unavailable".to_string();
    let versions = home_dir.join(".local").join("share").join("claude").join("versions");
    let program = fs::canonicalize(launcher).map_err(unavailable)?;
    let versions = fs::canonicalize(versions).map_err(unavailable)?;
    if program.parent() != Some(versions.as_path()) || !program.is_file() {
        return Err("cli_update_executable_untrusted".to_string());
    }
    Ok(program)
}

pub(super) fn same_path(left: &Path, right: &Path) -> bool {
    if cfg!(windows) {
        normalize_windows_path(left) == normalize_windows_path(right)
    } else {
        left == right
    }
}

pub(super) fn normalize_windows_path(path: &Path) -> String {
    let normalized = path.to_string_lossy().replace('/', "\\");
    normalized
        .strip_prefix("\\\\?\\")
        .unwrap_or(&normalized)
        .to_lowercase()
}

pub(super) fn read_version(
    executable: &Path,
    deadline: Instant,
    containment: &HostProcessContainment,
) -> Result<String, String> {
    let mut command = Command::new(executable);
    command.arg("--version");
    let output = run_bounded_process(
        &mut command,
        deadline,
        Some(4096),
        lock_verified_files(&[executable.to_path_buf()])?,
        lock_verified_files(&[])?,
        containment,
        None,
    )
    .map_err(|error| match error {
        ProcessRunError::Timeout => "cli_update_version_probe_timeout".to_string(),
        ProcessRunError::IdentityChanged => "cli_update_file_identity_changed".to_string(),
        _ => "cli_update_version_probe_failed".to_string(),
    })?;
    let text =
        String::from_utf8(output).map_err(|_| "cli_update_version_probe_failed".to_string())?;
    text.split_whitespace()
        .map(|part| part.trim_start_matches('v'))
        .find(|part| is_version(part))
        .map(str::to_string)
        .ok_or_else(|| "cli_update_version_probe_failed".to_string())
}

pub(super) fn is_version(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.chars().next().is_some_and(|ch| ch.is_ascii_digit())
        && value.contains('.')
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '+'))
}

pub(super) fn compare_versions(left: &str, right: &str) -> Option<Ordering> {
    fn parse(value: &str) -> Option<(Vec<u64>, Option<&str>)> {
        if !is_version(value) {
            return None;
        }
        let without_build = value.split_once('+').map_or(value, |(core, _)| core);
        let (core, prerelease) = without_build
            .split_once('-')
            .map_or((without_build, None), |(core, suffix)| (core, Some(suffix)));
        let numeric = core
            .split('.')
            .map(str::parse::<u64>)
            .collect::<Result<Vec<_>, _>>()
            .ok()?;
        Some((numeric, prerelease))
    }
    let (left_numeric, left_pre) = parse(left)?;
    let (right_numeric, right_pre) = parse(right)?;
    for index in 0..left_numeric.len().max(right_numeric.len()) {
        let order = left_numeric
            .get(index)
            .copied()
            .unwrap_or(0)
            .cmp(&right_numeric.get(index).copied().unwrap_or(0));
        if order != Ordering::Equal {
            return Some(order);
        }
    }
    Some(match (left_pre, right_pre) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(left), Some(right)) => left.cmp(right),
    })
}
