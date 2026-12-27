use super::*;
use crate::storage::{read_bytes, read_json, write_bytes_atomic, write_json_atomic};
use unicode_normalization::UnicodeNormalization;
pub(crate) const FORMAT: &str = "codevalanche.plugin-registry/1";
/// How long the page's question "is the save waiting for the keyring to be
/// unlocked?" may stay open: past the keyring's own answer time (5 s), well
/// short of the person's unlock time (90 s), after which the save has ended.
const KEYRING_PROMPT_WAIT: std::time::Duration = std::time::Duration::from_secs(30);
pub(crate) fn path(c: &Context) -> PathBuf {
    c.env("CODEVALANCHE_DESKTOP_SETTINGS_PATH")
        .map(Path::new)
        .filter(|p| p.is_absolute())
        .and_then(Path::parent)
        .unwrap_or(&c.user_data)
        .join("plugins-registry.json")
}
fn private(c: &Context) -> PathBuf {
    c.user_data.join("harness-private/plugin-secrets.json")
}
const DOCUMENT_LIMIT: usize = 32 * 1024 * 1024;
// Two existing documents, base64, then the existing ciphertext envelope. This
// bound accommodates both original 32-MiB documents without lowering their limit.
const JOURNAL_LIMIT: usize = 128 * 1024 * 1024;
#[cfg(test)]
thread_local! {
    pub(crate) static TRANSACTION_OBSERVER: std::cell::RefCell<Option<Box<dyn Fn(&str)>>> = std::cell::RefCell::new(None);
}
fn transaction_checkpoint(_phase: &str) {
    #[cfg(test)]
    TRANSACTION_OBSERVER.with(|observer| {
        if let Some(observer) = observer.borrow().as_ref() {
            observer(_phase);
        }
    });
}
fn transaction(c: &Context) -> PathBuf {
    c.user_data
        .join("harness-private/plugin-registry-transaction.json")
}
fn remove_durable(file: &Path, limit: usize) -> Result<(), String> {
    read_bytes(file, limit)?;
    match std::fs::remove_file(file) {
        Ok(()) => {
            #[cfg(unix)]
            std::fs::File::open(file.parent().ok_or("profile_path_invalid")?)
                .and_then(|directory| directory.sync_all())
                .map_err(|_| "profile_write_failed")?;
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("profile_write_failed".into()),
    }
}
fn restore(file: &Path, bytes: Option<&[u8]>) -> Result<(), String> {
    // An unchanged public file may be readable while Windows denies replacement.
    // Avoid rewriting it during rollback; exact bytes are already the desired state.
    if read_bytes(file, DOCUMENT_LIMIT)?.as_deref() == bytes {
        return Ok(());
    }
    match bytes {
        Some(bytes) => write_bytes_atomic(file, bytes),
        None => remove_durable(file, DOCUMENT_LIMIT),
    }
}
/// The undo record is durable before either filename changes. Its removal is
/// the commit point. Reopening an interrupted transaction restores the old pair,
/// even if both replacements completed before the process stopped. The original
/// public/private filenames and their schemas remain unchanged.
fn recover_locked(c: &Context) -> Result<(), String> {
    let Some(bytes) = read_bytes(&transaction(c), JOURNAL_LIMIT)? else {
        return Ok(());
    };
    let journal: Value =
        crate::json_compat::from_slice(&bytes).map_err(|_| "plugin_policy_unreadable")?;
    if journal["format"] != "codevalanche.plugin-registry-transaction/1" {
        return Err("plugin_policy_unreadable".into());
    }
    let payload = open(c, &journal["undo"]).map_err(|_| "plugin_policy_unreadable")?;
    let undo: Value =
        crate::json_compat::from_str(&payload).map_err(|_| "plugin_policy_unreadable")?;
    if undo["registryPath"].as_str() != path(c).to_str() {
        return Err("plugin_policy_unreadable".into());
    }
    let decode = |v: &Value| -> Result<Option<Vec<u8>>, String> {
        if v.is_null() {
            return Ok(None);
        }
        let bytes = STANDARD
            .decode(v.as_str().ok_or("plugin_policy_unreadable")?)
            .map_err(|_| "plugin_policy_unreadable")?;
        if bytes.len() > DOCUMENT_LIMIT {
            return Err("plugin_policy_unreadable".into());
        }
        Ok(Some(bytes))
    };
    let public = decode(undo.get("public").ok_or("plugin_policy_unreadable")?)?;
    let secret = decode(undo.get("private").ok_or("plugin_policy_unreadable")?)?;
    // Validate the entire journal before touching either destination. The paths
    // are derived from Context, never taken from the journal as write authority.
    restore(&private(c), secret.as_deref())?;
    restore(&path(c), public.as_deref())?;
    remove_durable(&transaction(c), JOURNAL_LIMIT)
}
pub(crate) fn canonical(name: &str) -> String {
    name.nfc().collect::<String>().to_lowercase()
}
pub(crate) fn valid_id(id: &str) -> bool {
    let Some((prefix, rest)) = id.split_once(':') else {
        return false;
    };
    !prefix.is_empty()
        && prefix.bytes().all(|b| b.is_ascii_lowercase())
        && !rest.is_empty()
        && rest.len() <= 200
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._@:/\\ -".contains(&b))
}
pub(crate) fn transport(v: &Value) -> Option<Value> {
    let m = v.as_object()?;
    fn bounded(v: &Value, max: usize) -> bool {
        v.as_str()
            .is_some_and(|s| s.encode_utf16().count() <= max && !s.contains('\0'))
    }
    fn record(v: Option<&Value>) -> Option<Value> {
        let Some(v) = v else { return Some(json!({})) };
        let m = v.as_object()?;
        if m.len() > 128 {
            return None;
        };
        let mut size = 0;
        for (k, v) in m {
            if k.encode_utf16().count() > 256 || !bounded(v, 65536) {
                return None;
            }
            size += k.encode_utf16().count() + v.as_str()?.encode_utf16().count()
        }
        if size > 262144 {
            None
        } else {
            Some(v.clone())
        }
    }
    let t = text(&v["type"]);
    if ["http", "sse"].contains(&t) || t.is_empty() && v["url"].is_string() {
        if !bounded(&v["url"], 8192) {
            return None;
        }
        let url = text(&v["url"]).trim();
        let parsed = url::Url::parse(url).ok()?;
        if !["http", "https"].contains(&parsed.scheme()) {
            return None;
        }
        return Some(json!({"type":"http","url":url,"headers":record(m.get("headers"))?}));
    }
    if !t.is_empty() && t != "stdio"
        || !bounded(&v["command"], 4096)
        || text(&v["command"]).trim().is_empty()
    {
        return None;
    }
    let empty_args = json!([]);
    let args = m.get("args").unwrap_or(&empty_args);
    let a = args.as_array()?;
    if a.len() > 256
        || a.iter().any(|v| !bounded(v, 65536))
        || a.iter()
            .map(|v| text(v).encode_utf16().count())
            .sum::<usize>()
            > 262144
    {
        return None;
    }
    Some(
        json!({"type":"stdio","command":text(&v["command"]).trim(),"args":args,"env":record(m.get("env"))?}),
    )
}
pub(crate) fn defaults() -> Value {
    let entries=[("computer-use","Computer Use","Codevalanche's own screen and input control for approved application windows.",json!(["computer_use"])),("browser","Browser","Open pages in the built-in browser and work in them: inspect DOM, click, type, and capture supported screenshots. The first time the agent opens a site, it asks you in the conversation.",json!(["browser_list_tabs","browser_open","browser_snapshot","browser_click","browser_type"]))].into_iter().map(|(id,name,description,tools)|json!({"id":format!("builtin:{id}"),"kind":"builtin","name":name,"nativeKey":null,"description":description,"origin":"codevalanche","sourceLabel":"Codevalanche","catalogId":id,"iconId":id,"enabled":true,"harnessManaged":true,"harnesses":["codevalanche","claude-code","codex"],"mcp":null,"pluginDir":null,"builtinToolNames":tools,"addedAt":"2026-09-05T00:00:00.000Z","updatedAt":"2026-09-05T00:00:00.000Z"})).collect::<Vec<_>>();
    json!({"format":FORMAT,"entries":entries,"workspaceOverrides":{},"claudeMcpAuthority":false,"imports":{"claudeCode":null,"codex":null}})
}
pub(crate) fn normalize(v: Value) -> Value {
    let v = crate::json_compat::ValueGuard::new(v);
    let mut out = defaults();
    let mut entries = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for raw in v["entries"].as_array().into_iter().flatten() {
        let id = text(&raw["id"]);
        let origin = text(&raw["origin"]);
        let mut kind = text(&raw["kind"]);
        if kind == "skill"
            && raw["skillDir"].is_null()
            && (!raw["pluginDir"].is_null()
                || !raw["catalogId"].is_null()
                || raw["harnessManaged"] == true && !text(&raw["sourceLabel"]).contains("/skills"))
        {
            kind = "plugin"
        }
        if !valid_id(id)
            || seen.contains(id)
            || !["mcp", "plugin", "builtin"].contains(&kind)
            || !["claude-code", "codex", "catalog", "user", "codevalanche"].contains(&origin)
            || text(&raw["name"]).trim().is_empty()
        {
            continue;
        }
        let mcp = if kind == "mcp" {
            let Some(m) = transport(&raw["mcp"]) else {
                continue;
            };
            m
        } else {
            Value::Null
        };
        let native = if kind == "mcp" && ["codex", "claude-code"].contains(&origin) {
            raw["nativeKey"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| {
                    id.strip_prefix(&format!("mcp:{origin}:"))
                        .map(str::to_owned)
                })
                .map(Value::String)
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        let description = short(text(&raw["description"]).trim(), 400);
        let mut project = raw["projectPath"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .map(|s| Value::String(s.trim().into()))
            .unwrap_or(Value::Null);
        if kind != "mcp" || origin != "claude-code" {
            project = Value::Null
        } else if raw.get("projectPath").is_none() && absolute(&description) {
            project = description.clone().into()
        }
        let mut harnesses = raw["harnesses"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|v| ["claude-code", "codex", "codevalanche"].contains(&text(v)))
            .cloned()
            .collect::<Vec<_>>();
        harnesses.dedup();
        if !project.is_null() {
            harnesses = vec![json!("claude-code")]
        } else if harnesses.is_empty() {
            harnesses = vec![json!("claude-code"), json!("codex")]
        }
        let mut row = json!({"id":id,"kind":kind,"name":short(text(&raw["name"]).trim(),120).trim_end(),"nativeKey":native,"description":description,"origin":origin,"sourceLabel":short(text(&raw["sourceLabel"]).trim(),80),"catalogId":raw["catalogId"].as_str().filter(|s|!s.trim().is_empty()).map(str::trim),"iconId":raw["iconId"].as_str().filter(|s|!s.trim().is_empty()).unwrap_or("generic").trim(),"enabled":raw["enabled"]==true,"harnessManaged":raw["harnessManaged"]==true,"harnesses":harnesses,"mcp":mcp,"pluginDir":raw["pluginDir"].as_str().filter(|s|!s.trim().is_empty()),"builtinToolNames":raw["builtinToolNames"].as_array().map(|a|a.iter().filter(|v|v.is_string()).cloned().collect::<Vec<_>>()).unwrap_or_default(),"addedAt":raw["addedAt"].as_str().unwrap_or("1970-01-01T00:00:00.000Z"),"updatedAt":raw["updatedAt"].as_str().unwrap_or("1970-01-01T00:00:00.000Z"),"projectPath":project});
        if raw["privateLaunchValues"] == true && kind == "mcp" {
            row["privateLaunchValues"] = true.into()
        }
        if text(&raw["manifestRevision"]).len() == 64
            && text(&raw["manifestRevision"])
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            row["manifestRevision"] = raw["manifestRevision"].clone()
        }
        seen.insert(id.to_owned());
        entries.push(row);
    }
    for builtin in out["entries"].as_array().into_iter().flatten() {
        if let Some(row) = entries.iter_mut().find(|e| e["id"] == builtin["id"]) {
            let enabled = row["enabled"].clone();
            let updated = row["updatedAt"].clone();
            *row = builtin.clone();
            row["enabled"] = enabled;
            row["updatedAt"] = updated
        } else {
            entries.push(builtin.clone())
        }
    }
    let mut overrides = serde_json::Map::new();
    if let Some(ws) = v["workspaceOverrides"].as_object() {
        for (k, o) in ws {
            if k.trim().is_empty() {
                continue;
            }
            let vals = o
                .as_object()
                .map(|o| {
                    o.iter()
                        .filter(|(id, v)| seen.contains(*id) && v.is_boolean())
                        .map(|(id, v)| (id.clone(), v.clone()))
                        .collect::<serde_json::Map<_, _>>()
                })
                .unwrap_or_default();
            if !vals.is_empty() {
                overrides.insert(k.clone(), Value::Object(vals));
            }
        }
    }
    out["entries"] = entries.into();
    out["workspaceOverrides"] = Value::Object(overrides);
    out["claudeMcpAuthority"] = json!(v["claudeMcpAuthority"] == true);
    if let Some(revision) = v["localMcpRevision"].as_str().filter(|s| uuid::Uuid::parse_str(s).is_ok()) {
        out["localMcpRevision"] = revision.into();
    }
    out["imports"] = json!({"claudeCode":v["imports"]["claudeCode"].as_str(),"codex":v["imports"]["codex"].as_str()});
    out
}
pub(crate) fn absolute(p: &str) -> bool {
    Path::new(p).is_absolute()
        || p.starts_with("\\\\")
        || p.as_bytes().get(1) == Some(&b':')
            && p.as_bytes()
                .get(2)
                .is_some_and(|b| [b'/', b'\\'].contains(b))
}
pub(crate) fn read(c: &Context) -> Result<Value, String> {
    let file = path(c);
    let lock = lock_for(&file);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    read_locked(c, true)
}
pub(crate) fn read_locked(c: &Context, migrate: bool) -> Result<Value, String> {
    recover_locked(c).map_err(|_| "plugin_policy_unreadable")?;
    let mut document = match read_json(&path(c)) {
        Ok(Some(v)) => {
            if !v.is_object() || v["format"] != FORMAT {
                return Err("plugin_policy_unauthorized".into());
            }
            normalize(v)
        }
        Ok(None) => return Ok(defaults()),
        Err(e) => {
            return Err(if e == "profile_document_invalid" {
                "plugin_policy_malformed"
            } else {
                "plugin_policy_unreadable"
            }
            .into())
        }
    };
    let public_has = document["entries"].as_array().unwrap().iter().any(|e| {
        !e["mcp"].is_null()
            && ((e["mcp"]["type"] == "http"
                || e["mcp"]["args"].as_array().is_some_and(|a| !a.is_empty()))
                && e["privateLaunchValues"] != true
                || ["env", "headers"].iter().any(|p| {
                    e["mcp"][p]
                        .as_object()
                        .is_some_and(|m| m.values().any(|v| !text(v).is_empty()))
                }))
    });
    let secret = read_json(&private(c)).map_err(|e| {
        if e == "profile_document_invalid" {
            "plugin_policy_malformed"
        } else {
            "plugin_policy_unreadable"
        }
    })?;
    let mut plaintext = false;
    if let Some(mut s) = secret {
        if s["format"] != "codevalanche.plugin-secrets/1" {
            return Err("plugin_policy_malformed".into());
        }
        if let Some(entries) = s["entries"].as_object_mut() {
            for value in entries.values_mut() {
                for part in ["headers", "env", "launch"] {
                    if let Some(map) = value[part].as_object_mut() {
                        for value in map.values_mut() {
                            if value.as_str().is_some_and(|s| !s.is_empty()) {
                                plaintext = true
                            }
                            *value = Value::String(
                                open(c, value).map_err(|_| "plugin_policy_unreadable")?,
                            );
                        }
                    }
                }
            }
        }
        for row in document["entries"].as_array_mut().unwrap() {
            if row["mcp"].is_null() {
                continue;
            }
            let id = text(&row["id"]).to_owned();
            let stored = &s["entries"][&id];
            let private = row["privateLaunchValues"] == true;
            if private {
                if row["mcp"]["type"] == "http" {
                    let url = text(&stored["launch"]["url"]);
                    if !url.starts_with("http://") && !url.starts_with("https://") {
                        return Err("plugin_policy_unreadable".into());
                    }
                    row["mcp"]["url"] = url.into()
                } else {
                    let args: Value = crate::json_compat::from_str(text(&stored["launch"]["args"]))
                        .map_err(|_| "plugin_policy_unreadable")?;
                    if !args
                        .as_array()
                        .is_some_and(|a| a.iter().all(Value::is_string))
                    {
                        return Err("plugin_policy_unreadable".into());
                    }
                    row["mcp"]["args"] = args
                }
            }
            // IndexMut would insert a null transport field and make an unchanged
            // import look like a different server on the next authority comparison.
            for part in ["headers", "env"] {
                if let Some(map) = row["mcp"].get_mut(part).and_then(Value::as_object_mut) {
                    for (k, value) in map {
                        if stored[part][k].is_string() {
                            *value = stored[part][k].clone()
                        }
                    }
                }
            }
            row.as_object_mut().unwrap().remove("privateLaunchValues");
        }
    } else if document["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["privateLaunchValues"] == true)
    {
        return Err("plugin_policy_unreadable".into());
    }
    if migrate && (public_has || plaintext) && c.custody.available() {
        let _ = write_locked(c, &document);
    }
    Ok(document)
}
pub(crate) fn write_locked(c: &Context, document: &Value) -> Result<(), String> {
    recover_locked(c)?;
    let mut public = normalize(crate::json_compat::clone_iterative(document));
    let mut secrets = serde_json::Map::new();
    for row in public["entries"].as_array_mut().unwrap() {
        if row["mcp"].is_null() {
            continue;
        }
        let id = text(&row["id"]).to_owned();
        let http = row["mcp"]["type"] == "http";
        let args = row["mcp"]["args"].as_array().is_some_and(|a| !a.is_empty());
        let has_env = row["mcp"]["env"].as_object().is_some_and(|m| !m.is_empty());
        if !http && !args && !has_env {
            continue;
        }
        let mut secret = json!({"env":{},"headers":{}});
        if http {
            secret["launch"] = json!({"url":seal(c,text(&row["mcp"]["url"]))?});
            row["mcp"]["url"] = "https://private-mcp.invalid/".into();
            row["privateLaunchValues"] = true.into()
        } else if args {
            secret["launch"] =
                json!({"args":seal(c,&crate::json_compat::stringify(&row["mcp"]["args"]))?});
            row["mcp"]["args"] = json!([]);
            row["privateLaunchValues"] = true.into()
        }
        for part in ["env", "headers"] {
            if let Some(map) = row["mcp"].get_mut(part).and_then(Value::as_object_mut) {
                for (k, v) in map {
                    secret[part][k] = if text(v).is_empty() {
                        json!("")
                    } else {
                        seal(c, text(v))?
                    };
                    *v = json!("")
                }
            }
        }
        secrets.insert(id, secret);
    }
    if !c.secret_authority_current() {
        return Err("secret_authority_changed".into());
    }
    let old_public = read_bytes(&path(c), DOCUMENT_LIMIT)?;
    let old_private = read_bytes(&private(c), DOCUMENT_LIMIT)?;
    let undo = json!({
        "registryPath":path(c).to_str().ok_or("profile_path_invalid")?,
        "public":old_public.as_ref().map(|bytes| STANDARD.encode(bytes)),
        "private":old_private.as_ref().map(|bytes| STANDARD.encode(bytes)),
    });
    // Use the same native custody and unavailable-custody compatibility as the
    // existing secret owner. A migrated legacy plaintext document is not copied
    // into a new plaintext sidecar when custody is available.
    let journal = json!({"format":"codevalanche.plugin-registry-transaction/1","undo":seal(c, &crate::json_compat::stringify(&undo))?});
    write_json_atomic(&transaction(c), &journal)?;
    transaction_checkpoint("journal");
    let committed = (|| {
        if !c.secret_authority_current() {
            return Err("secret_authority_changed".into());
        }
        if secrets.is_empty() {
            remove_durable(&private(c), DOCUMENT_LIMIT)?;
        } else {
            write_json_atomic(
                &private(c),
                &json!({"format":"codevalanche.plugin-secrets/1","entries":secrets}),
            )?;
        }
        transaction_checkpoint("private");
        write_json_atomic(&path(c), &public)?;
        transaction_checkpoint("public");
        remove_durable(&transaction(c), JOURNAL_LIMIT)
    })();
    if let Err(error) = committed {
        // If rollback itself cannot write, keep the durable journal. Every later
        // read/mutation retries recovery and refuses to expose a mixed pair.
        let _ = recover_locked(c);
        return Err(error);
    }
    Ok(())
}
pub(crate) fn create(
    name: &str,
    description: &str,
    t: Value,
    origin: &str,
    catalog: Option<&str>,
    icon: &str,
    source: Option<&str>,
    now: i64,
) -> Value {
    let name = short(name.trim(), 120);
    let canonical = canonical(name.trim_end());
    let slug = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let slug = if slug.is_empty() { "server" } else { &slug };
    let lossless = canonical.chars().all(|c| {
        c.is_ascii_lowercase() || c.is_ascii_digit() || c.is_whitespace() || "._-".contains(c)
    }) && canonical
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphanumeric())
        && canonical
            .chars()
            .last()
            .is_some_and(|c| c.is_ascii_alphanumeric());
    let identity = if lossless {
        slug.into()
    } else {
        format!("{slug}-{}", &hash(canonical)[..12])
    };
    let source = source.map(str::to_owned).unwrap_or_else(|| {
        if t["type"] == "http" {
            url::Url::parse(text(&t["url"]))
                .ok()
                .map(|u| u.host_str().unwrap_or("").to_owned())
                .unwrap_or_default()
        } else {
            text(&t["command"]).into()
        }
    });
    json!({"id":format!("mcp:{origin}:{identity}"),"kind":"mcp","name":name.trim_end(),"nativeKey":null,"description":short(description.trim(),400),"origin":origin,"sourceLabel":source,"catalogId":catalog,"iconId":icon,"enabled":true,"harnessManaged":false,"harnesses":["claude-code","codex"],"mcp":t,"pluginDir":null,"builtinToolNames":[],"addedAt":stamp(now),"updatedAt":stamp(now)})
}
pub(crate) fn remove(doc: &mut Value, id: &str) -> bool {
    let entries = doc["entries"].as_array_mut().unwrap();
    if !entries
        .iter()
        .any(|e| e["id"] == id && e["kind"] != "builtin")
    {
        return false;
    }
    entries.retain(|e| e["id"] != id);
    if let Some(ws) = doc["workspaceOverrides"].as_object_mut() {
        ws.retain(|_, v| {
            if let Some(o) = v.as_object_mut() {
                o.remove(id);
                !o.is_empty()
            } else {
                false
            }
        })
    }
    true
}
pub(crate) fn upsert(doc: &mut Value, row: Value) {
    let entries = doc["entries"].as_array_mut().unwrap();
    if let Some(old) = entries.iter_mut().find(|e| e["id"] == row["id"]) {
        *old = row
    } else {
        entries.push(row)
    }
}
pub(crate) fn enabled(doc: &Value, row: &Value, ws: Option<&str>) -> bool {
    ws.and_then(|w| doc["workspaceOverrides"][w][text(&row["id"])].as_bool())
        .unwrap_or(row["enabled"] == true)
}
impl Services {
    pub(crate) fn plugins(
        &self,
        c: &Context,
        r: &Request,
        client_gone: Option<Arc<std::sync::atomic::AtomicBool>>,
    ) -> Response {
        // Asked by the page next to a save: answers once that save waits for
        // the person to unlock the system keyring, before any registry lock.
        if r.method == "GET" && r.query.get("keyring").map(String::as_str) == Some("unlock-wait") {
            let waiting = c.custody.wait_for_unlock_prompt(KEYRING_PROMPT_WAIT);
            return Response::json(200, json!({"ok": true, "waitingForUnlock": waiting}));
        }
        if r.method == "GET"
            && r.query
                .get("workspaceId")
                .is_some_and(|s| crate::zod_len(s) > 4096)
        {
            return public_catalog::refused(400, "plugins_query_invalid");
        }
        let ws = if r.method == "GET" {
            r.query.get("workspaceId").map(String::as_str)
        } else {
            r.body["workspaceId"].as_str()
        }
        .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 256)
        .map(str::trim);
        if r.method == "GET" {
            return match read(c) {
                Ok(doc) => public_catalog::page(self.snapshot(c, &doc, ws)),
                Err(e) => public_catalog::refused(409, &e),
            };
        }
        if crate::json_compat::to_vec(&r.body).map_or(true, |body| body.len() > 1048576) {
            return public_catalog::refused(413, "plugins_body_too_large");
        }
        let b = &r.body;
        if b.get("workspaceId").is_some_and(|v| {
            !v.is_null() && !v.as_str().is_some_and(|s| crate::zod_len(s) <= 4096)
        }) {
            return public_catalog::refused(400, "action_required");
        }
        if !b.is_object()
            || !b["action"]
                .as_str()
                .is_some_and(|s| crate::zod_len(s) <= 64)
        {
            return public_catalog::refused(400, "action_required");
        }
        for (key, max, error) in [
            ("entryId", 512, "entry_and_enabled_required"),
            ("name", 4096, "name_and_transport_required"),
            ("description", 65536, "action_required"),
            ("catalogId", 512, "action_required"),
            ("source", 32, "action_required"),
            ("scope", 32, "action_required"),
        ] {
            if b.get(key)
                .is_some_and(|v| !v.as_str().is_some_and(|s| crate::zod_len(s) <= max))
            {
                return public_catalog::refused(400, error);
            }
        }
        if b.get("enabled").is_some_and(|v| !v.is_boolean()) {
            return public_catalog::refused(400, "entry_and_enabled_required");
        }
        if b.get("transport").is_some_and(|v| !v.is_object()) {
            return public_catalog::refused(400, "name_and_transport_required");
        }
        // A download is outside the policy lock. Fixed catalog data alone reaches argv.
        let mut action = text(&b["action"]).to_owned();
        let mut adopt = None;
        if action == "verify_local_mcp" {
            return local_mcp::verify(self, c, b, ws, client_gone);
        }
        if matches!(action.as_str(), "connect_github" | "verify_github") {
            return verified::github(self,c,b,ws,client_gone);
        }
        if action == "sign_in_git" {
            return verified::sign_in_git(self,c,b,ws,client_gone);
        }
        if action == "read_figma_frame" {
            return verified::frame(c,b);
        }
        if action == "sign_in_figma_codex" {
            return figma::sign_in(c, r, ws, client_gone);
        }
        if action == "check_codex_plugins" {
            let Some(ids)=import::available_codex(c) else {return public_catalog::refused(409,"plugin_marketplace_unavailable")};
            let Ok(doc)=read(c) else{return public_catalog::refused(409,"plugins_unavailable")};
            let mut result=self.snapshot(c,&doc,ws);
            result["codexAvailable"]=ids.into();
            return public_catalog::page(result);
        }
        if action == "install_catalog" {
            if let Some(mut cat) = catalog::find(text(&b["catalogId"])) {
                if ["claude-plugin", "codex-plugin"].contains(&text(&cat["install"]["kind"])) {
                    match import::install(c, &mut cat) {
                        Ok((source, codex_home)) => {
                            action = "adopt_installed_plugin".into();
                            adopt = Some((
                                source.to_owned(),
                                format!(
                                    "skill:{}:{}@{}",
                                    if cat["install"]["kind"] == "claude-plugin" {
                                        "claude-code"
                                    } else {
                                        "codex"
                                    },
                                    text(&cat["install"]["plugin"]),
                                    text(&cat["install"]["marketplace"])
                                ),
                                codex_home,
                            ))
                        }
                        Err((error, _)) if error == "plugin_marketplace_unavailable" => {
                            return public_catalog::refused(409, "plugin_marketplace_unavailable");
                        }
                        Err((error, detail)) => {
                            let mut result = json!({"ok":false,"error":error});
                            if let Some(detail) = detail {
                                result["detail"] = detail.into()
                            }
                            return public_catalog::failure(502, result);
                        }
                    }
                }
            }
        }
        let toggle_root = ws.filter(|_| action == "set_enabled" && b.get("localScope").is_some())
            .and_then(|id| self.scope_root(id).ok());
        let lock = lock_for(path(c));
        let guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut doc = match read_locked(c, false) {
            Ok(v) => v,
            Err(e) => return public_catalog::refused(409, &e),
        };
        let mut detail = json!({});
        match action.as_str() {
            "set_enabled" => {
                let id = text(&b["entryId"]);
                if !valid_id(id) || !b["enabled"].is_boolean() {
                    return public_catalog::refused(400, "entry_and_enabled_required");
                }
                if !local_mcp::toggle_current(&doc, b, ws, toggle_root.as_deref().and_then(Path::to_str)) {
                    return public_catalog::refused(409, "local_check_unavailable");
                }
                let Some(row) = doc["entries"]
                    .as_array_mut()
                    .unwrap()
                    .iter_mut()
                    .find(|e| e["id"] == id)
                else {
                    return public_catalog::refused(404, "plugin_not_found");
                };
                if row["kind"] == "builtin" {
                    return public_catalog::refused(409, "builtin_managed_in_settings");
                }
                let same = row["enabled"] == b["enabled"];
                if text(&b["scope"]) == "workspace" && ws.is_some() {
                    let w = ws.unwrap();
                    if !doc["workspaceOverrides"][w].is_object() {
                        doc["workspaceOverrides"][w] = json!({})
                    }
                    if same {
                        doc["workspaceOverrides"][w]
                            .as_object_mut()
                            .unwrap()
                            .remove(id);
                    } else {
                        doc["workspaceOverrides"][w][id] = b["enabled"].clone()
                    }
                    if doc["workspaceOverrides"][w].as_object().unwrap().is_empty() {
                        doc["workspaceOverrides"].as_object_mut().unwrap().remove(w);
                    }
                } else {
                    row["enabled"] = b["enabled"].clone();
                    row["updatedAt"] = stamp(c.now_ms).into()
                }
            }
            "remove" => {
                let id = text(&b["entryId"]);
                if !valid_id(id) {
                    return public_catalog::refused(400, "entry_required");
                }
                if let Ok(records) = oauth::read_store(c) {
                    if let Some((cid, _)) = records.iter().find(|(_, v)| v["entryId"] == id) {
                        let cid = cid.clone();
                        drop(guard);
                        return match self.disconnect(c, &cid) {
                            Ok(revoked) => match read(c) {
                                Ok(doc) => {
                                    let mut v = self.snapshot(c, &doc, ws);
                                    v["revoked"] = revoked.into();
                                    public_catalog::page(v)
                                }
                                Err(e) => public_catalog::refused(409, &e),
                            },
                            Err(e) => public_catalog::refused(500, &e),
                        };
                    }
                }
                if !remove(&mut doc, id) {
                    return public_catalog::refused(409, "plugin_not_removable");
                }
            }
            "add_mcp" => {
                let Some(t) = transport(&b["transport"]) else {
                    return public_catalog::refused(400, "name_and_transport_required");
                };
                if text(&b["name"]).trim().is_empty() {
                    return public_catalog::refused(400, "name_and_transport_required");
                }
                let mut row = create(
                    text(&b["name"]),
                    text(&b["description"]),
                    t,
                    "user",
                    None,
                    "generic",
                    None,
                    c.now_ms,
                );
                if doc["entries"].as_array().unwrap().iter().any(|e| {
                    e["origin"] == "user"
                        && canonical(text(&e["name"])) == canonical(text(&row["name"]))
                }) {
                    return public_catalog::refused(409, "plugin_already_exists");
                }
                if doc["entries"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|e| e["id"] == row["id"])
                {
                    row["id"] = format!(
                        "{}-{}",
                        text(&row["id"]),
                        &hash(canonical(text(&row["name"])))[..12]
                    )
                    .into()
                }
                if doc["entries"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|e| e["id"] == row["id"])
                {
                    return public_catalog::refused(409, "plugin_already_exists");
                }
                detail["entryId"] = row["id"].clone();
                upsert(&mut doc, row)
            }
            "install_catalog" => {
                let Some(cat) = catalog::find(text(&b["catalogId"])) else {
                    return public_catalog::refused(404, "catalog_entry_not_found");
                };
                if cat["install"]["kind"] != "mcp-http" {
                    return public_catalog::failure(
                        409,
                        json!({"ok":false,"error":"catalog_entry_not_installable_here","installCommand":catalog::command(&cat)}),
                    );
                }
                if matches!(text(&cat["id"]), "lovable" | "gmail" | "google-drive" | "github") {
                    return public_catalog::refused(409, "connector_sign_in_required");
                }
                let row = create(
                    text(&cat["name"]),
                    "",
                    json!({"type":"http","url":cat["install"]["url"],"headers":{}}),
                    "catalog",
                    Some(text(&cat["id"])),
                    text(&cat["iconId"]),
                    Some(text(&cat["sourceLabel"])),
                    c.now_ms,
                );
                detail["entryId"] = row["id"].clone();
                upsert(&mut doc, row)
            }
            "import" => {
                let source = text(&b["source"]);
                match import::all(c, &mut doc, source) {
                    Ok(v) => detail["imported"] = v,
                    Err(e) => return public_catalog::refused(500, &e),
                }
            }
            "adopt_installed_plugin" => {
                let (source, id, codex_home) = adopt.unwrap_or_else(|| {
                    (text(&b["source"]).into(), text(&b["entryId"]).into(), None)
                });
                if !["codex", "claude-code"].contains(&source.as_str()) || id.is_empty() {
                    return public_catalog::refused(400, "unknown_action");
                }
                let imported = import::read(c, &source, codex_home.as_deref());
                let Some(row) = imported.entries.into_iter().find(|e| e["id"] == id) else {
                    return public_catalog::refused(502, "plugin_install_failed");
                };
                detail["entryId"] = row["id"].clone();
                upsert(&mut doc, row)
            }
            "undo_import" => {
                let ids = doc["entries"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|e| ["codex", "claude-code"].contains(&text(&e["origin"])))
                    .map(|e| text(&e["id"]).to_owned())
                    .collect::<Vec<_>>();
                for id in &ids {
                    remove(&mut doc, id);
                }
                doc["claudeMcpAuthority"] = false.into();
                doc["imports"] = json!({"claudeCode":null,"codex":null});
                detail["undoneImport"] = json!({"removed":ids.len()})
            }
            _ => return public_catalog::refused(400, "unknown_action"),
        }
        local_mcp::invalidate(&mut doc, &action, text(&b["entryId"]));
        if let Err(e) = write_locked(c, &doc) {
            return public_catalog::refused(500, &e);
        }
        drop(guard);
        let mut snapshot = self.snapshot(c, &doc, ws);
        snapshot
            .as_object_mut()
            .unwrap()
            .extend(detail.as_object().unwrap().clone());
        public_catalog::page(snapshot)
    }
    pub(crate) fn snapshot(&self, c: &Context, doc: &Value, ws: Option<&str>) -> Value {
        let mut entries = doc["entries"].clone();
        let root = ws
            .filter(|_| entries.as_array().unwrap().iter().any(|e| {
                e["projectPath"].is_string() || local_mcp::endpoint(e).is_some()
            }))
            .and_then(|id| self.scope_root(id).ok());
        let root = root.as_deref().and_then(Path::to_str);
        let (claude, claude_issues) = launch::settings_plan(doc, "claude-code", ws, root);
        let (codex, codex_issues) = launch::settings_plan(doc, "codex", ws, root);
        for e in entries.as_array_mut().unwrap() {
            if e["kind"] == "mcp" {
                let id = text(&e["id"]);
                let mut issues = serde_json::Map::new();
                let mut signals = serde_json::Map::new();
                for (provider, source) in [("claude-code", &claude_issues), ("codex", &codex_issues)] {
                    if let Some(signal) = source.get(id) {
                        if signal["issue"].is_string() {
                            issues.insert(provider.to_owned(), signal["issue"].clone());
                        }
                        signals.insert(provider.to_owned(), signal.clone());
                    }
                }
                let admitted = local_mcp::admitted(e, root, [&claude, &codex]);
                if let Some(binding) = local_mcp::binding(doc, e, ws, root) {
                    e["localScope"] = binding.into();
                }
                if e["projectPath"].is_string() && root.is_some() {
                    e["projectInScope"] = launch::in_scope(e, root).into();
                }
                if let Some(url) = admitted {
                    e["localCheck"] = url.into();
                }
                e["launchSignals"] = Value::Object(signals);
                e["startupProblem"] = issues.values().next().cloned().unwrap_or(Value::Null);
                e["launchProblems"] = Value::Object(issues);
            } else {
                e["startupProblem"] = Value::Null;
            }
            e["effectiveEnabled"] = json!(enabled(doc, e, ws));
            e["workspaceOverride"] = ws
                .map(|w| doc["workspaceOverrides"][w][text(&e["id"])].clone())
                .unwrap_or(Value::Null);
            if !e["mcp"].is_null() {
                let t = e["mcp"].clone();
                e["mcp"] = if t["type"] == "http" {
                    let public_url = url::Url::parse(text(&t["url"])).ok()
                        .map(|url| url.origin().ascii_serialization());
                    json!({"type":"http","url":public_url,"headerNames":t["headers"].as_object().unwrap().keys().collect::<Vec<_>>()})
                } else {
                    json!({"type":"stdio","command":t["command"],"args":[],"envNames":t["env"].as_object().unwrap().keys().collect::<Vec<_>>()})
                }
            }
        }
        let statuses = self.statuses(c);
        let mut snapshot = json!({"ok":true,"workspaceId":ws,"registry":{"claudeMcpAuthority":doc["claudeMcpAuthority"],"imports":doc["imports"],"entries":entries},"catalog":catalog::snapshot(doc),"connectors":{"storeAvailable":statuses["storeAvailable"],"pendingConnectorIds":statuses["pendingConnectorIds"],"items":statuses["connectors"]},"launch":{"claudeCode":claude,"codex":codex},"platform":codevalanche_platform::node_platform()});
        if c.custody.available() {
            for row in snapshot["catalog"].as_array_mut().into_iter().flatten() {
                match text(&row["id"]) {
                    "github" => row["connect"] = json!({"state":"token"}),
                    "gmail" | "google-drive" => row["connect"] = json!({"state":"available","reason":"google_desktop"}),
                    _ => {}
                }
            }
        }
        if verified::git_manager(c).is_some() {
            snapshot["gitSignInAvailable"]=true.into();
        }
        if figma::available(c, doc, ws) {
            snapshot["figmaCodexLoginAvailable"] = true.into();
        }
        snapshot
    }
}
