//! Manual list-only check of an imported, running loopback server.
//! Never launch an executable or accept a destination supplied by the UI.
use super::*;

pub(super) fn endpoint(entry: &Value) -> Option<&str> {
    let mcp = &entry["mcp"];
    if entry["kind"] != "mcp"
        || !matches!(text(&entry["origin"]), "codex" | "claude-code")
        || mcp["type"] != "http"
        || !mcp["headers"].as_object()?.is_empty()
    {
        return None;
    }
    let raw = mcp["url"].as_str()?;
    let url = url::Url::parse(raw).ok()?;
    // Exact match rules out userinfo, escapes, query tokens and alternate IP notation.
    let host = url.host_str()?;
    let port = url.port()?;
    (matches!(host, "127.0.0.1" | "[::1]" | "localhost")
        && port > 1024
        && raw == format!("http://{host}:{port}/mcp"))
    .then_some(raw)
}

// Only an opaque comparison value leaves native code. This is not a grant:
// re-read the registry, workspace authority and launch plans on every check.
pub(super) fn binding(
    doc: &Value,
    entry: &Value,
    ws: Option<&str>,
    root: Option<&str>,
) -> Option<String> {
    let url = endpoint(entry)?;
    Some(hash(
        json!([
            doc["localMcpRevision"],
            ws,
            root,
            entry["id"],
            entry["origin"],
            entry["nativeKey"],
            entry["projectPath"],
            entry["harnesses"],
            entry["manifestRevision"],
            url,
            entry["enabled"],
            registry::enabled(doc, entry, ws)
        ])
        .to_string(),
    ))
}

pub(super) fn toggle_current(
    doc: &Value,
    body: &Value,
    ws: Option<&str>,
    root: Option<&str>,
) -> bool {
    let requested = body.get("localScope");
    if requested.is_none() && body["enabled"] != true {
        return true;
    }
    let Some(row) = doc["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|e| e["id"] == body["entryId"])
    else {
        return true; // Registry reports the missing entry.
    };
    let Some(scope) = binding(doc, row, ws, root) else {
        return requested.is_none();
    };
    if body["scope"] == "workspace" && body["enabled"] == true && !launch::in_scope(row, root) {
        return false;
    }
    requested.and_then(Value::as_str) == Some(scope.as_str())
}

// Keep policy choices on reimport, but retire outstanding checks even if
// a definition returns to its former value within one clock tick.
pub(super) fn invalidate(doc: &mut Value, action: &str, entry: &str) {
    if matches!(action, "import" | "set_enabled")
        && doc["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|e| (action == "import" || e["id"] == entry) && endpoint(e).is_some())
    {
        doc["localMcpRevision"] = uuid::Uuid::new_v4().to_string().into();
    }
}

pub(super) fn admitted(entry: &Value, root: Option<&str>, plans: [&Value; 2]) -> Option<String> {
    let endpoint = endpoint(entry)?;
    root?;
    plans
        .iter()
        .any(|plan| {
            plan["enabledEntryIds"]
                .as_array()
                .is_some_and(|ids| ids.contains(&entry["id"]))
        })
        .then(|| endpoint.to_owned())
}

pub(super) fn verify(
    services: &Services,
    c: &Context,
    body: &Value,
    ws: Option<&str>,
    gone: Option<Arc<std::sync::atomic::AtomicBool>>,
) -> Response {
    let refused = || Response::error(409, "local_check_unavailable");
    let Some(ws) = ws else { return refused() };
    let Some(scope) = body["localScope"].as_str().filter(|s| s.len() == 64) else {
        return refused();
    };
    if body["confirmed"] != true || body["workspaceId"] != ws {
        return refused();
    }
    let cancel = gone
        .map(crate::Cancellation::from_client_gone)
        .unwrap_or_default();
    let target = || {
        if cancel.is_cancelled() || !c.secret_authority_current() {
            return None;
        }
        let root = services.scope_root(ws).ok()?;
        let root = root.to_str()?;
        let doc = registry::read(c).ok()?;
        let entry = doc["entries"]
            .as_array()?
            .iter()
            .find(|e| e["id"] == body["entryId"])?;
        if endpoint(entry)? != body["endpoint"].as_str()?
            || !registry::enabled(&doc, entry, Some(ws))
            || binding(&doc, entry, Some(ws), Some(root))? != scope
        {
            return None;
        }
        let plans = ["claude-code", "codex"]
            .map(|h| launch::settings_plan(&doc, h, Some(ws), Some(root)).0);
        let url = admitted(entry, Some(root), [&plans[0], &plans[1]])?;
        Some((url, root.to_owned(), plans))
    };
    let Some(original) = target() else {
        return refused();
    };
    let current = || target().as_ref() == Some(&original);
    let result = verified::local_tools(c, &original.0, &cancel, &current);
    if !current() {
        return refused();
    }
    let Ok(tools) = result else {
        return Response::error(502, "tools_unavailable");
    };
    Response::json(
        200,
        json!({
            "ok": true, "workspaceId": ws, "entryId": body["entryId"],
            "localScope": scope, "tools": tools, "toolCount": tools.len()
        }),
    )
}
