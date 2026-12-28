//! The update-route verdict and the sign-in launch for one CLI, split out of discovery.
use super::{fnv, home, resolve_trusted_codex, runtime_path};
use crate::Context;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

fn unavailable_route(id: &str, path: Option<&str>, version: Option<&str>, reason: &str) -> Value {
    unavailable_update_route(
        id,
        path,
        version,
        reason,
        "No verified replacement ownership was established for this executable.",
    )
}
pub fn unavailable_update_route(
    id: &str,
    path: Option<&str>,
    version: Option<&str>,
    reason: &str,
    detail: &str,
) -> Value {
    let schema = "codevalanche.desktop.cli-update-route@2";
    let route_id = format!(
        "codevalanche.cli-update-route/unavailable/{}",
        fnv(
            &json!({"schema":schema,"kind":"unavailable","cliId":id,"selectedExecutablePath":path})
        )
    );
    let mut v = json!({"schema":schema,"kind":"unavailable","cliId":id,"routeId":route_id,"selectedExecutable":{"path":path,"version":version},"reason":reason,"evidence":{"kind":"refusal","detail":detail}});
    v["fingerprint"] = json!(format!("fnv1a32:{}", fnv(&v)));
    v
}
fn seal(mut value: Value) -> Value {
    let kind = value["kind"].as_str().unwrap();
    value["routeId"] = json!(format!(
        "codevalanche.cli-update-route/{kind}/{}",
        fnv(
            &json!({"schema":value["schema"],"kind":kind,"cliId":value["cliId"],"selectedExecutablePath":value["selectedExecutable"]["path"]})
        )
    ));
    value["fingerprint"] = json!(format!("fnv1a32:{}", fnv(&value)));
    value
}
fn canonical_text(path: &Path) -> Option<String> {
    path.canonicalize().ok().map(|p| ordinary_path_text(&p))
}
fn ordinary_path_text(path: &Path) -> String {
    let text = path.to_string_lossy();
    if let Some(unc) = text.strip_prefix("\\\\?\\UNC\\") {
        return format!("\\\\{unc}");
    }
    if let Some(drive) = text.strip_prefix("\\\\?\\").filter(|drive| {
        let bytes = drive.as_bytes();
        bytes.get(1) == Some(&b':')
            && bytes.get(2) == Some(&b'\\')
            && bytes[0].is_ascii_alphabetic()
    }) {
        return drive.to_string();
    }
    text.into_owned()
}
fn same_windows_path(left: &Path, right: &Path) -> bool {
    ordinary_path_text(left).replace('\\', "/")
        .eq_ignore_ascii_case(&ordinary_path_text(right).replace('\\', "/"))
}
pub(super) fn update_route(ctx: &Context, id: &str, path: Option<&Path>, version: Option<&str>) -> Value {
    update_route_on(ctx, id, path, version, cfg!(windows))
}

#[cfg(test)]
mod path_tests {
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/local-models/fn2-discovery-routes.rs"));
}
/// The route for the exact executable the runtime selected; `windows` is the desktop build the
/// native installers exist for (a parameter so every branch is testable anywhere).
pub(in crate::qualification) fn update_route_on(
    ctx: &Context,
    id: &str,
    path: Option<&Path>,
    version: Option<&str>,
    windows: bool,
) -> Value {
    let Some(path) = path else {
        return unavailable_route(id, None, version, "not_installed");
    };
    let selected = json!({"path":path,"version":version});
    let schema = "codevalanche.desktop.cli-update-route@2";
    if id == "codex" {
        // The signed Codex runtime packs and the Codex release assets exist for
        // Windows only: elsewhere the bundled Codex moves with the app's own
        // release, and nothing may offer or schedule a replacement for it.
        if !windows {
            return unavailable_route(id, path.to_str(), version, "unsupported_platform");
        }
        if let Ok(trusted) = resolve_trusted_codex(ctx) {
            if trusted.path == path && version == Some(trusted.version.as_str()) {
                let app = ctx
                    .env("CODEVALANCHE_DESKTOP_CURRENT_VERSION")
                    .unwrap_or("0.0.0-unknown");
                return seal(
                    json!({"schema":schema,"kind":"codevalanche_release","cliId":id,"selectedExecutable":selected,"evidence":{"kind":"codevalanche_bundled_codex","canonicalExecutablePath":canonical_text(path),"pinnedCodexVersion":trusted.version,"codevalancheVersion":app,"applicationUpdateAuthority":"codevalanche_application_release","immediateCliReplacement":false}}),
                );
            }
        }
        return unavailable_route(id, path.to_str(), version, "version_mismatch");
    }
    if !windows {
        return unavailable_route(id, path.to_str(), version, "unsupported_platform");
    }
    let official = home(ctx).join(".local/bin/claude.exe");
    if id == "claude" && same_windows_path(path, &official) {
        if let Some(canonical) = canonical_text(path) {
            if same_windows_path(Path::new(&canonical), path)
                && crate::accounts::profiles::plain_path(path)
            {
                return seal(
                    json!({"schema":schema,"kind":"claude_native_self_update","cliId":id,"selectedExecutable":selected,"evidence":{"kind":"claude_native_install","officialInstallPath":official,"canonicalExecutablePath":canonical,"filesystemEntry":"regular_file","symbolicLink":false}}),
                );
            }
        }
        return unavailable_route(id, path.to_str(), version, "filesystem_evidence_missing");
    }
    // The app ships no Node and no npm. Claude Code updates only through its official native
    // installer (above); Gemini CLI and Kimi belong to the person who installed them, so their
    // routes are refused as `unmanaged_install`, the reason the update surfaces already know.
    // To delete at L9 with the npm update code: the `*_npm_global` route kinds and evidence.
    unavailable_route(
        id,
        path.to_str(),
        version,
        if id == "zcode" {
            "no_verified_update_authority"
        } else {
            "unmanaged_install"
        },
    )
}
/// The command the person would type to start this CLI: the selected launcher (an explicit
/// override or the npm global launcher), else the first match on their `PATH`. On Windows that is
/// the npm shim (`gemini.cmd`, `kimi.cmd`), which brings the person's own Node; the app ships none.
pub(in crate::qualification) fn user_cli_entrypoint(ctx: &Context, id: &str, windows: bool) -> Option<PathBuf> {
    let usable = |path: &Path| {
        path.is_absolute() && path.is_file() && crate::accounts::profiles::plain_path(path)
    };
    if let Some(path) = runtime_path(ctx, id).filter(|path| usable(path)) {
        return Some(path);
    }
    let search = ctx.env("PATH").or_else(|| ctx.env("Path"))?;
    let names: Vec<String> = if windows {
        vec![format!("{id}.cmd"), format!("{id}.exe")]
    } else {
        vec![id.to_owned()]
    };
    std::env::split_paths(search)
        .filter(|directory| directory.is_absolute())
        .flat_map(|directory| names.iter().map(move |name| directory.join(name)))
        .find(|candidate| usable(candidate))
}
pub fn sign_in(ctx: &Context, id: &str, terminal: bool) -> Result<Value, (u16, String)> {
    sign_in_on(ctx, id, terminal, cfg!(windows))
}
/// Sign-in runs the person's own installed CLI exactly as they would: nothing of ours stands
/// between them and it, and no Node of ours runs it. Not installed is the same refusal as before.
pub(in crate::qualification) fn sign_in_on(
    ctx: &Context,
    id: &str,
    terminal: bool,
    windows: bool,
) -> Result<Value, (u16, String)> {
    let mismatch = || (409, "cli_sign_in_authority_mismatch".to_string());
    if !windows {
        return Err(mismatch());
    }
    // Re-derive the entrypoint at action time, never trust a prior report.
    let entrypoint = user_cli_entrypoint(ctx, id, windows).ok_or_else(mismatch)?;
    if terminal {
        let shared = [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "NO_PROXY",
            "NODE_EXTRA_CA_CERTS",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
        ];
        if ctx.env.iter().any(|(key, value)| {
            !crate::trim_ecma(value).is_empty()
                && (shared.contains(&key.to_uppercase().as_str())
                    || id == "kimi" && key.eq_ignore_ascii_case("KIMI_CODE_HOME")
                    || id == "gemini"
                        && (key.to_uppercase().starts_with("GEMINI_")
                            || key.to_uppercase().starts_with("GOOGLE_")))
        }) {
            return Ok(
                json!({"ok":true,"cliId":id,"outcome":"terminal_unavailable","reason":"environment_withheld"}),
            );
        }
    }
    if !terminal {
        let mut command = std::process::Command::new(&entrypoint);
        if id == "kimi" {
            command.arg("login");
        }
        command.env_clear().envs(super::super::sign_in_environment(ctx));
        #[cfg(windows)]
        let launched = codevalanche_process_supervisor::windows_process::spawn_interactive(
            &mut command,
            codevalanche_process_supervisor::windows_process::InteractiveConsole::NewConsole,
        );
        #[cfg(not(windows))]
        let launched = command.spawn();
        launched.map_err(|_| (500, "cli_sign_in_launch_failed".into()))?;
        return Ok(json!({"ok":true,"cliId":id,"outcome":"sign_in_opened"}));
    }
    let mut parts = vec![entrypoint.to_string_lossy().into_owned()];
    if id == "kimi" {
        parts.push("login".into())
    }
    if parts.iter().any(|p| {
        p.is_empty()
            || p.chars()
                .any(|c| c.is_control() || ('\u{2018}'..='\u{201b}').contains(&c))
    }) {
        return Ok(
            json!({"ok":true,"cliId":id,"outcome":"terminal_unavailable","reason":"path_unquotable"}),
        );
    }
    let command = format!(
        "& {}; exit $LASTEXITCODE",
        parts
            .iter()
            .map(|p| format!("'{}'", p.replace('\'', "''")))
            .collect::<Vec<_>>()
            .join(" ")
    );
    Ok(json!(TerminalDisplay {
        ok: true,
        cli_id: id.to_owned(),
        outcome: TERMINAL_COMMAND.to_owned(),
        shell: "powershell".into(),
        command,
    }))
}

const TERMINAL_COMMAND: &str = "terminal_command";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalDisplay {
    pub ok: bool,
    pub cli_id: String,
    pub outcome: String,
    pub shell: String,
    pub command: String,
}

use serde::Serialize;
