//! Executes the real shell planner and platform module without linking WebKit.
#![allow(dead_code)]

pub extern crate platform;

// pty_env's own unit tests need the PTY authority and redactor; they run in
// the astra121-pty harness, so this planner harness links it without them.
#[cfg(not(test))]
#[path = "../../../../desktop/src-tauri/src/commands/authorities/pty_env.rs"]
pub mod pty_env;

#[path = "../../../../desktop/src-tauri/src/commands/pty.rs"]
pub mod pty_adapter;
#[path = "../../../../desktop/src-tauri/src/commands/validation.rs"]
pub mod validation;

pub mod authorities {
    pub use crate::pty_plan;
}
// pty_env asks the QA playlist mode to move the agent's home. That mode needs
// the webview and is off outside a playlist run, where the real call does
// nothing; this harness is never a playlist run.
pub mod playlist_mode {
    pub fn project_agent_user_profile(_: &mut std::collections::BTreeMap<String, String>) {}
}
#[path = "../../../../desktop/src-tauri/src/commands/authorities/pty_plan.rs"]
pub mod pty_plan;

#[cfg(test)]
mod tests {
    use super::pty_plan;
    use platform::{pty, DesktopPlatform};
    use serde_json::Value;
    use std::path::{Path, PathBuf};

    fn fixtures() -> Value {
        serde_json::from_str(include_str!(
            "../../../fixtures/astra122-pty-shell-platforms.json"
        ))
        .unwrap()
    }

    #[test]
    fn every_shared_shell_fixture_has_the_exact_native_interactive_invocation() {
        let fixtures = fixtures();
        for cases in fixtures.as_object().unwrap().values() {
            for case in cases.as_array().unwrap() {
                let shell = case["shell"].as_str().unwrap();
                assert!(
                    pty_plan::is_supported_shell(shell),
                    "unknown fixture shell {shell}"
                );
                assert_eq!(
                    serde_json::to_value(pty_plan::build_invocation(shell)).unwrap(),
                    case["invocation"],
                    "{shell}"
                );
            }
        }
    }

    #[test]
    fn every_shared_shell_request_reaches_the_native_planner_through_the_adapter() {
        for cases in fixtures().as_object().unwrap().values() {
            for case in cases.as_array().unwrap() {
                let request = serde_json::json!({ "workspaceRoot": "/workspace/project", "shell": case["shell"] });
                assert!(
                    super::pty_adapter::validate_request("pty.plan", &request).is_ok(),
                    "{request}"
                );
            }
        }
    }

    #[test]
    fn shared_platform_shells_plan_without_a_prompt_and_other_shells_are_refused() {
        let workspace = tempfile::tempdir().unwrap();
        let root = workspace.path().to_string_lossy();
        let fixture = fixtures();
        for (name, host) in [
            ("windows", DesktopPlatform::Windows),
            ("macos", DesktopPlatform::MacOs),
        ] {
            let request = |shell| pty_plan::PlanRequest {
                workspace_root: &root,
                cwd: None,
                shell,
                cols: Some(80),
                rows: Some(24),
                home: None,
                admitted: &|_| true,
            };
            for case in fixture[name].as_array().unwrap() {
                let shell = case["shell"].as_str().unwrap();
                let plan = pty_plan::build_spawn_plan_for_platform(&request(Some(shell)), host);
                assert_eq!(plan.risk, "allow", "{name} {shell}");
                assert!(plan.reason.is_none());
                assert_eq!(
                    serde_json::to_value(&plan.invocation).unwrap(),
                    case["invocation"]
                );
                assert!(plan.may_spawn(false));
            }
            let plan = pty_plan::build_spawn_plan_for_platform(&request(None), host);
            assert_eq!(
                plan.shell,
                if name == "macos" { "zsh" } else { "powershell" }
            );
            for shell in pty_plan::SUPPORTED_SHELLS {
                if !pty::supported_shells(host).contains(shell) {
                    assert!(
                        pty_plan::build_spawn_plan_for_platform(&request(Some(shell)), host)
                            .is_blocked()
                    );
                }
            }
            assert!(pty_plan::build_spawn_plan_for_platform(
                &request(Some("caller-command")),
                host
            )
            .is_blocked());
        }
    }

    #[test]
    fn shared_platform_shells_default_to_each_selected_project_folder() {
        let base = std::env::temp_dir();
        for project in ["alpha", "beta", "alpha"] {
            let folder = base.join("synthetic-pty-projects").join(project);
            let root = folder.to_string_lossy();
            let request = pty_plan::PlanRequest {
                workspace_root: &root,
                cwd: None,
                shell: Some("cmd"),
                cols: None,
                rows: None,
                home: None,
                admitted: &|_| true,
            };
            let plan = pty_plan::build_spawn_plan_for_platform(&request, DesktopPlatform::Windows);
            assert!(plan.may_spawn(false));
            assert_eq!(plan.shell, "cmd");
            assert_eq!(Path::new(&plan.workspace_root), folder);
            assert_eq!(Path::new(&plan.cwd), folder);
        }
    }

    #[test]
    fn posix_containment_keeps_case_and_component_boundaries() {
        let root = Path::new("/Volumes/Workspace");
        assert!(pty::is_path_inside(
            DesktopPlatform::MacOs,
            root,
            &root.join("src")
        ));
        assert!(!pty::is_path_inside(
            DesktopPlatform::MacOs,
            root,
            Path::new("/Volumes/workspace/secret")
        ));
        assert!(!pty::is_path_inside(
            DesktopPlatform::MacOs,
            root,
            Path::new("/Volumes/Workspace-other/secret")
        ));
        assert!(pty::is_path_inside(
            DesktopPlatform::Windows,
            root,
            Path::new("/volumes/workspace/src")
        ));
    }

    #[test]
    fn mac_shell_resolution_uses_only_matching_absolute_executables() {
        let configured = |name: &str| match name {
            "SHELL" => Some(" /custom tools/zsh ".to_owned()),
            "PATH" => Some("relative:\"/custom tools\":/usr/bin".to_owned()),
            _ => None,
        };
        let exists = |path: &Path| path == Path::new("/custom tools/zsh");
        assert_eq!(
            pty::resolve_shell_executable(DesktopPlatform::MacOs, "/bin/zsh", &configured, &exists),
            Some(PathBuf::from("/custom tools/zsh"))
        );
        assert_eq!(
            pty::resolve_shell_executable(
                DesktopPlatform::MacOs,
                "/bin/bash",
                &configured,
                &exists
            ),
            None
        );
        assert_eq!(
            pty::resolve_shell_executable(
                DesktopPlatform::MacOs,
                "powershell.exe",
                &configured,
                &exists
            ),
            None
        );
        let only_relative = |name: &str| match name {
            "SHELL" => Some("zsh".to_owned()),
            "PATH" => Some("relative".to_owned()),
            _ => None,
        };
        assert_eq!(
            pty::resolve_shell_executable(
                DesktopPlatform::MacOs,
                "/bin/zsh",
                &only_relative,
                &|path| path == Path::new("relative/zsh")
            ),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_non_executable_configured_shell_is_skipped_for_the_executable_system_shell() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let configured = directory.path().join("custom-zsh");
        let fallback = directory.path().join("system-zsh");
        std::fs::write(&configured, "shell fixture").unwrap();
        std::fs::write(&fallback, "shell fixture").unwrap();
        std::fs::set_permissions(&configured, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::set_permissions(&fallback, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(!pty::shell_file_is_executable(&configured));
        assert!(pty::shell_file_is_executable(&fallback));
        // Both candidates have the same shell basename. Only the executable
        // candidate may reach the PTY host, matching the UI's detection rule.
        let custom_dir = directory.path().join("custom");
        std::fs::create_dir(&custom_dir).unwrap();
        let custom = custom_dir.join("zsh");
        std::fs::rename(&configured, &custom).unwrap();
        let environment =
            |name: &str| (name == "SHELL").then(|| custom.to_string_lossy().into_owned());
        let eligible = |path: &Path| {
            if path == custom {
                pty::shell_file_is_executable(path)
            } else if path == Path::new("/bin/zsh") {
                pty::shell_file_is_executable(&fallback)
            } else {
                false
            }
        };
        assert_eq!(
            pty::resolve_shell_executable(
                DesktopPlatform::MacOs,
                "/bin/zsh",
                &environment,
                &eligible
            ),
            Some(PathBuf::from("/bin/zsh"))
        );
    }
}
