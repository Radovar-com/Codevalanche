//! Shared updater fixtures; production code has no dependency on these helpers.
use super::*;

/// Synthetic paths must be absolute on the host running these state-machine
/// tests. No fixture asks the filesystem to create a real CLI installation.
pub(super) fn fixture_path(windows_path: &str) -> String {
    if cfg!(windows) {
        windows_path.to_owned()
    } else {
        format!(
            "/astra121-cli-fixture/{}",
            windows_path.strip_prefix("C:\\").expect("fixture drive").replace('\\', "/")
        )
    }
}

#[test]
fn route_fixtures_use_host_absolute_selected_paths() {
    for (cli_id, route) in [
        ("claude", claude_route("claude_native_self_update", "1.0.0", "1.1.0")),
        ("codex", codex_route("2.0.0")),
        ("codex", codex_release_route("1.0.0", "1.1.0")),
    ] {
        let snapshot = normalize_route_snapshot(&route, cli_id).expect("valid fixture route");
        assert!(std::path::Path::new(&snapshot.selected_path).is_absolute());
    }
}

pub(super) fn claude_route(kind: &str, current: &str, latest: &str) -> Value {
    let evidence = json!({
        "kind": "claude_native_install", "officialInstallPath": fixture_path("C:\\tools\\claude.exe"),
        "canonicalExecutablePath": fixture_path("C:\\tools\\claude.exe"), "filesystemEntry": "regular_file", "symbolicLink": false
    });
    json!({
        "cliId": "claude",
        "route": {
            "schema": ROUTE_SCHEMA,
            "cliId": "claude",
            "kind": kind,
            "routeId": "route-1",
            "fingerprint": "fixture-checksum",
            "selectedExecutable": { "path": fixture_path("C:\\tools\\claude.exe"), "version": current },
            "evidence": evidence,
        },
        "availability": {
            "kind": if current == latest { "up_to_date" } else { "update_available" },
            "latestVersion": latest,
        },
    })
}

pub(super) fn missing_route(cli_id: &str) -> Value {
    json!({
        "cliId": cli_id,
        "route": {
            "schema": ROUTE_SCHEMA,
            "cliId": cli_id,
            "kind": "unavailable",
            "routeId": format!("route-{cli_id}-missing"),
            "fingerprint": "fixture-checksum",
            "selectedExecutable": { "path": null, "version": null },
            "reason": "not_installed",
            "evidence": { "kind": "refusal", "detail": "not installed" },
        },
        "availability": { "kind": "unknown", "latestVersion": null },
    })
}

pub(super) fn codex_route(latest: &str) -> Value {
    json!({
        "cliId": "codex",
        "route": {
            "schema": ROUTE_SCHEMA,
            "cliId": "codex",
            "kind": "codevalanche_release",
            "routeId": "route-codex",
            "fingerprint": "fixture-checksum",
            "selectedExecutable": { "path": fixture_path("C:\\tools\\codex.exe"), "version": "1.0.0" },
            "evidence": { "kind": "codevalanche_bundled_codex", "canonicalExecutablePath": fixture_path("C:\\tools\\codex.exe"), "pinnedCodexVersion": "1.0.0", "codevalancheVersion": "2.0.0", "applicationUpdateAuthority": "codevalanche_application_release", "immediateCliReplacement": false },
        },
        "availability": { "kind": "update_available", "latestVersion": latest },
    })
}

/// Codex from its official release: the program itself is replaced.
pub(super) fn codex_release_route(current: &str, latest: &str) -> Value {
    json!({
        "cliId": "codex",
        "route": {
            "schema": ROUTE_SCHEMA,
            "cliId": "codex",
            "kind": "codex_release_update",
            "routeId": "route-codex-release",
            "fingerprint": "fixture-checksum",
            "selectedExecutable": { "path": fixture_path("C:\\tools\\codex.exe"), "version": current },
            "evidence": { "kind": "codex_release_install", "canonicalExecutablePath": fixture_path("C:\\tools\\codex.exe"), "filesystemEntry": "regular_file", "symbolicLink": false },
        },
        "availability": { "kind": if current == latest { "up_to_date" } else { "update_available" }, "latestVersion": latest },
    })
}

/// A resolver that answers with whatever is currently installed, so a test
/// can move the world between the update and the recheck.
pub(super) fn scripted_resolver(answers: Arc<Mutex<Vec<Value>>>) -> RouteResolver {
    Arc::new(move |_cli_id| {
        let mut queue = answers.lock().expect("lock");
        if queue.len() > 1 {
            Some(queue.remove(0))
        } else {
            queue.first().cloned()
        }
    })
}

pub(super) fn fixture_cli_update_config() -> CliUpdateConfig {
    CliUpdateConfig {
        acquire_cli_lease: Arc::new(|_| Ok("fixture-lease".to_owned())),
        release_cli_lease: Arc::new(|_, _| true),
        ..CliUpdateConfig::default()
    }
}

pub(super) fn authority_updating_to(
    answers: Vec<Value>,
    host: HostOutcome,
) -> (CliUpdateAuthorityImpl, Arc<Mutex<Vec<Value>>>) {
    let queue = Arc::new(Mutex::new(answers));
    let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
        resolve_route: scripted_resolver(queue.clone()),
        runner: Arc::new(move |_request| host.clone()),
        ..fixture_cli_update_config()
    });
    (authority, queue)
}
