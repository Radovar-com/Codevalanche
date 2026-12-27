use crate::{Context, Request, Response};
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::Mutex;
pub mod claude;
pub mod codex;
pub mod codex_home;
pub(crate) mod codex_reconnect;
mod display;
pub mod environment;
pub mod identity;
pub mod login_launch;
pub mod metadata_home;
pub mod owned_login;
#[path = "account_process.rs"]
pub mod process;
pub mod profiles;
pub mod zcode;
use profiles::Provider;
pub const STALE: &str =
    "Codevalanche credential authority changed. Restart Codevalanche, then retry.";
pub fn iso(now_ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(now_ms)
        .map(|v| v.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".into())
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryDisplay {
    pub ok: bool,
    pub shared_chosen: bool,
    pub own_sign_in: bool,
    pub separated: bool,
    pub needs_sign_in: bool,
}

/// Shared response for the Claude and Codex list reads.
#[derive(Serialize)]
pub struct CliAccountRoster {
    pub ok: bool,
    pub accounts: Vec<Value>,
    pub capacity: Value,
}

#[derive(Default)]
pub struct AccountService {
    mutation: Mutex<()>,
    logins: process::LoginManager,
}
impl AccountService {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn handle(&self, ctx: &Context, request: &Request) -> Option<Response> {
        let route = crate::routes::lookup(&request.path)?;
        if route.owner != "accounts" {
            return None;
        }
        if !route.methods.contains(&request.method.as_str()) {
            return Some(Response::error(405, "method_not_allowed"));
        }
        if route.path.ends_with("/codex/history-separation") {
            // Read-only: whether Codevalanche already keeps its own Codex history.
            let (shared_chosen, own_sign_in, separated) = codex_home::state(ctx);
            let needs_sign_in = !shared_chosen && !own_sign_in && !codex_home::is_qa_profile(ctx)
                && codex_home::sign_in(codex_home::shared_home(ctx).as_deref()).usable;
            return Some(Response::json(
                200,
                json!(HistoryDisplay { ok: true, shared_chosen, own_sign_in, separated, needs_sign_in }),
            ));
        }
        let provider = if route.path.contains("/claude/") {
            Provider::Claude
        } else {
            Provider::Codex
        };
        let _guard = self.mutation.lock().unwrap_or_else(|e| e.into_inner());
        Some(if route.path.ends_with("/accounts") {
            self.accounts(ctx, request, provider)
        } else if provider == Provider::Claude {
            self.claude_auth(ctx, request)
        } else {
            codex::handle(ctx, request, &self.logins)
        })
    }
    fn accounts(&self, ctx: &Context, request: &Request, provider: Provider) -> Response {
        let rows = profiles::list(ctx, provider);
        if request.method == "GET" {
            let capacity = profiles::capacity(ctx, provider, rows.len());
            return Response::json(200, json!(CliAccountRoster { ok: true, accounts: rows, capacity }));
        }
        let body = &request.body;
        if !body.is_object() && !body.is_null() {
            return Response::json(400, json!({"ok":false,"error":"Invalid account request"}));
        }
        let invalid = [("action", 64), ("profileId", 256), ("alias", 1024)]
            .iter()
            .any(|(key, max)| {
                body.get(key)
                    .is_some_and(|v| v.as_str().is_none_or(|s| crate::zod_len(s) > *max))
            });
        if invalid {
            return Response::json(
                400,
                json!(display::AccountRejected {
                    notice: display::notice(false, rows, "Unknown account action."),
                    error: "Unknown account action.".into(),
                }),
            );
        }
        let action = body["action"].as_str().map(crate::trim_ecma).unwrap_or("");
        let id = body["profileId"]
            .as_str()
            .map(crate::trim_ecma)
            .unwrap_or("");
        if !ctx.secret_authority_current() {
            return Response::json(409, json!(display::notice(false, rows, STALE)));
        }
        if action == "create" {
            let capacity = profiles::capacity(ctx, provider, rows.len());
            if capacity["canAdd"] != true {
                return Response::json(
                    409,
                    json!(display::AccountLimit {
                        notice: display::notice(false, rows, "This provider already has 10 connections."),
                        capacity,
                    }),
                );
            }
            let root = provider.root(ctx);
            if !profiles::plain_path(&root)
                || std::fs::create_dir_all(&root).is_err()
                || !profiles::directory(&root)
            {
                return Response::json(
                    500,
                    json!(display::notice(false, rows, "Codevalanche user data directory is not configured; cannot store an additional account.")),
                );
            }
            use rand::RngCore;
            let mut bytes = [0; 4];
            rand::rngs::OsRng.fill_bytes(&mut bytes);
            let id = format!(
                "acct_{}",
                bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()
            );
            let home = root.join(&id);
            if std::fs::create_dir(&home).is_err() {
                return Response::error(500, "profile_write_failed");
            }
            let launch = if provider == Provider::Codex {
                codex::launch(ctx, Some(&home), false, &self.logins)
            } else {
                launch_claude(ctx, Some(&home), &self.logins)
            };
            if let Err((status, message)) = launch {
                profiles::remove(ctx, provider, &id);
                return Response::json(
                    status,
                    json!(display::notice(false, profiles::list(ctx, provider), message)),
                );
            }
            if !ctx.secret_authority_current() {
                self.logins.terminate(&home);
                profiles::remove(ctx, provider, &id);
                return Response::json(
                    409,
                    json!(display::notice(false, profiles::list(ctx, provider), STALE)),
                );
            }
            return Response::json(
                200,
                json!(display::AccountCreated {
                    notice: display::notice(true, profiles::list(ctx, provider), format!("Opening {} sign-in in your browser. Finish there — Codevalanche confirms the account automatically.",provider.label())),
                    profile_id: id,
                }),
            );
        }
        if action == "refresh" && !id.is_empty() {
            let Some(row) = rows.iter().find(|r| r["profileId"] == id) else {
                return Response::json(
                    404,
                    json!(display::notice(false, rows, "Unknown account profile.")),
                );
            };
            let message = if provider == Provider::Claude {
                claude::probe(ctx, &provider.root(ctx).join(id)).1
            } else if !row["connectionId"].is_null() {
                format!("Signed in as {}.", row["alias"].as_str().unwrap_or(id))
            } else {
                "This account has not finished signing in yet. Open sign-in again or remove it."
                    .into()
            };
            return Response::json(
                200,
                json!(display::notice(true, profiles::list(ctx, provider), message)),
            );
        }
        if action == "remove" && !id.is_empty() {
            if profiles::valid_id(id) {
                self.logins.terminate(&provider.root(ctx).join(id));
            }
            let removed = profiles::remove(ctx, provider, id);
            let value = display::changed(removed, profiles::list(ctx, provider), "Unknown account profile.");
            return Response::json(if removed { 200 } else { 404 }, value);
        }
        if action == "alias" && !id.is_empty() {
            let renamed = profiles::alias(ctx, provider, id, body["alias"].as_str().unwrap_or(""));
            let value = display::changed(renamed, profiles::list(ctx, provider), "Alias not accepted.");
            return Response::json(if renamed { 200 } else { 400 }, value);
        }
        Response::json(
            400,
            json!(display::notice(false, rows, "Unknown account action.")),
        )
    }
    fn claude_auth(&self, ctx: &Context, request: &Request) -> Response {
        let Some(home) = Provider::Claude.home(ctx) else {
            return Response::error(503, "profile_home_not_configured");
        };
        let action = request.body["action"]
            .as_str()
            .filter(|s| crate::zod_len(s) <= 64)
            .map(crate::trim_ecma)
            .unwrap_or("");
        if request.method == "GET" || action == "status" {
            let (status, _) = claude::probe(ctx, &home);
            let snapshot = claude::display(ctx, &status, true);
            let body = if request.method == "POST" {
                json!(display::ClaudeStatusDisplay { snapshot, action: action.to_owned() })
            } else {
                json!(snapshot)
            };
            return Response::json(200, body);
        }
        if !["refresh", "login", "logout"].contains(&action) {
            return Response::json(
                400,
                json!({"ok":false,"message":format!("Unknown action: {}",if action.is_empty(){"(none)"}else{action})}),
            );
        }
        if !ctx.secret_authority_current() {
            return stale_claude(ctx, &home, action);
        }
        let (status, message, code, ok) = if action == "refresh" {
            let (s, m) = claude::probe(ctx, &home);
            (s, m, 200, true)
        } else {
            let status = claude::detect(ctx, &home);
            claude::record(
                ctx,
                &status,
                if action == "logout" {
                    "invalid"
                } else {
                    "unverified"
                },
                status.plan.as_deref(),
            );
            if action == "login" {
                match launch_claude(ctx, Some(&home), &self.logins) {
                    Ok(_) => (
                        claude::detect(ctx, &home),
                        "Opening Claude sign-in in your browser. Finish there, then press Refresh."
                            .into(),
                        200,
                        true,
                    ),
                    Err((code, message)) => (claude::detect(ctx, &home), message, code, false),
                }
            } else {
                self.logins.terminate(&home);
                let result = status
                    .executable
                    .as_ref()
                    .ok_or_else(|| "Claude Code CLI is not installed.".to_string())
                    .and_then(|path| {
                        process::run(
                            ctx,
                            path,
                            Provider::Claude,
                            Some(&home),
                            &["auth", "logout"],
                            30_000,
                        )
                    });
                profiles::withdrawn();
                match result {
                    Ok((true, _)) => (
                        claude::detect(ctx, &home),
                        "Disconnected from Claude Code.".into(),
                        200,
                        true,
                    ),
                    Ok((false, text)) => (claude::detect(ctx, &home), redact(&text), 500, false),
                    Err(error) => (claude::detect(ctx, &home), redact(&error), 500, false),
                }
            }
        };
        if !ctx.secret_authority_current() {
            return stale_claude(ctx, &home, action);
        }
        claude_action_reply(ctx, &status, action, code, ok, message)
    }
}
fn stale_claude(ctx: &Context, home: &std::path::Path, action: &str) -> Response {
    let mut status = claude::detect(ctx, home);
    status.state = if status.present {
        "unverified"
    } else {
        "missing"
    };
    status.account = None;
    status.plan = None;
    claude_action_reply(
        ctx, &status, action, 409, false,
        "Codevalanche credential authority changed. Restart Codevalanche, then retry the Claude action.".into(),
    )
}

fn claude_action_reply(
    ctx: &Context,
    status: &claude::Status,
    action: &str,
    code: u16,
    ok: bool,
    message: String,
) -> Response {
    let mut snapshot = claude::display(ctx, status, false);
    snapshot.ok = ok;
    Response::json(code, json!(display::ClaudeActionDisplay {
        status: display::ClaudeStatusDisplay { snapshot, action: action.to_owned() },
        message,
    }))
}
pub fn redact(text: &str) -> String {
    // Credential-bearing native diagnostics never leave this domain. Keep only
    // non-secret structural codes; the user gets the operation's fixed message.
    if text.contains("sk-")
        || text.contains("access_token")
        || text.contains("refresh_token")
        || text.contains("Bearer ")
        || codevalanche_redaction::contains_token(text)
    {
        "[REDACTED]".into()
    } else {
        text.chars().take(300).collect()
    }
}
fn launch_claude(
    ctx: &Context,
    home: Option<&std::path::Path>,
    logins: &process::LoginManager,
) -> Result<Value, (u16, String)> {
    let executable = process::executable(ctx, Provider::Claude)
        .ok_or((500, "Claude Code CLI is not installed.".into()))?;
    let home = home
        .map(std::path::Path::to_path_buf)
        .or_else(|| Provider::Claude.home(ctx))
        .ok_or((500, "profile_home_not_configured".into()))?;
    logins
        .launch(
            ctx,
            &executable,
            Provider::Claude,
            &home,
            &["auth", "login"],
        )
        .map_err(|e| (500, redact(&e)))?;
    Ok(Value::Null)
}

#[cfg(all(test, unix, feature = "connections"))]
#[path = "codex_sign_out_test.rs"]
mod codex_sign_out_test;

#[cfg(test)]
mod contracts {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/fn2-accounts.rs"
    ));
}

/// Vendor shapes from the shared list (`codevalanche-redaction`). Fake tokens
/// are assembled at run time so no scanner stops at this file.
#[cfg(test)]
mod vendor_tokens {
    use super::*;
    fn tokens() -> [String; 4] {
        [
            format!("{}{}", "github_pat_", "A1b2".repeat(10)),
            format!("{}{}", "AKIA", "ABCD1234EFGH5678"),
            format!("{}{}", "glpat-", "x1Y2".repeat(6)),
            format!("{}{}", "xoxb-", "1234567890ab"),
        ]
    }
    #[test]
    fn a_diagnostic_with_any_shared_shape_is_withheld_whole() {
        for token in tokens() {
            assert_eq!(redact(&format!("login failed for {token}")), "[REDACTED]");
        }
        assert_eq!(redact("login failed"), "login failed");
    }
}
