//! Antigravity under Google's consumer terms (23 Nov 2026), in one place.
//!
//! Google's staff (discuss.ai.google.dev, topics 197131, 199303, 199753,
//! 202556, 202970): on a consumer sign-in Antigravity must stay "the agent".
//! The person types each prompt; `agy` owns its system prompt, tools, history
//! and identity. Not allowed from a third-party app: injected instructions,
//! tool definitions, replayed cross-model context, automated loops,
//! multi-agent relays, driving `agy -p` headless, and Claude/GPT models
//! through a general ACP client.
//!
//! Every restriction checks [`ANTIGRAVITY_CONSUMER_TOS_STRICT`]. Setting it
//! to `false` brings the earlier behaviour back (the TypeScript mirror is
//! `ANTIGRAVITY_CONSUMER_TOS_STRICT` in `lib/ai/antigravityPolicy.ts`). The
//! direct Google quota reading (sign-in token, `v1internal`) is gone for good
//! and does not come back with the switch; only `agy -p /quota` does.
//!
//! 5 Dec 2026: Google's revised terms (antigravity.google/terms, section 6,
//! and the FAQ) allow running the unmodified CLI headless from another
//! harness, and forbid only the sign-in token outside Google's runtime. The
//! limits reading through the person's own `agy -p /quota` therefore has its
//! own switch, [`ANTIGRAVITY_LIMITS_VIA_OWN_CLI`], apart from the rest.

/// The one switch. `true`: Antigravity runs as the person's own `agy`, alone.
pub const ANTIGRAVITY_CONSUMER_TOS_STRICT: bool = true;

/// 5 Dec 2026: `true` lets the Antigravity limits card ask the person's own
/// `agy -p /quota` while the person has the card open. No background polling,
/// no sign-in token. TypeScript mirror: `lib/ai/antigravityPolicy.ts`.
pub const ANTIGRAVITY_LIMITS_VIA_OWN_CLI: bool = true;

/// The admitted id of Google's Antigravity CLI (`agy acp`).
pub const ANTIGRAVITY_AGENT_ID: &str = "dedicated:antigravity";

/// The error a refused Antigravity flow carries.
pub const ANTIGRAVITY_REFUSED: &str = "antigravity_consumer_terms";

/// True for Antigravity's admitted agent id, with or without the `dedicated:` prefix.
pub fn is_antigravity(agent_id: &str) -> bool {
    agent_id == ANTIGRAVITY_AGENT_ID || agent_id == "antigravity"
}

/// True when the switch is on and this agent is Antigravity: the app adds
/// nothing of its own to the run and drives it from nowhere but the person.
pub fn antigravity_restricted(agent_id: &str) -> bool {
    ANTIGRAVITY_CONSUMER_TOS_STRICT && is_antigravity(agent_id)
}

/// The app reads Antigravity's limits only through the person's own `agy`.
pub fn antigravity_limits_readable() -> bool {
    ANTIGRAVITY_LIMITS_VIA_OWN_CLI || !ANTIGRAVITY_CONSUMER_TOS_STRICT
}

/// Under the switch only Gemini models may run through Antigravity here;
/// the agent's default (`None` or empty) stays allowed.
pub fn antigravity_model_allowed(model_id: Option<&str>) -> bool {
    if !ANTIGRAVITY_CONSUMER_TOS_STRICT {
        return true;
    }
    let Some(id) = model_id.map(str::trim).filter(|id| !id.is_empty()) else { return true };
    let id = id.to_ascii_lowercase();
    let bare = id.rsplit('/').next().unwrap_or(&id);
    let bare = bare.strip_prefix("acp:").unwrap_or(bare);
    bare.starts_with("gemini") || bare.contains("gemini-") || bare.starts_with("orchestrator")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_switch_restricts_only_antigravity_and_only_gemini_models_pass() {
        assert!(ANTIGRAVITY_CONSUMER_TOS_STRICT, "shipped on");
        assert!(antigravity_restricted("dedicated:antigravity"));
        assert!(!antigravity_restricted("dedicated:kimi-code"));
        assert!(antigravity_limits_readable(), "5 Dec 2026: limits through the person's own agy");
        for allowed in [None, Some(""), Some("gemini-4-neon"), Some("models/gemini-3.8-flash"), Some("Gemini 4 Hydrogen"), Some("acp:gemini-pro-orchestrator-neon")] {
            assert!(antigravity_model_allowed(allowed), "{allowed:?}");
        }
        for refused in [Some("claude-opus-5-5"), Some("gpt-oss-120b"), Some("anthropic/claude-sonnet-5-5"), Some("acp:claude-opus-5-5-medium")] {
            assert!(!antigravity_model_allowed(refused), "{refused:?}");
        }
    }
}
