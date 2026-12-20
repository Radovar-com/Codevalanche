type CodevalancheDesktopMvpMilestone = "mvp0" | "mvp1" | "mvp2" | "mvp3"

export type CodevalancheDesktopMvpReadinessStatus = "verified" | "partial" | "planned" | "blocked"

export type CodevalancheDesktopMvpReadinessRequirement = {
  id: string
  milestone: CodevalancheDesktopMvpMilestone
  title: string
  status: CodevalancheDesktopMvpReadinessStatus
  evidence: string[]
  nextAction: string | null
}

type CodevalancheDesktopMvpReadinessSummary = {
  milestone: CodevalancheDesktopMvpMilestone
  total: number
  verified: number
  partial: number
  planned: number
  blocked: number
  ready: boolean
  status: CodevalancheDesktopMvpReadinessStatus
  nextActions: string[]
}

export type CodevalancheDesktopMvpReadinessReport = {
  generatedFrom: "static-current-repo-evidence"
  milestones: CodevalancheDesktopMvpReadinessSummary[]
  requirements: CodevalancheDesktopMvpReadinessRequirement[]
}

export type CodevalancheDesktopMvpReadinessOverride = {
  id: string
  status?: CodevalancheDesktopMvpReadinessStatus
  evidence?: string[]
  nextAction?: string | null
}

const CODEVALANCHE_DESKTOP_MVP_READINESS_REQUIREMENTS: CodevalancheDesktopMvpReadinessRequirement[] = [
  {
    id: "mvp0.local_folder_draft_conversation",
    milestone: "mvp0",
    title: "Local folder opens into draft conversation",
    status: "verified",
    evidence: [
      "tests/chat/codevalanche-studio-conversation-side-panel-mounted.test.mts",
      "tests/codevalanche-composer-fast-request-mounted.test.mts",
      "app/studio/_components/CodevalancheStudioShell.tsx",
      "app/studio/_components/CodevalancheStudioChatPanel.tsx",
    ],
    nextAction: null,
  },
  {
    id: "mvp0.preserved_studio_shell",
    milestone: "mvp0",
    title: "Preserved Studio shell with sidebar, chat, panels, and composer",
    status: "verified",
    evidence: [
      "tests/chat/codevalanche-studio-conversation-side-panel-mounted.test.mts",
      "tests/codevalanche-composer-fast-request-mounted.test.mts",
      "app/studio/_components/CodevalancheStudioShell.tsx",
    ],
    nextAction: null,
  },
  {
    id: "mvp0.model_picker_metadata",
    milestone: "mvp0",
    title: "Desktop model/provider metadata reaches the existing picker",
    status: "verified",
    evidence: [
      "tests/settings/your-ais-current-chat-models.test.mts",
      "tests/chat/codevalanche-model-picker-survives-conversation-switch-25n.test.mts",
      "app/studio/_components/CodevalancheStudioModelPicker.tsx",
    ],
    nextAction: null,
  },
  {
    id: "mvp0.external_agent_config",
    milestone: "mvp0",
    title: "External agent command configuration in Studio",
    status: "verified",
    evidence: [
      "desktop/native/rust/codevalanche-ai-connections/src/configured/schema.rs",
      "desktop/native/rust/codevalanche-ai-connections/src/configured/verification.rs",
      "desktop/native/rust/codevalanche-ai-connections/src/configured/route.rs",
      "app/studio/_components/CodevalancheStudioChatPanel.tsx",
      "desktop/src-tauri/tests/live_registration.rs",
    ],
    nextAction: null,
  },
  {
    id: "mvp0.external_agent_sandbox_run",
    milestone: "mvp0",
    title: "external_agent.run executes in an isolated sandbox/worktree",
    status: "verified",
    evidence: [
      "desktop/native/rust/codevalanche-agent-runtime/tests/assigned_checkout.rs",
      "desktop/native/rust/codevalanche-agent-runtime/tests/managed_launch.rs",
    ],
    nextAction: null,
  },
  {
    id: "mvp0.approval_gates",
    milestone: "mvp0",
    title: "Remote execution approval, terminal verification, and diff apply gates",
    status: "verified",
    evidence: [
      "desktop/native/rust/codevalanche-agent-runtime/tests/approval_cards_security.rs",
      "tests/codevalanche-desktop-agent-studio-client.test.mts",
      "desktop/src-tauri/tests/command_wiring.rs",
    ],
    nextAction: null,
  },
  {
    id: "mvp0.diff_proof_history",
    milestone: "mvp0",
    title: "Diff preview, Proof Card, timeline, cancel, and run history in Studio",
    status: "verified",
    evidence: [
      "tests/codevalanche-desktop-agent-studio-projection.test.mts",
      "tests/chat/codevalanche-studio-conversation-side-panel-mounted.test.mts",
      "app/studio/_components/CodevalancheStudioChatPanel.tsx",
    ],
    nextAction: null,
  },
  {
    id: "mvp0.unsigned_windows_installer",
    milestone: "mvp0",
    title: "Unsigned Windows installer with staged standalone assets",
    status: "verified",
    evidence: [
      "npm run desktop:tauri:build:windows",
      "scripts/stage-next-standalone-static.mjs",
      "desktop/src-tauri/tauri.conf.json",
      "scripts/codevalanche-desktop-tauri-payload.mjs",
    ],
    nextAction: null,
  },
  {
    id: "mvp0.installed_app_smoke",
    milestone: "mvp0",
    title: "Installed-app smoke test proves the NSIS installer launch path",
    status: "verified",
    evidence: [
      "scripts/codevalanche-tauri-install-rehearsal.mjs",
      "dist-tauri/codevalanche-desktop-tauri-install-rehearsal.json",
      "installed launch, proxy health, workspace migration, and provider inventory checks",
    ],
    nextAction: null,
  },
  {
    id: "mvp1.daily_driver_settings",
    milestone: "mvp1",
    title: "Persisted settings for local providers, remote API providers, and external CLI agents",
    status: "verified",
    evidence: [
      "desktop/domains/settings/src/document_patch.rs",
      "tests/components/codevalanche-safe-reset-settings.test.mts",
      "tests/components/codevalanche-voice-settings.test.mts",
      "tests/codevalanche-desktop-settings.test.mts",
      "desktop/native/rust/codevalanche-ai-connections/src/configured/schema.rs",
      "app/studio/_components/CodevalancheStudioConversationSidebar.tsx",
      "app/studio/_components/codevalancheDesktopSettingsPanelModel.ts",
      "desktop/domains/settings/src/lib.rs",
      "desktop/native/rust/codevalanche-ai-connections/src/configured/route.rs",
      "desktop/domains/settings/src/store.rs",
      "lib/desktop/settings/codevalancheDesktopSettingsClient.ts",
      "lib/desktop/codevalancheDesktopSettings.ts",
      "desktop/native/rust/codevalanche-ai-connections/src/configured/runtime_view.rs",
      "editable endpoint override, secret ref, pinned model, and CLI agent forms",
    ],
    nextAction: null,
  },
  {
    id: "mvp1.browser_terminal_panels",
    milestone: "mvp1",
    title: "Daily-use browser and terminal panels",
    status: "verified",
    evidence: [
      "app/studio/_components/CodevalancheStudioShell.tsx",
      "app/studio/_components/CodevalancheStudioPaneContent.tsx",
      "app/studio/_components/CodevalancheStudioBrowserPanel.tsx",
      "app/studio/_components/CodevalancheStudioBrowserPanelView.tsx",
      "tests/adapters/codevalanche-studio-native-browser-surface-mounted.test.mts",
      "tests/components/codevalanche-browser-consent-conversation-mounted.test.mts",
      "tests/chat/astra76-browser-panel-messages.test.mts",
      "app/studio/_components/CodevalancheStudioPtyTerminalSurface.tsx",
      "tests/chat/codevalanche-studio-terminal-find-bar-mounted.test.mts",
      "tests/codevalanche-composer-fast-request-mounted.test.mts",
      "tests/chat/codevalanche-studio-terminal-conversation-shells.test.mts",
    ],
    nextAction: null,
  },
  {
    id: "mvp1.portal_pruning_polish",
    milestone: "mvp1",
    title: "Portal/Home/Projects Center removal remains physically enforced",
    status: "verified",
    evidence: [
      "tests/updates/codevalanche-desktop-mvp-readiness.test.mts",
      "next.config.mjs",
      "app/page.tsx",
    ],
    nextAction: null,
  },
  {
    id: "mvp2.durable_replay",
    milestone: "mvp2",
    title: "Durable event-log replay",
    status: "verified",
    evidence: [
      "tests/agents/codevalanche-durable-runstate-replay-resume-repair.test.mts",
    ],
    nextAction: null,
  },
  {
    id: "mvp2.provider_routing",
    milestone: "mvp2",
    title: "Exact native harness routing",
    status: "verified",
    evidence: [
      "tests/codevalanche-harness-policy-pass-through-guard.test.mts",
      "desktop/native/rust/codevalanche-agent-runtime/tests/provider_routes.rs",
      "desktop/native/rust/codevalanche-agent-runtime/src/provider_routes/launch.rs",
    ],
    nextAction: null,
  },
  {
    id: "mvp3.installer_icon_metadata",
    milestone: "mvp3",
    title: "Product icon and polished installer metadata",
    status: "verified",
    evidence: [
      "desktop/src-tauri/app-icons/icon.ico",
      "desktop/src-tauri/installer-template.nsi",
      "desktop/src-tauri/tauri.conf.json bundle metadata",
      "scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs",
      "tests/agents/codevalanche-desktop-tauri-payload-authority.test.mts",
    ],
    nextAction: null,
  },
  {
    id: "mvp3.signed_installer_update_feed",
    milestone: "mvp3",
    title: "Signed installer and real auto-update feed",
    status: "partial",
    evidence: [
      "tests/codevalanche-desktop-update-status.test.mts",
      "tests/codevalanche-desktop-release-readiness.test.mts",
      "scripts/write-codevalanche-desktop-update-manifest.mjs",
      "lib/desktop/updates/codevalancheDesktopReleaseReadiness.ts",
      "lib/desktop/updates/codevalancheDesktopSignedReleasePreflight.ts",
      "lib/desktop/updates/codevalancheDesktopReleaseEvidenceBundle.ts",
      "lib/desktop/updates/codevalancheDesktopUpdateInstallEvidence.ts",
      "tests/codevalanche-desktop-signed-release-preflight.test.mts",
      "tests/updates/codevalanche-desktop-supply-chain-release.test.mts",
      "tests/codevalanche-desktop-update-install-evidence.test.mts",
      "npm run desktop:tauri:build:windows",
      "scripts/build-codevalanche-desktop-tauri-windows.mjs",
      "scripts/write-codevalanche-desktop-tauri-latest-yml.mjs",
      "scripts/write-codevalanche-desktop-release-feed.mts",
      "desktop/src-tauri/src/commands/authorities/update.rs",
      ".github/workflows/release.yml",
    ],
    nextAction: "Add code signing identity, hosted release feed, and update-install smoke before enabling auto-update.",
  },
  {
    id: "mvp3.secret_safe_diagnostics",
    milestone: "mvp3",
    title: "Crash and support diagnostics do not leak secrets",
    status: "verified",
    evidence: [
      "desktop/native/rust/codevalanche-native-host/src/desktop_diagnostic_redaction.rs",
      "lib/desktop/diagnostics/codevalancheDiagnosticsRedaction.ts",
      "tests/diagnostics/codevalanche-diagnostics-redaction.test.mts",
      "desktop/src-tauri/src/native_route_diagnostic_export.rs",
      "desktop/src-tauri/src/native_route_diagnostic_export_tests.rs",
      "desktop/src-tauri/src/logging.rs",
      "desktop/src-tauri/tests/main_log_persistence.rs",
    ],
    nextAction: null,
  },
  {
    id: "mvp3.mac_packaging",
    milestone: "mvp3",
    title: "Mac packaging after Windows loop is stable",
    status: "planned",
    evidence: [
      ".github/workflows/codevalanche-desktop-crossplatform-build.yml macos-runtime-proof",
      "desktop/src-tauri/tests/oscrypt_format_compatibility.rs",
      "cargo clippy --manifest-path desktop/src-tauri/Cargo.toml --all-targets",
    ],
    nextAction: "Run signed Mac packaging, Apple notarization, and installed-app smoke on macOS hardware.",
  },
]

export function buildCodevalancheDesktopMvpReadinessReport(input: {
  overrides?: CodevalancheDesktopMvpReadinessOverride[]
} = {}): CodevalancheDesktopMvpReadinessReport {
  const overrides = new Map((input.overrides || []).map((override) => [override.id, override]))
  const requirements = CODEVALANCHE_DESKTOP_MVP_READINESS_REQUIREMENTS.map((requirement) => {
    const override = overrides.get(requirement.id)
    return override
      ? {
          ...requirement,
          status: override.status || requirement.status,
          evidence: override.evidence || requirement.evidence,
          nextAction: override.nextAction === undefined ? requirement.nextAction : override.nextAction,
        }
      : { ...requirement, evidence: [...requirement.evidence] }
  })

  return {
    generatedFrom: "static-current-repo-evidence",
    requirements,
    milestones: (["mvp0", "mvp1", "mvp2", "mvp3"] satisfies CodevalancheDesktopMvpMilestone[])
      .map((milestone) => summarizeCodevalancheDesktopMvpReadiness(milestone, requirements)),
  }
}

function summarizeCodevalancheDesktopMvpReadiness(
  milestone: CodevalancheDesktopMvpMilestone,
  requirements: readonly CodevalancheDesktopMvpReadinessRequirement[],
): CodevalancheDesktopMvpReadinessSummary {
  const scoped = requirements.filter((requirement) => requirement.milestone === milestone)
  const counts = {
    verified: scoped.filter((requirement) => requirement.status === "verified").length,
    partial: scoped.filter((requirement) => requirement.status === "partial").length,
    planned: scoped.filter((requirement) => requirement.status === "planned").length,
    blocked: scoped.filter((requirement) => requirement.status === "blocked").length,
  }
  const status = resolveSummaryStatus(counts)
  return {
    milestone,
    total: scoped.length,
    ...counts,
    ready: scoped.length > 0 && status === "verified",
    status,
    nextActions: scoped
      .filter((requirement) => requirement.status !== "verified" && requirement.nextAction)
      .map((requirement) => requirement.nextAction!)
      .slice(0, 5),
  }
}

export function getCodevalancheDesktopNextMvpReadinessActions(
  report: CodevalancheDesktopMvpReadinessReport,
  limit = 5,
): string[] {
  return report.requirements
    .filter((requirement) => requirement.status === "blocked" || requirement.status === "partial")
    .concat(report.requirements.filter((requirement) => requirement.status === "planned"))
    .map((requirement) => requirement.nextAction)
    .filter((action): action is string => Boolean(action))
    .slice(0, Math.max(0, limit))
}

export function getCodevalancheDesktopMvpReadinessRequirement(
  report: CodevalancheDesktopMvpReadinessReport,
  id: string,
): CodevalancheDesktopMvpReadinessRequirement | null {
  return report.requirements.find((requirement) => requirement.id === id) || null
}

function resolveSummaryStatus(input: {
  verified: number
  partial: number
  planned: number
  blocked: number
}): CodevalancheDesktopMvpReadinessStatus {
  if (input.blocked > 0) return "blocked"
  if (input.partial > 0) return "partial"
  if (input.planned > 0) return input.verified > 0 ? "partial" : "planned"
  return "verified"
}
