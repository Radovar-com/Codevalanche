//! L5d: the ACP connections (`acp-connections.json`) a run starts from, ported
//! from `codevalancheDesktopAcpConnections.ts` (reader), `codevalancheAcpAuthPolicy.ts`
//! and `codevalancheDedicatedAcpAgent.ts` (policy and pins),
//! `codevalancheAcpEnvironment.ts` / `codevalancheDedicatedAgentEnvironment.ts`
//! (the child's environment), `codevalancheDedicatedAgentInstall.ts`
//! (executable re-verification) and `codevalancheDedicatedSessionPreparation.ts`
//! (the session record), plus the admission checks of `acpExternalAgentProvider.ts`.
//!
//! Every function is pure over its inputs so each replays against Node's
//! frozen answers (tests/fixtures/fn3-agent-runtime/acp-connections-node.json).
pub mod admission;
pub(crate) mod disk_cache;
#[cfg(all(test, windows))]
#[path = "compile_cache_tests.rs"]
mod cache_tests;
pub mod environment;
pub mod inventory;
pub mod levels;
pub mod policy;
pub mod program;
pub mod session;
pub mod store;
pub mod tools;
pub mod verify;
pub mod writer;

/// 23 Nov 2026 (Google's consumer terms): true when the stored connection is
/// Antigravity and `ANTIGRAVITY_CONSUMER_TOS_STRICT` is on. Peer messages,
/// wake-ups, automations and Missions workers refuse such a connection.
pub fn restricted_antigravity_connection(profile_root: &std::path::Path, connection_id: &str) -> bool {
    !connection_id.is_empty()
        && store::get(profile_root, connection_id).ok().flatten().is_some_and(|entry| {
            entry["agentId"].as_str().is_some_and(codevalanche_ai_connections::antigravity_policy::antigravity_restricted)
        })
}

/// The same for a run's `modelChoice` (`{connectionId, driverId: "acp", …}`).
pub fn restricted_antigravity_choice(profile_root: &std::path::Path, model_choice: &serde_json::Value) -> bool {
    model_choice["driverId"] == "acp"
        && model_choice["connectionId"].as_str().is_some_and(|id| restricted_antigravity_connection(profile_root, id))
}

pub use codevalanche_platform::paths::node_is_absolute;

#[cfg(test)]
mod antigravity_tests {
    use serde_json::json;

    /// 23 Nov 2026: a stored Antigravity connection is recognised by its
    /// agent id (switch on); another agent, a missing store or another driver is not.
    #[test]
    fn a_stored_antigravity_connection_is_restricted() {
        let dir = tempfile::tempdir().unwrap();
        let entry = |id: &str, agent: &str| json!({
            "schemaVersion":1,"requestId":format!("00000000-0000-4000-9000-00000000000{}", &id[id.len() - 1..]),"agentId":agent,"label":"Agent",
            "registryRevision":null,"requestFingerprint":"a".repeat(64),"connectionId":id,"revision":1,
            "enabledForNewRuns":true,"state":"initialized","detached":false,
            "launch":{"command":"/opt/agent","args":["--acp"],"environment":{},"credentialConnectionId":null},
            "installation":null,
            "probe":{"protocolVersion":1,"agentInfo":{"name":"x","version":"1"},"agentCapabilities":{"loadSession":true},"authMethods":[],"observedAt":1,"sessionCreated":true},
            "error":null
        });
        let stored = |root: &std::path::Path| super::store::list(root).map(|rows| rows.len());
        let a = "cvconn_00000000-0000-4000-8000-000000000001";
        let k = "cvconn_00000000-0000-4000-8000-000000000002";
        std::fs::write(dir.path().join("acp-connections.json"),
            json!({"schemaVersion":1,"entries":[entry(a, "dedicated:antigravity"), entry(k, "dedicated:kimi-code")]}).to_string()).unwrap();
        assert_eq!(stored(dir.path()), Ok(2), "the fixture is a valid store");
        let strict = codevalanche_ai_connections::antigravity_policy::ANTIGRAVITY_CONSUMER_TOS_STRICT;
        assert_eq!(super::restricted_antigravity_connection(dir.path(), a), strict);
        assert!(!super::restricted_antigravity_connection(dir.path(), k));
        assert_eq!(super::restricted_antigravity_choice(dir.path(), &json!({"driverId":"acp","connectionId":a})), strict);
        assert!(!super::restricted_antigravity_choice(dir.path(), &json!({"driverId":"codex","connectionId":a})));
        assert!(!super::restricted_antigravity_connection(&dir.path().join("none"), a));
    }
}
