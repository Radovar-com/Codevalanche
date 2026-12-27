use super::{process, profiles::{self, Provider}};
use crate::{Context, Request, Response};
use serde_json::{json, Value};
use std::path::Path;
const UNAVAILABLE:&str="The Codex runtime included with Codevalanche is unavailable. Update or reinstall Codevalanche.";
const STATUS_UNAVAILABLE: &str =
    "The Codex runtime included with Codevalanche is unavailable; update or reinstall Codevalanche";
/// Shared exact-source identity used by run refusals and quota publication.
pub fn credential_fingerprint(home: &Path) -> Option<String> {
    use sha2::{Digest, Sha256};
    let tuple = super::claude::fingerprint(&home.join("auth.json"))?;
    let home = home.to_string_lossy();
    let key = if cfg!(windows) {
        home.to_lowercase()
    } else {
        home.into_owned()
    };
    Some(format!(
        "{:x}",
        Sha256::digest(format!(
            "codevalanche.desktop.codex_run_refusal/credential/v1\0{key}\0{}",
            tuple.replace(':', "\0")
        ))
    ))
}
fn refusal_path(ctx: &Context) -> std::path::PathBuf {
    ctx
        .env("CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH")
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_absolute())
        .and_then(|p| {
            p.parent()
                .map(|parent| parent.join("codex-run-refusals.json"))
        })
        .unwrap_or_else(|| ctx.user_data.join("codex-run-refusals.json"))
}

fn refusal_key(home: &Path) -> String {
    let path = home.to_string_lossy();
    if cfg!(windows) { path.to_lowercase() } else { path.into_owned() }
}

/// Only the exact login that started this subscription turn may be marked.
pub fn record_run_refusal(ctx: &Context, home: &Path, observed: &str) -> bool {
    static WRITER: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _writer = WRITER.lock().unwrap_or_else(|e| e.into_inner());
    let current = || ctx.secret_authority_current()
        && credential_fingerprint(home).as_deref() == Some(observed);
    if !current() {
        return false;
    }
    let path = refusal_path(ctx);
    const FORMAT: &str = "codevalanche.desktop.codex_run_refusals.v1";
    let mut document = match crate::storage::read_json(&path) {
        Ok(Some(doc)) if doc["format"] == FORMAT && doc["entries"].is_object() => doc,
        Ok(None) => json!({"format":FORMAT,"entries":{}}),
        _ => return false,
    };
    document["entries"][&refusal_key(home)] = json!({
        "credentialFingerprint":observed, "refusedAt":super::iso(ctx.now_ms)
    });
    current() && crate::storage::write_json_atomic(&path, &document).is_ok() && current()
}

pub(crate) fn refused_at(ctx: &Context, home: &Path) -> Option<i64> {
    let document = super::profiles::read(&refusal_path(ctx))
        .filter(|v| v["format"] == "codevalanche.desktop.codex_run_refusals.v1")?;
    let entry = &document["entries"][&refusal_key(home)];
    let at = chrono::DateTime::parse_from_rfc3339(entry["refusedAt"].as_str()?).ok()?.timestamp_millis();
    if !(0..=12 * 60 * 60 * 1000).contains(&ctx.now_ms.checked_sub(at)?) {
        return None;
    }
    (credential_fingerprint(home)? == entry["credentialFingerprint"].as_str()?).then_some(at)
}

pub fn run_refused(ctx: &Context, home: &Path) -> bool {
    refused_at(ctx, home).is_some()
}
pub fn status(ctx: &Context) -> Value {
    if run_refused(ctx, &process::codex_account_home(ctx, None)) {
        return parse(false, "not logged in");
    }
    status_in(ctx, None)
}
fn status_in(ctx: &Context, cwd: Option<&std::path::Path>) -> Value {
    let Some(path) = process::executable(ctx, Provider::Codex) else {
        return json!(super::display::CodexDisplay {
                provider_id: "codex".into(),
                status: "unavailable".into(),
                authenticated: false,
                auth_mode: None,
                cli_available: false,
                message: STATUS_UNAVAILABLE.into(),
                detail: STATUS_UNAVAILABLE.into(),
            });
    };
    match process::run_in(
        ctx,
        &path,
        Provider::Codex,
        None,
        cwd,
        &["login", "status"],
        5000,
    ) {
        Ok((ok, text)) => parse(ok, &text),
        Err(_) => {
            json!(super::display::CodexDisplay {
                provider_id: "codex".into(),
                status: "error".into(),
                authenticated: false,
                auth_mode: None,
                cli_available: false,
                message: "Could not check Codex login status.".into(),
                detail: "codex_auth_probe_failed".into(),
            })
        }
    }
}
pub(crate) fn explicitly_signed_out(text: &str) -> bool {
    let lower = text.to_lowercase();
    ["not logged in", "login required", "not authenticated", "no auth"]
        .iter().any(|phrase| lower.contains(phrase))
}

pub fn parse(success: bool, text: &str) -> Value {
    let lower = text.to_lowercase();
    let negative = explicitly_signed_out(text);
    let positive = lower.lines().any(|line| {
        line.trim_start_matches(|c: char| c.is_whitespace() || " >*-".contains(c))
            .starts_with("logged in")
    });
    let mut authenticated = false;
    let mut mode = None;
    let (state, message, detail) = if negative {
        (
            "not_signed_in",
            "Codex is not signed in on this machine.",
            "Sign in to Codex from Codevalanche Settings.".to_string(),
        )
    } else if success && positive {
        authenticated = true;
        let (m, msg) = if lower.contains("chatgpt") {
            ("chatgpt", "Codex is connected with ChatGPT account login.")
        } else if lower.contains("api key") || lower.contains("api_key") {
            ("api_key", "Codex is connected with API key login.")
        } else {
            ("unknown", "Codex is connected.")
        };
        mode = Some(m.to_owned());
        ("connected", msg, msg.into())
    } else if lower.contains("workspace")
        && ["restricted", "not allowed", "denied", "policy"]
            .iter()
            .any(|s| lower.contains(s))
    {
        (
            "error",
            "Codex login is blocked by a workspace or organization policy.",
            "Codex login is blocked by a workspace or organization policy.".into(),
        )
    } else if lower.contains("forced_login_method") || lower.contains("forced_chatgpt_workspace_id")
    {
        (
            "error",
            "Codex credentials do not match the configured login policy.",
            "Codex credentials do not match the configured login policy.".into(),
        )
    } else {
        (
            if success { "not_signed_in" } else { "error" },
            if success {
                "Codex login status did not report an active session."
            } else {
                "Codex login status failed."
            },
            super::redact(text),
        )
    };
    json!(super::display::CodexDisplay {
        provider_id: "codex".into(),
        status: state.into(),
        authenticated,
        auth_mode: mode,
        cli_available: true,
        message: message.into(),
        detail,
    })
}
pub fn handle(ctx: &Context, request: &Request, logins: &process::LoginManager) -> Response {
    if request.method == "GET" {
        let auth = status(ctx);
        return Response::json(
            if auth["status"] == "unavailable" {
                503
            } else {
                200
            },
            json!({"ok":auth["status"]!="error"&&auth["status"]!="unavailable","auth":auth}),
        );
    }
    let body = &request.body;
    if !body.is_object() && !body.is_null() {
        return Response::json(400, json!({"ok":false,"error":"Invalid request body"}));
    }
    let invalid = [("action", 64), ("accessToken", 65536)]
        .iter()
        .any(|(key, max)| {
            body.get(key)
                .is_some_and(|v| v.as_str().is_none_or(|s| crate::zod_len(s) > *max))
        });
    let action = body["action"].as_str().map(crate::trim_ecma).unwrap_or("");
    let action = if action.is_empty() { "login" } else { action };
    if invalid
        || ![
            "login",
            "device_login",
            "refresh",
            "logout",
            "switch_account",
            "access_token_login",
        ]
        .contains(&action)
    {
        return Response::json(
            400,
            json!({"ok":false,"launched":false,"statusCode":400,"message":"Unsupported Codex auth action.","command":null,"args":[],"error":"unsupported_codex_auth_action"}),
        );
    }
    if action == "refresh" {
        let auth = status(ctx);
        return Response::json(
            if auth["status"] == "unavailable" {
                503
            } else {
                200
            },
            json!({"ok":auth["status"]!="error"&&auth["status"]!="unavailable","message":auth["message"],"error":if auth["status"]=="error"||auth["status"]=="unavailable"{auth["detail"].clone()}else{Value::Null},"auth":auth}),
        );
    }
    if !ctx.secret_authority_current() {
        return command_result(
            409,
            false,
            super::STALE,
            None,
            Some("codevalanche_desktop_secret_authority_stale"),
        );
    }
    if action == "logout" || action == "switch_account" {
        // A sign-in still open in the browser would sign the account back in.
        let home = process::codex_account_home(ctx, None);
        if let Ok(home) = process::validate_codex_auxiliary_home(&ctx.user_data, &home) {
            logins.terminate(&home);
        }
        let result = logout(ctx);
        if action == "logout" || result.status != 200 {
            return result;
        }
    }
    if action == "access_token_login" {
        let token = body["accessToken"]
            .as_str()
            .map(crate::trim_ecma)
            .unwrap_or("");
        if token.is_empty() {
            return command_result(
                400,
                false,
                "Access token is required.",
                None,
                Some("missing_access_token"),
            );
        }
        let Some(path) = process::executable(ctx, Provider::Codex) else {
            return command_result(
                500,
                false,
                "Codex access-token sign-in failed.",
                None,
                Some("codex_bundled_runtime_unavailable"),
            );
        };
        let mut input = format!("{token}\n").into_bytes();
        let result = process::exchange(
            ctx,
            &path,
            Provider::Codex,
            None,
            &["login", "--with-access-token"],
            &input,
            5000,
        );
        input.fill(0);
        if !ctx.secret_authority_current() {
            return command_result(
                409,
                false,
                super::STALE,
                None,
                Some("codevalanche_desktop_secret_authority_stale"),
            );
        }
        return match result {
            Ok(output) if output.success => {
                let mut auth = parse(
                    true,
                    &format!(
                        "{}\n{}",
                        String::from_utf8_lossy(&output.stdout),
                        String::from_utf8_lossy(&output.stderr)
                    ),
                );
                if auth["authenticated"] != true {
                    auth = status(ctx);
                }
                command_result(
                    200,
                    true,
                    "Codex access-token sign-in completed.",
                    Some(auth),
                    None,
                )
            }
            _ => command_result(
                500,
                false,
                "Codex access-token sign-in failed.",
                None,
                Some("codex_access_token_login_failed"),
            ),
        };
    }
    match launch(ctx, None, action == "device_login", logins) {
        Ok(mut value) => {
            if action == "switch_account" {
                value["message"] = json!("Codex switch-account sign-in was opened.");
            }
            Response::json(202, value)
        }
        Err((code, message)) => Response::json(
            code,
            json!(super::display::CodexLaunchDisplay {
                ok: false,
                launched: false,
                status_code: code,
                message,
                command: None,
                args: Vec::new(),
                auth_url: None,
                error: Some("codex_bundled_runtime_unavailable".into()),
            }),
        ),
    }
}
pub fn launch(
    ctx: &Context,
    home: Option<&Path>,
    device: bool,
    logins: &process::LoginManager,
) -> Result<Value, (u16, String)> {
    let executable = process::executable(ctx, Provider::Codex).ok_or((503, UNAVAILABLE.into()))?;
    let args = if device {
        vec!["login", "--device-auth"]
    } else {
        vec!["login"]
    };
    let home = process::codex_account_home(ctx, home);
    let home = process::validate_codex_auxiliary_home(&ctx.user_data, &home)
        .map_err(|error| (500, error))?;
    let (auth_url, user_code) = logins
        .launch_details(ctx, &executable, Provider::Codex, &home, &args)
        .map_err(|_| (500, "Could not open Codex sign-in.".into()))?;
    let launch = super::display::CodexLaunchDisplay {
        ok: true,
        launched: true,
        status_code: 202,
        message: if device {
            "Codex device-code sign-in was opened."
        } else {
            "Codex sign-in was opened."
        }
        .into(),
        command: Some(executable),
        args: args.into_iter().map(Into::into).collect(),
        auth_url,
        error: None,
    };
    Ok(match user_code {
        Some(user_code) => json!(super::display::CodexDeviceLaunchDisplay { launch, user_code }),
        None => json!(launch),
    })
}
/// `executeCodevalancheDesktopCodexLogout` as native setup reads it: the CLI signed out and the account is no longer authenticated.
pub fn signed_out(ctx: &Context, cwd: &std::path::Path) -> bool {
    let response = logout_in(ctx, Some(cwd));
    let body: Value = serde_json::from_slice(&response.body).unwrap_or(Value::Null);
    response.status == 200 && body["ok"] == true && body["auth"]["authenticated"] != true
}
fn logout(ctx: &Context) -> Response {
    logout_in(ctx, None)
}
fn logout_in(ctx: &Context, cwd: Option<&std::path::Path>) -> Response {
    let Some(path) = process::executable(ctx, Provider::Codex) else {
        return command_result(
            500,
            false,
            "Could not sign out of Codex.",
            None,
            Some("codex_bundled_runtime_unavailable"),
        );
    };
    let signed_out = process::run_in(
        ctx,
        &path,
        Provider::Codex,
        None,
        cwd,
        &["logout"],
        5000,
    );
    profiles::withdrawn();
    match signed_out {
        Ok((true, _)) => command_result(200, true, "Codex signed out.", Some(status_in(ctx, cwd)), None),
        _ => command_result(
            500,
            false,
            "Could not sign out of Codex.",
            None,
            Some("codex_logout_failed"),
        ),
    }
}
fn command_result(
    code: u16,
    ok: bool,
    message: &str,
    auth: Option<Value>,
    error: Option<&str>,
) -> Response {
    Response::json(
        code,
        json!(super::display::CodexCommandDisplay {
            ok,
            status_code: code,
            message: message.to_owned(),
            auth,
            error: error.map(str::to_owned),
        }),
    )
}

#[cfg(all(test, windows))]
#[path = "codex_auxiliary_tests.rs"]
mod auxiliary_tests;
