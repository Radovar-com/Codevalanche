    // The host's own tests: request shape, the native Claude plan, file locks,
    // containment and stderr redaction. Temp directories only.
    use super::{
        compare_versions, ensure_identity_handle_budget, is_version, lock_verified_files,
        parse_update_request, prepare_update, HostProcessContainment, UpdateOperation,
        INNER_UPDATE_TIMEOUT, MAX_WINDOWS_IDENTITY_HANDLES,
    };
    #[cfg(windows)]
    use super::{run_bounded_process, ProcessRunError};
    #[cfg(windows)]
    use std::ffi::OsString;
    use std::fs;
    #[cfg(windows)]
    use std::path::Path;
    use std::path::PathBuf;
    #[cfg(windows)]
    use std::process::Stdio;
    use std::time::Duration;
    #[cfg(windows)]
    use std::time::Instant;
    use tempfile::TempDir;

    #[test]
    fn accepts_only_bounded_version_tokens() {
        assert!(is_version("2.1.247"));
        assert!(is_version("2.2.0-beta.1"));
        assert!(!is_version("latest"));
        assert!(!is_version("2"));
        assert!(!is_version("2.1.0;calc"));
    }

    #[test]
    fn request_schema_accepts_only_the_three_native_operations() {
        let schema = super::REQUEST_SCHEMA;
        let lease = "a".repeat(64);
        let root = TempDir::new().expect("state root");
        let state = root.path().display().to_string();
        let parse = |value: serde_json::Value| {
            parse_update_request(&serde_json::to_vec(&value).expect("request bytes"))
        };
        let native = parse(serde_json::json!({
            "schema": schema, "operation": "claude_native_self_update",
            "cliId": "claude", "executablePath": "/tmp/claude"
        }))
        .expect("native self-update");
        assert_eq!(native.operation, UpdateOperation::ClaudeNativeSelfUpdate);
        let install = parse(serde_json::json!({
            "schema": schema, "operation": "claude_native_install",
            "cliId": "claude", "executablePath": "/tmp/claude"
        }))
        .expect("native install");
        assert_eq!(install.operation, UpdateOperation::ClaudeNativeInstall);
        let codex = parse(serde_json::json!({
            "schema": schema, "operation": "codex_release_update", "cliId": "codex",
            "executablePath": "/tmp/codex.exe", "stateRoot": state, "leaseId": lease
        }))
        .expect("codex release");
        assert_eq!(codex.operation, UpdateOperation::CodexReleaseUpdate);

        for forged in [
            // The npm operations and their fields are gone, not merely refused later.
            serde_json::json!({"schema": schema, "operation": "install", "cliId": "gemini", "npmPrefixPath": "/tmp/npm", "stateRoot": state}),
            serde_json::json!({"schema": schema, "operation": "update", "cliId": "kimi", "executablePath": "/tmp/kimi.cmd", "npmPrefixPath": "/tmp/npm", "stateRoot": state}),
            serde_json::json!({"schema": schema, "operation": "revert", "cliId": "gemini", "executablePath": "/tmp/g", "npmPrefixPath": "/tmp/npm", "stateRoot": state}),
            serde_json::json!({"schema": schema, "operation": "recover_pending", "cliId": "gemini", "stateRoot": state}),
            serde_json::json!({"schema": schema, "operation": "claude_native_self_update", "cliId": "claude", "executablePath": "/tmp/claude", "npmPrefixPath": null}),
            serde_json::json!({"schema": schema, "operation": "claude_native_self_update", "cliId": "claude", "executablePath": "/tmp/claude", "qualifiedPins": null}),
            // Closed operations, closed fields, and each operation bound to its CLI.
            serde_json::json!({"schema": schema, "operation": "shell", "cliId": "claude", "executablePath": "/tmp/claude"}),
            serde_json::json!({"schema": schema, "operation": "claude_native_self_update", "cliId": "claude", "executablePath": "/tmp/claude", "args": ["--dangerous"]}),
            serde_json::json!({"schema": schema, "operation": "claude_native_self_update", "cliId": "codex", "executablePath": "/tmp/claude"}),
            serde_json::json!({"schema": schema, "operation": "claude_native_self_update", "cliId": "claude", "executablePath": " "}),
            serde_json::json!({"schema": schema, "operation": "claude_native_self_update", "cliId": "claude", "executablePath": "/tmp/claude", "stateRoot": state}),
            serde_json::json!({"schema": schema, "operation": "claude_native_install", "cliId": "claude", "executablePath": "/tmp/claude", "leaseId": lease}),
            serde_json::json!({"schema": schema, "operation": "codex_release_update", "cliId": "claude", "executablePath": "/tmp/codex.exe", "stateRoot": state, "leaseId": lease}),
            serde_json::json!({"schema": schema, "operation": "codex_release_update", "cliId": "codex", "executablePath": "/tmp/codex.exe", "stateRoot": state}),
            serde_json::json!({"schema": schema, "operation": "codex_release_update", "cliId": "codex", "executablePath": "/tmp/codex.exe", "stateRoot": "relative", "leaseId": lease}),
            serde_json::json!({"schema": schema, "operation": "codex_release_update", "cliId": "codex", "executablePath": "/tmp/codex.exe", "stateRoot": state, "leaseId": "short"}),
            serde_json::json!({"schema": "codevalanche.cli-update.request@5", "operation": "claude_native_self_update", "cliId": "claude", "executablePath": "/tmp/claude"}),
        ] {
            assert_eq!(
                parse(forged.clone()).unwrap_err(),
                "cli_update_request_invalid",
                "accepted {forged}"
            );
        }
    }

    #[test]
    fn the_identity_handle_budget_fails_closed() {
        assert_eq!(MAX_WINDOWS_IDENTITY_HANDLES, 4096);
        ensure_identity_handle_budget(MAX_WINDOWS_IDENTITY_HANDLES).expect("at the cap");
        assert_eq!(
            ensure_identity_handle_budget(MAX_WINDOWS_IDENTITY_HANDLES + 1).unwrap_err(),
            "cli_update_identity_handle_cap_exceeded"
        );
    }

    #[cfg(windows)]
    #[test]
    fn native_plan_is_only_the_selected_executable_update_command() {
        let fixture = NativeFixture::new();
        let request = fixture.native_request();
        let plan = prepare_update(&request, fixture.home.path()).expect("trusted native plan");
        assert_eq!(plan.program, fixture.executable);
        assert_eq!(plan.args, vec![OsString::from("update")]);
    }

    #[cfg(windows)]
    #[test]
    fn native_ownership_rejects_an_alternate_or_symlinked_claude() {
        let fixture = NativeFixture::new();
        let mut alternate = fixture.native_request();
        alternate.executable_path = Some(
            fixture
                .home
                .path()
                .join("elsewhere/claude")
                .display()
                .to_string(),
        );
        fs::create_dir_all(fixture.home.path().join("elsewhere")).expect("alternate dir");
        fs::write(
            alternate.executable_path.as_ref().expect("path"),
            b"not official",
        )
        .expect("alternate executable");
        assert_eq!(
            prepare_update(&alternate, fixture.home.path()).unwrap_err(),
            "cli_update_executable_untrusted"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            fs::remove_file(&fixture.executable).expect("remove native file");
            symlink(&alternate.executable_path, &fixture.executable).expect("native symlink");
            assert_eq!(
                prepare_update(&fixture.native_request(), fixture.home.path()).unwrap_err(),
                "cli_update_executable_untrusted"
            );
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn mutation_operations_are_refused_without_windows_containment() {
        let fixture = NativeFixture::new();
        assert_eq!(
            prepare_update(&fixture.native_request(), fixture.home.path()).unwrap_err(),
            "cli_update_unsupported_platform"
        );
    }

    #[test]
    fn version_order_rejects_unchanged_downgraded_and_unparseable_results() {
        assert_eq!(
            compare_versions("2.1.247", "2.1.248"),
            Some(std::cmp::Ordering::Less)
        );
        assert_eq!(
            compare_versions("2.1.247", "2.1.247"),
            Some(std::cmp::Ordering::Equal)
        );
        assert_eq!(
            compare_versions("2.1.247", "2.1.246"),
            Some(std::cmp::Ordering::Greater)
        );
        assert_eq!(compare_versions("2.1.247", "latest"), None);
    }

    #[test]
    fn inner_deadline_is_fixed_below_the_electron_outer_timeout() {
        assert_eq!(INNER_UPDATE_TIMEOUT, Duration::from_secs(9 * 60));
        assert!(INNER_UPDATE_TIMEOUT < Duration::from_secs(10 * 60));
    }

    #[test]
    fn verified_file_identity_lock_detects_or_prevents_a_pre_spawn_swap() {
        let root = tempfile::tempdir().expect("identity lock tempdir");
        let target = root.path().join("target.bin");
        let replacement = root.path().join("replacement.bin");
        fs::write(&target, b"trusted bytes").expect("target");
        fs::write(&replacement, b"attacker bytes").expect("replacement");
        let locks = lock_verified_files(std::slice::from_ref(&target)).expect("identity lock");
        let swap = fs::rename(&replacement, &target);
        if swap.is_ok() {
            assert_eq!(
                locks.revalidate().unwrap_err(),
                "cli_update_file_identity_changed"
            );
        } else {
            locks
                .revalidate()
                .expect("Windows lock retained exact identity");
            assert_eq!(fs::read(&target).expect("locked target"), b"trusted bytes");
        }
    }

    #[cfg(windows)]
    #[test]
    fn zero_delay_descendants_die_on_terminal_timeout_and_host_close() {
        // The first start of a program can take Windows seconds; the times below are for the ones after it.
        let node = zero_delay_escape_command(Path::new("unused"), true).get_program().to_owned();
        assert!(std::process::Command::new(node).args(["-e", "0"]).status().expect("node").success());
        for mode in [
            "terminal-probe",
            "terminal-updater",
            "timeout-probe",
            "timeout-updater",
            "host-close",
        ] {
            let root = tempfile::tempdir().expect("host containment tempdir");
            let marker = root.path().join(format!("{mode}-descendant.txt"));
            let ready = root.path().join(format!("{mode}-ready.txt"));
            let mut helper = std::process::Command::new(std::env::current_exe().expect("test exe"));
            helper
                .args(["--exact", "tests::host_job_helper_entry", "--nocapture"])
                .env("CODEVALANCHE_CLI_UPDATE_HOST_JOB_HELPER", mode)
                .env("CODEVALANCHE_CLI_UPDATE_HOST_JOB_MARKER", &marker)
                .env("CODEVALANCHE_CLI_UPDATE_HOST_JOB_READY", &ready)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let mut child = helper.spawn().expect("host helper");
            let started = Instant::now();
            while !ready.exists() && started.elapsed() < Duration::from_secs(5) {
                std::thread::sleep(Duration::from_millis(25));
            }
            assert!(ready.exists(), "{mode} helper never became ready");
            if mode == "host-close" {
                child.kill().expect("force host close");
            }
            let _ = child.wait();
            std::thread::sleep(Duration::from_millis(900));
            assert!(!marker.exists(), "{mode} leaked a zero-delay descendant");
        }
    }

    #[cfg(windows)]
    #[test]
    fn current_process_job_assignment_failure_refuses_before_child_creation() {
        let child_spawned = std::cell::Cell::new(false);
        let containment = HostProcessContainment::assign_current_with(|_| false);
        if containment.is_ok() {
            child_spawned.set(true);
        }
        assert_eq!(
            containment.unwrap_err(),
            "cli_update_host_job_assignment_failed"
        );
        assert!(!child_spawned.get());
    }

    #[cfg(windows)]
    #[test]
    fn host_job_helper_entry() {
        let Some(mode) = std::env::var("CODEVALANCHE_CLI_UPDATE_HOST_JOB_HELPER").ok() else {
            return;
        };
        let marker = PathBuf::from(
            std::env::var_os("CODEVALANCHE_CLI_UPDATE_HOST_JOB_MARKER").expect("marker"),
        );
        let ready = PathBuf::from(
            std::env::var_os("CODEVALANCHE_CLI_UPDATE_HOST_JOB_READY").expect("ready"),
        );
        let containment = HostProcessContainment::assign_current()
            .expect("current helper process enters kill-on-close job");
        let mut command = zero_delay_escape_command(&marker, mode.starts_with("terminal"));
        if mode == "host-close" {
            let mut child = command.spawn().expect("zero-delay parent");
            std::thread::sleep(Duration::from_millis(250));
            fs::write(&ready, b"ready").expect("ready marker");
            std::mem::forget(containment);
            std::thread::sleep(Duration::from_secs(30));
            let _ = child.kill();
            let _ = child.wait();
            return;
        }
        let deadline = Instant::now()
            + if mode.starts_with("timeout") {
                Duration::from_millis(300)
            } else {
                Duration::from_secs(3)
            };
        let result = run_bounded_process(
            &mut command,
            deadline,
            mode.ends_with("probe").then_some(4096),
            lock_verified_files(&[]).expect("spawn locks"),
            lock_verified_files(&[]).expect("exit locks"),
            &containment,
            None,
        );
        if mode.starts_with("terminal") {
            assert!(result.is_ok(), "terminal helper: {result:?}");
        } else if mode.starts_with("timeout") {
            assert_eq!(result.unwrap_err(), ProcessRunError::Timeout);
        } else {
            panic!("unknown helper mode");
        }
        fs::write(&ready, b"ready").expect("ready marker");
        std::mem::forget(containment);
    }

    #[test]
    fn stderr_tails_name_known_paths_and_drop_every_other_path_and_credential() {
        let prefix = PathBuf::from(r"C:\Users\Owner\AppData\Roaming\npm");
        let temp =
            PathBuf::from(r"C:\Users\Owner\AppData\Local\Temp\codevalanche-cli-update-npm-Ab12");
        let redactions = [(prefix, "<prefix>"), (temp, "<update-temp>")];
        let raw = concat!(
            "npm error path C:\\Users\\owner\\AppData\\Roaming\\npm\\gemini\r\n",
            "npm error json \"C:\\\\Users\\\\Owner\\\\AppData\\\\Roaming\\\\npm\\\\gemini.cmd\"\n",
            "npm error slash C:/Users/Owner/AppData/Roaming/npm/node_modules\n",
            "npm error cache C:\\Users\\Owner\\AppData\\Local\\Temp\\codevalanche-cli-update-npm-Ab12\\cache\n",
            "npm error other D:\\Work\\secret project\\file.txt\n",
            "npm error unc \\\\fileserver\\share\\thing\n",
            "npm error proxy https://user:pa55@proxy.test:3128/ refused\n",
            "npm error header Authorization: Bearer abc.def.ghi\n",
            "npm error token npm_ZYXWVUTSRQPONMLKJIHGFEDCBA0123456789 here\n",
            "npm error drive-only 'C:'\n",
            "npm error config npm_config_update_notifier=false kept\n",
            "npm error A complete log of this run can be found in: C:\\x\\y.log\n",
            "\u{1b}[31mnpm error colored\u{1b}[0m\n",
        );
        let tail = super::sanitize_stderr_tail(raw.as_bytes(), &redactions);
        for expected in [
            r"npm error path <prefix>\gemini",
            "npm error json \"<prefix>\\\\gemini.cmd\"",
            "npm error slash <prefix>/node_modules",
            r"npm error cache <update-temp>\cache",
            "npm error other <path> project",
            "npm error unc <path>",
            "https://<redacted>@proxy.test:3128/",
            "Authorization: <redacted>",
            "npm error token <redacted> here",
            "npm error drive-only '<path>'",
            "npm_config_update_notifier=false kept",
        ] {
            assert!(tail.contains(expected), "missing {expected:?} in:\n{tail}");
        }
        for forbidden in [
            "Owner",
            "owner",
            "secret",
            "fileserver",
            "pa55",
            "abc.def.ghi",
            "ZYXWVUTSRQPONMLKJIHGFEDCBA",
            "A complete log",
            "\u{1b}",
        ] {
            assert!(
                !tail.contains(forbidden),
                "leaked {forbidden:?} in:\n{tail}"
            );
        }
        let flood = "npm notice 1.0kB bundle/file.js\n".repeat(5000);
        let bounded = super::sanitize_stderr_tail(flood.as_bytes(), &redactions);
        assert_eq!(bounded.lines().count(), super::MAX_STDERR_TAIL_LINES);
        assert!(bounded.chars().count() <= super::MAX_STDERR_TAIL_CHARS);
    }

    #[cfg(windows)]
    fn zero_delay_escape_command(marker: &Path, parent_exits: bool) -> std::process::Command {
        let node = PathBuf::from(std::env::var_os("ProgramFiles").expect("ProgramFiles"))
            .join("nodejs/node.exe");
        let marker_json =
            serde_json::to_string(&marker.display().to_string()).expect("marker JSON");
        let descendant = format!(
            "setTimeout(()=>require('fs').writeFileSync({marker_json},'survived'),650);setTimeout(()=>{{}},30000)"
        );
        let descendant_json = serde_json::to_string(&descendant).expect("descendant JSON");
        let parent_tail = if parent_exits {
            "setTimeout(()=>process.exit(0),100)"
        } else {
            "setTimeout(()=>{},30000)"
        };
        let parent = format!(
            "require('child_process').spawn(process.execPath,['-e',{descendant_json}],{{stdio:['ignore','inherit','ignore']}});{parent_tail}"
        );
        let mut command = std::process::Command::new(node);
        command.args(["-e", &parent]);
        command
    }

    struct NativeFixture {
        home: TempDir,
        executable: PathBuf,
    }

    impl NativeFixture {
        fn new() -> Self {
            let home = tempfile::tempdir().expect("native tempdir");
            let executable = home.path().join(".local/bin").join(if cfg!(windows) {
                "claude.exe"
            } else {
                "claude"
            });
            fs::create_dir_all(executable.parent().expect("native parent")).expect("native dir");
            fs::write(&executable, b"native claude").expect("native executable");
            Self { home, executable }
        }

        fn native_request(&self) -> super::UpdateRequest {
            super::UpdateRequest {
                schema: super::REQUEST_SCHEMA.to_string(),
                operation: UpdateOperation::ClaudeNativeSelfUpdate,
                cli_id: "claude".to_string(),
                executable_path: Some(self.executable.display().to_string()),
                state_root: None,
                lease_id: None,
            }
        }
    }

    /// The native update runs only under the host's containment and only for the
    /// file at the official path. Off Windows there is no containment, so the
    /// update fails closed with its own code and a diagnostic.
    #[cfg(unix)]
    #[test]
    fn the_native_update_fails_closed_without_containment_or_for_another_file() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = NativeFixture::new();
        fs::write(&fixture.executable, "#!/bin/sh\nexit 7\n").expect("stub claude");
        fs::set_permissions(&fixture.executable, fs::Permissions::from_mode(0o755))
            .expect("stub executable");
        let plan = super::PreparedUpdate {
            program: fixture.executable.clone(),
            args: vec!["update".into()],
            home_dir: fixture.home.path().to_path_buf(),
        };
        let containment = HostProcessContainment::assign_current().expect("containment");
        let mut diagnostic = None;
        let error = super::run_update(
            &plan,
            std::time::Instant::now() + Duration::from_secs(10),
            &containment,
            &mut diagnostic,
        )
        .unwrap_err();
        assert_eq!(error, "cli_update_process_containment_failed");
        assert_eq!(diagnostic.expect("diagnostic").step, "update");

        // A different file at the official path between validation and spawn is refused.
        let mut alternate = plan;
        alternate.program = fixture.home.path().join("claude");
        fs::write(&alternate.program, b"other").expect("other file");
        let mut diagnostic = None;
        assert_eq!(
            super::run_update(
                &alternate,
                std::time::Instant::now() + Duration::from_secs(10),
                &containment,
                &mut diagnostic,
            )
            .unwrap_err(),
            "cli_update_executable_untrusted"
        );
    }
