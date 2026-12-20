//! Explicit checks against fixed service endpoints. Never echo headers, upstream
//! errors or a credential in the public registry or in the verification receipt.
use super::*;

fn secret(b: &Value) -> Option<&str> {
    let s = text(&b["secret"]).trim();
    (s.len() >= 8 && s.len() <= 4096 && s.bytes().all(|b| b.is_ascii_graphic())).then_some(s)
}
fn get(c: &Context, url: &str, key: &str, token: &str) -> Result<Value, u16> {
    let r = oauth::request(
        c,
        "GET",
        url,
        BTreeMap::from([
            (key.into(), token.into()),
            ("User-Agent".into(), "Codevalanche".into()),
        ]),
        vec![],
        15000,
        "remote_api",
    )
    .map_err(|_| 502u16)?;
    if r.status != 200 {
        return Err(r.status);
    }
    serde_json::from_slice(&r.body).map_err(|_| 502)
}
fn failed(status: u16) -> Response {
    match status {
        401 => Response::error(401, "connection_unauthorized"),
        403 | 404 => Response::error(403, "connection_denied"),
        429 => Response::error(429, "connection_limited"),
        _ => Response::error(502, "connection_unavailable"),
    }
}

enum Check<'a> {
    Hosted(&'a str),
    GitHub(&'a str),
    Local(&'a crate::Cancellation, std::time::Instant, &'a dyn Fn() -> bool),
}

// Read tools via Streamable HTTP. Servers can return either JSON or SSE.
fn rpc(
    c: &Context,
    url: &str,
    h: &mut BTreeMap<String, String>,
    message: Value,
    check: &Check<'_>,
) -> Result<Value, u16> {
    let body = serde_json::to_vec(&message).map_err(|_| 502u16)?;
    let r = match check {
        Check::Local(cancel, started, current) => {
            // A reimport or a workspace switch during initialization must stop
            // the next notification, request or continuation page as well.
            if !current() { return Err(409); }
            let left = 6000u64.saturating_sub(started.elapsed().as_millis() as u64);
            if left == 0 { return Err(502); }
            oauth::request_cancellable(c, "POST", url, h.clone(), body, left, "loopback_runtime", cancel)
        }
        _ => oauth::request(c, "POST", url, h.clone(), body, 15000, "remote_api"),
    }.map_err(|_| 502u16)?;
    if !(200..300).contains(&r.status) {
        return Err(r.status);
    }
    if let Some((_, session)) = r
        .headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("mcp-session-id"))
    {
        if session.len() > 2048 || !session.bytes().all(|ch| ch.is_ascii_graphic()) {
            return Err(502);
        }
        h.insert("Mcp-Session-Id".into(), session.clone());
    }
    if message.get("id").is_none() {
        return Ok(Value::Null);
    }
    let body = std::str::from_utf8(&r.body).map_err(|_| 502u16)?;
    let v = std::iter::once(body)
        .chain(body.lines().filter_map(|line| line.strip_prefix("data:")))
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|v| {
            v["id"] == message["id"]
                && v["jsonrpc"] == "2.0"
                && v["result"].is_object()
                && v.get("error").is_none()
        })
        .ok_or(502u16)?;
    Ok(v["result"].clone())
}
pub(super) fn tools(c: &Context, url: &str, bearer: &str) -> Result<Vec<String>, u16> {
    inspect_tools(c, url, Check::Hosted(bearer)).map(|(names, _)| names)
}

pub(super) fn local_tools(
    c: &Context,
    url: &str,
    cancel: &crate::Cancellation,
    current: &dyn Fn() -> bool,
) -> Result<Vec<String>, u16> {
    let started = std::time::Instant::now();
    let (tools, _) = inspect_tools(c, url, Check::Local(cancel, started, current))?;
    if started.elapsed().as_millis() >= 6000 { return Err(502); }
    Ok(tools)
}

fn inspect_tools(c: &Context, url: &str, check: Check<'_>) -> Result<(Vec<String>, bool), u16> {
    let mut headers = BTreeMap::from([
        ("Content-Type".into(), "application/json".into()),
        (
            "Accept".into(),
            "application/json, text/event-stream".into(),
        ),
        ("User-Agent".into(), "Codevalanche".into()),
    ]);
    if let Check::Hosted(bearer) | Check::GitHub(bearer) = &check {
        headers.insert("Authorization".into(), (*bearer).to_owned());
    }
    let init = rpc(
        c,
        url,
        &mut headers,
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"Codevalanche","version":"1.0"}}}),
        &check,
    )?;
    let version = text(&init["protocolVersion"]);
    if !matches!(
        version,
        "2025-11-25" | "2025-06-18" | "2025-03-26" | "2024-11-05"
    ) || !init["capabilities"]["tools"].is_object()
    {
        return Err(502);
    }
    headers.insert("MCP-Protocol-Version".into(), version.into());
    rpc(
        c,
        url,
        &mut headers,
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
        &check,
    )?;
    let mut names = std::collections::BTreeSet::new();
    let mut cursors = std::collections::BTreeSet::new();
    let mut params = json!({});
    let mut id = 2;
    loop {
        let result = rpc(c, url, &mut headers,
            json!({"jsonrpc":"2.0","id":id,"method":"tools/list","params":params}), &check)?;
        id += 1;
        for tool in result["tools"].as_array().ok_or(502u16)? {
            let name = text(&tool["name"]);
            if !name.is_empty() && name.len() <= 128 && name.bytes().all(|b|
                b.is_ascii_alphanumeric() || b"._-".contains(&b)) {
                names.insert(name.to_owned());
            }
            if names.len() > 1024 { return Err(502); }
        }
        let Some(next) = result["nextCursor"].as_str().filter(|s| !s.is_empty()) else { break };
        if next.len() > 4096 || cursors.len() >= 7 || !cursors.insert(next.to_owned()) {
            return Err(502);
        }
        params = json!({"cursor":next});
    }
    if names.is_empty() { return Err(403); }
    // Only the pinned GitHub server may receive this fixed read-only call.
    // The returned profile stays private, including on an MCP tool error.
    let probe = matches!(check, Check::GitHub(_)) && names.contains("get_me");
    if probe {
        let result = rpc(c, url, &mut headers,
            json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":"get_me","arguments":{}}}), &check)?;
        if result["isError"] == true || !result["content"].as_array().is_some_and(|v| !v.is_empty()) {
            return Err(403);
        }
    }
    Ok((names.into_iter().collect(), probe))
}

pub(super) fn github(
    s: &Services,
    c: &Context,
    b: &Value,
    ws: Option<&str>,
    gone: Option<Arc<std::sync::atomic::AtomicBool>>,
) -> Response {
    if !c.custody.available() {
        return Response::error(409, "secret_store_unavailable");
    }
    let repo = text(&b["repository"]).trim();
    if !repo.is_empty()
        && (repo.split('/').count() != 2
            || repo.split('/').any(|p| {
                matches!(p, "" | "." | "..")
                    || p.len() > 100
                    || !p
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
            }))
    {
        return Response::error(400, "invalid_repository");
    }
    if !b["workspaceId"].is_null() && b["workspaceId"].as_str() != ws {
        return Response::error(400, "plugins_body_invalid");
    }
    let Some(cat) = catalog::find("github") else {
        return Response::error(500, "plugins_unavailable");
    };
    let url = text(&cat["install"]["url"]);
    let check = b["action"] == "verify_github";
    let saved = |doc: &Value| {
        doc["entries"].as_array()?.iter().find(|e| {
            e["origin"] == "catalog"
                && e["catalogId"] == "github"
                && e["mcp"]["url"] == url
                && registry::enabled(doc, e, ws)
        })?["mcp"]["headers"]["Authorization"]
            .as_str()
            .map(str::to_owned)
    };
    let bearer = if check {
        let Some(value) = registry::read(c).ok().and_then(|doc| saved(&doc)) else {
            return failed(403);
        };
        value
    } else {
        let Some(token) = secret(b) else {
            return Response::error(400, "invalid_token");
        };
        format!("Bearer {token}")
    };
    let login = match get(c, "https://api.github.com/user", "Authorization", &bearer) {
        Ok(v) if !text(&v["login"]).is_empty() => short(text(&v["login"]), 100),
        Err(e) => return failed(e),
        _ => return failed(502),
    };
    let mut receipt = json!({"login":login});
    if !repo.is_empty() {
        let v = match get(
            c,
            &format!("https://api.github.com/repos/{repo}"),
            "Authorization",
            &bearer,
        ) {
            Ok(v) if text(&v["full_name"]).eq_ignore_ascii_case(repo) => v,
            Err(e) => return failed(e),
            _ => return failed(403),
        };
        // Metadata alone is visible even to some tokens without repository
        // contents permission. Exercise a non-mutating Git data read as well.
        match get(
            c,
            &format!("https://api.github.com/repos/{repo}/branches?per_page=1"),
            "Authorization",
            &bearer,
        ) {
            Ok(branches) if branches.is_array() => (),
            Err(status) => return failed(status),
            _ => return failed(502),
        }
        receipt["repository"] = v["full_name"].clone();
        receipt["push"] = json!(v["permissions"]["push"].as_bool());
    }
    let (names, tested) = match inspect_tools(c, url, Check::GitHub(&bearer)) {
        Ok(result) => result,
        Err(e) => return failed(e),
    };
    receipt["toolCount"] = names.len().into();
    receipt["tools"] = json!(names);
    if tested { receipt["testedTool"] = "get_me".into(); }
    let lock = lock_for(registry::path(c));
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    if gone.is_some_and(|g| g.load(std::sync::atomic::Ordering::Acquire))
        || !c.secret_authority_current()
    {
        return Response::error(409, "connection_cancelled");
    }
    let Ok(mut doc) = registry::read_locked(c, false) else {
        return Response::error(409, "plugins_unavailable");
    };
    if check {
        if saved(&doc).as_ref() != Some(&bearer) {
            return failed(403);
        }
        drop(_guard);
        let mut v = s.snapshot(c, &doc, ws);
        v["verification"] = receipt;
        return Response::json(200, v);
    }
    let mut row = registry::create(
        "GitHub",
        "",
        json!({"type":"http","url":url,"headers":{"Authorization":bearer}}),
        "catalog",
        Some("github"),
        "github",
        Some("github.com"),
        c.now_ms,
    );
    let id = text(&row["id"]).to_owned();
    let Some(entries) = doc["entries"].as_array() else {
        return Response::error(500, "plugins_unavailable");
    };
    if entries.iter()
        .any(|e| e["id"] == id || e["mcp"]["url"] == url)
    {
        return Response::error(409, "plugin_already_exists");
    }
    if let Some(w) = ws {
        row["enabled"] = false.into();
        doc["workspaceOverrides"][w][&id] = true.into();
    }
    registry::upsert(&mut doc, row);
    if registry::write_locked(c, &doc).is_err() {
        return Response::error(500, "plugins_unavailable");
    }
    drop(_guard);
    let mut v = s.snapshot(c, &doc, ws);
    v["verification"] = receipt;
    v["entryId"] = id.into();
    Response::json(200, v)
}

fn preview(c: &Context, uri: &str) -> Option<String> {
    let url = url::Url::parse(uri).ok()?;
    let host = url.host_str()?;
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !(host.ends_with(".figma.com")
            || host.ends_with(".figmausercontent.com")
            || (host.starts_with("figma-") && host.ends_with(".amazonaws.com")))
    {
        return None;
    }
    // Signed render URLs must never receive the personal token.
    let r = oauth::request(c, "GET", uri, BTreeMap::new(), vec![], 15000, "remote_api").ok()?;
    (r.status == 200 && r.body.starts_with(b"\x89PNG\r\n\x1a\n"))
        .then(|| format!("data:image/png;base64,{}", STANDARD.encode(&r.body)))
}
pub(super) fn frame(c: &Context, b: &Value) -> Response {
    let Some(token) = secret(b) else {
        return Response::error(400, "invalid_token");
    };
    let key = text(&b["fileKey"]);
    let node = text(&b["nodeId"]);
    if key.is_empty()
        || key.len() > 128
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        || node.len() > 48
        || node.split(':').count() != 2
        || node
            .split(':')
            .any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()))
    {
        return Response::error(400, "invalid_frame");
    }
    let read = |path: String| {
        get(
            c,
            &format!("https://api.figma.com/v1/{path}"),
            "X-Figma-Token",
            token,
        )
    };
    let data = match read(format!("files/{key}/nodes?ids={node}&depth=1")) {
        Ok(v) => v,
        Err(e) => return failed(e),
    };
    let d = &data["nodes"][node]["document"];
    if !d["name"].is_string() {
        return failed(404);
    }
    let bounds = &d["absoluteBoundingBox"];
    let layers = d["children"]
        .as_array()
        .into_iter()
        .flatten()
        .take(40)
        .map(|child| short(text(&child["name"]), 120))
        .collect::<Vec<_>>();
    let comments=read(format!("files/{key}/comments")).ok().and_then(|v|{
        Some(v["comments"].as_array()?.iter().filter(|r|r["client_meta"]["node_id"]==node && r["resolved_at"].is_null())
             .take(20).map(|r|json!({"author":short(text(&r["user"]["handle"]),80),"message":short(text(&r["message"]),500)})).collect::<Vec<_>>())
    });
    let image = read(format!("images/{key}?ids={node}&format=png&scale=0.5"))
        .ok()
        .and_then(|v| preview(c, text(&v["images"][node])));
    Response::json(
        200,
        json!({"ok":true,"frame":{"name":short(text(&d["name"]),180),"width":bounds["width"].as_f64(),"height":bounds["height"].as_f64(),"layers":layers,"comments":comments,"image":image}}),
    )
}

pub(super) fn git_manager(_c: &Context) -> Option<PathBuf> {
    #[cfg(test)]
    {
        _c.env("FN2_TEST_GIT_MANAGER").map(PathBuf::from)
    }
    #[cfg(not(test))]
    {
        codevalanche_platform::git_for_windows_manager().map(PathBuf::from)
    }
}

/// The person's Git login lives with Git Credential Manager. GitHub MCP has
/// its own access token and never passes through this command.
pub(super) fn sign_in_git(
    s: &Services,
    c: &Context,
    b: &Value,
    ws: Option<&str>,
    gone: Option<Arc<std::sync::atomic::AtomicBool>>,
) -> Response {
    if b.as_object().is_none_or(|fields| {
        fields
            .keys()
            .any(|k| !matches!(k.as_str(), "action" | "workspaceId"))
    }) {
        return Response::error(400, "plugins_body_invalid");
    }
    let lock = lock_for(c.user_data.join(".git-manager-login"));
    let Ok(_guard) = lock.try_lock() else {
        return Response::error(409, "login_busy");
    };
    let Some(exe) = git_manager(c) else {
        return Response::error(409, "login_unavailable");
    };
    let Ok(manager) = crate::accounts::process::NativeExecutable::leased(exe) else {
        return Response::error(409, "login_unavailable");
    };
    let Some(directory) = manager.path.parent().filter(|dir| dir.is_absolute()) else {
        return Response::error(409, "login_unavailable");
    };
    let mut command = manager.base_command();
    command
        .current_dir(directory)
        .env_clear()
        .args(["github", "login", "--browser"]);
    for key in [
        "SystemRoot",
        "WINDIR",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "ProgramData",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramW6432",
        "COMSPEC",
        "HOMEDRIVE",
        "HOMEPATH",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    // Browser authentication is user-initiated. Do not import any Git
    // configuration from the workspace or a caller-provided environment.
    command
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", codevalanche_platform::NULL_DEVICE)
        .env("GCM_CREDENTIAL_STORE", "wincredman")
        .env("GIT_CEILING_DIRECTORIES", directory);
    let cancel = gone.unwrap_or_default();
    let result = codevalanche_platform::bounded_exchange::run_with_input(
        &mut command,
        &[],
        std::time::Duration::from_secs(180),
        65536,
        &cancel,
    );
    if !result.is_ok_and(|o| o.success)
        || cancel.load(std::sync::atomic::Ordering::Acquire)
        || !c.secret_authority_current()
    {
        return Response::error(409, "login_failed");
    }
    let Ok(doc) = registry::read(c) else {
        return Response::error(409, "plugins_unavailable");
    };
    let mut snapshot = s.snapshot(c, &doc, ws);
    snapshot["gitSignedIn"] = true.into();
    Response::json(200, snapshot)
}
