/**
 * W6-K1: the features the signed remote kill switch can turn off, one line of
 * purpose each. Pure data (no node: imports), so client code, the server and
 * the feed signer all read the same list.
 *
 * Adding a feature: add its id here, then gate the feature on
 * `isCodevalancheFeatureRemotelyDisabled(id)` (server) or
 * `is_codevalanche_feature_remotely_disabled` (desktop shell, Rust). Ids are
 * wire names in the signed feed: never rename or reuse one.
 *
 * An id a client does not know is ignored by that client, so a feed may name
 * features that only newer builds have.
 */
export const CODEVALANCHE_REMOTE_FEATURES = Object.freeze({
  computerUse: "Computer Use: the agent controls the desktop (mouse, keyboard, screenshots).",
  promptPrefixCache: "Explicit cache_prompt request to the local engine on the harness path (off = the previous request bytes; llama-server's own default caching stays).",
  progressiveSkills: "Skills loaded progressively (descriptions first, bodies on demand).",
  toolOutputSpill: "Large tool outputs spilled to a file with a short preview in context.",
  stageTimers: "Per-stage timers and the stage watchdog shown during a run.",
  localResponseCap: "Cap on a local model's response length.",
  instructionFileCap: "Cap on the size of instruction files (CLAUDE.md / AGENTS.md) loaded into context.",
  wakeTool: "The wake tool: an agent schedules its own later resumption.",
  processMonitor: "Background process monitor for commands the agent started.",
  trayIcon: "System tray icon with its menu and the agent-working state.",
  globalQuickAsk: "Global shortcut that opens Quick Ask from anywhere.",
  deepLinks: "codevalanche:// deep links that open the app at a conversation or action.",
  gradualRollout: "Gradual (percentage / scheduled) rollout of desktop updates.",
  installOnClose: "A downloaded desktop update installs when the app is closed (off = the idle countdown).",
  autoRollback: "Automatic return to the previous version after repeated failed starts.",
  diagnosticPack: "Diagnostic pack: a redacted zip of recent logs the user can save on this computer.",
  remoteModelCatalog: "Known models (ids, labels, windows, reasoning levels) read from the signed model catalog beside the harness manifest.",
  conversationHistoryPaging: "Conversation list read in pages (first page paints, the rest loads behind it).",
  diskCleanup: "Automatic cleanup of old logs, Computer Use captures, journal files, crash dumps and temp files in the app data folder.",
  continueLocal: "The \"Continue locally?\" offer when the cloud provider of a conversation is down.",
  phoneCompanion: "Phone companion: the LAN pairing bridge and every phone surface (also a local preview flag, see codevalancheFeatureFlags.ts; remote can only switch it off).",
} as const)

export type CodevalancheRemoteFeatureId = keyof typeof CODEVALANCHE_REMOTE_FEATURES

export const CODEVALANCHE_REMOTE_FEATURE_IDS: readonly CodevalancheRemoteFeatureId[] = Object.freeze(
  Object.keys(CODEVALANCHE_REMOTE_FEATURES) as CodevalancheRemoteFeatureId[],
)

export function isCodevalancheRemoteFeatureId(value: unknown): value is CodevalancheRemoteFeatureId {
  return typeof value === "string" && Object.hasOwn(CODEVALANCHE_REMOTE_FEATURES, value)
}
