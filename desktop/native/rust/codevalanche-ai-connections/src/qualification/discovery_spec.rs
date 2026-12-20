use super::*;
use codevalanche_cli_discovery::OfficialLocation;
fn path_text(p: &Path) -> String {
    let text = p.to_string_lossy().into_owned();
    if cfg!(windows) {
        text.replace('/', "\\")
    } else {
        text
    }
}
pub fn build(
    ctx: &Context,
    id: &str,
    trusted: Option<&TrustedCodex>,
) -> (DiscoverySpec, String, Option<String>, Option<String>) {
    let h = home(ctx);
    let mut spec = DiscoverySpec {
        cli_id: id.into(),
        configured_path_env_vars: vec![],
        path_command: None,
        official_locations: vec![],
        npm_global_bin_name: None,
        bundled_runtime: None,
        login_shell_probe: false,
        runtime_authority: RuntimeAuthority {
            executable_path: runtime_path(ctx, id).map(|p| path_text(&p)),
            detail: String::new(),
            resolved_on_disk: None,
            resolve_on_path: false,
        },
        sign_in_command: None,
        version_probe: id != "zcode",
    };
    let role;
    let mut note = None;
    let mut unavailable = None;
    let location = |p: PathBuf, detail: &str| OfficialLocation {
        path: path_text(&p),
        detail: detail.into(),
    };
    let app = ctx
        .env("APPDATA")
        .map(crate::trim_ecma)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let local = ctx
        .env("LOCALAPPDATA")
        .map(crate::trim_ecma)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    match id {
        "codex" => {
            spec.path_command = Some("codex".into());
            spec.npm_global_bin_name = Some("codex".into());
            spec.login_shell_probe = true;
            spec.runtime_authority.executable_path = trusted.map(|t| path_text(&t.path));
            spec.runtime_authority.detail="The trusted runtime selected the verified Codex path, digest and version together.".into();
            role = "the Codex binary Codevalanche runs for Codex turns.";
            note=Some(if trusted.is_some_and(|t|t.source=="active-pack"){"Codevalanche runs the verified active Codex runtime pack."}else{"Codevalanche runs the bundled Codex binary. A separately installed CLI is diagnostic only."}.into());
        }
        "claude" => {
            spec.configured_path_env_vars = vec!["CODEVALANCHE_CLAUDE_CLI_PATH".into()];
            spec.path_command = Some("claude".into());
            spec.npm_global_bin_name = Some("claude".into());
            spec.login_shell_probe = true;
            spec.official_locations = if cfg!(windows) {
                let mut v = vec![location(
                    h.join(".local/bin/claude.exe"),
                    "Claude Code native installer location.",
                )];
                if let Some(app) = app {
                    v.push(location(
                        app.join("npm/node_modules/@anthropic-ai/claude-code-win32-x64/claude.exe"),
                        "Claude Code npm global platform package.",
                    ))
                }
                if let Some(local) = local {
                    v.push(location(
                        local.join("Programs/claude/claude.exe"),
                        "Claude Code per-user program install.",
                    ))
                }
                v
            } else {
                vec![
                    location(
                        h.join(".local/bin/claude"),
                        "Claude Code native installer location.",
                    ),
                    location(
                        PathBuf::from("/usr/local/bin/claude"),
                        "System-wide install location.",
                    ),
                ]
            };
            let exists = spec.runtime_authority.executable_path.is_some();
            if !exists {
                spec.runtime_authority.executable_path = Some(
                    if cfg!(windows) {
                        "claude.cmd"
                    } else {
                        "claude"
                    }
                    .into(),
                )
            }
            spec.runtime_authority.resolved_on_disk = Some(exists);
            spec.runtime_authority.detail="resolveCodevalancheDesktopClaudeCliExecutable — the same resolver Codevalanche uses to spawn Claude Code.".into();
            role = "the Claude Code binary Codevalanche spawns for Claude turns.";
        }
        "gemini" | "kimi" => {
            let package = if id == "gemini" {
                "@google/gemini-cli"
            } else {
                "@moonshot-ai/kimi-code"
            };
            spec.configured_path_env_vars =
                vec![format!("CODEVALANCHE_{}_CLI_PATH", id.to_ascii_uppercase())];
            spec.path_command = Some(id.into());
            spec.npm_global_bin_name = Some(id.into());
            spec.sign_in_command = Some(id.into());
            if app.is_some() {
                if let Some(path) = &spec.runtime_authority.executable_path {
                    spec.official_locations.push(location(
                        PathBuf::from(path),
                        &format!("{package} npm global launcher."),
                    ))
                }
            }
            spec.runtime_authority.detail =
                format!("The exact {package} npm global launcher selected for this provider row.");
            role = if id == "gemini" {
                "the gemini executable selected for @google/gemini-cli."
            } else {
                "the kimi executable selected for @moonshot-ai/kimi-code."
            };
        }
        _ => {
            spec.runtime_authority.detail="inspectCodevalancheZCodeSubscriptionInstallation resolved the ZCode bundle path, applying the same CODEVALANCHE_ZCODE_CLI_PATH handling the runtime uses.".into();
            role = "the ZCode bundle Codevalanche runs through node for Coding Plan turns.";
            unavailable=Some("ZCode ships as a JavaScript bundle Codevalanche runs through node; it exposes no version to read. Codevalanche's own protocol version is not ZCode's version and is not shown as one".into());
        }
    }
    (spec, role.into(), note, unavailable)
}
