//! Drive the same private MCP executable the native plan ships. No provider
//! process, browser profile or account participates in this protocol test.
use codevalanche_claude_permission_bridge::{
    host::{BridgeHost, RunOptions},
    real_browser::{self, codex, GROUP},
};
use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

#[test]
fn real_browser_stdio_uses_current_run_configuration_and_no_ambient_grants() {
    let dir = tempfile::tempdir().unwrap();
    let executable =
        std::path::PathBuf::from(env!("CARGO_BIN_EXE_codevalanche-claude-permission-bridge"));
    let seen = Arc::new(Mutex::new(Vec::new()));
    for (run, enable, images) in [
        ("before", false, false),
        ("active", true, true),
        ("text", true, false),
        ("codex-resume", true, true),
        ("codex-fork", true, false),
        ("after", false, false),
    ] {
        let mut options = RunOptions::new(dir.path(), executable.clone(), run);
        if enable {
            options = options.enable(real_browser::ENABLED);
        }
        if images {
            options = options.enable(real_browser::IMAGES);
        }
        let codex_turn = run.starts_with("codex-");
        if codex_turn {
            options.server_name = codex::SERVER.into();
        }
        let history = seen.clone();
        let plan = BridgeHost::reserve()
            .unwrap()
            .prepare(
                options,
                Arc::new(move |body, cancel| {
                    assert!(!cancel.is_cancelled());
                    assert_eq!(body["kind"], GROUP);
                    assert_eq!(
                        real_browser::action(
                            body["tool"].as_str().unwrap(),
                            &body["arguments"],
                            images
                        ),
                        Some("tab_open")
                    );
                    history.lock().unwrap().push(run);
                    Ok(json!({"content":[{"type":"text","text":"synthetic title"}]}))
                }),
            )
            .unwrap();
        let mut command = Command::new(&executable);
        command.env_clear();
        for key in ["SystemRoot", "TEMP", "TMP"] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        if codex_turn {
            let mut config = json!({"features.plan_tool":true});
            codex::configure(&plan, &mut config).unwrap();
            assert!(codex::configure(&plan, &mut config).is_none());
            assert_eq!(config["features.plan_tool"], true);
            assert!(!config.to_string().contains(plan.token()));
            assert!(!config.to_string().contains("127.0.0.1"));
            assert_eq!(
                config["mcp_servers.studio_user_browser.command"],
                json!(executable)
            );
            let args = config["mcp_servers.studio_user_browser.args"]
                .as_array()
                .unwrap();
            command.args(args.iter().map(|arg| arg.as_str().unwrap()));
            command
                .env("CODEVALANCHE_BROWSER_TOOLS_ENABLED", "1")
                .env(real_browser::IMAGES, "1");
        } else {
            for (key, value) in plan.server["env"].as_object().unwrap() {
                command.env(key, value.as_str().unwrap());
            }
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        for request in [
            json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}),
            json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
            json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"browser_user_tab_open","arguments":{"url":"https://example.test/"}}}),
            json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"browser_user_evaluate","arguments":{}}}),
        ] {
            writeln!(input, "{request}").unwrap();
        }
        drop(input);
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        let lines: Vec<Value> = std::str::from_utf8(&output.stdout)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(lines.len(), 4);
        let reply = |id: u64| lines.iter().find(|line| line["id"] == id).unwrap();
        assert_eq!(reply(1)["result"]["protocolVersion"], "2025-06-18");
        let listed = reply(2)["result"]["tools"].as_array().unwrap();
        assert_eq!(
            listed.len(),
            if !enable {
                0
            } else if images {
                28
            } else {
                27
            }
        );
        assert_eq!(
            listed
                .iter()
                .any(|tool| tool["name"] == real_browser::SCREENSHOT),
            images
        );
        if enable {
            assert_eq!(reply(3)["result"]["content"][0]["text"], "synthetic title");
        } else {
            assert_eq!(reply(3)["error"]["code"], -32602);
        }
        assert_eq!(reply(4)["error"]["code"], -32602);
        plan.cleanup().unwrap();
        assert!(codex::session(plan.config_path()).is_none());
    }
    assert_eq!(
        *seen.lock().unwrap(),
        ["active", "text", "codex-resume", "codex-fork"]
    );
}
