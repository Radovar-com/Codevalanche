//! FN-3's `metadata` owner for `harness-commands`: the crate's
//! `NativeCommandFacts` (the port of `discoverCodevalancheDesktopHarnessCommands`
//! and `expandCodevalancheDesktopHarnessPrompt`) over FN-2's live owner, the
//! agent process helper and the registry facts below.
//!
//! The permissions route is composed here too: the crate's
//! `NativePermissionFacts` (the Codex and Claude Code leases) with the native
//! owner of every other harness fact (`permission_facts`: the catalogue
//! harness over the harness registry owner, Gemini CLI's lease and settings,
//! ZCode's installation, the Claude starting mode), so
//! `GET /api/codevalanche-desktop/permissions` has no Node half.
use codevalanche_agent_runtime::{
    http::metadata::{
        commands::{CommandAdapter, CommandRegistryFacts, CommandRequest, CommandService, NativeCommand, NativeCommandFacts},
        companion::CompanionService,
        dispatcher::MetadataService,
        permission_facts,
        permissions::{NativePermissionFacts, PermissionService},
    },
    AgentContext, AgentError, AgentResult,
};
use serde_json::Value;
use std::{collections::BTreeMap, sync::Arc};

/// `CODEVALANCHE_HARNESS_COMMAND_ADAPTERS`: the command adapter per harness.
/// Whether a harness is `integrated` and which drivers it binds (the union of
/// its `compatibleCloudDriverIds`, `localDispatchDriverIds` and
/// `dispatchProviderIds`, API-key gateway rows included) are the harness
/// registry owner's (`codevalanche-harness-registry`). Pinned against the
/// incumbent by `scripts/fn3/harness-command-adapter-oracle.mts`.
const ADAPTERS: &[(&str, CommandAdapter)] = &[
    ("claude-code", CommandAdapter::ClaudeNative),
    ("codex", CommandAdapter::CodexPinned),
];

fn refusal(code: &str) -> AgentError {
    AgentError::new(409, code, code)
}

/// `resolveCodevalancheHarnessCommandAdapter`: an unknown harness and a
/// driver the harness does not bind are refusals (the catalog's
/// `unavailable` answer); a harness that is not integrated is local-only.
pub fn command_adapter(harness_id: &str, driver_id: &str) -> AgentResult<CommandAdapter> {
    use codevalanche_ai_connections::harness;
    let Some(descriptor) = harness::find(harness_id) else {
        return Err(refusal("unknown-harness"));
    };
    if !descriptor.integrated() {
        return Ok(CommandAdapter::LocalOnly { integration_blocked: true });
    }
    if !harness::bound_driver_ids(harness_id).contains(&driver_id) {
        return Err(refusal("driver-harness-binding-mismatch"));
    }
    Ok(ADAPTERS
        .iter()
        .find(|row| row.0 == harness_id)
        .map_or(CommandAdapter::LocalOnly { integration_blocked: false }, |row| row.1))
}

pub struct ShellCommandRegistry;
impl CommandRegistryFacts for ShellCommandRegistry {
    fn adapter(&self, _: &AgentContext, input: &CommandRequest) -> AgentResult<CommandAdapter> {
        command_adapter(&input.harness_id, &input.driver_id)
    }
    /// `readCodevalancheDesktopClaudeCliObservedSlashCommands`: the cell is
    /// filled by a run's `system/init` frame in the process that ran it.
    /// This owner composes only with the native run runtime, under which Node
    /// starts no run, so the incumbent's cell is empty too: nothing joins.
    fn observed_claude(&self, _: &AgentContext, _: &CommandRequest, _: &str) -> AgentResult<Vec<NativeCommand>> {
        Ok(Vec::new())
    }
}

/// The metadata service over a given FN-2 port (the composition and its tests):
/// permissions and harness-commands over the same live FN-2 owner.
pub fn service(fn2: Arc<codevalanche_agent_runtime::fn2_adapter::Fn2AiPort>, companion: CompanionService) -> Arc<MetadataService> {
    let helper = super::agents_owners_plans::helper_path();
    Arc::new(MetadataService {
        permissions: Arc::new(PermissionService::new(Arc::new(NativePermissionFacts {
            fn2: fn2.clone(),
            other: Arc::new(permission_facts::native(fn2.clone(), helper.clone())),
            supervisor_helper: helper.clone(),
        }))),
        commands: CommandService::new(Arc::new(NativeCommandFacts {
            fn2,
            registry: Arc::new(ShellCommandRegistry),
            supervisor_helper: helper,
        })),
        companion,
    })
}

/// The live owner, or `None` (harness-commands and permissions relay) without
/// FN-2's native owner, exactly as the `ai` owner.
pub fn metadata(values: &BTreeMap<String, String>, companion: CompanionService) -> Option<Arc<MetadataService>> {
    let (owner, context) = super::agents_owners_ai::connections(values)?;
    let fn2 = super::agents_owners_ai::port(owner, context)?;
    Some(service(fn2, companion))
}

#[cfg(test)]
#[path = "agents_owners_commands_tests.rs"]
mod tests;
