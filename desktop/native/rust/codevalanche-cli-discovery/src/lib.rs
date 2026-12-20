//! OS-owned discovery and version qualification for Codevalanche's external CLIs.
//!
//! Provider authentication is deliberately absent. This crate may inspect
//! paths, run the fixed read-only `--version` probe and cache a login-shell
//! PATH under Codevalanche's own data root. Credential files, browser login and the
//! secret-authority epoch remain in the TypeScript provider authorities.

#![forbid(unsafe_code)]
#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::todo,
        clippy::undocumented_unsafe_blocks
    )
)]

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

mod platform;
use platform::{is_absolute, join_path, Platform};

const DISCOVERY_TIMEOUT_MS: u64 = 4_000;
const VERSION_TIMEOUT_MS: u64 = 6_000;
const HELP_TIMEOUT_MS: u64 = 6_000;
const LOGIN_CACHE_TTL_MS: i64 = 10 * 60 * 1_000;
const LOGIN_CACHE_SCHEMA: &str = "codevalanche.desktop.login-shell-path@1";
const MAX_STDOUT_BYTES: usize = 64 * 1024;
const CODEX_AUTHORITY: &str = "Codevalanche's official Codex CLI binary pin (enforced by SHA-256)";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiscoverySource {
    ConfiguredPath,
    InheritedPath,
    OfficialLocation,
    LoginShellPath,
    NpmGlobalPrefix,
    BundledRuntime,
    RuntimeResolver,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiscoveryCandidate {
    pub source: DiscoverySource,
    pub path: String,
    pub exists: bool,
    pub selectable: bool,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfficialLocation {
    pub path: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeAuthority {
    pub executable_path: Option<String>,
    pub detail: String,
    #[serde(default)]
    pub resolved_on_disk: Option<bool>,
    /// Resolve a bare runtime command against the same PATH the product will
    /// use. Absolute paths are still taken literally.
    #[serde(default)]
    pub resolve_on_path: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiscoverySpec {
    pub cli_id: String,
    #[serde(default)]
    pub configured_path_env_vars: Vec<String>,
    pub path_command: Option<String>,
    #[serde(default)]
    pub official_locations: Vec<OfficialLocation>,
    pub npm_global_bin_name: Option<String>,
    pub bundled_runtime: Option<OfficialLocation>,
    pub login_shell_probe: bool,
    pub runtime_authority: RuntimeAuthority,
    /// A provider may authenticate with a different executable than it runs.
    pub sign_in_command: Option<String>,
    pub version_probe: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QualificationInput {
    pub platform: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    pub process_exec_path: String,
    pub searched_at: String,
    pub now_ms: i64,
    pub spec: DiscoverySpec,
    #[serde(default)]
    pub codex_vendored_pinned_version: Option<String>,
    #[serde(default)]
    pub codex_vendored_binary: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiscoveryResult {
    pub cli_id: String,
    pub executable_path: Option<String>,
    pub source: Option<DiscoverySource>,
    pub trail: Vec<DiscoveryCandidate>,
    pub is_windows_shim: bool,
    pub searched_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VersionRefusalCode {
    UnsafeExecutablePath,
    ProbeTimedOut,
    ProbeSpawnFailed,
    ProbeExitNonzero,
    NoVersionInOutput,
    VersionProbeUnsupported,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Compatibility {
    NotAsserted {
        reason: String,
    },
    VersionUnreadable {
        reason: String,
    },
    Supported {
        requirement: String,
        authority: String,
        detected_version: String,
    },
    Unsupported {
        requirement: String,
        authority: String,
        detected_version: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QualificationOutput {
    pub discovery: DiscoveryResult,
    pub sign_in_executable_path: Option<String>,
    pub detected_version: Option<String>,
    pub version_refusal: Option<VersionRefusalCode>,
    pub compatibility: Compatibility,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_profiles: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeFailure {
    TimedOut,
    SpawnFailed,
    ExitNonzero,
    ContainmentUnavailable,
    Cancelled,
    OutputLimit,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeResult {
    pub ok: bool,
    pub stdout: String,
    pub failure: Option<ProbeFailure>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeInvocation {
    pub executable: String,
    pub args: Vec<String>,
    pub timeout_ms: u64,
    pub env: BTreeMap<String, String>,
}

pub trait Runtime {
    fn is_file(&self, path: &str) -> bool;
    fn is_executable(&self, path: &str) -> bool {
        self.is_file(path)
    }
    fn modified_ms(&self, path: &str) -> Option<i64>;
    fn read_text(&self, path: &str) -> Option<String>;
    fn write_text(&mut self, path: &str, contents: &str) -> bool;
    fn run(&mut self, invocation: ProbeInvocation) -> ProbeResult;
}

#[derive(Default)]
pub struct StdRuntime;

impl Runtime for StdRuntime {
    fn is_file(&self, path: &str) -> bool {
        fs::metadata(path)
            .map(|metadata| metadata.is_file())
            .unwrap_or(false)
    }

    fn is_executable(&self, path: &str) -> bool {
        platform::executable_file(path)
    }

    fn modified_ms(&self, path: &str) -> Option<i64> {
        let modified = fs::metadata(path).ok()?.modified().ok()?;
        let duration = modified.duration_since(UNIX_EPOCH).ok()?;
        i64::try_from(duration.as_millis()).ok()
    }

    fn read_text(&self, path: &str) -> Option<String> {
        fs::read_to_string(path).ok()
    }

    fn write_text(&mut self, path: &str, contents: &str) -> bool {
        let target = Path::new(path);
        let Some(parent) = target.parent() else {
            return false;
        };
        if fs::create_dir_all(parent).is_err() {
            return false;
        }
        let opened = codevalanche_fs_journal::atomic::open_with_options(target, |options| {
            options.create(true).truncate(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
        });
        match opened {
            Ok(mut file) => std::io::Write::write_all(&mut file, contents.as_bytes()).is_ok(),
            Err(_) => false,
        }
    }

    fn run(&mut self, invocation: ProbeInvocation) -> ProbeResult {
        run_process(invocation)
    }
}

pub fn qualify(input: QualificationInput) -> QualificationOutput {
    qualify_with(input, &mut StdRuntime)
}

pub fn qualify_json(value: serde_json::Value) -> Result<serde_json::Value, String> {
    let input: QualificationInput = serde_json::from_value(value)
        .map_err(|error| format!("invalid_cli_discovery_input: {error}"))?;
    serde_json::to_value(qualify(input))
        .map_err(|error| format!("cli_discovery_encode_failed: {error}"))
}

pub fn qualify_with<R: Runtime>(input: QualificationInput, runtime: &mut R) -> QualificationOutput {
    let discovery = discover_with(&input, runtime);
    let platform = Platform::from_wire(&input.platform);
    let sign_in_executable_path = input.spec.sign_in_command.as_deref().and_then(|command| {
        if is_absolute(command, platform) {
            runtime.is_file(command).then(|| command.to_owned())
        } else {
            resolve_command_on_path(command, platform, &input.env, None, runtime)
        }
    });
    let (detected_version, version_refusal) =
        match (&discovery.executable_path, input.spec.version_probe) {
            (Some(executable), true) => probe_version(executable, &input, runtime),
            (Some(_), false) => (None, Some(VersionRefusalCode::VersionProbeUnsupported)),
            (None, _) => (None, None),
        };
    let compatibility = resolve_compatibility(
        &input.spec.cli_id,
        detected_version.as_deref(),
        input.codex_vendored_pinned_version.as_deref(),
        input.codex_vendored_binary,
    );
    // Owner, 11 Oct 2026: a harness's permission modes are the choices its own
    // `--help` declares — Claude Code's `--permission-mode`, Gemini CLI's
    // `--approval-mode` — never a list of ours.
    let help_parser: Option<fn(&str) -> Option<Vec<String>>> = match input.spec.cli_id.as_str() {
        "claude" => Some(parse_claude_permission_profiles),
        "gemini" => Some(parse_gemini_approval_modes),
        _ => None,
    };
    let permission_profiles = help_parser.and_then(|parse| {
        discovery.executable_path.as_deref().and_then(|executable| {
            let (program, args) =
                cli_flag_invocation(executable, Platform::from_wire(&input.platform), "--help")?;
            let probe = runtime.run(ProbeInvocation {
                executable: program,
                args,
                timeout_ms: HELP_TIMEOUT_MS,
                env: safe_child_env(&input.env),
            });
            probe.ok.then(|| parse(&probe.stdout)).flatten()
        })
    });
    QualificationOutput {
        discovery,
        sign_in_executable_path,
        detected_version,
        version_refusal,
        compatibility,
        permission_profiles,
    }
}

fn parse_claude_permission_profiles(stdout: &str) -> Option<Vec<String>> {
    parse_help_flag_choices(stdout, "--permission-mode", ')', "--")
}

/// Gemini CLI's yargs help: `--approval-mode … [string] [choices: "default",
/// "auto_edit", "yolo", "plan"]` (0.63.0). The section ends at the next option
/// line, short alias included (`-y, --yolo`).
fn parse_gemini_approval_modes(stdout: &str) -> Option<Vec<String>> {
    parse_help_flag_choices(stdout, "--approval-mode", ']', "-")
}

fn parse_help_flag_choices(
    stdout: &str,
    flag: &str,
    close: char,
    next_option_prefix: &str,
) -> Option<Vec<String>> {
    let mut lines = stdout.lines();
    let first = lines.find(|line| line.contains(flag))?;
    let mut section = first.to_owned();
    for line in lines {
        if line.trim_start().starts_with(next_option_prefix) {
            break;
        }
        if section.len() + line.len() + 1 > 4_096 {
            return None;
        }
        section.push('\n');
        section.push_str(line);
    }
    let choices = section.split_once("choices:")?.1.split_once(close)?.0;
    let mut profiles = Vec::new();
    let mut rest = choices;
    while let Some(start) = rest.find('"') {
        rest = &rest[start + 1..];
        let end = rest.find('"')?;
        let value = &rest[..end];
        rest = &rest[end + 1..];
        if value.is_empty()
            || value.len() > 128
            || !value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            || profiles.iter().any(|profile| profile == value)
        {
            return None;
        }
        profiles.push(value.to_owned());
    }
    (!profiles.is_empty()).then_some(profiles)
}

pub fn discover_with<R: Runtime>(input: &QualificationInput, runtime: &mut R) -> DiscoveryResult {
    let spec = &input.spec;
    let platform = Platform::from_wire(&input.platform);
    let mut trail = Vec::new();

    if spec.configured_path_env_vars.is_empty() {
        trail.push(candidate(
            DiscoverySource::ConfiguredPath,
            "",
            false,
            false,
            format!(
                "{} has no Codevalanche setting for an explicit executable path.",
                spec.cli_id
            ),
        ));
    }
    for variable in &spec.configured_path_env_vars {
        let configured = input
            .env
            .get(variable)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty());
        let Some(configured) = configured else {
            trail.push(candidate(
                DiscoverySource::ConfiguredPath,
                "",
                false,
                false,
                format!("{variable} is not set."),
            ));
            continue;
        };
        if is_absolute(configured, platform) {
            push_observation(
                &mut trail,
                runtime,
                DiscoverySource::ConfiguredPath,
                configured.to_owned(),
                format!("{variable} is set to an absolute path."),
            );
        } else if let Some(resolved) =
            resolve_command_on_path(configured, platform, &input.env, None, runtime)
        {
            push_observation(
                &mut trail,
                runtime,
                DiscoverySource::ConfiguredPath,
                resolved,
                format!("{variable}=\"{configured}\" resolved on PATH."),
            );
        } else {
            trail.push(candidate(
                DiscoverySource::ConfiguredPath,
                configured,
                false,
                false,
                format!("{variable}=\"{configured}\" is not absolute and did not resolve on PATH."),
            ));
        }
    }

    if let Some(command) = &spec.path_command {
        if let Some(resolved) =
            resolve_command_on_path(command, platform, &input.env, None, runtime)
        {
            push_observation(
                &mut trail,
                runtime,
                DiscoverySource::InheritedPath,
                resolved,
                format!("\"{command}\" found on the PATH Codevalanche inherited."),
            );
        } else {
            trail.push(candidate(
                DiscoverySource::InheritedPath,
                command,
                false,
                false,
                format!("\"{command}\" is not on the PATH this Codevalanche process inherited."),
            ));
        }
    }

    for location in &spec.official_locations {
        push_observation(
            &mut trail,
            runtime,
            DiscoverySource::OfficialLocation,
            location.path.clone(),
            location.detail.clone(),
        );
    }

    if let Some(command) = &spec.path_command {
        if spec.login_shell_probe {
            if !matches!(input.platform.as_str(), "darwin" | "linux") {
                trail.push(candidate(DiscoverySource::LoginShellPath, "", false, false, format!(
                    "Login-shell PATH probing is not run on {}: desktop processes and shells share one PATH there.",
                    input.platform)));
            } else {
                let login = resolve_login_shell_path(input, runtime);
                if let Some(path_value) = login.path_value {
                    if let Some(resolved) = resolve_command_on_path(
                        command,
                        platform,
                        &input.env,
                        Some(&path_value),
                        runtime,
                    ) {
                        push_observation(
                            &mut trail,
                            runtime,
                            DiscoverySource::LoginShellPath,
                            resolved,
                            format!(
                                "\"{command}\" found on the login-shell PATH ({}).",
                                login.provenance
                            ),
                        );
                    } else {
                        trail.push(candidate(
                            DiscoverySource::LoginShellPath,
                            command,
                            false,
                            false,
                            format!(
                                "\"{command}\" is absent from the login-shell PATH too ({}).",
                                login.provenance
                            ),
                        ));
                    }
                } else {
                    trail.push(candidate(
                        DiscoverySource::LoginShellPath,
                        "",
                        false,
                        false,
                        format!("Login-shell PATH unavailable: {}.", login.provenance),
                    ));
                }
            }
        }
    }

    if let Some(bin_name) = &spec.npm_global_bin_name {
        let npm = npm_global_bin_directories(input, runtime);
        if npm.directories.is_empty() {
            trail.push(candidate(
                DiscoverySource::NpmGlobalPrefix,
                "",
                false,
                false,
                format!("npm global prefix could not be derived: {}.", npm.detail),
            ));
        }
        for directory in npm.directories {
            let names = npm_global_bin_names(bin_name, platform);
            let found = names
                .iter()
                .map(|name| join_path(&directory, name, platform))
                .find(|path| runtime.is_file(path));
            if let Some(found) = found {
                push_observation(
                    &mut trail,
                    runtime,
                    DiscoverySource::NpmGlobalPrefix,
                    found,
                    format!("npm global bin derived from {}.", npm.detail),
                );
            } else {
                trail.push(candidate(
                    DiscoverySource::NpmGlobalPrefix,
                    join_path(
                        &directory,
                        names.first().map(String::as_str).unwrap_or(bin_name),
                        platform,
                    ),
                    false,
                    false,
                    format!(
                        "not in the npm global bin derived from {} (tried {}).",
                        npm.detail,
                        names.join(", ")
                    ),
                ));
            }
        }
    }

    if let Some(bundle) = &spec.bundled_runtime {
        push_observation(
            &mut trail,
            runtime,
            DiscoverySource::BundledRuntime,
            bundle.path.clone(),
            bundle.detail.clone(),
        );
    }

    let authority_path = spec
        .runtime_authority
        .executable_path
        .as_deref()
        .and_then(|candidate| {
            if spec.runtime_authority.resolve_on_path && !is_absolute(candidate, platform) {
                resolve_command_on_path(candidate, platform, &input.env, None, runtime)
            } else {
                Some(candidate.to_owned())
            }
        });
    let Some(authority_path) = authority_path.as_deref() else {
        trail.push(candidate(
            DiscoverySource::RuntimeResolver,
            "",
            false,
            true,
            format!(
                "{} It returned no executable, so Codevalanche has nothing to run for this tool.",
                spec.runtime_authority.detail
            ),
        ));
        return DiscoveryResult {
            cli_id: spec.cli_id.clone(),
            executable_path: None,
            source: None,
            trail,
            is_windows_shim: false,
            searched_at: input.searched_at.clone(),
        };
    };

    let authority_exists = spec
        .runtime_authority
        .resolved_on_disk
        .unwrap_or_else(|| platform::executable_eligible(runtime, authority_path, platform));
    let matching_source = trail
        .iter()
        .find(|entry| !entry.path.is_empty() && same_path(&entry.path, authority_path, platform))
        .map(|entry| entry.source.clone());
    let source = matching_source.unwrap_or(DiscoverySource::RuntimeResolver);
    trail.push(candidate(source.clone(), authority_path, authority_exists, true, format!(
        "{} This is the file Codevalanche executes; the steps above are diagnostics and cannot replace it.", spec.runtime_authority.detail)));
    DiscoveryResult {
        cli_id: spec.cli_id.clone(),
        executable_path: authority_exists.then(|| authority_path.to_owned()),
        source: authority_exists.then_some(source),
        trail,
        is_windows_shim: authority_exists && is_windows_shim(authority_path, platform),
        searched_at: input.searched_at.clone(),
    }
}

fn candidate(
    source: DiscoverySource,
    path: impl Into<String>,
    exists: bool,
    selectable: bool,
    detail: impl Into<String>,
) -> DiscoveryCandidate {
    DiscoveryCandidate {
        source,
        path: path.into(),
        exists,
        selectable,
        detail: detail.into(),
    }
}

fn push_observation<R: Runtime>(
    trail: &mut Vec<DiscoveryCandidate>,
    runtime: &R,
    source: DiscoverySource,
    path: String,
    detail: String,
) {
    let exists = runtime.is_file(&path);
    trail.push(DiscoveryCandidate {
        source,
        path,
        exists,
        selectable: false,
        detail,
    });
}

fn probe_version<R: Runtime>(
    executable: &str,
    input: &QualificationInput,
    runtime: &mut R,
) -> (Option<String>, Option<VersionRefusalCode>) {
    let Some((program, args)) =
        version_invocation(executable, Platform::from_wire(&input.platform))
    else {
        return (None, Some(VersionRefusalCode::UnsafeExecutablePath));
    };
    let probe = runtime.run(ProbeInvocation {
        executable: program,
        args,
        timeout_ms: VERSION_TIMEOUT_MS,
        env: safe_child_env(&input.env),
    });
    let detected = parse_cli_version(&input.spec.cli_id, &probe.stdout);
    if detected.is_some() {
        return (detected, None);
    }
    if !probe.stdout.is_empty() {
        return (None, Some(VersionRefusalCode::NoVersionInOutput));
    }
    let refusal = match probe.failure {
        Some(ProbeFailure::TimedOut) => VersionRefusalCode::ProbeTimedOut,
        Some(ProbeFailure::SpawnFailed) => VersionRefusalCode::ProbeSpawnFailed,
        Some(ProbeFailure::ContainmentUnavailable) => VersionRefusalCode::VersionProbeUnsupported,
        Some(ProbeFailure::Cancelled) => VersionRefusalCode::ProbeTimedOut,
        Some(ProbeFailure::OutputLimit) => VersionRefusalCode::NoVersionInOutput,
        Some(ProbeFailure::ExitNonzero) => VersionRefusalCode::ProbeExitNonzero,
        None => VersionRefusalCode::NoVersionInOutput,
    };
    (None, Some(refusal))
}

pub fn parse_cli_version(cli_id: &str, stdout: &str) -> Option<String> {
    if cli_id == "codex" {
        if stdout.len() > 1_024 {
            return None;
        }
        let value = stdout.trim().strip_prefix("codex-cli ")?;
        if value.is_empty() || value.len() > 128 {
            return None;
        }
        let mut chars = value.chars();
        if !chars.next()?.is_ascii_alphanumeric() {
            return None;
        }
        return chars
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '+' | '-'))
            .then(|| value.to_owned());
    }
    let bounded: String = stdout.chars().take(4_096).collect();
    let line = bounded
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    parse_generic_version(line)
}

fn parse_generic_version(line: &str) -> Option<String> {
    let bytes = line.as_bytes();
    for start in 0..bytes.len() {
        if !bytes[start].is_ascii_digit() {
            continue;
        }
        if start > 0
            && (bytes[start - 1].is_ascii_alphanumeric() || matches!(bytes[start - 1], b'_' | b'.'))
        {
            continue;
        }
        let mut at = start;
        while at < bytes.len() && bytes[at].is_ascii_digit() {
            at += 1;
        }
        if at >= bytes.len() || bytes[at] != b'.' {
            continue;
        }
        at += 1;
        let minor_start = at;
        while at < bytes.len() && bytes[at].is_ascii_digit() {
            at += 1;
        }
        if at == minor_start {
            continue;
        }
        if at < bytes.len() && bytes[at] == b'.' {
            at += 1;
            let patch_start = at;
            while at < bytes.len() && bytes[at].is_ascii_digit() {
                at += 1;
            }
            if at == patch_start {
                continue;
            }
        }
        if at < bytes.len() && matches!(bytes[at], b'-' | b'+') {
            let suffix_start = at + 1;
            at = suffix_start;
            while at < bytes.len()
                && at - suffix_start < 32
                && (bytes[at].is_ascii_alphanumeric() || bytes[at] == b'.')
            {
                at += 1;
            }
            if at == suffix_start {
                continue;
            }
        }
        if at < bytes.len()
            && (bytes[at].is_ascii_alphanumeric() || matches!(bytes[at], b'_' | b'.'))
        {
            continue;
        }
        return Some(line[start..at].to_owned());
    }
    None
}

pub fn resolve_compatibility(
    cli_id: &str,
    detected_version: Option<&str>,
    codex_pin: Option<&str>,
    codex_vendored_binary: bool,
) -> Compatibility {
    let pin = codex_pin.map(str::trim).filter(|value| !value.is_empty());
    if cli_id == "codex" && codex_vendored_binary {
        if let Some(pin) = pin {
            let requirement = format!("exactly {pin}");
            let Some(detected) = detected_version else {
                return Compatibility::VersionUnreadable { reason: format!(
                    "Codevalanche pins the vendored Codex binary to {pin}, but no version could be read from it.") };
            };
            if detected == pin {
                return Compatibility::Supported {
                    requirement,
                    authority: CODEX_AUTHORITY.into(),
                    detected_version: detected.into(),
                };
            }
            return Compatibility::Unsupported {
                requirement,
                authority: CODEX_AUTHORITY.into(),
                detected_version: detected.into(),
            };
        }
    }
    Compatibility::NotAsserted {
        reason: missing_authority_reason(cli_id).into(),
    }
}

fn missing_authority_reason(cli_id: &str) -> &'static str {
    match cli_id {
        "codex" => "Codevalanche pins only the Codex binary it vendors, and that binary was not the one qualified here.",
        "claude" => "Codevalanche declares no minimum Claude Code version; the CLI negotiates its own capabilities.",
        _ => "Codevalanche declares no minimum ZCode version.",
    }
}

fn resolve_command_on_path<R: Runtime>(
    command: &str,
    platform: Platform,
    env: &BTreeMap<String, String>,
    explicit_path: Option<&str>,
    runtime: &R,
) -> Option<String> {
    if is_absolute(command, platform) {
        return platform::executable_eligible(runtime, command, platform)
            .then(|| command.to_owned());
    }
    let path_value = explicit_path
        .or_else(|| env.get("PATH").map(String::as_str))
        .or_else(|| env.get("Path").map(String::as_str))
        .or_else(|| env.get("path").map(String::as_str))
        .unwrap_or("");
    if path_value.trim().is_empty() {
        return None;
    }
    let names = executable_names(command, platform, env);
    for raw in path_value.split(platform.delimiter()) {
        let directory = raw.trim().trim_matches('"');
        if directory.is_empty() || !platform::search_directory_eligible(directory, platform) {
            continue;
        }
        for name in &names {
            let path = join_path(directory, name, platform);
            if platform::executable_eligible(runtime, &path, platform) {
                return Some(path);
            }
        }
    }
    None
}

fn executable_names(command: &str, platform: Platform, env: &BTreeMap<String, String>) -> Vec<String> {
    codevalanche_platform::launch::executable_names(command, platform == Platform::Windows, env)
}

fn npm_global_bin_names(bin: &str, platform: Platform) -> Vec<String> {
    if platform == Platform::Windows {
        vec![
            format!("{bin}.exe"),
            format!("{bin}.cmd"),
            format!("{bin}.bat"),
        ]
    } else {
        vec![bin.to_owned()]
    }
}

struct NpmDirectories {
    directories: Vec<String>,
    detail: String,
}

fn npm_global_bin_directories<R: Runtime>(
    input: &QualificationInput,
    runtime: &R,
) -> NpmDirectories {
    let platform = Platform::from_wire(&input.platform);
    let node = resolve_command_on_path("node", platform, &input.env, None, runtime).or_else(|| {
        runtime
            .is_file(&input.process_exec_path)
            .then(|| input.process_exec_path.clone())
    });
    let Some(node) = node else {
        return NpmDirectories {
            directories: vec![],
            detail: "no node binary was found on PATH or at this process's execPath".into(),
        };
    };
    let node_dir = dirname(&node, platform);
    if platform == Platform::Windows {
        let mut directories = Vec::new();
        if let Some(app_data) = input
            .env
            .get("APPDATA")
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
        {
            directories.push(join_path(app_data, "npm", platform));
        }
        if !directories.contains(&node_dir) {
            directories.push(node_dir);
        }
        NpmDirectories {
            directories,
            detail: format!("node at {node}"),
        }
    } else {
        let prefix = dirname(&node_dir, platform);
        let mut directories = vec![join_path(&prefix, "bin", platform)];
        if !directories.contains(&node_dir) {
            directories.push(node_dir);
        }
        NpmDirectories {
            directories,
            detail: format!("node at {node} (npm prefix {prefix})"),
        }
    }
}

struct LoginPath {
    path_value: Option<String>,
    provenance: String,
}

fn resolve_login_shell_path<R: Runtime>(input: &QualificationInput, runtime: &mut R) -> LoginPath {
    let Some(shell) = platform::login_shell(input, runtime) else {
        return LoginPath {
            path_value: None,
            provenance: "no executable login shell is available from SHELL, the OS account or trusted defaults".into(),
        };
    };
    let shell_mtime = runtime.modified_ms(&shell);
    let platform = Platform::from_wire(&input.platform);
    let cache_path = input
        .env
        .get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
        .map(|value| value.trim())
        .filter(|value| is_absolute(value, platform))
        .map(|root| join_path(root, "cli-qualification/login-shell-path.json", platform));
    if let Some(cache) = cache_path.as_deref() {
        if let Some(path) = read_login_cache(cache, &shell, shell_mtime, input, runtime) {
            return LoginPath {
                path_value: Some(path),
                provenance: format!("cached login-shell PATH for {shell}"),
            };
        }
    }
    let probe = runtime.run(platform::login_path_invocation(input, &shell));
    let path_value = probe
        .ok
        .then(|| probe.stdout.lines().next().unwrap_or("").trim().to_owned())
        .filter(|value| !value.is_empty());
    let Some(path_value) = path_value else {
        return LoginPath {
            path_value: None,
            provenance: format!("login shell {shell} printed no PATH"),
        };
    };
    if let Some(cache) = cache_path.as_deref() {
        let document = serde_json::json!({ "schema": LOGIN_CACHE_SCHEMA, "pathValue": path_value,
            "provenance": { "platform": input.platform, "shellPath": shell, "shellMtimeMs": shell_mtime,
                "capturedAtMs": input.now_ms } });
        let _ = runtime.write_text(
            cache,
            &format!(
                "{}\n",
                serde_json::to_string_pretty(&document).unwrap_or_default()
            ),
        );
    }
    LoginPath {
        path_value: Some(path_value),
        provenance: format!("login shell {shell}"),
    }
}

fn read_login_cache<R: Runtime>(
    cache_path: &str,
    shell: &str,
    shell_mtime: Option<i64>,
    input: &QualificationInput,
    runtime: &R,
) -> Option<String> {
    let parsed: serde_json::Value = serde_json::from_str(&runtime.read_text(cache_path)?).ok()?;
    if parsed.get("schema")?.as_str()? != LOGIN_CACHE_SCHEMA {
        return None;
    }
    let path_value = parsed.get("pathValue")?.as_str()?.to_owned();
    if path_value.is_empty() {
        return None;
    }
    let provenance = parsed.get("provenance")?;
    if provenance.get("platform")?.as_str()? != input.platform
        || provenance.get("shellPath")?.as_str()? != shell
    {
        return None;
    }
    if provenance
        .get("shellMtimeMs")
        .and_then(serde_json::Value::as_i64)
        != shell_mtime
    {
        return None;
    }
    let age = input
        .now_ms
        .checked_sub(provenance.get("capturedAtMs")?.as_i64()?)?;
    if !(0..=LOGIN_CACHE_TTL_MS).contains(&age) {
        return None;
    }
    Some(path_value)
}

fn safe_child_env(env: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    const KEYS: [&str; 14] = [
        "PATH",
        "Path",
        "PATHEXT",
        "SystemRoot",
        "WINDIR",
        "ComSpec",
        "COMSPEC",
        "TEMP",
        "TMP",
        "TMPDIR",
        "HOME",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
    ];
    let mut safe = BTreeMap::new();
    for key in KEYS {
        if let Some(value) = env.get(key).filter(|value| !value.is_empty()) {
            safe.insert(key.to_owned(), value.clone());
        }
    }
    safe
}

/// The fixed `--version` probe, always as an argument ARRAY.
///
/// A Windows `.cmd`/`.bat` shim (every npm global install) is handed to
/// `std::process::Command` as the program itself, exactly like the `--help`
/// probe above and the cli-update crate's `read_version`: Command recognises the
/// batch file and starts it through cmd.exe with the platform's own batch-file
/// quoting, refusing any argument it cannot quote safely.
///
/// RETIRED: the hand-built `cmd.exe /d /s /c "\"<shim>\" --version"` string.
/// Command re-quoted that pre-quoted argument by MSVCRT rules into
/// `"\"<shim>\" --version"`, cmd.exe does not understand `\"`, and the probe
/// exited nonzero for every shim — so Settings lost the version of an
/// npm-installed Claude Code while its permission modes (read through `--help`,
/// already spawned this way) still loaded. The metacharacter guard stays as
/// defence in depth: a shim path cmd.exe could misread is still never run.
fn version_invocation(path: &str, platform: Platform) -> Option<(String, Vec<String>)> {
    cli_flag_invocation(path, platform, "--version")
}

/// One fixed read-only flag; a Windows `.cmd`/`.bat` shim only on a path cmd.exe cannot reinterpret.
fn cli_flag_invocation(
    path: &str,
    platform: Platform,
    flag: &str,
) -> Option<(String, Vec<String>)> {
    if path.trim().is_empty() {
        return None;
    }
    if is_windows_shim(path, platform) && !safe_windows_command_path(path) {
        return None;
    }
    Some((path.into(), vec![flag.into()]))
}

fn is_windows_shim(path: &str, platform: Platform) -> bool {
    platform == Platform::Windows
        && matches!(
            path.to_ascii_lowercase().rsplit('.').next(),
            Some("cmd" | "bat")
        )
}

fn safe_windows_command_path(path: &str) -> bool {
    if path.is_empty() || path.len() > 260 || !is_absolute(path, Platform::Windows) {
        return false;
    }
    !path
        .chars()
        .any(|ch| matches!(ch, '"' | '&' | '^' | '|' | '<' | '>' | '%' | '!') || ch.is_control())
}

fn dirname(path: &str, platform: Platform) -> String {
    let trimmed = path.trim_end_matches(['/', '\\']);
    match trimmed.rfind(['/', '\\']) {
        Some(0) if platform == Platform::Posix => "/".into(),
        Some(index) => trimmed[..index].to_owned(),
        None => ".".into(),
    }
}

fn same_path(left: &str, right: &str, platform: Platform) -> bool {
    if platform == Platform::Windows {
        left.replace('/', "\\")
            .eq_ignore_ascii_case(&right.replace('/', "\\"))
    } else {
        left == right
    }
}

fn run_process(invocation: ProbeInvocation) -> ProbeResult {
    run_probe_with_cancellation(invocation, &std::sync::atomic::AtomicBool::new(false))
}

/// The same owned probe lifecycle, for callers that own a cancellation signal.
pub fn run_probe_with_cancellation(
    invocation: ProbeInvocation,
    cancelled: &std::sync::atomic::AtomicBool,
) -> ProbeResult {
    let mut command = Command::new(&invocation.executable);
    command
        .args(&invocation.args)
        .env_clear()
        .envs(&invocation.env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    use codevalanche_platform::bounded_probe::{self, ProbeError};
    let output = bounded_probe::run(
        &mut command,
        Duration::from_millis(invocation.timeout_ms.max(250)),
        MAX_STDOUT_BYTES,
        cancelled,
    );
    match output {
        Ok(output) => ProbeResult {
            ok: output.success,
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            failure: (!output.success).then_some(ProbeFailure::ExitNonzero),
        },
        Err(error) => ProbeResult {
            ok: false,
            stdout: String::new(),
            failure: Some(match error {
                ProbeError::TimedOut => ProbeFailure::TimedOut,
                ProbeError::Cancelled => ProbeFailure::Cancelled,
                ProbeError::Unsupported | ProbeError::Containment => {
                    ProbeFailure::ContainmentUnavailable
                }
                ProbeError::OutputLimit => ProbeFailure::OutputLimit,
                ProbeError::Spawn | ProbeError::Io => ProbeFailure::SpawnFailed,
            }),
        },
    }
}

#[cfg(test)]
#[path = "lib_tests.rs"]
mod tests;
