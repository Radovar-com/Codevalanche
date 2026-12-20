//! The catalog of every format the app persisted under its app-data root,
//! built from the inventory in `audit/BD-2-inventar.md`. Paths are relative to
//! the root, `/`-separated. `<M>` in comments is a project's metadata folder,
//! `.creator-workspaces/<tenant>/<workspace>/.creator`.
//!
//! Classification is deny-first: secret rules, then the secret name check,
//! then the first matching rule in catalog order. A file no rule matches is
//! skipped as `unknown_format` (reported, never guessed at).

use super::pattern::matches;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FormatClass {
    /// One JSON document per file → a `documents` row.
    Document,
    /// JSON lines → one event per valid line.
    EventLog,
    /// Gzip-compressed JSON lines (event-log archives).
    EventLogGzip,
    /// Runtime-only (locks, leases, heads, caches, logs): never imported.
    Ephemeral,
    /// Credentials, keys, tokens, cookies: never read, never imported.
    Secret,
    /// Large or binary payloads that stay on disk (models, attachments, user
    /// code, harness-native databases, rebuildable indexes).
    Binary,
}

#[derive(Debug, Clone, Copy)]
pub struct FormatRule {
    pub id: &'static str,
    pub class: FormatClass,
    pub patterns: &'static [&'static str],
}

use FormatClass::*;

const M: &str = ".creator-workspaces/*/*/.creator";

macro_rules! rule {
    ($id:literal, $class:expr, [$($p:expr),+ $(,)?]) => {
        FormatRule { id: $id, class: $class, patterns: &[$($p),+] }
    };
}

/// Project-metadata patterns are written with a `<M>/` prefix and expanded
/// when matched.
static CATALOG: &[FormatRule] = &[
    // ── Secrets (checked first) ────────────────────────────────────────────
    rule!("auth", Secret, ["auth/**"]),
    rule!("local-state", Secret, ["Local State"]),
    rule!("harness-private", Secret, ["harness-private/**"]),
    rule!(
        "claude-account-profiles",
        Secret,
        ["claude-account-profiles/**"]
    ),
    rule!(
        "codex-account-profiles",
        Secret,
        ["codex-account-profiles/**"]
    ),
    rule!("codex-subscription-home", Secret, ["providers/**"]),
    rule!(
        "codex-homes",
        Secret,
        ["codex-local-homes/**", "codex-api-key-homes/**"]
    ),
    rule!(
        "claude-local-sessions",
        Secret,
        ["claude-local-sessions/**"]
    ),
    rule!(
        "claude-auth-verification",
        Secret,
        ["claude-auth-verification*.json"]
    ),
    rule!("bridge-tls", Secret, ["bridge-tls/**"]),
    rule!(
        "mobile-bridge-devices",
        Secret,
        ["mobile-bridge/devices.json"]
    ),
    rule!(
        "event-log-audit-key",
        Secret,
        ["agent-events-v2/events.audit.key", "agent-events/**/*.key"]
    ),
    rule!(
        "spend-reservations-key",
        Secret,
        ["ai-usage-ledger/spend-reservations-v1.key"]
    ),
    rule!(
        "subscription-quota-key",
        Secret,
        ["**/subscription-quota-authority/**"]
    ),
    rule!("pty-transcripts", Secret, ["pty-transcripts/**"]),
    rule!("webview2", Secret, ["webview2/*/**"]),
    rule!(
        "legacy-connection-files",
        Secret,
        [
            "provider-profiles-active.json",
            "external-agent.json",
            "provider-profiles-state/**",
        ]
    ),
    rule!(
        "chromium-legacy-cookies",
        Secret,
        ["Cookies", "Cookies-journal", "Network/**", "Login Data*"]
    ),
    // ── Agent event journal v2 (one global journal) ────────────────────────
    rule!(
        "agent-events-v2-events",
        EventLog,
        ["agent-events-v2/events.jsonl"]
    ),
    rule!(
        "agent-events-v2-audit",
        EventLog,
        ["agent-events-v2/events.audit.jsonl"]
    ),
    rule!(
        "agent-events-v2-manifest",
        Document,
        ["agent-events-v2/manifest.json"]
    ),
    rule!(
        "agent-events-v2-archive",
        EventLogGzip,
        ["agent-events-v2/archive/*.jsonl.gz"]
    ),
    rule!(
        "agent-events-v2-archive-index",
        Document,
        ["agent-events-v2/archive/*.index.json"]
    ),
    rule!(
        "agent-events-v2-archive-ledger",
        Document,
        ["agent-events-v2/events.archive-ledger.json"]
    ),
    rule!(
        "agent-events-v2-retired-runs",
        Document,
        ["agent-events-v2/retired-runs.json"]
    ),
    rule!(
        "agent-events-v2-runtime",
        Ephemeral,
        [
            "agent-events-v2/events.head.json",
            "agent-events-v2/events.transaction.json",
            "agent-events-v2/backups/**",
            "agent-events-v2/events.compaction-state.json",
            "agent-events-v2/events.compaction.json",
            "agent-events-v2/events.index-checkpoint.json",
            "agent-events-v2/events.index-segments/**",
            "agent-events-v2/run-history-row-checkpoint.json",
            "agent-events-v2/*.lock",
            "agent-events-v2/leases/**",
            "agent-events-v2/worker-leases/**",
            ".creator-agent-log-anchors/**",
        ]
    ),
    // Older generations, kept in parallel on old profiles.
    rule!(
        "agent-events-legacy-v1",
        EventLog,
        ["agent-events/**/*.jsonl"]
    ),
    rule!(
        "agent-events-legacy-v1-docs",
        Document,
        ["agent-events/**/*.json"]
    ),
    rule!(
        "agent-events-dev",
        Ephemeral,
        ["agent-events-dev/**", "dev-agent-events/**"]
    ),
    rule!(
        "mobile-live-agent-events",
        EventLog,
        ["mobile-live-agent-events/**/*.jsonl"]
    ),
    // ── Conversations, turns, sessions ─────────────────────────────────────
    rule!("turn-ledger", EventLog, ["context-os/**/turns.jsonl"]),
    rule!("turn-ledger-lock", Ephemeral, ["context-os/**/*.lock"]),
    rule!("codex-threads", Document, ["codex-threads.json"]),
    rule!("claude-threads", Document, ["claude-threads.json"]),
    rule!("gemini-sessions", Document, ["gemini-sessions/*.json"]),
    rule!(
        "zcode-sessions",
        Document,
        [
            "zcode-native-sessions/*/scope.json",
            "zcode-native-sessions/*/session.json"
        ]
    ),
    rule!("dsh-sessions", Document, ["dsh-sessions/**/*.json"]),
    rule!(
        "session-recovery",
        Document,
        [
            "session-recovery/session/current.json",
            "session-recovery/session/previous.json"
        ]
    ),
    rule!(
        "session-recovery-runtime",
        Ephemeral,
        ["session-recovery/**"]
    ),
    rule!(
        "conversation-imports",
        Document,
        ["conversation-imports.json"]
    ),
    rule!("voice-dialogue", Document, ["voice-dialogue/*.json"]),
    rule!("agent-turns", Ephemeral, ["agent-turns/**"]),
    rule!("claude-parked-work", Ephemeral, ["claude-parked-work/**"]),
    rule!("tool-output", Binary, ["tool-output/**"]),
    // ── Projects (per-project metadata under <M>) ──────────────────────────
    rule!(
        "ws-runtime",
        Ephemeral,
        [
            "<M>/workspace.lease.json",
            "<M>/agent-peer-runs.json",
            "<M>/agent-conversation-coordination.json",
            "<M>/recovery-attempts/**",
            "<M>/agent-loop-drivers/*/driver.json",
            "<M>/agent-loop-drivers/*/cancel.json",
            "<M>/agent-loop-drivers/**/*.lock",
            "<M>/active-runs/**",
            "<M>/start-locks/**",
            "<M>/mutations/**",
            "<M>/guest-adoption-ledger-recovery.json",
            "<M>/checkpoint-restore/**",
            "<M>/preview.log",
            "<M>/static-preview-server.cjs",
            "<M>/subscription-quota/**/transaction.wal.json",
            "<M>/subscription-quota/locks/**",
            "<M>/automations/native-projections.json",
            "<M>/automations/native-success-evidence.json",
            "<M>/automations/native-definitions*.json",
            "<M>/automations/native-evidence-maintenance.json",
            "<M>/automations/*.lock",
            "<M>/**/*.lock",
        ]
    ),
    rule!(
        "ws-binary",
        Binary,
        [
            "<M>/conversation-search-v1.sqlite*",
            "<M>/checkpoint-bundles/**",
            "<M>/checkpoint-git/**",
            "<M>/chat-attachments/**",
            "<M>/generated-images/**",
            "<M>/browser-evidence/**",
        ]
    ),
    rule!(
        "ws-agent-loop-driver",
        EventLog,
        ["<M>/agent-loop-drivers/*/stream.jsonl"]
    ),
    rule!(
        "ws-subscription-quota",
        EventLog,
        ["<M>/subscription-quota/**/*.jsonl"]
    ),
    rule!(
        "ws-subscription-quota-docs",
        Document,
        ["<M>/subscription-quota/**/*.json"]
    ),
    rule!(
        "ws-messages-v2",
        Document,
        ["<M>/conversation-messages-v2/**/*.json"]
    ),
    rule!(
        "ws-messages-v1",
        Document,
        ["<M>/conversation-messages*.json"]
    ),
    rule!("ws-automations", Document, ["<M>/automations/*.json"]),
    rule!("ws-prompt-queue", Document, ["<M>/prompt-queues/*.json"]),
    rule!(
        "ws-conversation-execution",
        Document,
        ["<M>/conversation-execution/*.json"]
    ),
    rule!("ws-snapshots", Document, ["<M>/snapshots/*.json"]),
    rule!("ws-documents", Document, ["<M>/*.json"]),
    rule!(
        "ws-registry-deletion-intent",
        Ephemeral,
        [".creator-workspaces/*/*/registry-deletion-intent.json"]
    ),
    rule!(
        "ws-registry-markers",
        Document,
        [".creator-workspaces/*/*/registry-*.json"]
    ),
    rule!(
        "studio-ui-state",
        Document,
        [
            ".creator-workspaces/*/.creator-private/studio-ui-state.json",
            ".creator-workspaces/*/studio-ui-state.json",
        ]
    ),
    rule!(
        "profile-migrations",
        Document,
        [".creator-workspaces/profile-migrations/*.json"]
    ),
    // Everything else inside a project folder is the person's own code/files.
    rule!("ws-project-files", Binary, [".creator-workspaces/*/*/**"]),
    // ── Settings and connections (no secrets: providers carry secretRef only)
    rule!("settings", Document, ["settings.json"]),
    rule!("settings-backup", Ephemeral, ["settings.json.bak*"]),
    rule!(
        "app-documents",
        Document,
        [
            "harness-choices.json",
            "feature-flags.json",
            "plugins-registry.json",
            "browser-history.json",
            "browser-downloads.json",
            "supabase-folders.json",
            "pull-request-watches.json",
            "learned-model-windows.json",
            "learned-auto-compact-thresholds.json",
            "agent-wakes.json",
            "codevalanche-local-ai-runtime-settings.json",
            "codevalanche-local-ai-browse-installs.json",
            "local-ai/manual-models.json",
            "mobile-bridge/settings.json",
        ]
    ),
    rule!(
        "studio-approvals",
        Document,
        ["control-plane/studio-approvals/*.json"]
    ),
    rule!(
        "appearance-window-state",
        Ephemeral,
        ["appearance/window-state.json"]
    ),
    rule!("appearance", Document, ["appearance/*.json"]),
    // ── Usage ──────────────────────────────────────────────────────────────
    rule!(
        "ai-usage-ledger",
        EventLog,
        ["ai-usage-ledger/tenants/*/*.jsonl"]
    ),
    rule!(
        "spend-reservations",
        EventLog,
        ["ai-usage-ledger/spend-reservations-v1.jsonl"]
    ),
    rule!(
        "ai-usage-spool",
        EventLog,
        ["ai-usage-spool/recorder-failures/*.jsonl"]
    ),
    rule!(
        "usage-runtime",
        Ephemeral,
        [
            "ai-usage-ledger/**",
            "ai-usage-spool/**",
            "usage.json",
            "usage.json.lock",
            "codex-reset-credits.json",
        ]
    ),
    // ── Automation ─────────────────────────────────────────────────────────
    rule!(
        "automation-delivery",
        Document,
        ["automation-delivery/authority-v1.json"]
    ),
    rule!(
        "automation-runtime",
        Ephemeral,
        ["automation-delivery/**", "automation-clock/**"]
    ),
    // ── Updates, diagnostics, audit ────────────────────────────────────────
    rule!("update-audit", EventLog, ["updates/update-audit.jsonl"]),
    rule!(
        "update-installation-id",
        Document,
        ["updates/installation-id.json"]
    ),
    rule!("update-staging", Binary, ["updates/*/**"]),
    rule!(
        "audit-chain",
        EventLog,
        [
            "audit-chain/*/.audit/*.jsonl",
            "audit-chain/*/.audit/*.jsonl.*"
        ]
    ),
    rule!(
        "app-runtime",
        Ephemeral,
        [
            "updates/**",
            "update-boot-health.json",
            "update-boot-failures.jsonl",
            "remote-kill-switch.json",
            "harness-manifest/**",
            "model-catalog/**",
            "runtime-inventory-cache.json",
            "models-route-snapshot.json",
            "permissions-route-snapshot.json",
            "permissions-harness-mode-snapshot.json",
            "model-index-cache/**",
            "logs/**",
            "diagnostics/**",
            "power-state.json",
            "codex-run-refusals.json",
            "codevalanche-engine/**",
            "computer-use/**",
            ".tmp-private/**",
            ".safe-reset-protection-v1.json",
            "webview2/*.json",
            "*.lock",
        ]
    ),
    rule!(
        "app-binary",
        Binary,
        [
            "runtime-packs/**",
            "codevalanche-models/**",
            "codevalanche-speech-models/**",
            "creator-speech-models/**",
            "codevalanche-natural-voices/**",
            "zcode-native-sessions/**",
            "Cache/**",
            "Code Cache/**",
            "GPUCache/**",
            "IndexedDB/**",
            "Local Storage/**",
            "Session Storage/**",
            "blob_storage/**",
            "Service Worker/**",
            "Preferences",
            "Shared Dictionary/**",
        ]
    ),
];

/// File-name fragments that mark a secret wherever it sits (deny-first, so an
/// unlisted credential file is never imported by a broad rule).
const SECRET_NAME_FRAGMENTS: &[&str] = &[
    "auth.json",
    "credential",
    "secret",
    "token",
    "password",
    "cookie",
    ".key",
    ".pem",
    ".p12",
    ".pfx",
    "id_rsa",
    "id_ed25519",
    ".env",
];

pub fn catalog() -> &'static [FormatRule] {
    CATALOG
}

fn rule_matches(rule: &FormatRule, rel: &str) -> bool {
    rule.patterns.iter().any(|p| match p.strip_prefix("<M>/") {
        Some(rest) => matches(&format!("{M}/{rest}"), rel),
        None => matches(p, rel),
    })
}

fn looks_secret(rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel).to_ascii_lowercase();
    SECRET_NAME_FRAGMENTS.iter().any(|f| name.contains(f))
}

const SECRET_BY_NAME: FormatRule = FormatRule {
    id: "secret-by-name",
    class: Secret,
    patterns: &[],
};

/// The rule a relative path falls under, deny-first.
pub fn classify(rel: &str) -> Option<&'static FormatRule> {
    let secrets = CATALOG.iter().filter(|r| r.class == Secret);
    if let Some(r) = secrets.into_iter().find(|r| rule_matches(r, rel)) {
        return Some(r);
    }
    if looks_secret(rel) {
        return Some(&SECRET_BY_NAME);
    }
    CATALOG
        .iter()
        .filter(|r| r.class != Secret)
        .find(|r| rule_matches(r, rel))
}

pub(crate) fn class_of(id: &str) -> Option<FormatClass> {
    if id == SECRET_BY_NAME.id {
        return Some(Secret);
    }
    CATALOG.iter().find(|r| r.id == id).map(|r| r.class)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(rel: &str) -> &'static str {
        classify(rel).map(|r| r.id).unwrap_or("-")
    }

    #[test]
    fn deny_first_and_specific_before_broad() {
        assert_eq!(id("auth/creator-desktop-secrets.json"), "auth");
        assert_eq!(
            id("codex-account-profiles/a/auth.json"),
            "codex-account-profiles"
        );
        assert_eq!(id("somewhere/new/auth.json"), "secret-by-name");
        assert_eq!(
            id("agent-events-v2/events.audit.key"),
            "event-log-audit-key"
        );
        assert_eq!(id("agent-events-v2/events.jsonl"), "agent-events-v2-events");
        assert_eq!(
            id("agent-events-v2/events.head.json"),
            "agent-events-v2-runtime"
        );
        assert_eq!(
            id(".creator-workspaces/t/cws_1/.creator/workspace.json"),
            "ws-documents"
        );
        assert_eq!(
            id(".creator-workspaces/t/cws_1/.creator/workspace.lease.json"),
            "ws-runtime"
        );
        assert_eq!(
            id(".creator-workspaces/t/cws_1/.creator/conversation-search-v1.sqlite"),
            "ws-binary"
        );
        assert_eq!(
            id(".creator-workspaces/t/cws_1/src/main.rs"),
            "ws-project-files"
        );
        assert_eq!(
            id(".creator-workspaces/t/cws_1/.creator/conversation-messages-v2/s/c/HEAD.json"),
            "ws-messages-v2"
        );
        assert_eq!(
            id("ai-usage-ledger/tenants/t/ai-usage-2026-10.jsonl"),
            "ai-usage-ledger"
        );
        assert_eq!(
            id("ai-usage-ledger/spend-reservations-v1.head.json"),
            "usage-runtime"
        );
        assert_eq!(id("settings.json"), "settings");
        assert_eq!(
            id(".creator-workspaces/t/.creator-private/studio-ui-state.json"),
            "studio-ui-state"
        );
        assert_eq!(
            id(".creator-workspaces/profile-migrations/1-guest-to-t.json"),
            "profile-migrations"
        );
        assert_eq!(
            id(".creator-workspaces/t/cws_1/registry-removed.json"),
            "ws-registry-markers"
        );
        assert_eq!(
            id("agent-events-v2/archive/p1.jsonl.gz"),
            "agent-events-v2-archive"
        );
        assert_eq!(id("mystery.json"), "-");
        for r in CATALOG {
            assert!(!r.patterns.is_empty(), "{}", r.id);
            assert_eq!(
                CATALOG.iter().filter(|o| o.id == r.id).count(),
                1,
                "duplicate id {}",
                r.id
            );
        }
    }
}
