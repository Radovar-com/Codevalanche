//! The phone companion catalog's live owners, which need no run runtime: the
//! shell's phone-companion flag (remote kill switch, environment override,
//! local choice, default; the one `mobile_bridge` reads) and FN-4's
//! conversation index and message store, read only.
use codevalanche_agent_runtime::{
    http::metadata::companion::{CompanionFacts, CompanionService},
    AgentContext, AgentResult,
};
use codevalanche_conversations::{conversations, messages, Context};
use serde_json::Value;
use std::sync::Arc;

pub struct ShellCompanion;

fn store(ctx: &AgentContext) -> Context {
    Context::new(ctx.projects.clone())
}

/// `listExistingWorkspaceConversationsReadOnly`: live, unarchived rows that
/// are not a voice child, newest pinned first.
fn visible(ctx: &AgentContext, workspace_id: &str) -> AgentResult<Vec<Value>> {
    Ok(conversations::list(&store(ctx), workspace_id, "")?)
}

/// The read-only catalog serves the phone companion AND paired PCs: another
/// computer reads this one's conversations through the same bridge route.
/// The bridge already refuses each device kind whose own switch is off (a
/// phone while `phoneCompanion` is off), so the catalog opens with either.
fn catalog_enabled(profile: &std::path::Path) -> bool {
    crate::feature_flags::is_phone_companion_enabled(profile)
        || crate::feature_flags::is_remote_pcs_enabled(profile)
}

impl CompanionFacts for ShellCompanion {
    fn enabled(&self, ctx: &AgentContext) -> AgentResult<bool> {
        Ok(catalog_enabled(&ctx.projects.profile_dir))
    }
    fn browser_enabled(&self, ctx: &AgentContext) -> bool {
        crate::feature_flags::web_remote_enabled_for(Some(&ctx.projects.profile_dir))
    }
    fn browser_root(&self, ctx: &AgentContext, root: &str) -> bool {
        codevalanche_phone_bridge::compose::web_remote::browser_project_root(&ctx.projects.profile_dir, std::path::Path::new(root))
    }
    fn conversations(&self, ctx: &AgentContext, workspace_id: &str) -> AgentResult<Vec<Value>> {
        visible(ctx, workspace_id)
    }
    /// The catalog only keys its cache on this, so it names what the catalog
    /// shows: each visible conversation's message head, in index order. A row
    /// that appears, leaves or advances changes it.
    fn message_version(&self, ctx: &AgentContext, workspace_id: &str) -> AgentResult<String> {
        let store = store(ctx);
        let mut parts = Vec::new();
        for row in visible(ctx, workspace_id)? {
            let id = row["id"].as_str().unwrap_or_default();
            parts.push(format!("{id}={}", messages::version(&store, workspace_id, id)?));
        }
        Ok(parts.join("\n"))
    }
    /// The version is read before the messages: a write between the two
    /// leaves an older version beside newer rows, which the next poll reads
    /// again.
    fn messages_versioned(
        &self,
        ctx: &AgentContext,
        workspace_id: &str,
    ) -> AgentResult<(String, Vec<Value>)> {
        let version = self.message_version(ctx, workspace_id)?;
        let rows = messages::list_all(&store(ctx), workspace_id)?
            .iter()
            .map(|message| {
                serde_json::to_string(message)
                    .ok()
                    .and_then(|text| serde_json::from_str(&text).ok())
                    .ok_or_else(|| {
                        codevalanche_agent_runtime::AgentError::new(
                            500,
                            "companion_message_invalid",
                            "companion_message_invalid",
                        )
                    })
            })
            .collect::<AgentResult<Vec<Value>>>()?;
        Ok((version, rows))
    }
}

pub fn service() -> Arc<CompanionService> {
    Arc::new(CompanionService::new(Arc::new(ShellCompanion)))
}

#[cfg(test)]
mod catalog_switch_tests {
    use super::catalog_enabled;

    #[test]
    fn several_pcs_on_opens_the_catalog_even_with_the_phone_companion_off() {
        let profile = tempfile::tempdir().unwrap();
        // Tests run with the phone companion on by default; the owner's
        // local choice switches it off here.
        std::fs::write(
            crate::feature_flags::feature_flags_path(profile.path()),
            br#"{"schema":"codevalanche.feature-flags@1","flags":{"phoneCompanion":false}}"#,
        )
        .unwrap();
        assert!(!crate::feature_flags::is_phone_companion_enabled(profile.path()));
        assert!(!catalog_enabled(profile.path()), "both switches off: closed");
        crate::feature_flags::test_seam::set_remote_pcs(profile.path(), true);
        assert!(catalog_enabled(profile.path()), "a paired PC reads the conversations");
        crate::feature_flags::test_seam::set_remote_pcs(profile.path(), false);
        assert!(!catalog_enabled(profile.path()));
    }
}
