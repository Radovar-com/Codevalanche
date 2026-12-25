// Contracts that several files share keep one source; the others import it.
// The contract guard reads the same files and must find no copy among them.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
// @ts-expect-error The guard is a plain .mjs script without declarations.
import { findingsFor } from "../../scripts/contracts/guard.mjs"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (files: readonly string[]) => files.map(file => ({ file, text: readFileSync(path.join(ROOT, file), "utf8") }))
const copies = (files: readonly string[]) => (findingsFor(read(files)) as { kind: string; message: string }[])
  .filter(finding => finding.kind === "contract").map(finding => finding.message)

test("the account a stored copy belongs to has one definition", () => {
  const files = [
    "lib/codevalanche/session/sessionTypes.ts",
    "app/studio/_components/boot/loadCodevalancheStudioBootstrap.ts",
    "app/studio/_components/containers/studioComposerDraftStorage.ts",
    "app/studio/_components/containers/studioUiStateCacheOwner.ts",
    "app/studio/_components/githubTaskDraftStorage.ts",
    "desktop/studio-static/components/staticStudioRendererPreferences.ts",
    "lib/ai-usage/codevalancheProfileApi.ts",
    "lib/codevalanche/studio/studioUiStateStore.ts",
    "lib/desktop/settings/codevalancheDesktopSettingsValidatedSnapshot.ts",
  ]
  assert.deepEqual(copies(files).filter(message => /Subject|ProfileIdentity/u.test(message)), [])
})

test("the Claude run telemetry format is written in one place", () => {
  const files = [
    "desktop/native/rust/codevalanche-claude-adapter/src/lib.rs",
    "desktop/native/rust/codevalanche-agent-runtime/src/actors/claude.rs",
    "desktop/native/rust/codevalanche-agent-runtime/src/actors/claude_result_commit_tests.rs",
  ]
  assert.deepEqual(copies(files).filter(message => /claude_cli\.run_telemetry/u.test(message)), [])
})

test("the interrupted timeline and the recovery reader share one response type", () => {
  assert.deepEqual(copies([
    "app/studio/_components/CodevalancheResponseTimeline.tsx",
    "lib/agent/codevalancheRunRecoveryRead.ts",
  ]), [])
})

test("CLI setup state and local fallback markers have distinct contracts", () => {
  assert.deepEqual(copies([
    "app/studio/settings/_components/AiConnectionsRuntimeSetup.tsx",
    "lib/client-runtime/codevalancheLocalFallback.ts",
  ]), [])
})

test("studio addresses, application invalidations and native approval scopes have distinct owners", () => {
  const files = [
    "lib/codevalanche/workspace/studioAgentLoopApprovalStore.ts",
    "lib/codevalanche/workspace/studioAgentLoopApprovalStoreTypes.ts",
    "lib/desktop/codevalancheDesktopComputerUseRuntime.ts",
    "lib/desktop/codevalancheDesktopNativeApprovalBridge.ts",
  ]
  assert.deepEqual(copies(files).filter(message => message.includes("ApprovalScope")), [])
})

test("the host load watcher takes the quiet read's own timer type, not a second Schedule", () => {
  const files = [
    "lib/desktop/codevalancheHostLoad.ts",
    "lib/desktop/notifications/observeStateWithQuietFallback.ts",
    "desktop/native/rust/codevalanche-agent-runtime/src/journal_compaction/schedule.rs",
  ]
  assert.deepEqual(copies(files).filter(message => /definesc Schedule /u.test(message)), [])
})

test("types only their own module uses are not exported", () => {
  const owned = [
    ["components/ui/reactions.tsx", "ReactionOption"],
    ["lib/desktop/settings/profileSettings.ts", "CodevalancheDesktopProfileOwnerSession"],
    ["lib/desktop/storage/codevalancheDiskSpaceClient.ts", "CodevalancheDiskSpaceCopiesKept"],
  ] as const
  for (const [file, name] of owned) {
    const exported = (findingsFor(read([file])) as { kind: string; message: string }[])
      .filter(finding => finding.kind === "dead-export" && finding.message.includes(` exportă ${name} `))
    assert.deepEqual(exported, [], file)
  }
})

test("desktop delivery policies reuse the engine declarations", () => {
  const files = [
    "desktop/native/rust/codevalanche-automation-delivery/src/contract.rs",
    "lib/desktop/codevalancheDesktopAutomationStore.ts",
    "lib/desktop/codevalancheDesktopAutomationTypes.ts",
  ]
  assert.deepEqual(copies(files).filter(message => /MisfirePolicy|RetryStrategy|SchedulePreset/u.test(message)), [])
})

test("Studio Stop uses the existing response contract", () => {
  assert.deepEqual(copies([
    "desktop/native/rust/codevalanche-projects/src/recovery_api.rs",
    "lib/agent/codevalancheAgentStudioClient.ts",
  ]).filter(message => message.includes("StopReceipt")), [])
})

test("remote approval arguments come from the host command", () => {
  assert.deepEqual(copies([
    "desktop/native/rust/codevalanche-remote-pc/src/store.rs",
    "lib/desktop/codevalancheRemotePcs.ts",
  ]).filter(message => /\bApproval\b/u.test(message)), [])
})

test("the attention view derives each row from its parsed block", () => {
  assert.deepEqual(copies([
    "lib/projects/codevalancheProjectsAttentionContracts.ts",
    "lib/projects/codevalancheProjectsAttentionView.ts",
  ]).filter(message => /\bAttentionItem\b/u.test(message)), [])
})
