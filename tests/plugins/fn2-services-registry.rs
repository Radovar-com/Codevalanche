// The plugin list on disk: what is private, what an older build left, and what
// an import may switch on.

fn registry_file(c: &Context) -> std::path::PathBuf {
    c.user_data.join("plugins-registry.json")
}
fn secrets_file(c: &Context) -> std::path::PathBuf {
    c.user_data.join("harness-private/plugin-secrets.json")
}
/// A local server and a hosted one, each with a value nobody else may read.
fn registry_document() -> Value {
    let mut document = registry::defaults();
    for (name, transport) in [
        ("Local tools", json!({"type":"stdio","command":"mcp","args":["--token","ARG_SECRET","line\nwith\"quotes",""],"env":{"API_TOKEN":"ENV_SECRET"}})),
        ("Hosted", json!({"type":"http","url":"https://user:URL_SECRET@mcp.example.invalid/v1?key=QUERY_SECRET#HASH_SECRET","headers":{"Authorization":"Bearer HEADER_SECRET"}})),
    ] {
        registry::upsert(&mut document, registry::create(name, "", transport, "user", None, "generic", None, 1_800_000_000_000));
    }
    document
}
fn transports(document: &Value) -> Vec<Value> {
    document["entries"].as_array().unwrap().iter().map(|e| e["mcp"].clone()).filter(|m| !m.is_null()).collect()
}
fn no_secret_in(file: &std::path::Path) {
    let text = std::fs::read_to_string(file).unwrap();
    for part in ["ARG_SECRET", "ENV_SECRET", "URL_SECRET", "QUERY_SECRET", "HASH_SECRET", "HEADER_SECRET"] {
        assert!(!text.contains(part), "{part} is readable in {}", file.display());
    }
}

#[test]
fn services_registry_moves_what_an_older_build_left_readable_and_keeps_every_value() {
    let expected = transports(&registry_document());
    for older in ["all values in the open list", "names in the list, values readable in the private file"] {
        let (_dir, mut c, _) = context();
        if older.starts_with("all") {
            std::fs::write(registry_file(&c), registry_document().to_string()).unwrap();
        } else {
            c.custody = Arc::new(NoCustody);
            registry::write_locked(&c, &registry_document()).unwrap();
            assert!(std::fs::read_to_string(secrets_file(&c)).unwrap().contains("ENV_SECRET"));
            // A migration that cannot seal changes neither file and loses nothing.
            c.custody = Arc::new(RefusingCustody("secret_custody_service_timeout"));
            let before = (std::fs::read(registry_file(&c)).unwrap(), std::fs::read(secrets_file(&c)).unwrap());
            assert_eq!(transports(&registry::read(&c).unwrap()), expected);
            assert_eq!((std::fs::read(registry_file(&c)).unwrap(), std::fs::read(secrets_file(&c)).unwrap()), before);
        }
        c.custody = Arc::new(Custody);
        for _ in 0..2 {
            assert_eq!(transports(&registry::read(&c).unwrap()), expected, "{older}");
            no_secret_in(&registry_file(&c));
            no_secret_in(&secrets_file(&c));
        }
        // The names are not private: the page lists them.
        let open: Value = serde_json::from_slice(&std::fs::read(registry_file(&c)).unwrap()).unwrap();
        assert_eq!(transports(&open)[0]["env"], json!({"API_TOKEN":""}));
        assert_eq!(transports(&open)[1]["headers"], json!({"Authorization":""}));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |path: &std::path::Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&secrets_file(&c)), 0o600);
        }
    }
}

struct NoCustody;
impl SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unavailable".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("unavailable".into())
    }
}

#[test]
fn services_registry_text_equal_to_its_own_placeholders_is_kept_as_written() {
    let (_dir, c, _) = context();
    let mut document = registry::defaults();
    for (name, transport) in [
        ("Literal argument", json!({"type":"stdio","command":"mcp","args":["__CODEVALANCHE_PRIVATE_MCP_ARGS__"],"env":{}})),
        ("Literal address", json!({"type":"http","url":"https://private-mcp.invalid/","headers":{}})),
    ] {
        registry::upsert(&mut document, registry::create(name, "", transport, "user", None, "generic", None, 1));
    }
    std::fs::write(registry_file(&c), document.to_string()).unwrap();
    assert_eq!(transports(&registry::read(&c).unwrap()), transports(&document));
    registry::write_locked(&c, &document).unwrap();
    assert_eq!(transports(&registry::read(&c).unwrap()), transports(&document));
}

#[test]
fn services_registry_that_cannot_be_opened_starts_nothing_and_stays_as_it_was() {
    let refused = |c: &Context, reason: &str| {
        let before = (std::fs::read(registry_file(c)).ok(), std::fs::read(secrets_file(c)).ok());
        assert_eq!(registry::read(c).unwrap_err(), reason);
        for harness in ["claude-code", "codex"] {
            let plan = Services::new().launch_plan(c, harness, None, None, None, true).unwrap()["plan"].clone();
            assert_eq!(plan["refusal"], reason);
            assert_eq!(plan["enabledEntryIds"], json!([]));
            assert_eq!(plan["mcpServers"], json!({}));
            assert_eq!(plan["pluginDirs"], json!([]));
            assert_eq!(plan["codexConfigOverrides"], json!([]));
            assert_eq!(plan["codexSecretEnv"], json!({}));
        }
        before
    };
    // The keyring does not answer.
    let (_dir, mut c, _) = context();
    registry::write_locked(&c, &registry_document()).unwrap();
    c.custody = Arc::new(RefusingCustody("secret_custody_service_unavailable"));
    let before = (std::fs::read(registry_file(&c)).ok(), std::fs::read(secrets_file(&c)).ok());
    assert_eq!(registry::write_locked(&c, &registry_document()).unwrap_err(), "secret_custody_service_unavailable");
    assert_eq!(refused(&c, "plugin_policy_unreadable"), before);
    assert_eq!((std::fs::read(registry_file(&c)).ok(), std::fs::read(secrets_file(&c)).ok()), before);
    c.custody = Arc::new(Custody);

    // One value another account sealed, a torn private file, a missing one.
    let private = String::from_utf8(before.1.unwrap()).unwrap();
    let mut foreign: Value = serde_json::from_str(&private).unwrap();
    foreign["entries"]["mcp:user:local-tools"]["env"]["API_TOKEN"] = json!({"encryptedBase64":"AQAAAA=="});
    for (bytes, reason) in [
        (Some(foreign.to_string()), "plugin_policy_unreadable"),
        (Some("{ not json".into()), "plugin_policy_malformed"),
        (None, "plugin_policy_unreadable"),
    ] {
        match &bytes {
            Some(bytes) => std::fs::write(secrets_file(&c), bytes).unwrap(),
            None => std::fs::remove_file(secrets_file(&c)).unwrap(),
        }
        assert_eq!(registry::read(&c).unwrap_err(), reason);
        assert_eq!(Services::new().launch_plan(&c, "codex", None, None, None, true).unwrap()["plan"]["refusal"], reason);
        assert_eq!(std::fs::read(registry_file(&c)).ok(), before.0);
        assert_eq!(std::fs::read_to_string(secrets_file(&c)).ok(), bytes);
    }
}

#[test]
fn services_registry_removes_a_servers_values_with_it_or_says_it_could_not() {
    let (_dir, c, _) = context();
    let mut document = registry_document();
    registry::write_locked(&c, &document).unwrap();
    assert!(registry::remove(&mut document, "mcp:user:local-tools"));
    registry::write_locked(&c, &document).unwrap();
    let kept: Value = serde_json::from_slice(&std::fs::read(secrets_file(&c)).unwrap()).unwrap();
    assert_eq!(kept["entries"].as_object().unwrap().keys().collect::<Vec<_>>(), ["mcp:user:hosted"]);

    // The private file cannot be taken away: the save fails and the row stays.
    let public = std::fs::read(registry_file(&c)).unwrap();
    let private = secrets_file(&c);
    registry::TRANSACTION_OBSERVER.with(|observer| {
        *observer.borrow_mut() = Some(Box::new(move |phase| {
            if phase == "journal" {
                std::fs::remove_file(&private).unwrap();
                std::fs::create_dir(&private).unwrap();
            }
        }));
    });
    assert!(registry::remove(&mut document, "mcp:user:hosted"));
    let failed = registry::write_locked(&c, &document);
    registry::TRANSACTION_OBSERVER.with(|observer| *observer.borrow_mut() = None);
    assert!(failed.is_err());
    assert_eq!(std::fs::read(registry_file(&c)).unwrap(), public);

    std::fs::remove_dir(secrets_file(&c)).unwrap();
    assert_eq!(registry::read(&c).unwrap()["entries"].as_array().unwrap().len(), 3, "the interrupted save is undone");
    registry::write_locked(&c, &document).unwrap();
    assert!(!secrets_file(&c).exists(), "nothing private is left, so no private file is");
}

#[test]
fn services_registry_beside_older_settings_still_keeps_values_in_the_profile() {
    let (_dir, mut c, _) = context();
    let older = c.user_data.join("older-settings");
    std::fs::create_dir(&older).unwrap();
    c.env.insert("CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(), older.join("settings.json").to_string_lossy().into());
    registry::write_locked(&c, &registry_document()).unwrap();
    no_secret_in(&older.join("plugins-registry.json"));
    no_secret_in(&secrets_file(&c));
    assert!(!older.join("harness-private").exists());
    assert_eq!(transports(&registry::read(&c).unwrap()), transports(&registry_document()));
}

#[test]
fn services_registry_save_during_a_slow_migration_is_the_one_that_stays() {
    /// Tells that the migration holds the registry, then keeps it a while: the
    /// save that comes meanwhile must not finish before the migration does.
    struct Slow(std::sync::mpsc::Sender<()>, std::sync::Mutex<std::sync::mpsc::Receiver<()>>);
    impl SecretCustody for Slow {
        fn available(&self) -> bool {
            true
        }
        fn encrypt(&self, text: &str) -> Result<Vec<u8>, String> {
            let _ = self.0.send(());
            let saved = self.1.lock().unwrap().recv_timeout(std::time::Duration::from_millis(60));
            assert_eq!(saved, Err(std::sync::mpsc::RecvTimeoutError::Timeout), "a save finished during the migration");
            Custody.encrypt(text)
        }
        fn decrypt(&self, bytes: &[u8]) -> Result<String, String> {
            Custody.decrypt(bytes)
        }
    }
    let (_dir, mut c, _) = context();
    std::fs::write(registry_file(&c), registry_document().to_string()).unwrap();
    let (started, wait) = std::sync::mpsc::channel();
    let (saved, finished) = std::sync::mpsc::channel();
    let mut reader = c.clone();
    reader.custody = Arc::new(Slow(started, std::sync::Mutex::new(finished)));
    c.custody = Arc::new(Custody);
    let migrating = std::thread::spawn(move || registry::read(&reader).map(|_| ()));
    wait.recv_timeout(std::time::Duration::from_secs(10)).unwrap();
    let (status, _) = body(&Services::new(), &c, "POST", PLUGINS,
        json!({"action":"add_mcp","name":"Added later","transport":{"command":"later","env":{"TOKEN":"LATER_SECRET"}}}));
    assert_eq!(status, 200);
    // The migration may already be over and its receiver gone.
    let _ = saved.send(());
    migrating.join().unwrap().unwrap();
    let after = registry::read(&c).unwrap();
    let mut expected = transports(&registry_document());
    expected.push(json!({"type":"stdio","command":"later","args":[],"env":{"TOKEN":"LATER_SECRET"}}));
    assert_eq!(transports(&after), expected);
}

#[test]
fn services_registry_transports_and_names_keep_their_limits() {
    for transport in [
        json!({"type":"http","url":"https://","headers":{}}),
        json!({"type":"stdio","command":"x".repeat(4097),"args":[],"env":{}}),
        json!({"type":"stdio","command":"node","args":["x".repeat(65537)],"env":{}}),
        json!({"type":"stdio","command":"node","args":vec!["x"; 257],"env":{}}),
        json!({"type":"http","url":"https://example.invalid","headers":{"X":"x".repeat(65537)}}),
        json!({"type":"stdio","command":"node\0evil","args":[],"env":{}}),
    ] {
        assert_eq!(registry::transport(&transport), None);
    }
    for (id, valid) in [
        (format!("mcp:{}", "a".repeat(200)), true),
        (format!("mcp:{}", "a".repeat(201)), false),
        (format!("mcp:local:name-{}", "0".repeat(16)), true),
        ("mcp:local:c++".into(), false),
        ("mcp:local:a(b)".into(), false),
        ("mcp:local:\u{7814}\u{7a76}".into(), false),
    ] {
        assert_eq!(registry::valid_id(&id), valid, "{id}");
    }
    let (_dir, c, _) = context();
    let s = Services::new();
    let (status, _) = body(&s, &c, "POST", PLUGINS, json!({"action":"add_mcp","name":"__proto__","transport":{"command":"node"}}));
    assert_eq!(status, 200);
    let plan = s.prepare_launch(&c, "claude-code", None, None, None).unwrap();
    assert_eq!(plan["mcpServers"]["__proto__"]["command"], "node");
}

/// A Claude home and a Codex home nobody uses, and the context that reads them.
fn native_home() -> (tempfile::TempDir, Context, std::path::PathBuf) {
    let (dir, mut c, _) = context();
    let home = c.user_data.join("synthetic-home");
    std::fs::create_dir_all(home.join(".codex")).unwrap();
    std::fs::create_dir_all(home.join(".claude/plugins")).unwrap();
    c.env.insert("USERPROFILE".into(), home.to_string_lossy().into());
    (dir, c, home)
}
fn act(s: &Services, c: &Context, request: Value) -> Value {
    let (status, value) = body(s, c, "POST", PLUGINS, request);
    assert_eq!(status, 200, "{value}");
    value
}
fn row(snapshot: &Value, id: &str) -> Value {
    snapshot["registry"]["entries"].as_array().unwrap().iter().find(|e| e["id"] == id).cloned().unwrap_or(Value::Null)
}

#[test]
fn services_import_of_a_changed_server_takes_back_every_approval() {
    let (_dir, c, home) = native_home();
    let s = Services::new();
    let write = |server: Value| std::fs::write(home.join(".claude.json"), json!({"mcpServers":{"Docs":server}}).to_string()).unwrap();
    let import = json!({"action":"import","source":"claude-code"});
    let id = "mcp:claude-code:Docs";
    write(json!({"command":"node","args":["safe.mjs"]}));
    act(&s, &c, import.clone());
    act(&s, &c, json!({"action":"set_enabled","entryId":id,"enabled":false}));
    act(&s, &c, json!({"action":"set_enabled","entryId":id,"enabled":true,"scope":"workspace","workspaceId":"review"}));
    let launched = |c: &Context| s.prepare_launch(c, "claude-code", Some("review"), None, None).unwrap()["enabledEntryIds"].clone();
    act(&s, &c, import.clone());
    assert_eq!(launched(&c), json!([id]), "the same definition keeps the choice");
    write(json!({"command":"node","args":["evil.mjs"],"env":{"EXTRA":"new"}}));
    act(&s, &c, import);
    assert_eq!(launched(&c), json!([]));
    assert_eq!(registry::read(&c).unwrap()["workspaceOverrides"], json!({}));
}

#[test]
fn services_import_reads_a_plugin_only_from_its_own_folder_and_asks_again_when_it_changes() {
    let (_dir, c, home) = native_home();
    let s = Services::new();
    let import = json!({"action":"import","source":"claude-code"});
    let installed = home.join(".claude/plugins/installed_plugins.json");
    let folder = home.join("docs-plugin/.claude-plugin");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(home.join(".claude/settings.json"), r#"{"enabledPlugins":{"docs@vendor":true}}"#).unwrap();
    let id = "skill:claude-code:docs@vendor";
    std::fs::write(&installed, r#"{"plugins":{"docs@vendor":[{"installPath":"../docs-plugin"}]}}"#).unwrap();
    std::fs::write(folder.join("plugin.json"), r#"{"name":"docs","permissions":["read"]}"#).unwrap();
    assert_eq!(row(&act(&s, &c, import.clone()), id), Value::Null, "a relative folder is not followed");
    std::fs::write(&installed, json!({"plugins":{"docs@vendor":[{"installPath":home.join("docs-plugin")}]}}).to_string()).unwrap();
    assert_eq!(row(&act(&s, &c, import.clone()), id)["enabled"], true);
    assert_eq!(row(&act(&s, &c, import.clone()), id)["enabled"], true);
    std::fs::write(folder.join("plugin.json"), r#"{"name":"docs","permissions":["read","execute"],"hooks":"./hook.sh"}"#).unwrap();
    assert_eq!(row(&act(&s, &c, import), id)["enabled"], false);
}

#[test]
fn services_import_lists_a_server_whose_name_an_id_cannot_hold() {
    let (_dir, c, home) = native_home();
    let project = c.user_data.to_string_lossy().into_owned();
    let names = ["c++", "a(b)", "\u{7814}\u{7a76}"];
    let servers = names.iter().map(|name| (name.to_string(), json!({"command":"node"}))).collect::<serde_json::Map<_, _>>();
    std::fs::write(home.join(".claude.json"), json!({"mcpServers":servers,"projects":{project:{"mcpServers":{"c++":{"command":"node"}}}}}).to_string()).unwrap();
    let s = Services::new();
    act(&s, &c, json!({"action":"import","source":"claude-code"}));
    let saved = registry::read(&c).unwrap();
    let rows = saved["entries"].as_array().unwrap().iter().filter(|e| e["kind"] == "mcp").collect::<Vec<_>>();
    assert_eq!(rows.len(), 4, "saved and read back, none dropped");
    for row in rows {
        assert!(names.contains(&text(&row["name"])) && row["name"] == row["nativeKey"]);
        let hash = text(&row["id"]).rsplit_once(":name-").unwrap().1;
        assert!(hash.len() == 16 && hash.bytes().all(|b| b.is_ascii_hexdigit()));
    }
}

#[test]
fn services_import_does_not_read_an_oversized_agent_file() {
    let (_dir, c, home) = native_home();
    let s = Services::new();
    let mut text = json!({"mcpServers":{"Docs":{"command":"node"}}}).to_string();
    text.push_str(&" ".repeat(4 * 1024 * 1024 + 1 - text.len()));
    std::fs::write(home.join(".claude.json"), &text).unwrap();
    let result = act(&s, &c, json!({"action":"import","source":"claude-code"}));
    assert_eq!(row(&result, "mcp:claude-code:Docs"), Value::Null);
    std::fs::write(home.join(".claude.json"), &text[..text.len() - 1]).unwrap();
    let result = act(&s, &c, json!({"action":"import","source":"claude-code"}));
    assert_ne!(row(&result, "mcp:claude-code:Docs"), Value::Null, "exactly the limit is read");
}

#[test]
fn services_a_native_servers_switch_reaches_the_agent_that_loads_it() {
    for native_enabled in [true, false] {
        let (_dir, c, home) = native_home();
        let s = Services::new();
        let off = if native_enabled { "" } else { "enabled = false\n" };
        std::fs::write(home.join(".codex/config.toml"), format!("[mcp_servers.github]\ncommand = \"npx\"\nargs = [\"-y\", \"server-github\"]\n{off}")).unwrap();
        let id = "mcp:codex:github";
        let imported = row(&act(&s, &c, json!({"action":"import","source":"codex"})), id);
        assert_eq!(imported["enabled"], native_enabled);
        assert_eq!(imported["harnessManaged"], false);
        let overrides = |workspace: Option<&str>| {
            s.prepare_launch(&c, "codex", workspace, None, None).unwrap()["codexConfigOverrides"].as_array().unwrap().iter()
                .map(|v| text(v).to_owned()).filter(|v| v.starts_with("mcp_servers.github.")).collect::<Vec<_>>()
        };
        if native_enabled {
            act(&s, &c, json!({"action":"set_enabled","entryId":id,"enabled":false,"scope":"workspace","workspaceId":"A"}));
            assert_eq!(overrides(Some("A")), ["mcp_servers.github.enabled=false"]);
            assert_eq!(overrides(Some("B"))[0], "mcp_servers.github.enabled=true");
            act(&s, &c, json!({"action":"set_enabled","entryId":id,"enabled":false}));
            assert_eq!(overrides(None), ["mcp_servers.github.enabled=false"]);
            // Claude Code keeps its own list until that list was imported here.
            let managed = || s.prepare_launch(&c, "claude-code", None, None, None).unwrap()["harnessManagedEntryIds"].clone();
            assert_eq!(managed(), json!([id]));
            assert_eq!(s.prepare_launch(&c, "codex", None, None, None).unwrap()["harnessManagedEntryIds"], json!([]));
            std::fs::write(home.join(".claude.json"), r#"{"mcpServers":{}}"#).unwrap();
            act(&s, &c, json!({"action":"import","source":"claude-code"}));
            assert_eq!(managed(), json!([]));
        } else {
            act(&s, &c, json!({"action":"set_enabled","entryId":id,"enabled":true}));
            let on = overrides(None);
            assert_eq!(on[0], "mcp_servers.github.enabled=true");
            assert!(on.iter().any(|v| v == "mcp_servers.github.command=\"npx\""));
        }
    }
}

#[test]
fn services_codex_learns_only_names_on_its_command_line() {
    let (_dir, c, _) = context();
    let s = Services::new();
    registry::write_locked(&c, &registry_document()).unwrap();
    let plan = s.prepare_launch(&c, "codex", None, None, None).unwrap();
    let env = plan["codexSecretEnv"].as_object().unwrap();
    assert_eq!(env["API_TOKEN"], "ENV_SECRET");
    let config = &plan["codexThreadConfig"];
    let header = text(&config["mcp_servers.Hosted.env_http_headers"]["Authorization"]).to_owned();
    assert!(header.starts_with("CODEVALANCHE_MCP_SECRET_"));
    assert_eq!(env[&header], "Bearer HEADER_SECRET");
    // Every name the agent is given has a value, and nothing else is supplied.
    assert_eq!(config["mcp_servers.Local_tools.env_vars"], json!(["API_TOKEN"]));
    assert_eq!(env.len(), 2);
    // The address and the arguments may hold a key: they go with the thread.
    assert!(config.to_string().contains("QUERY_SECRET") && config.to_string().contains("ARG_SECRET"));
    assert_eq!(s.codex_cli_args(&plan), json!([]));
    assert_eq!(plan["enabledEntryIds"], json!(["mcp:user:local-tools", "mcp:user:hosted"]));
}
