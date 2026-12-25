use crate::{
    Context, HttpRequest, HttpResponse, HttpTransport, Request, SecretCustody, TransportError,
};
use serde_json::{json, Value};
#[cfg(windows)]
#[test]
fn qualification_claude_cmd_uses_the_owned_vendor_route_for_version_and_help() {
    let (_d, mut c) = fixture();
    let prefix = c.user_data.join("npm");
    let package = prefix.join("node_modules/@anthropic-ai/claude-code");
    std::fs::create_dir_all(&package).unwrap();
    std::fs::write(
        package.join("package.json"),
        br#"{"name":"@anthropic-ai/claude-code","version":"1.2.3","bin":{"claude":"cli.js"}}"#,
    )
    .unwrap();
    std::fs::write(package.join("cli.js"),r#"if(process.argv.includes('--version'))console.log('1.2.3 (Claude Code)');else if(process.argv.includes('--help'))console.log('--permission-mode <mode> (choices: "acceptEdits", "plan")');else process.exit(22);"#).unwrap();
    for (name, body) in [
        (
            "claude.cmd",
            super::npm_shims::npm_windows_cmd_shim(
                "node_modules\\@anthropic-ai\\claude-code\\cli.js",
            ),
        ),
        (
            "claude",
            super::npm_shims::npm_windows_posix_shim(
                "node_modules/@anthropic-ai/claude-code/cli.js",
            ),
        ),
        (
            "claude.ps1",
            super::npm_shims::npm_windows_powershell_shim(
                "node_modules/@anthropic-ai/claude-code/cli.js",
            ),
        ),
    ] {
        std::fs::write(prefix.join(name), body).unwrap()
    }
    for key in ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"] {
        c.env
            .insert(key.into(), c.user_data.to_string_lossy().into_owned());
    }
    c.env
        .insert("PATH".into(), prefix.to_string_lossy().into_owned());
    c.env.insert(
        "CODEVALANCHE_CLAUDE_CLI_PATH".into(),
        prefix.join("claude.cmd").to_string_lossy().into_owned(),
    );
    // The person's own Node sits beside their shim; the application supplies none.
    std::fs::copy(pinned_windows_node(), prefix.join("node.exe")).unwrap();
    if let Ok(root) = std::env::var("SystemRoot") {
        c.env.insert("SystemRoot".into(), root);
    }
    let report = super::qualify_all(&c).unwrap();
    let row = report["clis"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["cliId"] == "claude")
        .unwrap();
    assert_eq!(row["detectedVersion"], "1.2.3", "{row}");
    let modes = row["permissionProfiles"].as_array().unwrap();
    assert!(modes.iter().any(|m| m == "acceptEdits"));
    assert!(modes.iter().any(|m| m == "plan"));
    assert!(row["executablePath"]
        .as_str()
        .unwrap()
        .ends_with("claude.cmd"));
}
#[cfg(windows)]
#[test]
fn qualification_report_budget_cancels_its_native_version_process_and_keeps_other_rows() {
    use std::time::{Duration, Instant};
    let (_d, mut c) = fixture();
    let root = c.user_data.clone();
    let script = root.join("version.cjs");
    let started = root.join("started");
    let escaped = root.join("escaped");
    std::fs::write(&script,format!("require('fs').writeFileSync({},'started');setTimeout(()=>require('fs').writeFileSync({},'escaped'),3500);setInterval(()=>{{}},1000);",serde_json::to_string(&started).unwrap(),serde_json::to_string(&escaped).unwrap())).unwrap();
    let node = pinned_windows_node();
    let launcher = root.join("gemini.cmd");
    std::fs::write(
        &launcher,
        format!(
            "@echo off\r\n\"{}\" \"{}\" %*\r\n",
            node.display(),
            script.display()
        ),
    )
    .unwrap();
    for key in ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"] {
        c.env
            .insert(key.into(), root.to_string_lossy().into_owned());
    }
    c.env
        .insert("PATH".into(), root.to_string_lossy().into_owned());
    c.env.insert(
        "CODEVALANCHE_GEMINI_CLI_PATH".into(),
        launcher.to_string_lossy().into_owned(),
    );
    // This fixture tests the selected version process. The batch already uses
    // the exact Node executable; declaring an app Node also enables unrelated
    // npm-prefix probes before it, which can consume the deliberately short budget.
    if let Ok(os) = std::env::var("SystemRoot") {
        c.env.insert("SystemRoot".into(), os);
    }
    let at = Instant::now();
    let report = super::discovery::report_with_budget(
        &c,
        &crate::Cancellation::new(),
        Duration::from_secs(3),
    )
    .unwrap();
    assert!(at.elapsed() < Duration::from_secs(4));
    assert_eq!(report["clis"].as_array().unwrap().len(), 5);
    assert!(started.exists());
    // Wait past the child timer even if process startup consumed most of the budget.
    std::thread::sleep(Duration::from_millis(3600));
    assert!(
        !escaped.exists(),
        "version descendant survived cancelled qualification"
    );
}
#[test]
fn provider_and_operations_keep_their_separate_entry_points() {
    use codevalanche_local_ai::qualification::operations;
    let (_root, ctx) = fixture();
    let service = super::QualificationService::new();
    assert!(Arc::ptr_eq(&service.gate, &super::UpdateLeaseGate::shared()));
    let ops: operations::QualificationService = operations::QualificationService::new();
    let request = Request::new("DELETE", "/api/codevalanche-desktop/providers/qualification", Value::Null);
    let response = ops.handle(
        &ctx, &request, &service.gate,
        |_| Err("unexpected_report".into()),
        |_, _, _| Err((500, "unexpected_sign_in".into())),
    );
    assert_eq!(response.map(|r| r.status), Some(405));
    assert_eq!(service.handle(&ctx, &request).map(|r| r.status), Some(405));
}

#[test]
fn auto_update_post_emits_one_native_log_line_per_closed_decision() {
    struct Log(std::sync::Mutex<Vec<Value>>);
    impl super::QualificationLog for Log {
        fn info(&self, value: Value) {
            self.0.lock().unwrap().push(value)
        }
    }
    let (_d, c) = fixture();
    let log = Arc::new(Log(Default::default()));
    let service = super::QualificationService::new().with_decision_log(log.clone());
    let r=service.handle(&c,&Request::new("POST","/api/codevalanche-desktop/providers/qualification/updates/auto-update",json!({"outcome":"ran","decisions":[{"cliId":"codex","decision":"skipped","target":null,"reason":"backoff"}]}))).unwrap();
    assert_eq!(r.status, 200);
    assert_eq!(
        *log.0.lock().unwrap(),
        vec![
            json!({"msg":"cli auto-update decision","run":"ran","cliId":"codex","decision":"skipped","target":null,"reason":"backoff"})
        ]
    );
    service
        .handle(
            &c,
            &Request::new(
                "POST",
                "/api/codevalanche-desktop/providers/qualification/updates/auto-update",
                json!({"outcome":"ran","decisions":[],"secret":"synthetic"}),
            ),
        )
        .unwrap();
    assert_eq!(log.0.lock().unwrap().len(), 1);
}
#[test]
fn readiness_refresh_keeps_original_observation_stamp_and_does_not_reclassify_missing_or_error_rows(
) {
    let (_d, c) = fixture();
    for state in ["blocked", "missing"] {
        let row = json!({"cliId":"gemini","state":state,"executablePath":null,"checkedAt":"old"});
        assert_eq!(super::refresh_readiness(&c, &row), Some(row))
    }
    assert_eq!(
        super::refresh_readiness(
            &c,
            &json!({"cliId":"gemini","state":"error","executablePath":"C:\\fixture.cmd","checkedAt":"old"})
        ),
        None
    );
}

use std::{collections::BTreeMap, sync::Arc};
struct NoNetwork;
impl HttpTransport for NoNetwork {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("unexpected network")
    }
}
struct NoSecrets;
impl SecretCustody for NoSecrets {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        unreachable!()
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        unreachable!()
    }
}
/// Node for the original-module differentials: CODEVALANCHE_TEST_NODE when set,
/// otherwise the pinned Windows toolchain this lot was first verified with, or
/// `node` from the test's PATH on other hosts.
fn test_node() -> std::path::PathBuf {
    std::env::var_os("CODEVALANCHE_TEST_NODE")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            if cfg!(windows) {
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("../../../../test-results/fn2/toolchain/node-v24.24.0-win-x64/node.exe")
            } else {
                // Resolved here: the child environment is cleared, so no PATH lookup.
                std::env::var_os("PATH")
                    .and_then(|paths| {
                        std::env::split_paths(&paths)
                            .map(|dir| dir.join("node"))
                            .find(|path| path.is_file())
                    })
                    .unwrap_or_else(|| "node".into())
            }
        })
}
/// The Node the Windows .cmd fixtures launch. These tests used to name only the
/// gitignored worktree toolchain; in a checkout without it (the integration
/// worktree) every launch failed and surfaced as unrelated assertions
/// (installed=false, detectedVersion=null, no `started` marker). The FN-2
/// runner exports CODEVALANCHE_TEST_NODE as its own pinned v24.24.0.
#[cfg(windows)]
fn pinned_windows_node() -> std::path::PathBuf {
    let node = test_node();
    assert!(
        node.is_absolute() && node.is_file(),
        "test Node missing at {}: set CODEVALANCHE_TEST_NODE or install test-results/fn2/toolchain/node-v24.24.0-win-x64",
        node.display()
    );
    node
}
fn fixture() -> (tempfile::TempDir, Context) {
    let d = tempfile::tempdir().unwrap();
    let c = Context::new(
        d.path().into(),
        BTreeMap::new(),
        1_793_145_600_000,
        Arc::new(NoNetwork),
        Arc::new(NoSecrets),
    )
    .unwrap();
    (d, c)
}
fn body(r: crate::Response) -> Value {
    serde_json::from_slice(&r.body).unwrap()
}
#[test]
fn auto_update_report_is_closed_bounded_codes_only() {
    assert_eq!(
        super::read_auto_update_report(&json!({"outcome":"ran","decisions":[]})),
        Some(1)
    );
    assert_eq!(
        super::read_auto_update_report(
            &json!({"outcome":"ran","decisions":[{"cliId":"codex","decision":"attempted","target":"1.2.3","result":"failed","code":"download_failed"}]})
        ),
        Some(1)
    );
    for v in [
        json!({"outcome":"ran","decisions":[],"path":"C:\\secret"}),
        json!({"outcome":"ran","decisions":[{"cliId":"codex","decision":"skipped","target":null,"reason":"backoff","detail":"C:\\private"}]}),
        json!({"outcome":"ran","decisions":[{"cliId":"codex","decision":"attempted","target":null,"reason":"backoff"}]}),
    ] {
        assert_eq!(super::read_auto_update_report(&v), None);
    }
}
#[test]
fn update_leases_are_exclusive_bound_and_survive_service_restart() {
    let (_dir, ctx) = fixture();
    let gate = super::UpdateLeaseGate::new();
    let lease = gate.acquire(&ctx, "codex", false).unwrap();
    assert_eq!(lease.len(), 64);
    assert_eq!(
        gate.acquire(&ctx, "codex", false).unwrap_err(),
        "cli_update_busy"
    );
    let restarted = super::UpdateLeaseGate::new();
    assert_eq!(
        restarted.inspect(&ctx, "codex").unwrap(),
        Some(lease.clone())
    );
    assert!(restarted.release(&ctx, "codex", &"0".repeat(64)).is_err());
    assert!(restarted.inspect(&ctx, "codex").unwrap().is_some());
    restarted.release(&ctx, "codex", &lease).unwrap();
    assert_eq!(restarted.inspect(&ctx, "codex").unwrap(), None);
    assert_eq!(
        gate.acquire(&ctx, "gemini", true).unwrap_err(),
        "cli_update_cli_in_use"
    );
}
#[test]
fn signin_schema_rejects_arbitrary_commands_and_executable_paths() {
    let (_dir, ctx) = fixture();
    let service = super::QualificationService::new();
    for v in [
        json!({"cliId":"codex"}),
        json!({"cliId":"gemini","command":"evil"}),
        json!({"cliId":"kimi","surface":"other"}),
    ] {
        let r = service
            .handle(
                &ctx,
                &Request::new(
                    "POST",
                    "/api/codevalanche-desktop/providers/qualification/sign-in",
                    v,
                ),
            )
            .unwrap();
        assert_eq!(r.status, 400);
        assert_eq!(body(r)["error"], "cli_sign_in_request_invalid");
    }
}
#[test]
fn sign_in_runs_the_persons_own_installed_cli_and_needs_no_node_of_ours() {
    use super::discovery::sign_in_on;
    let (dir, mut ctx) = fixture();
    let bin = dir.path().join("user-bin");
    std::fs::create_dir_all(&bin).unwrap();
    ctx.env
        .insert("PATH".into(), bin.to_string_lossy().into_owned());
    // The app provides no Node at all: nothing here asks for one.
    // Not installed: the same refusal as before.
    for id in ["gemini", "kimi"] {
        assert_eq!(
            sign_in_on(&ctx, id, true, true).unwrap_err(),
            (409, "cli_sign_in_authority_mismatch".to_string())
        );
    }
    // Installed (whatever the person's shim contains - it is theirs): found on PATH.
    std::fs::write(bin.join("gemini.cmd"), b"@echo the person's own shim").unwrap();
    std::fs::write(bin.join("kimi.cmd"), b"@echo the person's own shim").unwrap();
    let gemini = sign_in_on(&ctx, "gemini", true, true).unwrap();
    assert_eq!(gemini["outcome"], "terminal_command");
    let command = gemini["command"].as_str().unwrap();
    assert_eq!(
        command,
        format!(
            "& '{}'; exit $LASTEXITCODE",
            bin.join("gemini.cmd").to_string_lossy()
        )
    );
    let kimi = sign_in_on(&ctx, "kimi", true, true).unwrap();
    assert_eq!(
        kimi["command"].as_str().unwrap(),
        format!(
            "& '{}' 'login'; exit $LASTEXITCODE",
            bin.join("kimi.cmd").to_string_lossy()
        )
    );
    // An explicit override wins over PATH, as it does for the runtime row.
    let elsewhere = dir.path().join("elsewhere");
    std::fs::create_dir_all(&elsewhere).unwrap();
    std::fs::write(elsewhere.join("gemini.cmd"), b"@echo override").unwrap();
    ctx.env.insert(
        "CODEVALANCHE_GEMINI_CLI_PATH".into(),
        elsewhere.join("gemini.cmd").to_string_lossy().into_owned(),
    );
    assert!(sign_in_on(&ctx, "gemini", true, true).unwrap()["command"]
        .as_str()
        .unwrap()
        .contains("elsewhere"));
    // Off the Windows desktop build there is nothing to launch.
    assert_eq!(
        sign_in_on(&ctx, "gemini", true, false).unwrap_err().1,
        "cli_sign_in_authority_mismatch"
    );
    // Variables that would leak into a typed command line still withhold the terminal.
    ctx.env.insert("HTTPS_PROXY".into(), "http://proxy.invalid".into());
    assert_eq!(
        sign_in_on(&ctx, "kimi", true, true).unwrap()["reason"],
        "environment_withheld"
    );
}
#[test]
fn official_readiness_uses_the_native_selected_auth_law_without_cli_probes() {
    let (_d, mut c) = fixture();
    let home = c.user_data.join("home");
    std::fs::create_dir_all(home.join(".gemini")).unwrap();
    c.env
        .insert("USERPROFILE".into(), home.to_string_lossy().into_owned());
    c.env.insert("GEMINI_API_KEY".into(), "fixture-key".into());
    let row = json!({"cliId":"gemini","label":"Google Gemini CLI","state":"installed","executablePath":"C:\\fixture\\gemini.cmd","compatibility":{"kind":"not_asserted","reason":"none"},"error":null});
    assert_eq!(
        super::refresh_readiness(&c, &row).unwrap()["state"],
        "ready"
    );
    c.env.remove("GEMINI_API_KEY");
    std::fs::write(
        home.join(".gemini/settings.json"),
        br#"{"security":{"auth":{"selectedType":"gateway"}}}"#,
    )
    .unwrap();
    std::fs::write(
        home.join(".gemini/.env"),
        b"export GEMINI_API_KEY = 'fixture-dotenv'\n",
    )
    .unwrap();
    assert_eq!(
        super::refresh_readiness(&c, &row).unwrap()["readiness"]["kind"],
        "credential_present"
    );
    std::fs::write(
        home.join(".gemini/settings.json"),
        br#"{"security":{"auth":{"selectedType":"oauth-personal"}}}"#,
    )
    .unwrap();
    std::fs::write(home.join(".gemini/oauth_creds.json"), b"{torn").unwrap();
    assert_eq!(
        super::refresh_readiness(&c, &row).unwrap()["readiness"]["kind"],
        "none"
    );
}
#[test]
fn kimi_oauth_presence_requires_the_official_file_storage_binding() {
    let (_d, mut c) = fixture();
    let home = c.user_data.join("kimi");
    std::fs::create_dir_all(home.join("credentials")).unwrap();
    c.env
        .insert("KIMI_CODE_HOME".into(), home.to_string_lossy().into_owned());
    std::fs::write(
        home.join("config.toml"),
        b"oauth = { storage = 'other', key = 'oauth/kimi-code' }\n",
    )
    .unwrap();
    std::fs::write(
        home.join("credentials/kimi-code.json"),
        br#"{"refresh_token":"fixture"}"#,
    )
    .unwrap();
    let row = json!({"cliId":"kimi","label":"Moonshot/Kimi CLI","state":"installed","executablePath":"C:\\fixture\\kimi.cmd","compatibility":{"kind":"not_asserted","reason":"none"},"error":null});
    assert_eq!(
        super::refresh_readiness(&c, &row).unwrap()["readiness"]["kind"],
        "credential_absent"
    );
    std::fs::write(
        home.join("config.toml"),
        b"oauth = { storage = 'file', key = 'oauth/kimi-code' }\n",
    )
    .unwrap();
    assert_eq!(
        super::refresh_readiness(&c, &row).unwrap()["readiness"]["kind"],
        "credential_present"
    );
}

#[test]
fn official_sign_in_environment_withholds_app_custody_and_keeps_the_persons_variables() {
    let (_d, mut c) = fixture();
    c.env.extend(BTreeMap::from([
        (
            "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN".into(),
            "fixture-shell".into(),
        ),
        (
            "CODEVALANCHE_DESKTOP_ADMISSION_SECRET".into(),
            "fixture-admission".into(),
        ),
        ("CREATOR_UPDATE_TOKEN".into(), "fixture-update".into()),
        ("AI_USAGE_DIGEST_SECRET".into(), "fixture-usage".into()),
        ("NODE_OPTIONS".into(), "--require fixture".into()),
        ("GITHUB_TOKEN".into(), "fixture-personal".into()),
        ("GEMINI_API_KEY".into(), "fixture-app-key".into()),
        ("NODE_ENV".into(), "production".into()),
        (
            "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA".into(),
            "{\"v\":1,\"added\":[\"GEMINI_API_KEY\"],\"original\":{}}".into(),
        ),
    ]));
    let env = super::sign_in_environment(&c);
    assert_eq!(
        env.get("GITHUB_TOKEN").map(String::as_str),
        Some("fixture-personal")
    );
    for name in [
        "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN",
        "CODEVALANCHE_DESKTOP_ADMISSION_SECRET",
        "CREATOR_UPDATE_TOKEN",
        "AI_USAGE_DIGEST_SECRET",
        "NODE_OPTIONS",
        "GEMINI_API_KEY",
        "NODE_ENV",
    ] {
        assert!(
            !env.contains_key(name),
            "{name} crossed the third-party child boundary"
        );
    }
}

#[test]
fn update_routes_never_use_npm_gemini_and_kimi_are_the_users_and_claude_is_native_only() {
    use super::discovery::update_route_on;
    let (dir, mut ctx) = fixture();
    let home = dir.path().join("home");
    ctx.env
        .insert("USERPROFILE".into(), home.to_string_lossy().into_owned());
    // A complete npm global install of each package: ownership that used to earn an npm route.
    let prefix = dir.path().join("npm");
    for (package, bin) in [
        ("@google/gemini-cli", "gemini"),
        ("@moonshot-ai/kimi-code", "kimi"),
        ("@anthropic-ai/claude-code", "claude"),
    ] {
        for root in [prefix.join("node_modules"), prefix.join("lib/node_modules")] {
            let package_root = root.join(package);
            std::fs::create_dir_all(package_root.join("dist")).unwrap();
            std::fs::write(
                package_root.join("package.json"),
                format!(r#"{{"name":"{package}","version":"1.2.3","bin":{{"{bin}":"dist/index.js"}}}}"#),
            )
            .unwrap();
            std::fs::write(package_root.join("dist/index.js"), b"fixture").unwrap();
        }
        std::fs::write(prefix.join(format!("{bin}.cmd")), b"fixture").unwrap();
    }
    for (id, bin) in [("gemini", "gemini"), ("kimi", "kimi"), ("claude", "claude")] {
        let executable = prefix.join(format!("{bin}.cmd"));
        let route = update_route_on(&ctx, id, Some(&executable), Some("1.2.3"), true);
        assert_eq!(route["kind"], "unavailable", "{id}");
        assert_eq!(route["reason"], "unmanaged_install", "{id}");
        assert!(super::verify_update_route(&route), "{id}: an honest refusal is a valid route");
        let text = route.to_string();
        assert!(!text.contains("npm_global"), "{id}: {text}");
    }
    // Off the Windows desktop build nothing is claimed, as before.
    let executable = prefix.join("gemini.cmd");
    let route = update_route_on(&ctx, "gemini", Some(&executable), Some("1.2.3"), false);
    assert_eq!(route["reason"], "unsupported_platform");
    // Nor for the bundled Codex: its runtime packs and release assets are Windows-only.
    let route = update_route_on(&ctx, "codex", Some(&executable), Some("1.2.3"), false);
    assert_eq!((route["kind"].as_str(), route["reason"].as_str()), (Some("unavailable"), Some("unsupported_platform")));
    assert!(super::verify_update_route(&route));
    // Claude Code at the official native location keeps the native self-update route.
    let native = home.join(".local/bin/claude.exe");
    std::fs::create_dir_all(native.parent().unwrap()).unwrap();
    std::fs::write(&native, b"fixture").unwrap();
    let route = update_route_on(&ctx, "claude", Some(&native), Some("2.1.9"), true);
    assert_eq!(route["kind"], "claude_native_self_update");
    assert_eq!(route["evidence"]["kind"], "claude_native_install");
    assert!(super::verify_update_route(&route));
    // No executable, no authority.
    let route = update_route_on(&ctx, "kimi", None, None, true);
    assert_eq!(route["reason"], "not_installed");
}

#[cfg(all(windows, target_arch = "x86_64"))]
#[test]
fn claude_npm_x64_contract_keeps_discovery_and_shim_order() {
    use crate::accounts::{process::owned_executable, profiles::Provider};
    use std::{fs, path::Path};

    let (_temp, mut ctx) = fixture();
    let app = ctx.user_data.clone();
    let npm = app.join("npm");
    let scope = npm.join("node_modules/@anthropic-ai");
    let package = scope.join("claude-code");
    let nested = package.join("node_modules/@anthropic-ai");
    let shim = npm.join("claude.cmd");
    fs::create_dir_all(&nested).unwrap();
    fs::write(
        package.join("package.json"),
        br#"{"name":"@anthropic-ai/claude-code","version":"1.2.3","bin":{"claude":"cli.js"}}"#,
    )
    .unwrap();
    fs::write(package.join("cli.js"), b"// inert").unwrap();
    let body =
        super::npm_shims::npm_windows_cmd_shim(r"node_modules\@anthropic-ai\claude-code\cli.js");
    fs::write(&shim, body).unwrap();
    ctx.env.insert("APPDATA".into(), app.display().to_string());
    ctx.env.insert("PATH".into(), npm.display().to_string());
    ctx.env.insert(
        "CODEVALANCHE_CLAUDE_CLI_PATH".into(),
        shim.display().to_string(),
    );

    let marker = |path: &Path| {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"inert fixture").unwrap();
    };
    let selected = || {
        let launch = owned_executable(&ctx, Provider::Claude).unwrap();
        assert_eq!(launch.path, shim);
        // Inspect the command only. Never spawn the shim or its target.
        Path::new(launch.base_command().get_program()).to_path_buf()
    };
    let locations = || {
        codevalanche_platform::paths::claude_locations(|key| ctx.env(key), str::cmp)
    };

    // Hypothetical directory name only. This is not evidence of a published package.
    let other = "claude-code-win32-arm64/claude.exe";
    marker(&nested.join(other));
    marker(&scope.join(other));
    let native = "claude-code-win32-x64/claude.exe";
    let inner = nested.join(native);
    let direct = scope.join(native);
    let fallback = package.join("bin/claude.exe");
    let mut expected = vec![
        inner.clone(),
        shim.clone(),
        npm.join("claude.exe"),
        fallback.clone(),
    ];
    assert_eq!(locations(), expected);
    assert_eq!(selected(), shim);

    let legacy = scope.join(".claude-code-old/node_modules/@anthropic-ai");
    marker(&legacy.join(other));
    assert_eq!(locations(), expected);
    marker(&legacy.join(native));
    expected.push(legacy.join(native));
    assert_eq!(locations(), expected);
    assert_eq!(selected(), shim);

    marker(&fallback);
    assert_eq!(selected(), fallback);
    marker(&direct);
    assert_eq!(selected(), direct);
    marker(&inner);
    assert_eq!(selected(), inner);
    *expected.last_mut().unwrap() = direct.clone();
    assert_eq!(locations(), expected);

    let spec = super::discovery::discovery_spec(&ctx, "claude");
    let official = spec["officialLocations"].as_array().unwrap();
    assert_eq!(official.len(), 2);
    assert_eq!(Path::new(official[1]["path"].as_str().unwrap()), direct);
}
