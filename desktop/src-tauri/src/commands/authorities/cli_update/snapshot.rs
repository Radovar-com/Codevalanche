//! The canonical CLI route the authority acts on.
use super::{ROUTE_SCHEMA, RUNNABLE_ROUTE_KINDS};
use serde_json::{json, Value};
use std::path::Path;
/// A validated `resolveCurrentRoute` answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteSnapshot {
    pub cli_id: String,
    pub kind: String,
    pub route_id: String,
    pub selected_path: String,
    pub selected_version: String,
    pub availability_kind: String,
    pub latest_version: String,
    pub unavailable_reason: Option<String>,
}

impl RouteSnapshot {
    /// Claude Code was found on the disk. Off Windows the app installs no updates (Claude Code
    /// updates itself), so there it is found without an update route.
    pub(super) fn has_native_claude(&self) -> bool {
        self.kind == "claude_native_self_update"
            || (!cfg!(windows)
                && self.unavailable_reason.as_deref() == Some("unsupported_platform"))
    }
}

/// `normalizeCurrentRouteSnapshot`. Anything short of a complete, self-
/// consistent route is `None`, which the caller turns into a refusal.
pub fn normalize_route_snapshot(value: &Value, cli_id: &str) -> Option<RouteSnapshot> {
    if !crate::commands::cli_update::wire::validate_route_document(value.get("route")?) {
        return None;
    }
    if value.get("cliId").and_then(Value::as_str) != Some(cli_id) {
        return None;
    }
    let route = value.get("route")?.as_object()?;
    let availability = value.get("availability")?.as_object()?;
    if route.get("schema").and_then(Value::as_str) != Some(ROUTE_SCHEMA)
        || route.get("cliId").and_then(Value::as_str) != Some(cli_id)
    {
        return None;
    }
    let kind = route.get("kind")?.as_str()?;
    let route_id = route.get("routeId")?.as_str()?;
    let selected = route.get("selectedExecutable")?.as_object()?;

    // An `unavailable` route is a complete, honest answer: there is nothing to
    // update. It can still name the program that was found.
    if kind == "unavailable" {
        let found = |key: &str| {
            let text = selected.get(key).and_then(Value::as_str);
            text.unwrap_or_default().to_owned()
        };
        return Some(RouteSnapshot {
            cli_id: cli_id.to_owned(),
            kind: kind.to_owned(),
            route_id: route_id.to_owned(),
            selected_path: found("path"),
            selected_version: found("version"),
            availability_kind: availability
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            latest_version: String::new(),
            unavailable_reason: route
                .get("reason")
                .and_then(Value::as_str)
                .map(str::to_owned),
        });
    }

    if !RUNNABLE_ROUTE_KINDS.contains(&kind) {
        return None;
    }
    let selected_path = selected.get("path")?.as_str()?;
    if !Path::new(selected_path).is_absolute() {
        return None;
    }
    let selected_version = selected.get("version")?.as_str()?;
    let availability_kind = availability.get("kind")?.as_str()?;
    if availability_kind != "update_available" && availability_kind != "up_to_date" {
        return None;
    }
    let latest_version = availability
        .get("latestVersion")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if latest_version.is_empty() {
        return None;
    }

    // A route kind belongs to exactly one CLI. A claude route claimed for codex
    // would point an updater at the wrong executable.
    match kind {
        "claude_native_self_update" if cli_id != "claude" => return None,
        "codevalanche_release" | "codex_release_update" if cli_id != "codex" => return None,
        _ => {}
    }

    if kind == "codevalanche_release"
        && route
            .get("evidence")
            .and_then(|evidence| evidence.get("immediateCliReplacement"))
            != Some(&json!(false))
    {
        // A release route that claims it replaces the CLI immediately is not the
        // staged-restart flow this path implements.
        return None;
    }

    Some(RouteSnapshot {
        cli_id: cli_id.to_owned(),
        kind: kind.to_owned(),
        route_id: route_id.to_owned(),
        selected_path: selected_path.to_owned(),
        selected_version: selected_version.to_owned(),
        availability_kind: availability_kind.to_owned(),
        latest_version: latest_version.to_owned(),
        unavailable_reason: None,
    })
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::super::*;
    use super::*;

    #[test]
    fn a_captured_previous_version_is_never_restored_on_request() {
        // Owner, 11 Oct 2026: no revert anywhere: no request brings a previous version back.
        let seen = Arc::new(Mutex::new(Vec::new()));
        let recorder = seen.clone();
        let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
            resolve_route: Arc::new(|_| Some(codex_release_route("1.1.0", "1.1.0"))),
            runner: Arc::new(move |request| {
                recorder.lock().expect("requests").push(request.clone());
                HostOutcome::Refused(FAILED.to_owned())
            }),
            ..fixture_cli_update_config()
        });
        let result = authority.invoke("cliUpdates.revert", &json!({ "cliId": "codex" }));
        assert_eq!(result["ok"], json!(false), "{result}");
        assert_eq!(result["error"], json!(NOT_RUNNABLE));
        assert!(seen.lock().expect("requests").is_empty(), "no host was asked to revert");
        assert!(!PATHS.contains(&"cliUpdates.revert"));
    }

    #[test]
    fn a_route_without_a_latest_version_or_with_an_unknown_availability_is_refused() {
        let mut no_latest = claude_route("claude_native_self_update", "1.0.0", "1.1.0");
        no_latest["availability"]["latestVersion"] = Value::Null;
        assert!(normalize_route_snapshot(&no_latest, "claude").is_none());
        let mut unknown = claude_route("claude_native_self_update", "1.0.0", "1.1.0");
        unknown["availability"]["kind"] = json!("unknown");
        assert!(normalize_route_snapshot(&unknown, "claude").is_none());
    }
}
