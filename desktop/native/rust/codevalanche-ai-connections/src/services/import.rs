use super::*;
pub(crate) struct Imported {
    pub entries: Vec<Value>,
    sources: Vec<String>,
    mcp_list_read: bool,
    skipped: Vec<Value>,
}
fn valid_mcp_values(value: &toml::Value) -> bool {
    let Some(m) = value.as_table() else {
        return false;
    };
    m.get("enabled").is_none_or(|v| v.is_bool())
        && ["command", "url"]
            .iter()
            .all(|k| m.get(*k).is_none_or(|v| v.is_str()))
        && m.get("args").is_none_or(|v| {
            v.as_array()
                .is_some_and(|a| a.iter().all(toml::Value::is_str))
        })
        && ["env", "http_headers"].iter().all(|k| {
            m.get(*k).is_none_or(|v| {
                v.as_table()
                    .is_some_and(|t| t.values().all(toml::Value::is_str))
            })
        })
}
fn key_path(raw: &str) -> Vec<String> {
    let Ok(value) = format!("{raw}=true").parse::<toml::Value>() else {
        return Vec::new();
    };
    let mut path = Vec::new();
    let mut current = &value;
    while let Some(table) = current.as_table() {
        if table.len() != 1 {
            break;
        }
        let (k, v) = table.iter().next().unwrap();
        path.push(k.clone());
        current = v;
    }
    path
}
/// The legacy data reader accepts these TOML 1.1 forms. Translate only their
/// syntax for the native parser and retain byte provenance for diagnostics.
fn compatible_toml(source: &str) -> (String, Vec<usize>) {
    let bytes = source.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut positions = Vec::with_capacity(bytes.len());
    let mut emit = |value: &[u8], origin: usize, copy: bool| {
        output.extend_from_slice(value);
        positions.extend((0..value.len()).map(|offset| origin + if copy { offset } else { 0 }));
    };
    let (mut i, mut inline, mut quote) = (0usize, 0usize, None::<(u8, bool)>);
    while i < bytes.len() {
        let byte = bytes[i];
        if let Some((delimiter, triple)) = quote {
            if delimiter == b'"' && byte == b'\\' && i + 1 < bytes.len() {
                if bytes[i + 1] == b'e' {
                    emit(b"\\u001b", i, false);
                    i += 2;
                    continue;
                }
                if bytes[i + 1] == b'x'
                    && i + 3 < bytes.len()
                    && bytes[i + 2..i + 4].iter().all(u8::is_ascii_hexdigit)
                {
                    let value = [b'\\', b'u', b'0', b'0', bytes[i + 2], bytes[i + 3]];
                    emit(&value, i, false);
                    i += 4;
                    continue;
                }
                emit(&bytes[i..i + 2], i, true);
                i += 2;
                continue;
            }
            if byte == delimiter {
                let count = bytes[i..].iter().take_while(|b| **b == delimiter).count();
                if !triple || count >= 3 {
                    let count = if triple { count } else { 1 };
                    emit(&bytes[i..i + count], i, true);
                    i += count;
                    quote = None;
                    continue;
                }
            }
            emit(&bytes[i..i + 1], i, true);
            i += 1;
            continue;
        }
        if matches!(byte, b'"' | b'\'') {
            let triple = bytes.get(i + 1) == Some(&byte) && bytes.get(i + 2) == Some(&byte);
            let count = if triple { 3 } else { 1 };
            emit(&bytes[i..i + count], i, true);
            i += count;
            quote = Some((byte, triple));
            continue;
        }
        if byte == b'#' {
            let end = bytes[i..]
                .iter()
                .position(|b| *b == b'\n')
                .map(|n| i + n)
                .unwrap_or(bytes.len());
            if inline > 0 {
                for n in i..end {
                    emit(b" ", n, true)
                }
            } else {
                emit(&bytes[i..end], i, true)
            }
            i = end;
            continue;
        }
        if byte == b'{' {
            inline += 1
        } else if byte == b'}' {
            inline = inline.saturating_sub(1)
        }
        if inline > 0 && matches!(byte, b'\r' | b'\n') {
            emit(b" ", i, true);
            i += 1;
            continue;
        }
        if inline > 0 && byte == b',' {
            let mut next = i + 1;
            loop {
                while bytes.get(next).is_some_and(u8::is_ascii_whitespace) {
                    next += 1
                }
                if bytes.get(next) == Some(&b'#') {
                    while bytes.get(next).is_some_and(|b| *b != b'\n') {
                        next += 1
                    }
                } else {
                    break;
                }
            }
            if bytes.get(next) == Some(&b'}') {
                emit(b" ", i, true);
                i += 1;
                continue;
            }
        }
        emit(&bytes[i..i + 1], i, true);
        i += 1;
    }
    (
        String::from_utf8(output).expect("source transformations preserve UTF-8"),
        positions,
    )
}
/// Preserve supported sections of a partially malformed native config. Every
/// rejected statement is reported without ever copying its value into diagnostics.
pub(crate) fn parse_toml_value(source: &str, file: &Path) -> (toml::Value, Vec<Value>) {
    parse_toml(source, file)
}
fn parse_toml(source: &str, file: &Path) -> (toml::Value, Vec<Value>) {
    let source = source.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let original = source.lines().map(str::to_owned).collect::<Vec<_>>();
    let mut lines = original.clone();
    let mut diagnostics = Vec::new();
    for _ in 0..128 {
        let working = lines.join("\n");
        let (compatible, positions) = compatible_toml(&working);
        match compatible.parse::<toml::Value>() {
            Ok(v) => return (v, diagnostics),
            Err(error) => {
                let mut offset = error
                    .span()
                    .and_then(|r| positions.get(r.start).copied())
                    .unwrap_or(working.len());
                while !working.is_char_boundary(offset) {
                    offset = offset.saturating_sub(1)
                }
                let mut line = working[..offset.min(working.len())]
                    .bytes()
                    .filter(|b| *b == b'\n')
                    .count()
                    .min(lines.len().saturating_sub(1));
                while line > 0 && lines.get(line).is_none_or(|s| s.trim().is_empty()) {
                    line -= 1
                }
                if lines.get(line).is_none_or(|s| s.trim().is_empty()) {
                    break;
                }
                let mut section = Vec::new();
                for prior in original.iter().take(line + 1) {
                    let raw = prior.trim();
                    if raw.starts_with('[') && !raw.starts_with("[[") {
                        if let Some(end) = raw.rfind(']') {
                            section = key_path(&raw[1..end]);
                        }
                    }
                }
                let raw = original[line].trim();
                let mut path = section.clone();
                if !raw.starts_with('[') {
                    if let Some((key, _)) = raw.split_once('=') {
                        path.extend(key_path(key.trim()));
                    }
                }
                let reason = if raw.starts_with("[[") {
                    "array_tables_not_supported"
                } else if !raw.starts_with('[') && !raw.contains('=') {
                    "missing_equals"
                } else if error.message().contains("duplicate") {
                    "duplicate_key"
                } else if error.message().contains("invalid escape") {
                    "invalid_string_escape"
                } else {
                    "unsupported_or_invalid_value"
                };
                let mut diagnostic = json!({"source":file.to_string_lossy(),"keyPath":path,"line":line+1,"reason":reason});
                if path.first().is_some_and(|k| k == "mcp_servers") {
                    if let Some(server) = path.get(1) {
                        diagnostic["serverKey"] = server.clone().into()
                    }
                }
                diagnostics.push(diagnostic);
                lines[line] = " ".repeat(lines[line].len());
            }
        }
    }
    diagnostics.push(
        json!({"source":file.to_string_lossy(),"keyPath":[],"line":0,"reason":"invalid_toml"}),
    );
    (toml::Value::Table(Default::default()), diagnostics)
}
fn read_text(p: &Path) -> Option<String> {
    crate::storage::read_bytes(p, 4 * 1024 * 1024)
        .ok()
        .flatten()
        .and_then(|b| String::from_utf8(b).ok())
}
fn json_file(p: &Path) -> Option<Value> {
    crate::json_compat::from_str(&read_text(p)?).ok()
}
/// A server's name is free text; a name the list's id cannot hold is written
/// there as its hash, or the list would drop the row it was just given.
fn server_id(prefix: &str, name: &str) -> String {
    let id = format!("{prefix}{name}");
    if registry::valid_id(&id) {
        id
    } else {
        format!("{prefix}name-{}", &hash(name)[..16])
    }
}
fn imported_row(c: &Context, name: &str, source: &str, t: Value) -> Value {
    let mut row = registry::create(
        name,
        "",
        t,
        source,
        None,
        "mcp",
        Some(if source == "codex" {
            "Codex"
        } else {
            "Claude Code"
        }),
        c.now_ms,
    );
    row["id"] = server_id(&format!("mcp:{source}:"), name).into();
    row["nativeKey"] = name.into();
    row["description"] = if source == "codex" {
        "~/.codex/config.toml"
    } else {
        "~/.claude.json"
    }
    .into();
    row
}
pub(crate) fn read(c: &Context, source: &str, installed_codex_home: Option<&Path>) -> Imported {
    let home = c
        .env("USERPROFILE")
        .or_else(|| c.env("HOME"))
        .map(PathBuf::from);
    let mut out = Imported {
        entries: Vec::new(),
        sources: Vec::new(),
        mcp_list_read: false,
        skipped: Vec::new(),
    };
    let Some(home) = home.filter(|p| p.is_absolute()) else {
        return out;
    };
    if source == "claude-code" {
        let selected = c.env("CLAUDE_CONFIG_DIR").map(str::trim).filter(|s|!s.is_empty()).map(PathBuf::from);
        if selected.as_ref().is_some_and(|p| !p.is_absolute()) { return out; }
        let config = selected.clone().unwrap_or_else(|| home.join(".claude"));
        let file = selected.unwrap_or(home).join(".claude.json");
        if let Some(v) = json_file(&file).filter(Value::is_object) {
            out.sources.push(file.to_string_lossy().into());
            out.mcp_list_read = true;
            let mut collect = |servers: &Value, project: Option<&str>| {
                if let Some(servers) = servers.as_object() {
                    for (name, v) in servers {
                        let Some(t) = registry::transport(v) else {
                            continue;
                        };
                        let mut row = imported_row(c, name, source, t);
                        row["projectPath"] = json!(project);
                        if let Some(project) = project {
                            let s = project.replace('\\', "/").trim_end_matches('/').to_owned();
                            let s = if s.as_bytes().get(1) == Some(&b':') || s.starts_with("//") {
                                s.to_lowercase()
                            } else {
                                s
                            };
                            row["id"] =
                                server_id(&format!("mcp:claude-code:project:{}:", &hash(s)[..12]), name).into();
                            row["description"] = project.into();
                            row["harnesses"] = json!(["claude-code"])
                        }
                        out.entries.push(row);
                    }
                }
            };
            collect(&v["mcpServers"], None);
            if let Some(projects) = v["projects"].as_object() {
                for (p, v) in projects {
                    if !p.trim().is_empty() {
                        collect(&v["mcpServers"], Some(p.trim()))
                    }
                }
            }
        }
        let settings = config.join("settings.json");
        let enabled = json_file(&settings)
            .filter(|v| v["enabledPlugins"].is_object())
            .map(|v| {
                out.sources.push(settings.to_string_lossy().into());
                v["enabledPlugins"].clone()
            })
            .unwrap_or(json!({}));
        let installed = config.join("plugins/installed_plugins.json");
        if let Some(v) = json_file(&installed).filter(|v| v["plugins"].is_object()) {
            out.sources.push(installed.to_string_lossy().into());
            for (k, v) in v["plugins"].as_object().unwrap() {
                let record = v
                    .as_array()
                    .and_then(|a| a.iter().find(|v| v.is_object()))
                    .unwrap_or(v);
                let install = text(&record["installPath"]).trim();
                if !registry::absolute(install) {
                    continue;
                }
                let manifest = read_text(&Path::new(install).join(".claude-plugin/plugin.json"))
                    .unwrap_or_default();
                let description = crate::json_compat::from_str(&manifest)
                    .ok()
                    .map(|v| short(text(&v["description"]).trim(), 400))
                    .unwrap_or_default();
                let mut row = plugin(
                    c,
                    k,
                    "claude-code",
                    enabled[k] == true,
                    enabled[k] == true,
                    Some(install),
                );
                row["description"] = description.into();
                row["manifestRevision"] = hash(manifest).into();
                out.entries.push(row);
            }
        }
    } else {
        let codex = installed_codex_home.map(Path::to_path_buf).unwrap_or_else(|| {
            c.env("CODEX_HOME")
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".codex"))
        });
        let file = codex.join("config.toml");
        if let Some(contents) = read_text(&file) {
            out.sources.push(file.to_string_lossy().into());
            out.mcp_list_read = true;
            let (parsed, diagnostics) = parse_toml(&contents, &file);
            out.skipped.extend(diagnostics);
            let value = serde_json::to_value(&parsed).unwrap_or(json!({}));
            if let Some(servers) = value["mcp_servers"].as_object() {
                for (name, v) in servers {
                    if out
                        .skipped
                        .iter()
                        .any(|row| row.get("serverKey").is_none() || row["serverKey"] == *name)
                    {
                        continue;
                    }
                    let raw = parsed.get("mcp_servers").and_then(|t| t.get(name));
                    let valid = raw.is_some_and(valid_mcp_values);
                    if !valid {
                        out.skipped.push(json!({"source":file.to_string_lossy(),"serverKey":name,"keyPath":["mcp_servers",name],"line":0,"reason":"unsupported_mcp_transport_or_enabled"}));
                        continue;
                    }
                    let t = if v["url"].is_string() {
                        json!({"type":"http","url":v["url"],"headers":v.get("http_headers").cloned().unwrap_or(json!({}))})
                    } else {
                        json!({"command":v["command"],"args":v.get("args").cloned().unwrap_or(json!([])),"env":v.get("env").cloned().unwrap_or(json!({}))})
                    };
                    let Some(t) = registry::transport(&t) else {
                        out.skipped.push(json!({"source":file.to_string_lossy(),"serverKey":name,"keyPath":["mcp_servers",name],"line":0,"reason":"mcp_transport_missing_or_invalid"}));
                        continue;
                    };
                    let mut row = imported_row(c, name, source, t);
                    row["enabled"] = json!(v["enabled"] != false);
                    out.entries.push(row);
                }
            }
            if let Some(plugins) = value["plugins"].as_object() {
                for (k, v) in plugins {
                    out.entries
                        .push(plugin(c, k, "codex", v["enabled"] == true, true, None));
                }
            }
        }
    }
    out
}
fn plugin(
    c: &Context,
    key: &str,
    source: &str,
    enabled: bool,
    managed: bool,
    dir: Option<&str>,
) -> Value {
    let (name, market) = key.split_once('@').unwrap_or((
        key,
        if source == "codex" {
            "Codex"
        } else {
            "Claude Code"
        },
    ));
    json!({"id":format!("skill:{source}:{key}"),"kind":"plugin","name":name,"nativeKey":null,"description":"","origin":source,"sourceLabel":market,"catalogId":null,"iconId":"skill","enabled":enabled,"harnessManaged":managed,"harnesses":[source],"mcp":null,"pluginDir":dir,"builtinToolNames":[],"addedAt":stamp(c.now_ms),"updatedAt":stamp(c.now_ms)})
}
fn authority(row: &Value) -> Value {
    let mut harnesses = row["harnesses"].as_array().cloned().unwrap_or_default();
    harnesses.sort_by(|a, b| text(a).cmp(text(b)));
    json!({"mcp":row["mcp"],"pluginDir":row["pluginDir"],"harnesses":harnesses,"projectPath":row["projectPath"],"nativeKey":row["nativeKey"],"kind":row["kind"],"manifestRevision":row["manifestRevision"]})
}
pub(crate) fn all(c: &Context, doc: &mut Value, source: &str) -> Result<Value, String> {
    let mut counts = json!({});
    for source in ["claude-code", "codex"]
        .into_iter()
        .filter(|s| source == "all" || !["claude-code", "codex"].contains(&source) || *s == source)
    {
        let imported = read(c, source, None);
        let mut added = 0;
        let mut updated = 0;
        if imported.mcp_list_read && imported.skipped.is_empty() {
            let ids = doc["entries"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|r| {
                    r["origin"] == source
                        && r["kind"] == "mcp"
                        && !imported.entries.iter().any(|e| e["id"] == r["id"])
                })
                .map(|r| text(&r["id"]).to_owned())
                .collect::<Vec<_>>();
            for id in ids {
                registry::remove(doc, &id);
            }
        }
        for mut row in imported.entries {
            if let Some(existing) = doc["entries"]
                .as_array()
                .unwrap()
                .iter()
                .find(|e| e["id"] == row["id"])
                .cloned()
            {
                updated += 1;
                let changed = authority(&existing) != authority(&row);
                row["enabled"] = if changed {
                    false.into()
                } else {
                    existing["enabled"].clone()
                };
                row["addedAt"] = existing["addedAt"].clone();
                row["updatedAt"] = stamp(c.now_ms).into();
                if changed {
                    registry::remove(doc, text(&row["id"]));
                }
            } else {
                added += 1
            }
            registry::upsert(doc, row)
        }
        if source == "claude-code" && imported.mcp_list_read {
            doc["claudeMcpAuthority"] = true.into()
        }
        doc["imports"][if source == "claude-code" {
            "claudeCode"
        } else {
            "codex"
        }] = stamp(c.now_ms).into();
        let mut count = json!({"added":added,"updated":updated,"sources":imported.sources});
        if source == "codex" {
            count["skippedRows"] = imported.skipped.into()
        }
        counts[source] = count;
    }
    Ok(counts)
}
pub(crate) fn installer_detail(stdout: &[u8], stderr: &[u8]) -> Option<String> {
    let joined = format!(
        "{}\n{}",
        String::from_utf8_lossy(stderr),
        String::from_utf8_lossy(stdout)
    );
    joined
        .lines()
        .map(str::trim)
        .find(|s| !s.is_empty())
        .map(|s| short(s, 240))
}
fn codex_listing(c:&Context, executable:&Path, home:Option<&Path>)->Option<Value> {
    use crate::accounts::{process,profiles::Provider};
    let output=process::exchange(c,executable,Provider::Codex,home,
        &["plugin","list","--available","--json"],&[],30000).ok()?;
    if !output.success {return None}
    let list:Value=serde_json::from_slice(&output.stdout).ok()?;
    (list["available"].is_array() && list["installed"].is_array()).then_some(list)
}

fn offered_market(cat:&Value,list:&Value)->Option<String>{
    if cat["install"]["kind"]!="codex-plugin" {return None}
    let plugin=text(&cat["install"]["plugin"]);
    let preferred=text(&cat["install"]["marketplace"]);
    let offers = [list["available"].as_array()?, list["installed"].as_array()?];
    [preferred,"openai-curated-remote"].into_iter().find(|market| {
        let key = format!("{plugin}@{market}");
        (*market == preferred || cat["aliases"].as_array().is_some_and(|a|a.iter().any(|v|v==&key))) &&
          offers.iter().any(|items| items.iter().any(|item|
            item["pluginId"] == key && item["installPolicy"] != "NOT_AVAILABLE"))
    }).map(str::to_owned)
}

pub(super) fn available_codex(c:&Context)->Option<Vec<Value>>{
    use crate::accounts::{process,profiles::Provider};
    let home=Provider::Codex.home(c)?;
    let executable=process::executable(c,Provider::Codex)?;
    let list=codex_listing(c,&executable,Some(&home))?;
    Some(catalog::entries().into_iter().filter(|cat|offered_market(cat,&list).is_some())
        .map(|cat|cat["id"].clone()).collect())
}

pub(crate) fn install(
    c: &Context,
    cat: &mut Value,
) -> Result<(&'static str, Option<PathBuf>), (String, Option<String>)> {
    use crate::accounts::{process, profiles::Provider};
    let claude = cat["install"]["kind"] == "claude-plugin";
    let provider = if claude {
        Provider::Claude
    } else {
        Provider::Codex
    };
    let harness = if claude { "claude-code" } else { "codex" };
    let executable =
        process::executable(c, provider).ok_or_else(|| ("plugin_install_failed".into(), None))?;
    let home = if claude {
        c.env("CLAUDE_CONFIG_DIR")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    } else {
        Some(Provider::Codex.home(c).ok_or_else(|| ("plugin_install_failed".into(), None))?)
    };
    let run = |args: Vec<String>| -> Result<(), (String, Option<String>)> {
        let args = args.iter().map(String::as_str).collect::<Vec<_>>();
        let result = process::exchange(c, &executable, provider, home.as_deref(), &args, &[], 180000)
            .map_err(|_| ("plugin_install_failed".into(), None))?;
        if result.success {
            Ok(())
        } else {
            Err((
                "plugin_install_failed".into(),
                installer_detail(&result.stdout, &result.stderr),
            ))
        }
    };
    if !claude {
        // The app account may have a different marketplace than the terminal.
        // Match a complete selector from the bundled catalog, never a bare name.
        let list = codex_listing(c, &executable, home.as_deref())
            .ok_or_else(|| ("plugin_marketplace_unavailable".into(), None))?;
        let market = offered_market(cat, &list)
            .ok_or_else(|| ("plugin_marketplace_unavailable".into(), None))?;
        cat["install"]["marketplace"] = market.into();
    }
    let install = &cat["install"];
    if claude {
        let _ = run(vec![
            "plugin".into(),
            "marketplace".into(),
            "add".into(),
            text(&install["marketplaceRepo"])
                .trim_start_matches("https://github.com/")
                .into(),
        ]);
        run(vec![
            "plugin".into(),
            "install".into(),
            format!(
                "{}@{}",
                text(&install["plugin"]),
                text(&install["marketplace"])
            ),
        ])?;
    } else {
        run(vec![
            "plugin".into(),
            "add".into(),
            format!(
                "{}@{}",
                text(&install["plugin"]),
                text(&install["marketplace"])
            ),
        ])?;
    }
    Ok((harness, home.filter(|_| !claude)))
}

#[cfg(test)]
#[test]
fn incomplete_plugin_list_is_not_an_offer() {
    let cat = json!({"install":{"kind":"codex-plugin","plugin":"sample","marketplace":"demo"}});
    let mut list = json!({"installed":[{"pluginId":"sample@demo"}]});
    assert_eq!(offered_market(&cat, &list), None);
    list["available"] = json!([]);
    assert_eq!(offered_market(&cat, &list).as_deref(), Some("demo"));
    list["installed"] = Value::Null;
    assert_eq!(offered_market(&cat, &list), None);
}
