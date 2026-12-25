//! What a reset leaves for the next start to delete.
use crate::TargetCategory;

/// Deleted at the next start, before the app opens anything: it holds these
/// open, or writes them again, as long as it runs.
pub(crate) const AT_NEXT_START: &[(&str, TargetCategory)] = &[
    ("browser-history.json", TargetCategory::Cache),
    ("browser-downloads.json", TargetCategory::Cache),
    ("agent-turns", TargetCategory::ConversationState),
    ("turn-rechecks", TargetCategory::ConversationState),
    ("context-os", TargetCategory::ConversationState),
    ("generated-images", TargetCategory::ConversationState),
    ("ai-usage-ledger", TargetCategory::ConversationState),
    (
        "deleted-project-chats.json",
        TargetCategory::ConversationState,
    ),
    // The message being written, saved for a start after a crash.
    ("session-recovery", TargetCategory::ConversationState),
    ("voice-dialogue", TargetCategory::ConversationState),
    ("agent-wakes.json", TargetCategory::ConversationState),
    ("tool-output", TargetCategory::ConversationState),
    ("gemini-sessions", TargetCategory::ConversationState),
    ("dsh-sessions", TargetCategory::ConversationState),
    ("import-tmp", TargetCategory::ConversationState),
    // It names the imported chats, which are gone: they could not come back.
    (
        "conversation-imports.json",
        TargetCategory::ConversationState,
    ),
    (
        "conversation-imports.json.corrupt",
        TargetCategory::ConversationState,
    ),
    (
        "control-plane/studio-approvals",
        TargetCategory::ConversationState,
    ),
    // Journals of older versions. Nothing reads or writes them any more.
    ("agent-events", TargetCategory::ConversationState),
    ("agent-events-dev", TargetCategory::ConversationState),
    ("dev-agent-events", TargetCategory::ConversationState),
    (
        "mobile-live-agent-events",
        TargetCategory::ConversationState,
    ),
];
