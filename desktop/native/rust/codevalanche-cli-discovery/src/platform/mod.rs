//! Native discovery policy and OS queries. Provider selection stays in its owner.

use crate::{safe_child_env, ProbeInvocation, QualificationInput, Runtime};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Platform {
    Windows,
    Posix,
}

impl Platform {
    pub(super) fn from_wire(value: &str) -> Self {
        if value == "win32" {
            Self::Windows
        } else {
            Self::Posix
        }
    }

    pub(super) fn separator(self) -> char {
        if self == Self::Windows {
            '\\'
        } else {
            '/'
        }
    }

    pub(super) fn delimiter(self) -> char {
        if self == Self::Windows {
            ';'
        } else {
            ':'
        }
    }
}

pub(super) fn is_absolute(path: &str, platform: Platform) -> bool {
    if platform == Platform::Windows {
        let bytes = path.as_bytes();
        (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/'))
            || path.starts_with("\\\\")
    } else {
        path.starts_with('/')
    }
}

pub(super) fn join_path(base: &str, child: &str, platform: Platform) -> String {
    let separator = platform.separator();
    let base = base.trim_end_matches(['/', '\\']);
    let child = child
        .trim_start_matches(['/', '\\'])
        .replace(['/', '\\'], &separator.to_string());
    if base.is_empty() {
        format!("{separator}{child}")
    } else {
        format!("{base}{separator}{child}")
    }
}

pub(super) fn search_directory_eligible(path: &str, platform: Platform) -> bool {
    // Keep the Windows authority's existing PATH resolution contract.
    platform == Platform::Windows || is_absolute(path, platform)
}

pub(super) fn executable_eligible<R: Runtime>(runtime: &R, path: &str, platform: Platform) -> bool {
    match platform {
        Platform::Windows => runtime.is_file(path),
        Platform::Posix => runtime.is_executable(path),
    }
}

pub(super) fn executable_file(path: &str) -> bool {
    codevalanche_platform::launch::executable_file(std::path::Path::new(path))
}

fn safe_login_shell_path(path: &str) -> bool {
    is_absolute(path, Platform::Posix)
        && !path.chars().any(|ch| {
            matches!(ch, '"' | '\'' | '`' | '$' | '\\') || ch.is_whitespace() || ch.is_control()
        })
}

fn eligible_shell<R: Runtime>(runtime: &R, shell: &str) -> bool {
    safe_login_shell_path(shell) && executable_eligible(runtime, shell, Platform::Posix)
}

pub(super) fn login_shell<R: Runtime>(
    input: &QualificationInput,
    runtime: &mut R,
) -> Option<String> {
    if let Some(shell) = input
        .env
        .get("SHELL")
        .map(|value| value.trim())
        .filter(|shell| eligible_shell(runtime, shell))
    {
        return Some(shell.into());
    }
    if let Some(shell) =
        account_login_shell(input, runtime).filter(|shell| eligible_shell(runtime, shell))
    {
        return Some(shell);
    }
    let defaults: &[&str] = match input.platform.as_str() {
        "darwin" => &["/bin/zsh", "/bin/bash", "/bin/sh"],
        "linux" => &["/bin/sh"],
        _ => &[],
    };
    defaults
        .iter()
        .find(|shell| eligible_shell(runtime, shell))
        .map(|shell| (*shell).into())
}

fn account_login_shell<R: Runtime>(input: &QualificationInput, runtime: &mut R) -> Option<String> {
    let user = query(input, runtime, "/usr/bin/id", &["-un"])?;
    let user = user.trim();
    // This is an OS account name, never HOME/USER or an interpolated command.
    if user.is_empty()
        || user.starts_with('-')
        || !user
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
    {
        return None;
    }
    match input.platform.as_str() {
        "darwin" => {
            let record = format!("/Users/{user}");
            let result = query(
                input,
                runtime,
                "/usr/bin/dscl",
                &[".", "-read", &record, "UserShell"],
            )?;
            Some(result.trim().strip_prefix("UserShell:")?.trim().into())
        }
        "linux" => {
            let result = query(input, runtime, "/usr/bin/getent", &["passwd", user])?;
            let fields: Vec<_> = result.trim().split(':').collect();
            (fields.len() == 7 && fields[0] == user).then(|| fields[6].to_owned())
        }
        _ => None,
    }
}

fn query<R: Runtime>(
    input: &QualificationInput,
    runtime: &mut R,
    program: &str,
    args: &[&str],
) -> Option<String> {
    if !executable_eligible(runtime, program, Platform::Posix) {
        return None;
    }
    let output = runtime.run(ProbeInvocation {
        executable: program.into(),
        args: args.iter().map(|arg| (*arg).into()).collect(),
        timeout_ms: 1_000,
        env: safe_child_env(&input.env),
    });
    output.ok.then_some(output.stdout)
}

pub(super) fn login_path_invocation(input: &QualificationInput, shell: &str) -> ProbeInvocation {
    ProbeInvocation {
        executable: shell.into(),
        // Read the exported value directly: fish represents PATH as a list,
        // whereas Bourne shells expose it as a colon-separated scalar.
        args: vec!["-l".into(), "-c".into(), "/usr/bin/printenv PATH".into()],
        timeout_ms: crate::DISCOVERY_TIMEOUT_MS,
        env: safe_child_env(&input.env),
    }
}

#[cfg(all(test, unix))]
mod tests;
