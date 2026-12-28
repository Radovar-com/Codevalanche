use super::*;
use std::collections::BTreeSet;

#[derive(Default)]
struct FakeRuntime {
    files: BTreeSet<String>,
    reads: BTreeMap<String, String>,
    writes: BTreeMap<String, String>,
    probes: Vec<ProbeInvocation>,
    probe_result: Option<ProbeResult>,
    probe_results: BTreeMap<String, ProbeResult>,
}

impl Runtime for FakeRuntime {
    fn is_file(&self, path: &str) -> bool {
        self.files.contains(path)
    }
    fn modified_ms(&self, _path: &str) -> Option<i64> {
        Some(7)
    }
    fn read_text(&self, path: &str) -> Option<String> {
        self.reads.get(path).cloned()
    }
    fn write_text(&mut self, path: &str, contents: &str) -> bool {
        self.writes.insert(path.into(), contents.into());
        true
    }
    fn run(&mut self, invocation: ProbeInvocation) -> ProbeResult {
        let result = self.probe_results.get(&invocation.executable).cloned();
        self.probes.push(invocation);
        result
            .or_else(|| self.probe_result.clone())
            .unwrap_or(ProbeResult {
                ok: true,
                stdout: String::new(),
                failure: None,
            })
    }
}

#[test]
fn windows_path_characterization_keeps_relative_entries_and_native_before_batch() {
    let mut request = input(Some("claude"));
    request.spec.runtime_authority.resolve_on_path = true;
    request
        .env
        .insert("PATH".into(), r"relative;C:\real".into());
    let mut runtime = FakeRuntime::default();
    runtime.files.extend([
        r"relative\claude.exe".into(),
        r"relative\claude.cmd".into(),
        r"C:\real\claude.exe".into(),
    ]);
    assert_eq!(
        discover_with(&request, &mut runtime)
            .executable_path
            .as_deref(),
        Some(r"relative\claude.exe")
    );
}

#[test]
fn posix_path_never_selects_a_command_relative_to_the_working_directory() {
    for platform in ["darwin", "linux"] {
        let mut request = input(Some("claude"));
        request.platform = platform.into();
        request.spec.runtime_authority.resolve_on_path = true;
        request
            .env
            .insert("PATH".into(), "relative:.:/usr/local/bin".into());
        let mut runtime = FakeRuntime::default();
        runtime.files.extend([
            "relative/claude".into(),
            "./claude".into(),
            "/usr/local/bin/claude".into(),
        ]);
        assert_eq!(
            discover_with(&request, &mut runtime)
                .executable_path
                .as_deref(),
            Some("/usr/local/bin/claude"),
            "{platform}"
        );
    }
}

#[test]
fn darwin_without_shell_environment_observes_the_account_login_path() {
    let mut request = input(None);
    request.platform = "darwin".into();
    request.env = BTreeMap::from([
        ("PATH".into(), "/usr/bin:/bin".into()),
        ("HOME".into(), "/Users/owner".into()),
        ("SECRET_TOKEN".into(), "must-not-cross".into()),
    ]);
    request.spec.login_shell_probe = true;
    let mut runtime = FakeRuntime::default();
    runtime.files.extend([
        "/usr/bin/id".into(),
        "/usr/bin/dscl".into(),
        "/opt/local/bin/fish".into(),
        "/opt/homebrew/bin/claude".into(),
    ]);
    for (program, stdout) in [
        ("/usr/bin/id", "owner\n"),
        ("/usr/bin/dscl", "UserShell: /opt/local/bin/fish\n"),
        ("/opt/local/bin/fish", "/opt/homebrew/bin:/usr/bin:/bin"),
    ] {
        runtime.probe_results.insert(
            program.into(),
            ProbeResult {
                ok: true,
                stdout: stdout.into(),
                failure: None,
            },
        );
    }
    let result = discover_with(&request, &mut runtime);
    assert!(result
        .trail
        .iter()
        .any(|entry| entry.source == DiscoverySource::LoginShellPath
            && entry.path == "/opt/homebrew/bin/claude"
            && entry.exists));
    assert!(
        result.executable_path.is_none(),
        "OS discovery must not replace the provider's runtime authority"
    );
    assert_eq!(runtime.probes[0].executable, "/usr/bin/id");
    assert_eq!(runtime.probes[0].args, ["-un"]);
    assert_eq!(runtime.probes[1].executable, "/usr/bin/dscl");
    assert_eq!(
        runtime.probes[1].args,
        [".", "-read", "/Users/owner", "UserShell"]
    );
    assert_eq!(runtime.probes[2].executable, "/opt/local/bin/fish");
    assert!(runtime
        .probes
        .iter()
        .all(|probe| !probe.env.contains_key("SECRET_TOKEN") && probe.timeout_ms <= 4_000));
}

#[test]
fn darwin_without_an_available_account_shell_uses_the_trusted_default() {
    let mut request = input(None);
    request.platform = "darwin".into();
    request.env.clear();
    request.spec.login_shell_probe = true;
    let mut runtime = FakeRuntime::default();
    runtime
        .files
        .extend(["/bin/zsh".into(), "/login/bin/claude".into()]);
    runtime.probe_results.insert(
        "/bin/zsh".into(),
        ProbeResult {
            ok: true,
            stdout: "/login/bin:/usr/bin".into(),
            failure: None,
        },
    );
    assert!(discover_with(&request, &mut runtime)
        .trail
        .iter()
        .any(|entry| entry.source == DiscoverySource::LoginShellPath
            && entry.path == "/login/bin/claude"
            && entry.exists));
}

#[test]
fn invalid_account_query_output_cannot_become_another_query_argument() {
    let mut request = input(None);
    request.platform = "darwin".into();
    request.env.clear();
    request.spec.login_shell_probe = true;
    let mut runtime = FakeRuntime::default();
    runtime.files.extend([
        "/usr/bin/id".into(),
        "/usr/bin/dscl".into(),
        "/bin/zsh".into(),
        "/login/bin/claude".into(),
    ]);
    runtime.probe_results.insert(
        "/usr/bin/id".into(),
        ProbeResult {
            ok: true,
            stdout: "owner\nUserShell: /untrusted".into(),
            failure: None,
        },
    );
    runtime.probe_results.insert(
        "/bin/zsh".into(),
        ProbeResult {
            ok: true,
            stdout: "/login/bin".into(),
            failure: None,
        },
    );
    assert!(discover_with(&request, &mut runtime)
        .trail
        .iter()
        .any(|entry| entry.source == DiscoverySource::LoginShellPath
            && entry.path == "/login/bin/claude"
            && entry.exists));
    assert_eq!(
        runtime
            .probes
            .iter()
            .map(|probe| probe.executable.as_str())
            .collect::<Vec<_>>(),
        ["/usr/bin/id", "/bin/zsh"]
    );
}

#[test]
fn linux_without_shell_environment_uses_the_native_account_record() {
    let mut request = input(None);
    request.platform = "linux".into();
    request.env.clear();
    request.spec.login_shell_probe = true;
    let mut runtime = FakeRuntime::default();
    runtime.files.extend([
        "/usr/bin/id".into(),
        "/usr/bin/getent".into(),
        "/usr/local/bin/zsh".into(),
        "/login/bin/claude".into(),
    ]);
    for (program, stdout) in [
        ("/usr/bin/id", "owner\n"),
        (
            "/usr/bin/getent",
            "owner:x:1000:1000::/home/owner:/usr/local/bin/zsh\n",
        ),
        ("/usr/local/bin/zsh", "/login/bin:/usr/bin"),
    ] {
        runtime.probe_results.insert(
            program.into(),
            ProbeResult {
                ok: true,
                stdout: stdout.into(),
                failure: None,
            },
        );
    }
    assert!(discover_with(&request, &mut runtime)
        .trail
        .iter()
        .any(|entry| entry.source == DiscoverySource::LoginShellPath
            && entry.path == "/login/bin/claude"
            && entry.exists));
    assert_eq!(runtime.probes[1].executable, "/usr/bin/getent");
    assert_eq!(runtime.probes[1].args, ["passwd", "owner"]);
}

fn input(authority: Option<&str>) -> QualificationInput {
    QualificationInput {
        platform: "win32".into(),
        env: BTreeMap::from([
            ("PATH".into(), r"C:\global;C:\real".into()),
            ("PATHEXT".into(), ".CMD;.EXE".into()),
            ("SECRET_TOKEN".into(), "must-not-cross".into()),
        ]),
        process_exec_path: r"C:\node\node.exe".into(),
        searched_at: "2026-08-17T00:00:00.000Z".into(),
        now_ms: 1_000,
        spec: DiscoverySpec {
            cli_id: "claude".into(),
            configured_path_env_vars: vec![],
            path_command: Some("claude".into()),
            official_locations: vec![],
            npm_global_bin_name: None,
            bundled_runtime: None,
            login_shell_probe: false,
            runtime_authority: RuntimeAuthority {
                executable_path: authority.map(str::to_owned),
                detail: "product resolver selected it.".into(),
                resolved_on_disk: None,
                resolve_on_path: false,
            },
            sign_in_command: None,
            version_probe: true,
        },
        codex_vendored_pinned_version: None,
        codex_vendored_binary: false,
    }
}

#[test]
fn version_parser_accepts_the_product_shapes_and_rejects_noise() {
    assert_eq!(
        parse_cli_version("codex", "codex-cli 0.145.0"),
        Some("0.145.0".into())
    );
    assert_eq!(
        parse_cli_version("claude", "1.0.60 (Claude Code)"),
        Some("1.0.60".into())
    );
    assert_eq!(parse_cli_version("claude", "no version here"), None);
    assert_eq!(parse_cli_version("claude", ""), None);
}

#[test]
fn only_the_runtime_resolver_can_select_a_diagnostic_path() {
    let mut runtime = FakeRuntime::default();
    runtime
        .files
        .extend([r"C:\global\claude.exe".into(), r"C:\real\claude.exe".into()]);
    let result = discover_with(&input(Some(r"C:\real\claude.exe")), &mut runtime);
    assert_eq!(
        result.executable_path.as_deref(),
        Some(r"C:\real\claude.exe")
    );
    assert!(result
        .trail
        .iter()
        .any(|entry| entry.path == r"C:\global\claude.exe" && !entry.selectable));
    assert_eq!(
        result.trail.iter().filter(|entry| entry.selectable).count(),
        1
    );
}

#[test]
fn an_absent_runtime_authority_never_promotes_a_path_hit() {
    let mut runtime = FakeRuntime::default();
    runtime.files.insert(r"C:\global\claude.exe".into());
    let result = discover_with(&input(None), &mut runtime);
    assert_eq!(result.executable_path, None);
    assert_eq!(result.source, None);
    assert!(result
        .trail
        .last()
        .is_some_and(|entry| entry.selectable && !entry.exists));
}

#[test]
fn windows_path_prefers_a_real_image_over_a_shim() {
    let mut runtime = FakeRuntime::default();
    runtime
        .files
        .extend([r"C:\bin\claude.cmd".into(), r"C:\bin\claude.exe".into()]);
    let env = BTreeMap::from([
        ("PATH".into(), r"C:\bin".into()),
        ("PATHEXT".into(), ".CMD;.EXE".into()),
    ]);
    assert_eq!(
        resolve_command_on_path("claude", Platform::Windows, &env, None, &runtime).as_deref(),
        Some(r"C:\bin\claude.exe")
    );
}

#[test]
fn unsafe_windows_shims_never_reach_cmd_and_child_env_is_secret_free() {
    assert!(version_invocation(r"C:\safe\claude.cmd", Platform::Windows).is_some());
    assert!(version_invocation(r"C:\bad&whoami\claude.cmd", Platform::Windows).is_none());
    let mut runtime = FakeRuntime::default();
    runtime.files.insert(r"C:\real\claude.exe".into());
    runtime.probe_result = Some(ProbeResult {
        ok: true,
        stdout: "1.2.3".into(),
        failure: None,
    });
    let output = qualify_with(input(Some(r"C:\real\claude.exe")), &mut runtime);
    assert_eq!(output.detected_version.as_deref(), Some("1.2.3"));
    assert!(!runtime.probes[0].env.contains_key("SECRET_TOKEN"));
}

/// An npm global install on Windows is a `.cmd` shim. The shim itself is the
/// program and `--version` its only argument, so `std::process::Command`
/// launches it through its own batch-file path (cmd.exe with the
/// platform's quoting). A hand-built `cmd.exe /d /s /c "\"<shim>\" --version"`
/// string is re-quoted by Command's MSVCRT rules into `\"<shim>\"`, which
/// cmd.exe cannot parse, so the version was lost for every npm shim.
#[test]
fn a_windows_shim_is_handed_to_the_platform_batch_launcher_as_an_argument_array() {
    let shim = r"C:\Users\Jane Doe\AppData\Roaming\npm\claude.cmd";
    assert_eq!(
        version_invocation(shim, Platform::Windows),
        Some((shim.to_owned(), vec!["--version".to_owned()]))
    );
}

#[cfg(windows)]
#[test]
fn an_npm_cmd_shim_under_a_spaced_path_reports_its_version() {
    let root = std::env::temp_dir().join(format!("cv cli discovery {}", std::process::id()));
    let prefix = root.join("npm prefix");
    std::fs::create_dir_all(&prefix).unwrap();
    let shim = prefix.join("claude.cmd");
    // Answers only when `--version` arrives intact as its first argument.
    std::fs::write(
        &shim,
        "@echo off\r\nif not \"%~1\"==\"--version\" exit /b 3\r\necho 2.1.280 (Claude Code)\r\n",
    )
    .unwrap();
    let path = shim.to_string_lossy().into_owned();
    let mut request = input(Some(&path));
    request.env = ["PATH", "PATHEXT", "SystemRoot", "ComSpec", "TEMP", "TMP"]
        .iter()
        .filter_map(|key| {
            std::env::var(key)
                .ok()
                .map(|value| ((*key).to_owned(), value))
        })
        .collect();
    let (version, refusal) = probe_version(&path, &request, &mut StdRuntime);
    let _ = std::fs::remove_dir_all(&root);
    assert_eq!(refusal, None);
    assert_eq!(version.as_deref(), Some("2.1.280"));
}

/// The arguments of an npm shim pass through cmd.exe, which must neither run
/// nor expand what is inside them.
#[cfg(windows)]
#[test]
fn a_windows_shim_receives_hostile_arguments_as_text() {
    let root = std::env::temp_dir().join(format!("cv cli arguments {}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let injected = root.join("injected.txt");
    // Each argument has its own exit code; 0 only when all arrive as written.
    let body = "@echo off\r\nif not \"%~1\"==\"auth\" exit /b 11\r\nif not \"%~2\"==\"%%CV_EXPANSION%%\" exit /b 12\r\nif not \"%~3\"==\"!CV_EXPANSION!\" exit /b 13\r\nif not \"%~4\"==\"a&b|c<d>e^f\" exit /b 14\r\nif not \"%~5\"==\"a b\" exit /b 15\r\necho received\r\n";
    let run = |name: &str, args: Vec<String>| {
        let shim = root.join(name);
        std::fs::write(&shim, body).unwrap();
        let mut env: BTreeMap<String, String> = ["PATH", "PATHEXT", "SystemRoot", "ComSpec", "TEMP", "TMP"]
            .iter()
            .filter_map(|key| std::env::var(key).ok().map(|value| ((*key).to_owned(), value)))
            .collect();
        env.insert("CV_EXPANSION".into(), "EXPANDED".into());
        run_process(ProbeInvocation {
            executable: shim.to_string_lossy().into_owned(),
            args,
            env,
            timeout_ms: 10_000,
        })
    };
    let literal = ["auth", "%CV_EXPANSION%", "!CV_EXPANSION!", "a&b|c<d>e^f", "a b"].map(String::from).to_vec();
    for name in ["claude.cmd", "claude & tools.cmd"] {
        let result = run(name, literal.clone());
        assert!(result.ok && result.stdout.contains("received"), "{name}: {result:?}");
    }
    // A quote that closes the argument early must not start a second command.
    let breaks_out = format!("\" & echo INJECTED>\"{}\" & rem \"", injected.display());
    run("claude.cmd", vec!["auth".into(), breaks_out]);
    let escaped = injected.exists();
    let _ = std::fs::remove_dir_all(&root);
    assert!(!escaped, "an argument ran a second command");
}

#[test]
fn the_vendored_codex_pin_is_the_only_asserted_compatibility() {
    assert!(matches!(
        resolve_compatibility("codex", Some("0.145.0"), Some("0.145.0"), true),
        Compatibility::Supported { .. }
    ));
    assert!(matches!(
        resolve_compatibility("codex", Some("0.1.0"), Some("0.145.0"), true),
        Compatibility::Unsupported { .. }
    ));
    assert!(matches!(
        resolve_compatibility("codex", Some("0.1.0"), Some("0.145.0"), false),
        Compatibility::NotAsserted { .. }
    ));
    assert!(matches!(
        resolve_compatibility("claude", Some("0.1.0"), None, false),
        Compatibility::NotAsserted { .. }
    ));
}

#[test]
fn login_shell_path_is_cached_only_under_the_codevalanche_data_root() {
    let mut request = input(None);
    request.platform = "linux".into();
    request.env = BTreeMap::from([
        ("PATH".into(), "/usr/bin".into()),
        ("SHELL".into(), "/bin/zsh".into()),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            "/codevalanche-data".into(),
        ),
    ]);
    request.spec.path_command = Some("claude".into());
    request.spec.login_shell_probe = true;
    let mut runtime = FakeRuntime::default();
    runtime
        .files
        .extend(["/bin/zsh".into(), "/login/bin/claude".into()]);
    runtime.probe_result = Some(ProbeResult {
        ok: true,
        stdout: "/login/bin".into(),
        failure: None,
    });

    let first = discover_with(&request, &mut runtime);
    assert!(first
        .trail
        .iter()
        .any(|entry| entry.source == DiscoverySource::LoginShellPath
            && entry.path == "/login/bin/claude"
            && entry.exists
            && !entry.selectable));
    let cache_path = "/codevalanche-data/cli-qualification/login-shell-path.json";
    let cache = runtime
        .writes
        .get(cache_path)
        .cloned()
        .expect("Codevalanche-owned cache");
    assert!(!runtime
        .writes
        .keys()
        .any(|path| !path.starts_with("/codevalanche-data/")));

    let mut cached_runtime = FakeRuntime::default();
    cached_runtime
        .files
        .extend(["/bin/zsh".into(), "/login/bin/claude".into()]);
    cached_runtime.reads.insert(cache_path.into(), cache);
    let second = discover_with(&request, &mut cached_runtime);
    assert!(second
        .trail
        .iter()
        .any(|entry| entry.detail.contains("cached login-shell PATH")));
    assert!(
        cached_runtime.probes.is_empty(),
        "a valid cache must avoid another shell spawn"
    );
}

#[test]
fn npm_diagnostics_are_derived_from_the_real_node_binary() {
    let mut request = input(None);
    request
        .env
        .insert("APPDATA".into(), r"C:\Users\u\AppData\Roaming".into());
    request.spec.path_command = None;
    request.spec.npm_global_bin_name = Some("claude".into());
    let mut runtime = FakeRuntime::default();
    runtime.files.extend([
        r"C:\node\node.exe".into(),
        r"C:\Users\u\AppData\Roaming\npm\claude.exe".into(),
    ]);
    request.process_exec_path = r"C:\node\node.exe".into();

    let result = discover_with(&request, &mut runtime);
    assert!(result
        .trail
        .iter()
        .any(|entry| entry.source == DiscoverySource::NpmGlobalPrefix
            && entry.path == r"C:\Users\u\AppData\Roaming\npm\claude.exe"));
    assert!(!result
        .trail
        .iter()
        .any(|entry| entry.path.contains("npm-global")));
}

#[test]
fn child_output_is_never_echoed_in_a_refusal() {
    let secret = "sk-secret-child-output";
    let mut runtime = FakeRuntime::default();
    runtime.files.insert(r"C:\real\claude.exe".into());
    runtime.probe_result = Some(ProbeResult {
        ok: false,
        stdout: secret.into(),
        failure: Some(ProbeFailure::ExitNonzero),
    });
    let output = qualify_with(input(Some(r"C:\real\claude.exe")), &mut runtime);
    assert_eq!(
        output.version_refusal,
        Some(VersionRefusalCode::NoVersionInOutput)
    );
    let wire = serde_json::to_string(&output).expect("wire output");
    assert!(!wire.contains(secret));
}

#[test]
fn claude_permission_modes_come_only_from_the_exact_executables_help() {
    let mut runtime = FakeRuntime::default();
    runtime.files.insert(r"C:\real\claude.exe".into());
    runtime.probe_result = Some(ProbeResult {
            ok: true,
            stdout: "--permission-mode <mode> Permission mode (choices: \"acceptEdits\", \"auto\", \"bypassPermissions\", \"manual\", \"dontAsk\", \"plan\")".into(),
            failure: None,
        });

    let output = qualify_with(input(Some(r"C:\real\claude.exe")), &mut runtime);

    assert_eq!(
        output.permission_profiles,
        Some(vec![
            "acceptEdits".into(),
            "auto".into(),
            "bypassPermissions".into(),
            "manual".into(),
            "dontAsk".into(),
            "plan".into(),
        ])
    );
    assert_eq!(
        runtime.probes.len(),
        2,
        "version and help are separate bounded probes"
    );
    assert_eq!(runtime.probes[1].executable, r"C:\real\claude.exe");
    assert_eq!(runtime.probes[1].args, vec!["--help"]);
}

#[test]
fn claude_permission_modes_accept_the_official_wrapped_help_layout() {
    assert_eq!(
        parse_claude_permission_profiles(
            "  --permission-mode <mode>              Permission mode to use for the session\n\
                                                          (choices: \"acceptEdits\", \"auto\",\n\
                                                           \"bypassPermissions\", \"manual\",\n\
                                                           \"dontAsk\", \"plan\")\n\
                   --plugin-dir <path>                   Load a plugin"
        ),
        Some(vec![
            "acceptEdits".into(),
            "auto".into(),
            "bypassPermissions".into(),
            "manual".into(),
            "dontAsk".into(),
            "plan".into(),
        ])
    );
}

#[test]
fn gemini_approval_modes_come_only_from_the_exact_launchers_help() {
    let mut runtime = FakeRuntime::default();
    let launcher = r"C:\Users\u\AppData\Roaming\npm\gemini.cmd";
    runtime.files.insert(launcher.into());
    runtime.probe_result = Some(ProbeResult {
            ok: true,
            // Gemini CLI 0.63.0 `--help` layout; the flag line is verbatim.
            stdout: "  -y, --yolo                      Automatically accept all actions?  [boolean] [default: false]\n      --approval-mode             Set the approval mode: default (prompt for approval), auto_edit (auto-approve edit tools), yolo (auto-approve all tools), plan (read-only mode)  [string] [choices: \"default\", \"auto_edit\", \"yolo\", \"plan\"]\n      --policy                    Additional policy files  [array]".into(),
            failure: None,
        });
    let mut gemini = input(Some(launcher));
    gemini.spec.cli_id = "gemini".into();

    let output = qualify_with(gemini, &mut runtime);

    assert_eq!(
        output.permission_profiles,
        Some(vec![
            "default".into(),
            "auto_edit".into(),
            "yolo".into(),
            "plan".into()
        ])
    );
    assert_eq!(
        runtime.probes.len(),
        2,
        "version and help are separate bounded probes"
    );
    assert_eq!(runtime.probes[1].executable, launcher);
    assert_eq!(runtime.probes[1].args, vec!["--help"]);
}

#[test]
fn gemini_approval_modes_stop_at_the_next_option_and_refuse_a_malformed_list() {
    assert_eq!(
            parse_gemini_approval_modes(
                "      --approval-mode   Set the approval mode  [string]\n  -s, --sandbox  Run in sandbox?  [boolean] [choices: \"a\"]"
            ),
            None,
            "another option's choices are never read as the approval modes"
        );
    assert_eq!(
            parse_gemini_approval_modes(
                "      --approval-mode   Set it  [string]\n                        [choices: \"default\", \"plan\"]\n      --policy  x"
            ),
            Some(vec!["default".into(), "plan".into()])
        );
    assert_eq!(
        parse_gemini_approval_modes("--approval-mode [choices: \"yolo\", \"yolo\"]"),
        None
    );
    assert_eq!(parse_gemini_approval_modes("no approval flag"), None);
}

#[test]
fn an_unsafe_gemini_shim_path_is_never_probed_for_help() {
    let mut runtime = FakeRuntime::default();
    let launcher = r"C:\odd&dir\gemini.cmd";
    runtime.files.insert(launcher.into());
    let mut gemini = input(Some(launcher));
    gemini.spec.cli_id = "gemini".into();

    let output = qualify_with(gemini, &mut runtime);

    assert_eq!(output.permission_profiles, None);
    assert!(runtime.probes.is_empty());
}

#[test]
fn a_cli_without_a_declared_mode_flag_is_never_probed_for_help() {
    let mut runtime = FakeRuntime::default();
    runtime.files.insert(r"C:\real\kimi.exe".into());
    let mut kimi = input(Some(r"C:\real\kimi.exe"));
    kimi.spec.cli_id = "kimi".into();

    let output = qualify_with(kimi, &mut runtime);

    assert_eq!(output.permission_profiles, None);
    assert_eq!(runtime.probes.len(), 1, "only the version probe");
}

#[test]
fn a_failed_or_malformed_help_probe_publishes_no_claude_permission_catalog() {
    assert_eq!(
        parse_claude_permission_profiles("no permission choices here"),
        None
    );
    assert_eq!(
        parse_claude_permission_profiles(
            "--permission-mode <mode> (choices: \"manual\", \"manual\", \" padded \" )"
        ),
        None
    );
}
