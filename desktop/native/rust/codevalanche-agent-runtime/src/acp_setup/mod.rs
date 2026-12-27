//! L5d item 2: setting an ACP agent up (`providers/acp/connections`): the
//! registry distribution choice, the install of an npx or uvx package on the
//! person's own npm and uv, the setup-only probe, and the connect / manage
//! flows over the connections store.
//!
//! Ported from `codevalancheAcpRegistry.ts`, `codevalancheAcpPackageInstall.ts`,
//! `codevalancheDesktopAcpSetupProcess.ts`, `codevalancheDesktopAcpSetup.ts`
//! and `codevalancheDesktopAcpManagement.ts`. The desktop ships no Node: an
//! npx package installs with the person's `npm` (its `npm-cli.js`) on their
//! `node`, a uvx package with their `uv`; without them setup answers Node's
//! `acp_package_manager_missing`.
pub mod artifact_install;
pub mod auto_antigravity;
pub mod dedicated_probe;
pub mod distribution;
pub mod flow;
mod install_dirs;
pub mod kimi_login;
pub mod live_models;
pub mod package_install;
pub mod probe;
pub mod user_antigravity;
pub mod user_pi;

/// `codevalancheAcpArchivePath`: a member path that stays under `root`.
pub fn archive_path(
    root: &std::path::Path,
    member: &str,
) -> Result<std::path::PathBuf, &'static str> {
    let mut normalized = member.replace('\\', "/");
    while let Some(rest) = normalized.strip_prefix("./") {
        normalized = rest.to_owned();
    }
    if normalized.is_empty()
        || normalized.starts_with('/')
        || normalized.contains(':')
        || normalized.split('/').any(|part| part == "..")
        || normalized.chars().any(|c| (c as u32) < 32)
    {
        return Err("acp_archive_invalid");
    }
    let mut target = root.to_path_buf();
    for part in normalized.split('/').filter(|p| !p.is_empty() && *p != ".") {
        target.push(part);
    }
    Ok(target)
}
