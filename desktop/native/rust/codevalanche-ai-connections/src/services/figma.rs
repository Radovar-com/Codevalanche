//! Figma sign-in is performed by Codex in its own application-managed profile.
//! Never forward the browser URL, CLI output or credentials to the renderer.
use super::*;
use crate::accounts::{process, profiles::Provider};
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};

const ENDPOINT: &str = "https://mcp.figma.com/mcp";

pub(super) fn login_args(
    doc: &Value,
    ws: Option<&str>,
    keys: &BTreeSet<String>,
) -> Option<[&'static str; 5]> {
    let enabled = doc["entries"].as_array()?.iter().any(|entry| {
        entry["kind"] == "mcp"
            && entry["mcp"]["type"] == "http"
            && entry["mcp"]["url"] == ENDPOINT
            && entry["mcp"]["headers"]
                .as_object()
                .is_some_and(|headers| headers.is_empty())
            && registry::enabled(doc, entry, ws)
    });
    if !enabled {
        return None;
    }
    let plan = launch::project(doc, "codex", ws, None, Some(keys));
    if plan["codexThreadConfig"]["mcp_servers.figma.url"] != ENDPOINT {
        return None;
    }
    // Same per-process override as the launch plan. No persistent config edits.
    Some([
        "mcp",
        "login",
        "figma",
        "-c",
        r#"mcp_servers.figma.url="https://mcp.figma.com/mcp""#,
    ])
}

pub(super) fn available(c: &Context, doc: &Value, ws: Option<&str>) -> bool {
    login_args(doc, ws, &BTreeSet::new()).is_some()
        && Provider::Codex.home(c).is_some()
        && process::executable(c, Provider::Codex).is_some()
}

pub(super) fn sign_in(
    c: &Context,
    r: &Request,
    ws: Option<&str>,
    gone: Option<Arc<AtomicBool>>,
) -> Response {
    if r.body.as_object().is_none_or(|o| {
        o.keys()
            .any(|k| !matches!(k.as_str(), "action" | "workspaceId"))
    }) || r.body["workspaceId"]
        .as_str()
        .is_some_and(|value| Some(value) != ws)
    {
        return Response::error(400, "plugins_body_invalid");
    }
    let lock = lock_for(c.user_data.join(".figma-codex-login"));
    let Ok(_one_login) = lock.try_lock() else {
        return Response::error(409, "figma_login_busy");
    };
    let Ok(doc) = registry::read(c) else {
        return Response::error(409, "figma_login_unavailable");
    };
    let Some(home) = Provider::Codex.home(c) else {
        return Response::error(409, "figma_login_unavailable");
    };
    let Some(args) = login_args(&doc, ws, &codex_home_mcp_server_keys(&home)) else {
        return Response::error(409, "figma_login_unavailable");
    };
    let Some(executable) = process::executable(c, Provider::Codex) else {
        return Response::error(409, "figma_login_unavailable");
    };
    let outcome = process::exchange_for_client(
        c,
        &executable,
        Provider::Codex,
        Some(&home),
        None,
        &args,
        &[],
        180_000,
        gone.clone(),
    );
    if !outcome.is_ok_and(|output| output.success)
        || gone.is_some_and(|flag| flag.load(Ordering::Acquire))
        || Provider::Codex.home(c).as_ref() != Some(&home)
    {
        return Response::error(409, "figma_login_failed");
    }
    Response::json(
        200,
        json!({"ok":true,"figmaCodexSignedIn":true,"workspaceId":ws}),
    )
}
