//! Startup composition of the lots' native hosts from the app's live owners.
//! Each lot keeps its own module; shared host pieces live in `shared`.
//! `bootstrap` calls each lot's entry once, before the native ingress is built.
pub mod agents;
pub mod page_checker;
pub mod agents_owners;
pub mod agents_owners_ai;
pub mod agents_recap;
pub mod agents_owners_artifacts;
pub mod agents_owners_browser;
pub mod agents_owners_claude_identity;
pub mod agents_owners_codex_identity;
pub mod agents_owners_commands;
pub mod agents_owners_computer;
pub mod agents_owners_folders;
pub mod agents_owners_history;
pub mod agents_owners_host;
pub mod agents_owners_lifecycle;
pub mod agents_owners_deepseek;
pub mod agents_owners_gemini;
pub mod agents_owners_mutation_audit;
pub mod agents_owners_plans;
pub mod agents_owners_plugins;
pub mod agents_owners_preparers;
pub mod agents_owners_prediction;
pub mod agents_owners_quota;
pub mod agents_owners_turns;
pub mod agents_owners_write_safety;
pub mod agents_queue;
pub mod agents_run_alerts;
pub(crate) mod agents_custody;
pub mod agents_tools;
mod agents_tools_allowed;
pub mod agents_tools_android;
pub mod agents_tools_approvals;
pub mod agents_tools_browser;
pub mod agents_tools_computer;
pub mod agents_tools_peer;
pub mod agents_tools_preview;
pub mod agents_tools_supabase;
pub mod agents_tools_reactions;
pub mod agents_tools_wake;
pub mod agents_upkeep;
pub mod agents_automations;
pub mod agents_automations_archive;
pub mod agents_automations_housekeeping;
pub mod agents_automations_restart;
pub mod agents_automations_answers;
pub mod agents_automations_notifications;
pub mod agents_automations_waiting;
pub mod agents_automations_retention;
pub(crate) mod browser_announcements;
pub mod codex_sandbox;
pub mod fn4_archive_evidence;
pub mod fn4_run_evidence;
pub mod fn4_conversation_mutation;
pub mod fn7;
pub mod fn7_owners;
pub mod missions;
pub(crate) mod missions_worktrees;
mod missions_packages;
pub mod missions_routines;
pub mod missions_approvals;
pub mod missions_watch;
pub mod missions_files_written;
pub mod missions_zones;
pub mod owners;
pub mod projects;
pub(crate) mod projects_owners;
pub mod shared;
pub mod shared_owners;
pub mod upload_heavy;
pub mod web;
mod text_telemetry;
pub mod usage_ledger;
mod web_generation;
#[cfg(test)]
mod child_environment_tests;

/// The WEB bootstrap call: before the ingress is built and before Node is
/// spawned, so every row finds its owner and the sidecar learns what moved.
pub fn compose_at_boot(
    values: &mut std::collections::BTreeMap<String, String>,
    jar: &std::sync::Arc<crate::proxy::cookies::SessionCookieJar>,
) {
    web::compose_at_boot(values, jar);
    owners::compose_at_boot(values, jar);
    fn7::compose_at_boot(values);
    // FN-7's account authority: before the ingress rows and the account bridge
    // read it.
    match crate::fn7_auth::compose_at_boot(values, jar) {
        Ok(installed) => crate::logging::boot_event(
            "native.fn7-auth",
            if installed { "ok" } else { "disabled" },
            None,
        ),
        Err(code) => crate::logging::boot_event(
            "native.fn7-auth",
            "unavailable",
            Some(serde_json::json!({ "errorCode": code })),
        ),
    }
}
