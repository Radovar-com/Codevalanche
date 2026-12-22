//! The scoped CLI lease that covers a Codex release update, and the production wiring.
use super::{
    executable_name, host_update_runner, sidecar_route_resolver, CliUpdateAuthorityImpl,
    CliUpdateConfig, CLI_BUSY, CLI_IN_USE, CLI_STATE_UNAVAILABLE,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
pub type CliLeaseAcquire = Arc<dyn Fn(&str) -> Result<String, String> + Send + Sync>;
pub type CliLeaseRelease = Arc<dyn Fn(&str, &str) -> bool + Send + Sync>;
pub const ACTIVE_CLI_ROUTE: &str =
    "/api/codevalanche-desktop/providers/qualification/updates/active";

pub fn sidecar_cli_lease_acquirer(proxy_origin: String, timeout: Duration) -> CliLeaseAcquire {
    Arc::new(move |cli_id| {
        let response = super::super::sidecar_http::request_json(
            &proxy_origin,
            ACTIVE_CLI_ROUTE,
            Some(&json!({ "cliId": cli_id })),
            Some(timeout),
        )
        .map_err(|_| CLI_STATE_UNAVAILABLE.to_owned())?;
        let body = response
            .body
            .ok_or_else(|| CLI_STATE_UNAVAILABLE.to_owned())?;
        if response.status != 200 {
            let code = body
                .get("error")
                .or_else(|| body.get("code"))
                .and_then(Value::as_str);
            return Err(match code {
                Some(CLI_IN_USE) => CLI_IN_USE,
                Some(CLI_BUSY) => CLI_BUSY,
                _ => CLI_STATE_UNAVAILABLE,
            }
            .to_owned());
        }
        let lease = body.get("leaseId").and_then(Value::as_str).filter(|value| {
            !value.is_empty()
                && value.len() <= 256
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        });
        if body.get("ok") != Some(&json!(true))
            || body.get("cliId").and_then(Value::as_str) != Some(cli_id)
            || body.get("inUse") != Some(&json!(false))
        {
            return Err(CLI_STATE_UNAVAILABLE.to_owned());
        }
        lease
            .map(str::to_owned)
            .ok_or_else(|| CLI_STATE_UNAVAILABLE.to_owned())
    })
}

pub fn sidecar_cli_lease_releaser(proxy_origin: String, timeout: Duration) -> CliLeaseRelease {
    Arc::new(move |cli_id, lease_id| {
        super::super::sidecar_http::request_json_delete(
            &proxy_origin,
            ACTIVE_CLI_ROUTE,
            &json!({ "cliId": cli_id, "leaseId": lease_id }),
            Some(timeout),
        )
        .is_ok_and(|response| {
            response.status == 200
                && response.body.is_some_and(|body| {
                    body.get("ok") == Some(&json!(true))
                        && body.get("cliId").and_then(Value::as_str) == Some(cli_id)
                })
        })
    })
}

pub(super) struct CliUpdateLease {
    pub(super) cli_id: String,
    pub(super) lease_id: String,
    pub(super) release: CliLeaseRelease,
}
impl Drop for CliUpdateLease {
    fn drop(&mut self) {
        if !(self.release)(&self.cli_id, &self.lease_id) {
            crate::logging::warn(
                "cli update lease release unavailable",
                Some(json!({ "cliId": self.cli_id, "code": "cli_update_lease_release_failed" })),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::super::*;
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
    use tempfile::tempdir;

    fn codex_config(directory: &Path) -> CliUpdateConfig {
        CliUpdateConfig {
            user_data_path: Some(directory.to_path_buf()),
            ..fixture_cli_update_config()
        }
    }

    #[test]
    fn a_claude_update_holds_new_turns_back_until_it_is_over() {
        let held = Arc::new(AtomicUsize::new(0));
        let config = |queue: Vec<Value>| {
            let (taken, dropped, during) = (held.clone(), held.clone(), held.clone());
            CliUpdateConfig {
                resolve_route: scripted_resolver(Arc::new(Mutex::new(queue))),
                acquire_cli_lease: Arc::new(move |cli_id| {
                    assert_eq!(cli_id, "claude");
                    taken.fetch_add(1, AtomicOrdering::SeqCst);
                    Ok("c".repeat(64))
                }),
                release_cli_lease: Arc::new(move |_, _| dropped.fetch_sub(1, AtomicOrdering::SeqCst) == 1),
                runner: Arc::new(move |_| {
                    assert_eq!(during.load(AtomicOrdering::SeqCst), 1, "the swap ran without its hold");
                    HostOutcome::Updated { before_version: "1.0.0".to_owned(), after_version: "1.1.0".to_owned() }
                }),
                ..fixture_cli_update_config()
            }
        };
        let route = || claude_route("claude_native_self_update", "1.0.0", "1.1.0");
        let authority = CliUpdateAuthorityImpl::new(config(vec![route(), claude_route("claude_native_self_update", "1.1.0", "1.1.0")]));
        assert_eq!(authority.invoke("cliUpdates.update", &json!({"cliId":"claude"}))["ok"], json!(true));
        assert_eq!(held.load(AtomicOrdering::SeqCst), 0, "the hold outlived the update");
    }

    #[test]
    fn a_codex_release_request_binds_the_exact_acquired_lease_and_state_root() {
        let directory = tempdir().expect("state root");
        let queue = Arc::new(Mutex::new(vec![
            codex_release_route("1.0.0", "1.1.0"),
            codex_release_route("1.1.0", "1.1.0"),
        ]));
        let seen = Arc::new(Mutex::new(Vec::new()));
        let recorder = seen.clone();
        let token = "b".repeat(64);
        let expected = token.clone();
        let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
            resolve_route: scripted_resolver(queue),
            acquire_cli_lease: Arc::new(move |_| Ok(token.clone())),
            runner: Arc::new(move |request| {
                recorder.lock().expect("requests").push(request.to_wire());
                HostOutcome::Updated {
                    before_version: "1.0.0".to_owned(),
                    after_version: "1.1.0".to_owned(),
                }
            }),
            ..codex_config(directory.path())
        });
        assert_eq!(
            authority.invoke("cliUpdates.update", &json!({"cliId":"codex"}))["ok"],
            json!(true)
        );
        let wire = seen.lock().expect("requests")[0].clone();
        assert_eq!(wire["leaseId"], json!(expected));
        assert_eq!(wire["operation"], json!("codex_release_update"));
        assert_eq!(
            wire["stateRoot"],
            json!(directory.path().to_string_lossy())
        );
    }

    #[test]
    fn a_running_claude_never_stops_its_own_update() {
        let directory = tempdir().expect("state root");
        let queue = Arc::new(Mutex::new(vec![
            claude_route("claude_native_self_update", "1.0.0", "1.1.0"),
            claude_route("claude_native_self_update", "1.1.0", "1.1.0"),
        ]));
        let leases = Arc::new(AtomicUsize::new(0));
        let count = leases.clone();
        let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
            resolve_route: scripted_resolver(queue),
            acquire_cli_lease: Arc::new(move |_| {
                count.fetch_add(1, AtomicOrdering::SeqCst);
                Err(CLI_IN_USE.to_owned())
            }),
            runner: Arc::new(|request| {
                assert!(request.state_root.is_none() && request.lease_id.is_none());
                HostOutcome::Updated {
                    before_version: "1.0.0".to_owned(),
                    after_version: "1.1.0".to_owned(),
                }
            }),
            ..codex_config(directory.path())
        });
        assert_eq!(
            authority.invoke("cliUpdates.update", &json!({"cliId":"claude"}))["ok"],
            json!(true)
        );
        assert_eq!(leases.load(AtomicOrdering::SeqCst), 1);
    }

    #[test]
    fn an_active_or_unknown_cli_refuses_before_host_and_a_lease_covers_recheck_and_failure() {
        let directory = tempdir().expect("state root");
        for code in [CLI_IN_USE, CLI_STATE_UNAVAILABLE] {
            let runs = Arc::new(AtomicUsize::new(0));
            let count = runs.clone();
            let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
                resolve_route: Arc::new(|_| Some(codex_release_route("1.0.0", "1.1.0"))),
                acquire_cli_lease: Arc::new(move |_| Err(code.to_owned())),
                runner: Arc::new(move |_| {
                    count.fetch_add(1, AtomicOrdering::SeqCst);
                    HostOutcome::Refused(FAILED.to_owned())
                }),
                ..codex_config(directory.path())
            });
            assert_eq!(
                authority.invoke("cliUpdates.update", &json!({"cliId":"codex"}))["error"],
                json!(code)
            );
            assert_eq!(runs.load(AtomicOrdering::SeqCst), 0);
        }
        for refused in [false, true] {
            let held = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let acquisitions = held.clone();
            let releases = held.clone();
            let during_host = held.clone();
            let during_recheck = held.clone();
            let reads = Arc::new(AtomicUsize::new(0));
            let release_count = Arc::new(AtomicUsize::new(0));
            let released = release_count.clone();
            let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
                resolve_route: Arc::new(move |_| {
                    let after = reads.fetch_add(1, AtomicOrdering::SeqCst) > 0;
                    if after {
                        assert!(during_recheck.load(AtomicOrdering::SeqCst));
                    }
                    Some(codex_release_route(
                        if after { "1.1.0" } else { "1.0.0" },
                        "1.1.0",
                    ))
                }),
                acquire_cli_lease: Arc::new(move |_| {
                    acquisitions.store(true, AtomicOrdering::SeqCst);
                    Ok("exact-token".to_owned())
                }),
                release_cli_lease: Arc::new(move |cli, token| {
                    assert_eq!(cli, "codex");
                    assert_eq!(token, "exact-token");
                    releases.store(false, AtomicOrdering::SeqCst);
                    released.fetch_add(1, AtomicOrdering::SeqCst);
                    true
                }),
                runner: Arc::new(move |_| {
                    assert!(during_host.load(AtomicOrdering::SeqCst));
                    if refused {
                        HostOutcome::Refused(FAILED.to_owned())
                    } else {
                        HostOutcome::Updated {
                            before_version: "1.0.0".to_owned(),
                            after_version: "1.1.0".to_owned(),
                        }
                    }
                }),
                ..codex_config(directory.path())
            });
            assert_eq!(
                authority.invoke("cliUpdates.update", &json!({"cliId":"codex"}))["ok"],
                json!(!refused)
            );
            assert!(!held.load(AtomicOrdering::SeqCst));
            assert_eq!(release_count.load(AtomicOrdering::SeqCst), 1);
        }
    }
}

pub fn configured_authority(
    config: &super::super::AuthorityConfig,
    runtime_dir: Option<&Path>,
    app_version: String,
) -> CliUpdateAuthorityImpl {
    let cli_update_runner = host_update_runner(
        super::super::packaged_host(runtime_dir, "cli-update", executable_name()),
        Duration::from_secs(10 * 60),
    );
    CliUpdateAuthorityImpl::new(CliUpdateConfig {
        user_data_path: Some(config.user_data_path.clone()),
        app_version,
        acquire_cli_lease: sidecar_cli_lease_acquirer(
            config.proxy_origin.clone(),
            Duration::from_secs(20),
        ),
        release_cli_lease: sidecar_cli_lease_releaser(
            config.proxy_origin.clone(),
            Duration::from_secs(20),
        ),
        resolve_route: sidecar_route_resolver(config.proxy_origin.clone(), Duration::from_secs(20)),
        runner: cli_update_runner,
        progress_sink: config.cli_update_progress_sink.clone(),
        // Claude Code's official native installer puts it in the person's `.local\bin`.
        claude_native_install_path: std::env::var_os(codevalanche_platform::HOME_KEY)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .map(|home| codevalanche_platform::paths::claude_native(&home)),
        ..CliUpdateConfig::default()
    })
}
