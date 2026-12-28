include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));

/// The folder and the environment of one case, as the oracle laid them out.
fn stage(root: &Path) -> BTreeMap<String, String> {
    let (user, home, tools) = (root.join("user"), root.join("home"), root.join("tools"));
    for dir in [&user, &home, &tools] {
        fs::create_dir_all(dir).unwrap();
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).unwrap();
    }
    for cli in ["codex", "claude", "kimi-bin.sh"] {
        fs::write(tools.join(cli), SH).unwrap();
        fs::set_permissions(tools.join(cli), fs::Permissions::from_mode(0o755)).unwrap();
    }
    let show = |path: PathBuf| path.display().to_string();
    [
        ("HOME", show(home)),
        ("PATH", "/usr/bin:/bin".to_owned()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", show(user)),
        ("CODEVALANCHE_CLAUDE_CLI_PATH", show(tools.join("claude"))),
        ("CODEVALANCHE_DESKTOP_CLAUDE_VERIFICATION_PATH", show(tools.join("claude-auth-verification.json"))),
        ("CODEVALANCHE_ZCODE_CLI_PATH", show(tools.join("zcode.cjs"))),
        ("CODEVALANCHE_ZCODE_PROVIDER_CONFIG_PATH", show(root.join("user/zcode-config.json"))),
        ("FN2_CODEX_EXECUTABLE", show(tools.join("codex"))),
    ]
    .into_iter()
    .map(|(name, value)| (name.to_owned(), value))
    .collect()
}

/// One recorded request, answered by the native owner in the fixture's words.
fn request(owner: &AiConnections, ctx: &Context, path: &str, call: &Value, labels: &mut Labels) -> Value {
    let payload = labels.resolve(call[1].as_str().unwrap());
    let method = call[0].as_str().unwrap().to_uppercase();
    let (query, body) = if method == "POST" { ("", payload.as_str()) } else { (payload.as_str(), "") };
    let (_, tenant, user) = SESSIONS.iter().find(|s| s.0 == call[2].as_str().unwrap()).unwrap();
    let wire = WireRequest { method: &method, path, raw_query: query, headers: &[], body: body.as_bytes() };
    let response = owner.flow_route(ctx, &wire, &crate::flows::common::session_key(tenant, user));
    let raw = String::from_utf8(response.body).unwrap();
    labels.learn(&payload, &raw);
    json!({
        "status": response.status,
        "contentType": response.headers.get("content-type"),
        "cacheControl": response.headers.get("cache-control"),
        "body": labels.label(&raw),
    })
}

/// The answer to `call`. While the record of a CLI that has just ended is being saved, the owner
/// says `pending` and the screen asks again; Node answered only after the save. The same flow is
/// then read until it says what Node said.
fn answered(owner: &AiConnections, ctx: &Context, path: &str, call: &Value, labels: &mut Labels, frozen: &Value) -> Value {
    let first = request(owner, ctx, path, call, labels);
    let body: Value = serde_json::from_str(first["body"].as_str().unwrap()).unwrap_or_default();
    let flow = if body["setup"].is_object() { &body["setup"] } else { &body["flow"] };
    if first == *frozen || call[0] != "post" || flow["state"] != "pending" || !flow["error"].is_null() {
        return first;
    }
    let raw = |label: &str| match label.strip_prefix("$FLOW").or(label.strip_prefix("$CONN")).and_then(|n| n.parse::<usize>().ok()) {
        Some(n) => if label.starts_with("$FLOW") { labels.flows[n - 1].clone() } else { labels.conns[n - 1].clone() },
        None => label.to_owned(),
    };
    let query = format!("flowId={}&configuredConnectionId={}", raw(flow["flowId"].as_str().unwrap()), raw(flow["configuredConnectionId"].as_str().unwrap()));
    let read = json!(["get", query, call[2]]);
    let again = settled(frozen, labels, |labels| request(owner, ctx, path, &read, labels));
    if again == *frozen { again } else { first }
}

/// Polls `read` until it is what Node left, or until it has clearly settled on something else:
/// the owner's child processes and watchers finish in their own time.
/// Each look labels from the same start: a name seen only half-way must not take a number.
fn settled(frozen: &Value, labels: &mut Labels, read: impl Fn(&mut Labels) -> Value) -> Value {
    let started = std::time::Instant::now();
    loop {
        let mut looked = labels.clone();
        let native = read(&mut looked);
        if native == *frozen || started.elapsed() > Duration::from_secs(4) {
            *labels = looked;
            return native;
        }
        std::thread::park_timeout(Duration::from_millis(10));
    }
}

/// Of the homes in a CLI's environment only its own is compared. Node also left it the
/// homes of the other CLIs and the app's own name for the Codex home; no CLI reads those,
/// and the native launch does not hand them over.
fn own_homes(mut left: Value) -> Value {
    for call in left["calls"].as_array_mut().into_iter().flatten() {
        let own = match call["cli"].as_str() {
            Some("codex") => "CODEX_HOME",
            Some("claude") => "CLAUDE_CONFIG_DIR",
            _ => "KIMI_CODE_HOME",
        };
        call["env"].as_object_mut().unwrap().retain(|name, _| name == own || name == "HOME");
    }
    left
}
