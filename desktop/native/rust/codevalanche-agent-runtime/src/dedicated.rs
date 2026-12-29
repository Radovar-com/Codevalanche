//! What Pi, Muse and OpenCode share (`piExternalAgentProvider.ts`,
//! `museExternalAgentProvider.ts`, `opencodeExternalAgentProvider.ts`): the
//! facts of one admitted run, and the door through which a managed API key
//! reaches the run's environment.
use crate::{
    acp_connections::admission::{lexical, read_choice_of, Choice, SessionScope},
    provider_routes::env::Env,
};
use serde_json::Value;

pub(crate) mod reactions;

pub(crate) fn bound_choice(context: &Value, input: &Value, driver: &str) -> Option<Choice> {
    let accepted = read_choice_of(&context["modelChoice"], driver);
    let asked = read_choice_of(&input["modelChoice"], driver);
    let (Some(choice), Some(asked)) = (accepted, asked) else { return None };
    (choice.value == asked.value).then_some(choice)
}

pub(crate) fn bound_workspace(context: &Value, input: &Value) -> Option<std::path::PathBuf> {
    let path = input["workspaceRoot"].as_str().unwrap_or_default();
    let root = context["workspace"]["rootRef"].as_str()?.strip_prefix("local:")?;
    let expected = lexical(root);
    let actual = lexical(path);
    (expected == actual).then_some(actual)
}

/// Project the admitted identity only after the adapter's own checks.
pub(crate) fn session_scope(
    policy_context: &Value,
    workspace_root: std::path::PathBuf,
    connection_id: &str,
) -> SessionScope {
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    SessionScope {
        workspace_id: text(&policy_context["workspace"]["id"]),
        conversation_id: text(&policy_context["workspace"]["conversationId"]),
        workspace_root,
        connection_id: connection_id.to_owned(),
        actor_kind: text(&policy_context["actor"]["kind"]),
        actor_id: text(&policy_context["actor"]["id"]),
        account_id: (policy_context["session"]["signedIn"] == true)
            .then(|| policy_context["session"]["accountId"].as_str().map(str::to_owned))
            .flatten(),
    }
}

pub(crate) fn has_native_parameter(input: &Value) -> bool {
    input["nativeParameter"].as_object().is_some_and(|p| {
        p.get("name").and_then(Value::as_str).is_some_and(|n| (1..=128).contains(&n.encode_utf16().count()))
            && p.get("value").and_then(Value::as_str).is_some_and(|v| (1..=256).contains(&v.encode_utf16().count()))
    })
}

/// Only these two identifiers may appear in an admitted run's Debug output.
pub(crate) fn debug_admitted(
    f: &mut std::fmt::Formatter<'_>,
    run_id: &str,
    connection_id: &str,
) -> std::fmt::Result {
    f.debug_struct("Admitted")
        .field("run_id", &run_id)
        .field("connection_id", &connection_id)
        .finish_non_exhaustive()
}

/// `CODEVALANCHE_ACP_API_KEY_PROVIDERS`.
pub const API_KEY_PROVIDERS: [&str; 8] = ["anthropic", "openai", "gemini", "deepseek", "grok", "zai", "moonshot", "meta"];

/// The run environment of a leased connection key (`createCodevalancheAcpEnvironment`
/// with a credential). Held only for the run.
#[derive(Clone)]
pub struct Lease {
    /// The variables the key adds (`<PROVIDER>_API_KEY`).
    pub environment: Env,
}
impl std::fmt::Debug for Lease {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Lease").finish_non_exhaustive()
    }
}
/// `codevalancheAcpCredentialBindingAvailable` plus the lease itself. The
/// connections owner (L5b/L5e) is the only implementation that returns one;
/// until it lands every managed key binding is refused.
pub trait Credentials: Send + Sync {
    fn lease(&self, connection_id: &str, provider_id: &str) -> Option<Lease>;
}
/// No connection owner is attached: no key binding is available.
pub struct NoCredentials;
impl Credentials for NoCredentials {
    fn lease(&self, _connection_id: &str, _provider_id: &str) -> Option<Lease> {
        None
    }
}

/// Names whose values must never reach the person or the journal.
pub fn secret_values(environment: &Env) -> Vec<String> {
    static CELL: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let pattern = CELL.get_or_init(|| regex::Regex::new(r"(?i)KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL").expect("static pattern"));
    environment.iter().filter(|(name, _)| pattern.is_match(name)).map(|(_, value)| value.clone()).collect()
}

#[cfg(test)]
mod admission_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_matching_local_root_and_a_signed_in_account_reach_the_scope() {
        let input = json!({"workspaceRoot": "root/tmp/../project"});
        let mut policy = json!({
            "workspace": {"id": "w", "conversationId": "c", "rootRef": "local:root/project"},
            "actor": {"kind": "person", "id": "a"},
            "session": {"signedIn": false, "accountId": "synthetic"}
        });
        let path = bound_workspace(&policy, &input).unwrap();
        let scope = session_scope(&policy, path.clone(), "connection");
        assert!(scope.account_id.is_none());
        assert_eq!(scope.workspace_id, "w");
        assert_eq!(scope.conversation_id, "c");
        assert_eq!(scope.actor_id, "a");
        assert_eq!(scope.actor_kind, "person");
        assert_eq!(scope.connection_id, "connection");
        policy["session"]["signedIn"] = json!(true);
        assert_eq!(session_scope(&policy, path, "connection").account_id.as_deref(), Some("synthetic"));
        for other in ["local:root/another", "remote:root/project", "root/project"] {
            policy["workspace"]["rootRef"] = json!(other);
            assert!(bound_workspace(&policy, &input).is_none());
        }
    }

    #[test]
    fn model_choice_requires_the_same_driver_and_same_canonical_value() {
        for driver in ["muse", "pi", "opencode"] {
            let input = json!({"modelChoice": {
                "kind": "agent_default", "driverId": driver,
                "harnessId": driver, "connectionId": "fixture",
            }});
            assert!(bound_choice(&input, &input, driver).is_some());
            assert!(bound_choice(&input, &input, "other").is_none());
            let mut changed = input.clone();
            changed["modelChoice"]["connectionId"] = json!("different");
            assert!(bound_choice(&changed, &input, driver).is_none());
            assert!(bound_choice(&input, &Value::Null, driver).is_none());
        }
    }

    #[test]
    fn parameter_bounds_count_utf16_code_units() {
        let parameter = |name: &str, value: &str| {
            has_native_parameter(&json!({"nativeParameter": {"name": name, "value": value}}))
        };
        assert!(parameter(&"x".repeat(128), &"🦊".repeat(128)));
        assert!(!parameter(&"x".repeat(129), "value"));
        assert!(!parameter("name", &"🦊".repeat(129)));
        assert!(!parameter("name", ""));
        assert!(!has_native_parameter(&json!({})));
    }
}
