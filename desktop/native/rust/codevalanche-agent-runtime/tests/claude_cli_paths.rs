use codevalanche_agent_runtime::runtime::plugin_launch;
use serde_json::json;

#[test]
fn claude_cli_receives_ordinary_drive_and_unc_paths_only_at_the_path_boundary() {
    for (path, expected) in [
        (r"\\?\C:\Profile With Spaces\mcp.json", r"C:\Profile With Spaces\mcp.json"),
        (r"\\?\UNC\server\share\plugins", r"\\server\share\plugins"),
        (r"C:\ordinary\plugins", r"C:\ordinary\plugins"),
        (r"\\server\share\plugins", r"\\server\share\plugins"),
        ("/tmp/ordinary/plugins", "/tmp/ordinary/plugins"),
        (r"\\?\Volume{fixture}\plugins", r"\\?\Volume{fixture}\plugins"),
    ] {
        let plan = json!({"pluginDirs":[path],"strictMcp":true,
            "mcpServers":{"fixture":{"type":"stdio","command":"fixture-server","args":[]}},
            "claudeDisabledPluginKeys":["literal\\?\\plugin"]});
        let args = plugin_launch::claude_args(&plan, Some(path));
        assert_eq!(args[1], expected);
        let config = args.iter().position(|arg| arg == "--mcp-config").unwrap();
        assert_eq!(args[config + 1], expected);
        let settings = args.iter().position(|arg| arg == "--settings").unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&args[settings+1]).unwrap(),
            json!({"enabledPlugins":{"literal\\?\\plugin":false}}));
    }
}

#[cfg(windows)]
#[test]
fn a_private_mcp_file_is_readable_at_the_exact_path_given_to_claude() {
    let root = tempfile::tempdir().unwrap();
    let private = root.path().join("private with spaces");
    std::fs::create_dir_all(&private).unwrap();
    let canonical = private.canonicalize().unwrap();
    assert!(canonical.to_string_lossy().starts_with(r"\\?\"));
    let plan = json!({"mcpServers":{"fixture":{"type":"stdio","command":"fixture-server","args":[]}}});
    let launch = plugin_launch::prepare_claude(&plan, Some(&canonical));
    let index = launch.extra_args.iter().position(|arg| arg == "--mcp-config").unwrap();
    let supplied = &launch.extra_args[index+1];
    assert!(!supplied.starts_with(r"\\?\"), "Claude must not receive a verbatim namespace");
    assert_eq!(serde_json::from_str::<serde_json::Value>(&std::fs::read_to_string(supplied).unwrap()).unwrap(),
        json!({"mcpServers":plan["mcpServers"]}));
    let expected_file = std::path::Path::new(supplied).canonicalize().unwrap();
    assert!(expected_file.starts_with(&canonical));
    drop(launch.run);
    assert!(!expected_file.exists());
}

/// 1.1.90.3: only a launch that lost its `mcp.json` carries the notice.
#[test]
fn a_written_mcp_file_carries_no_connectors_notice_and_a_blocked_one_does() {
    let root = tempfile::tempdir().unwrap();
    let plan = json!({"mcpServers":{"fixture":{"type":"stdio","command":"fixture-server","args":[]}}});
    let written = plugin_launch::prepare_claude(&plan, Some(&root.path().join("private")));
    assert!(written.extra_args.iter().any(|arg| arg == "--mcp-config"));
    assert_eq!(written.run.notice, None);
    let blocked = root.path().join("blocked");
    std::fs::write(&blocked, b"a file").unwrap();
    let lost = plugin_launch::prepare_claude(&plan, Some(&blocked));
    assert!(!lost.extra_args.iter().any(|arg| arg == "--mcp-config"));
    assert_eq!(lost.run.notice, Some(plugin_launch::CONNECTORS_UNAVAILABLE));
    // No servers asked for: nothing is missing, nothing is said.
    let none = plugin_launch::prepare_claude(&json!({"mcpServers":{}}), Some(&blocked));
    assert_eq!(none.run.notice, None);
}
