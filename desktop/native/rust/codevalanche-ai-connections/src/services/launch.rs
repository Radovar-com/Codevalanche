use super::*;
use std::collections::BTreeSet;
pub(super) fn in_scope(e: &Value, root: Option<&str>) -> bool {
    let project = text(&e["projectPath"]);
    if project.is_empty() {
        return true;
    }
    let Some(root) = root else { return false };
    let norm = |v: &str| {
        let s = v.replace('\\', "/").trim_end_matches('/').to_owned();
        if s.as_bytes().get(1) == Some(&b':') || s.starts_with("//") {
            s.to_lowercase()
        } else {
            s
        }
    };
    let p = norm(project);
    let r = norm(root);
    r == p || r.starts_with(&(p + "/"))
}
fn key(e: &Value, h: &str) -> Option<String> {
    (e["origin"] == h)
        .then(|| text(&e["nativeKey"]).to_owned())
        .filter(|s| !s.is_empty())
}
fn addressable(s: &str) -> bool {
    !s.is_empty() && !s.chars().any(|c| ".=\r\n".contains(c))
}
fn plugin_key(e: &Value, h: &str) -> Option<String> {
    if e["kind"] != "plugin" || e["harnessManaged"] != true || e["origin"] != h {
        return None;
    }
    text(&e["id"])
        .strip_prefix(&format!("skill:{h}:"))
        .filter(|s| !s.is_empty() && !s.contains(['\r', '\n']))
        .map(str::to_owned)
}
fn allocate(base: String, names: &mut BTreeSet<String>) -> String {
    if names.insert(base.clone()) {
        return base;
    }
    let mut n = 2;
    loop {
        let s = format!("{base}_{n}");
        if names.insert(s.clone()) {
            return s;
        }
        n += 1
    }
}
fn toml_string(s: &str) -> String {
    serde_json::to_string(s)
        .expect("serializable string")
        .replace('\u{7f}', "\\u007f")
}
fn inline(m: &serde_json::Map<String, Value>) -> String {
    format!(
        "{{ {} }}",
        m.iter()
            .map(|(k, v)| format!(
                "{} = {}",
                if k.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
                {
                    k.clone()
                } else {
                    toml_string(k)
                },
                toml_string(text(v))
            ))
            .collect::<Vec<_>>()
            .join(", ")
    )
}
pub(crate) fn project(
    doc: &Value,
    h: &str,
    ws: Option<&str>,
    root: Option<&str>,
    home_keys: Option<&BTreeSet<String>>,
) -> Value {
    project_ordered(doc, h, ws, root, home_keys, None).0
}
/// The projection and the order the incumbent's `mcpServers` keys were
/// inserted in (this crate's maps are sorted; a launch file is written in
/// the incumbent's order).
fn project_ordered(
    doc: &Value,
    h: &str,
    ws: Option<&str>,
    root: Option<&str>,
    home_keys: Option<&BTreeSet<String>>,
    mut problems: Option<&mut serde_json::Map<String, Value>>,
) -> (Value, Vec<String>) {
    let rows = doc["entries"].as_array().unwrap();
    // If both imports name the exact same server, each agent owns its own
    // switch. A disabled native entry must not reappear under a suffixed alias.
    let native: BTreeMap<_, _> = rows
        .iter()
        .filter(|e| e["origin"] == h && e["kind"] == "mcp" && e["projectPath"].is_null())
        .map(|e| (text(&e["nativeKey"]), &e["mcp"]))
        .collect();
    let relevant = |e: &&Value| {
        if e["origin"] != h && matches!(text(&e["origin"]), "codex" | "claude-code")
            && e["kind"] == "mcp" && e["projectPath"].is_null()
            && native.get(text(&e["nativeKey"])).is_some_and(|other| **other == e["mcp"])
        {
            return false;
        }
        e["harnesses"]
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v == h))
            && in_scope(e, root)
    };
    let mut names = rows
        .iter()
        .filter(relevant)
        .filter_map(|e| key(e, h))
        .collect::<BTreeSet<_>>();
    let mut enabled = Vec::new();
    let mut servers = serde_json::Map::new();
    let mut dirs = Vec::new();
    let mut overrides = Vec::new();
    let mut config = serde_json::Map::new();
    let mut order = Vec::new();
    let mut env = serde_json::Map::new();
    let mut claims = BTreeMap::<String, String>::new();
    let mut refusals = Vec::new();
    let mut managed = Vec::new();
    let mut disabled = Vec::new();
    let mut count = 0;
    for e in rows.iter().filter(relevant) {
        if !registry::enabled(doc, e, ws) {
            if h == "claude-code" {
                if let Some(k) = plugin_key(e, h) {
                    disabled.push(k)
                }
                if e["kind"] == "mcp"
                    && ["codex", "claude-code"].contains(&text(&e["origin"]))
                    && doc["claudeMcpAuthority"] != true
                {
                    managed.push(e["id"].clone())
                }
            }
            continue;
        }
        if e["kind"] == "mcp" && !e["mcp"].is_null() {
            let m = &e["mcp"];
            let native = key(e, h);
            let name = if let Some(native) = native {
                if h == "codex" && !addressable(&native) {
                    managed.push(e["id"].clone());
                    continue;
                }
                native
            } else {
                // `resolveCodevalancheDesktopPluginCatalogLaunchName`: a directory
                // service only the harnesses' own clients may sign in to runs
                // under its catalog id, the name that sign-in is stored under.
                let catalog = (e["origin"] == "catalog" && e["catalogId"] == "figma").then(|| "figma".to_owned());
                let base = if let Some(catalog) = catalog {
                    catalog
                } else if h == "codex" {
                    text(&e["name"])
                        .chars()
                        .map(|c| {
                            if c.is_ascii_alphanumeric() || "_-".contains(c) {
                                c
                            } else {
                                '_'
                            }
                        })
                        .collect()
                } else {
                    text(&e["name"]).trim().to_owned()
                };
                allocate(
                    if base.is_empty() {
                        "server".into()
                    } else {
                        base
                    },
                    &mut names,
                )
            };
            // Settings needs the actual allocated server name, including sanitization
            // and collision suffixes. Never include a command or secret in a status.
            if let Some(map) = problems.as_deref_mut() {
                let signal = crate::plugin_mcp_health::observed(h, &name)
                    .map(|(issue, at)| json!({"issue":issue, "at":at}))
                    .unwrap_or(Value::Null);
                map.insert(text(&e["id"]).to_owned(), signal);
            }
            if h == "claude-code" {
                let mut server = if m["type"] == "http" {
                    json!({"type":"http","url":m["url"]})
                } else {
                    json!({"command":m["command"],"args":m["args"]})
                };
                for part in ["env", "headers"] {
                    if m[part].as_object().is_some_and(|v| !v.is_empty()) {
                        server[part] = m[part].clone()
                    }
                }
                order.push(name.clone());
                servers.insert(name, server);
                enabled.push(e["id"].clone());
                continue;
            }
            let mut row = serde_json::Map::new();
            let mut row_env = serde_json::Map::new();
            let mut row_over = vec![format!("mcp_servers.{name}.enabled=true")];
            row.insert(format!("mcp_servers.{name}.enabled"), true.into());
            let mut refusal = None;
            if m["type"] == "http" {
                row_over.push(format!(
                    "mcp_servers.{name}.url={}",
                    toml_string(text(&m["url"]))
                ));
                row.insert(format!("mcp_servers.{name}.url"), m["url"].clone());
                let mut refs = serde_json::Map::new();
                for (k, v) in m["headers"].as_object().unwrap() {
                    count += 1;
                    let frag = k
                        .chars()
                        .map(|c| {
                            if c.is_ascii_alphanumeric() {
                                c.to_ascii_uppercase()
                            } else {
                                '_'
                            }
                        })
                        .collect::<String>()
                        .trim_matches('_')
                        .to_owned();
                    let var = format!(
                        "CODEVALANCHE_MCP_SECRET_H{count}_{}",
                        if frag.is_empty() { "X" } else { &frag }
                    );
                    refs.insert(k.clone(), var.clone().into());
                    row_env.insert(var, v.clone());
                }
                if !refs.is_empty() {
                    row_over.push(format!(
                        "mcp_servers.{name}.env_http_headers={}",
                        inline(&refs)
                    ));
                    row.insert(
                        format!("mcp_servers.{name}.env_http_headers"),
                        Value::Object(refs),
                    );
                }
            } else {
                row_over.push(format!(
                    "mcp_servers.{name}.command={}",
                    toml_string(text(&m["command"]))
                ));
                row_over.push(format!(
                    "mcp_servers.{name}.args=[{}]",
                    m["args"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|v| toml_string(text(v)))
                        .collect::<Vec<_>>()
                        .join(", ")
                ));
                row.insert(format!("mcp_servers.{name}.command"), m["command"].clone());
                row.insert(format!("mcp_servers.{name}.args"), m["args"].clone());
                let mut keys = Vec::new();
                for (k, v) in m["env"].as_object().unwrap() {
                    let identity = k.to_uppercase();
                    let valid = k
                        .chars()
                        .next()
                        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
                        && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
                    let reason = if !valid {
                        Some("mcp_env_key_invalid")
                    } else if [
                        "PATH",
                        "PATHEXT",
                        "CODEX_HOME",
                        "CODEX_API_KEY",
                        "OPENAI_API_KEY",
                        "OPENAI_BASE_URL",
                    ]
                    .contains(&identity.as_str())
                        || identity.starts_with("CODEVALANCHE_")
                    {
                        Some("mcp_env_key_reserved")
                    } else if claims.get(&identity).is_some_and(|s| s != text(v)) {
                        Some("mcp_env_key_conflict")
                    } else {
                        None
                    };
                    if let Some(reason) = reason {
                        refusal = Some(
                            json!({"entryId":e["id"],"serverName":name,"envKey":k,"reason":reason}),
                        );
                        break;
                    }
                    keys.push(k.clone());
                    row_env.insert(k.clone(), v.clone());
                }
                if refusal.is_none() && !keys.is_empty() {
                    row_over.push(format!(
                        "mcp_servers.{name}.env_vars=[{}]",
                        keys.iter()
                            .map(|s| toml_string(s))
                            .collect::<Vec<_>>()
                            .join(", ")
                    ));
                    row.insert(format!("mcp_servers.{name}.env_vars"), json!(keys));
                }
            }
            if let Some(refusal) = refusal {
                if let Some(map) = problems.as_deref_mut() {
                    map.insert(text(&e["id"]).to_owned(), json!({"issue":"failed"}));
                }
                refusals.push(refusal);
                continue;
            }
            enabled.push(e["id"].clone());
            overrides.extend(row_over);
            config.extend(row);
            for (k, v) in row_env {
                claims.insert(k.to_uppercase(), text(&v).into());
                env.insert(k, v);
            }
        } else if e["kind"] == "plugin"
            && h == "claude-code"
            && e["pluginDir"].is_string()
            && e["harnessManaged"] != true
        {
            enabled.push(e["id"].clone());
            dirs.push(e["pluginDir"].clone())
        }
    }
    if h == "codex" {
        for e in rows
            .iter()
            .filter(relevant)
            .filter(|e| !registry::enabled(doc, e, ws))
        {
            if let Some(k) = key(e, h) {
                if home_keys.is_some_and(|keys| !keys.contains(&k)) {
                    continue;
                }
                if !addressable(&k) {
                    managed.push(e["id"].clone());
                    continue;
                }
                overrides.push(format!("mcp_servers.{k}.enabled=false"));
                config.insert(format!("mcp_servers.{k}.enabled"), false.into());
            }
        }
        for e in rows
            .iter()
            .filter(relevant)
            .filter(|e| !registry::enabled(doc, e, ws))
        {
            if let Some(k) = plugin_key(e, h) {
                if !addressable(&k) {
                    managed.push(e["id"].clone());
                    continue;
                }
                overrides.push(format!("plugins.{k}.enabled=false"));
                config.insert(format!("plugins.{k}.enabled"), false.into());
            }
        }
    }
    (json!({"harness":h,"enabledEntryIds":enabled,"mcpServers":servers,"pluginDirs":dirs,"strictMcp":h=="claude-code"&&doc["claudeMcpAuthority"]==true,"codexConfigOverrides":overrides,"codexThreadConfig":config,"codexSecretEnv":env,"codexSecretRefusals":refusals,"harnessManagedEntryIds":managed,"claudeDisabledPluginKeys":disabled}), order)
}
/// `project` with `mcpServerOrder`: the server names in insertion order.
fn project_with_order(
    doc: &Value,
    h: &str,
    ws: Option<&str>,
    root: Option<&str>,
    home_keys: Option<&BTreeSet<String>>,
) -> Value {
    let (mut plan, order) = project_ordered(doc, h, ws, root, home_keys, None);
    plan["mcpServerOrder"] = json!(order);
    plan
}
pub(super) fn settings_plan(
    doc: &Value,
    h: &str,
    ws: Option<&str>,
    root: Option<&str>,
) -> (Value, serde_json::Map<String, Value>) {
    let mut problems = serde_json::Map::new();
    let (plan, _) = project_ordered(doc, h, ws, root, None, Some(&mut problems));
    // The Settings client needs membership only. Transport URLs, arguments and
    // Codex overrides can all contain private launch values.
    (json!({
        "harness": h,
        "enabledEntryIds": plan["enabledEntryIds"],
        "harnessManagedEntryIds": plan["harnessManagedEntryIds"],
        "strictMcp": plan["strictMcp"],
    }), problems)
}

impl Services {
    /// In-memory credential data for the native launch owner. This value is
    /// never serialized by an HTTP handler or sent through a Node adapter.
    pub fn resolve_launch_credentials(
        &self,
        c: &Context,
        doc: &Value,
        h: &str,
        ws: Option<&str>,
        root: Option<&str>,
    ) -> Value {
        let mut headers = serde_json::Map::new();
        let (mut connected, mut needs_sign_in, mut unavailable) = (0, 0, 0);
        for (cid, record) in oauth::read_store(c).unwrap_or_default() {
            if cid == "supabase" {
                continue;
            }
            let Some(entry) = doc["entries"]
                .as_array()
                .and_then(|a| a.iter().find(|e| e["id"] == record["entryId"]))
            else {
                continue;
            };
            if entry["kind"] != "mcp"
                || entry["mcp"]["type"] != "http"
                || !in_scope(entry, root)
                || !entry["harnesses"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|v| v == h))
                || !registry::enabled(doc, entry, ws)
                || !oauth::same_resource(text(&entry["mcp"]["url"]), text(&record["resourceUrl"]))
            {
                continue;
            }
            let lock = oauth::connector_lock(c, &cid);
            let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
            let current = oauth::read_store(c).ok().and_then(|mut r| r.remove(&cid));
            if current.as_ref().is_none_or(|r| {
                r["entryId"] != record["entryId"]
                    || !oauth::same_resource(text(&entry["mcp"]["url"]), text(&r["resourceUrl"]))
            }) {
                continue;
            }
            match self.access_token_locked(c, &cid) {
                Ok(token) => {
                    headers.insert(
                        text(&entry["id"]).into(),
                        json!({"Authorization":format!("Bearer {token}")}),
                    );
                    connected += 1
                }
                Err(e) if e == "needs_sign_in" => needs_sign_in += 1,
                Err(_) => unavailable += 1,
            }
        }
        json!({"headersByEntryId":headers,"connected":connected,"needsSignIn":needs_sign_in,"unavailable":unavailable})
    }
    pub fn apply_launch_credentials(&self, document: &Value, credentials: &Value) -> Value {
        let mut doc = document.clone();
        for entry in doc["entries"].as_array_mut().into_iter().flatten() {
            if entry["mcp"]["type"] != "http" {
                continue;
            }
            let Some(headers) = credentials["headersByEntryId"][text(&entry["id"])].as_object()
            else {
                continue;
            };
            let Some(target) = entry["mcp"]["headers"].as_object_mut() else {
                continue;
            };
            target.retain(|key, _| !headers.keys().any(|h| h.eq_ignore_ascii_case(key)));
            target.extend(headers.clone());
        }
        doc
    }
    pub fn prepare_launch(
        &self,
        c: &Context,
        h: &str,
        ws: Option<&str>,
        root: Option<&str>,
        home_keys: Option<&BTreeSet<String>>,
    ) -> Result<Value, String> {
        if !["codex", "claude-code"].contains(&h) {
            return Err("harness_invalid".into());
        }
        let document = registry::read(c)?;
        let credentials = self.resolve_launch_credentials(c, &document, h, ws, root);
        let doc = self.apply_launch_credentials(&document, &credentials);
        Ok(project(&doc, h, ws, root, home_keys))
    }
    /// `prepareCodevalancheDesktopPluginLaunchArgs`'s plan for one run, and
    /// the connected-service counts: the stored policy read (a policy that
    /// cannot be read authorizes nothing and travels as `refusal`), each
    /// connected, enabled connector row's `Authorization` header in memory
    /// only (and only when the launch has a private channel for it: Codex
    /// always, Claude Code when its `mcp.json` goes to the profile's private
    /// directory), then the projection.
    pub fn launch_plan(
        &self,
        c: &Context,
        h: &str,
        ws: Option<&str>,
        root: Option<&str>,
        home_keys: Option<&BTreeSet<String>>,
        private_channel: bool,
    ) -> Result<Value, String> {
        if !["codex", "claude-code"].contains(&h) {
            return Err("harness_invalid".into());
        }
        let none = json!({"connected":0,"needsSignIn":0,"unavailable":0});
        let document = match registry::read(c) {
            Ok(document) => document,
            Err(refusal) if refusal.starts_with("plugin_policy_") => {
                return Ok(json!({"plan":refused_plan(h, &refusal),"connectors":none}))
            }
            Err(error) => return Err(error),
        };
        if !private_channel {
            // A token-backed catalog connection is never projected to a public
            // channel, even if its authorization header is in the sealed registry.
            let mut public = document;
            if let Some(entries) = public["entries"].as_array_mut() {
                entries.retain(|e| !(e["origin"]=="catalog" && e["catalogId"]=="github"
                    && e["mcp"]["headers"]["Authorization"].is_string()));
            }
            return Ok(json!({"plan":project_with_order(&public, h, ws, root, home_keys),"connectors":none}));
        }
        let credentials = self.resolve_launch_credentials(c, &document, h, ws, root);
        let doc = self.apply_launch_credentials(&document, &credentials);
        let connectors = json!({"connected":credentials["connected"],"needsSignIn":credentials["needsSignIn"],"unavailable":credentials["unavailable"]});
        Ok(json!({"plan":project_with_order(&doc, h, ws, root, home_keys),"connectors":connectors}))
    }
    pub fn codex_cli_args(&self, plan: &Value) -> Value {
        let mut args = Vec::new();
        for v in plan["codexConfigOverrides"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let s = text(v);
            if s.starts_with("plugins.")
                && s.ends_with(".enabled=false")
                && addressable(
                    s.trim_start_matches("plugins.")
                        .trim_end_matches(".enabled=false"),
                )
            {
                args.push(json!("-c"));
                args.push(v.clone())
            }
        }
        args.into()
    }
}

/// The plan of a launch whose stored policy could not be read (fail closed):
/// nothing named, nothing added, and the reason with it.
pub(crate) fn refused_plan(h: &str, refusal: &str) -> Value {
    json!({"harness":h,"enabledEntryIds":[],"mcpServers":{},"pluginDirs":[],"strictMcp":false,"codexConfigOverrides":[],"codexSecretEnv":{},"codexSecretRefusals":[],"harnessManagedEntryIds":[],"refusal":refusal})
}
/// `projectCodevalancheDesktopPluginLaunch` over an already normalized
/// document (`policyRefusal` given: the closed plan), with `mcpServerOrder`.
pub fn project_launch(
    doc: &Value,
    h: &str,
    ws: Option<&str>,
    root: Option<&str>,
    home_keys: Option<&BTreeSet<String>>,
    policy_refusal: Option<&str>,
) -> Value {
    match policy_refusal {
        Some(refusal) => refused_plan(h, refusal),
        None => project_with_order(doc, h, ws, root, home_keys),
    }
}
/// `normalizeCodevalancheDesktopPluginRegistryDocument`.
pub fn normalize_registry(doc: Value) -> Value {
    registry::normalize(doc)
}
/// `readCodevalancheDesktopCodexHomeMcpServerKeys`: the `mcp_servers.<key>`
/// tables `<home>/config.toml` defines (none when it cannot be read).
pub fn codex_home_mcp_server_keys(home: &Path) -> BTreeSet<String> {
    let file = home.join("config.toml");
    let Some(contents) = crate::storage::read_bytes(&file, 4 * 1024 * 1024)
        .ok()
        .flatten()
        .and_then(|b| String::from_utf8(b).ok())
    else {
        return BTreeSet::new();
    };
    codex_toml_mcp_server_keys(&contents)
}
/// The same keys, from the text of a `config.toml`.
pub fn codex_toml_mcp_server_keys(contents: &str) -> BTreeSet<String> {
    let (parsed, _) = super::import::parse_toml_value(contents, Path::new("config.toml"));
    parsed
        .get("mcp_servers")
        .and_then(|t| t.as_table())
        .map(|servers| {
            servers
                .iter()
                .filter(|(_, v)| v.is_table())
                .map(|(k, _)| k.clone())
                .collect()
        })
        .unwrap_or_default()
}
