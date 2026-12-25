import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_CLAUDE_PERMISSION_MODE_ORDER,
  CODEVALANCHE_HIDDEN_PERMISSION_MODE_IDS,
  describeCodevalancheStudioPermissionModePresentation,
  listCodevalancheStudioPermissionModeIds,
  resolveCodevalancheStudioHarnessDefaultPermissionModeId,
  resolveCodevalancheStudioPermissionModeSelection,
} from "../../app/studio/_components/codevalancheStudioPermissionModes.ts"
import { resolveWorkspaceNativePermissionPreference } from "../../app/studio/_components/containers/studioComposerDraftStorage.ts"
import { CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID as HARNESS_DEFAULT } from "../../lib/ai/codevalancheNativePermission.ts"

// #54 (owner, 11 Oct 2026): THE HARNESS'S OWN SETTING WINS. These pins used to
// say the composer opens on Auto (Claude Code) and Approve for me (Codex), which
// overrode the CLI's own configuration. Nothing chosen is now the internal
// "nothing picked" selection (`HARNESS_DEFAULT`), which sends no mode; the
// native modes and every remembered choice keep their order and precedence.
// Owner, 11 Oct 2026: that selection is never a row of the menu. The menu lists
// exactly the harness's own modes; the picker shows the one the harness
// reports it runs in.

const CLAUDE_ADVERTISED = ["manual", "dontAsk", "bypassPermissions", "plan", "acceptEdits", "auto"] as const
const CODEX_ADVERTISED = [":read-only", ":workspace", ":danger-full-access"] as const

function codexCatalog(profileIds: readonly string[] = CODEX_ADVERTISED) {
  return {
    harnessId: "codex",
    providerSupported: true,
    profiles: profileIds.map((id) => ({ id, description: null, allowed: true })),
  }
}

function claudeCatalog(profileIds: readonly string[] = CLAUDE_ADVERTISED) {
  return {
    harnessId: "claude-code",
    providerSupported: true,
    profiles: profileIds.map((id) => ({ id, description: null, allowed: true })),
  }
}

test("Claude Code's five modes are listed in its own order, nothing of ours beside them, and dontAsk is withheld", () => {
  assert.deepEqual(
    listCodevalancheStudioPermissionModeIds({
      harnessId: "claude-code",
      advertisedModeIds: CLAUDE_ADVERTISED,
    }),
    ["auto", "manual", "acceptEdits", "plan", "bypassPermissions"],
  )
  assert.deepEqual([...CODEVALANCHE_CLAUDE_PERMISSION_MODE_ORDER], ["auto", "manual", "acceptEdits", "plan", "bypassPermissions"])
  assert.deepEqual(CODEVALANCHE_HIDDEN_PERMISSION_MODE_IDS["claude-code"], ["dontAsk"])
})

test("a mode Claude Code adds later is listed after the five it names, never dropped", () => {
  assert.deepEqual(
    listCodevalancheStudioPermissionModeIds({
      harnessId: "claude-code",
      advertisedModeIds: [...CLAUDE_ADVERTISED, "somethingNew"],
    }),
    ["auto", "manual", "acceptEdits", "plan", "bypassPermissions", "somethingNew"],
  )
})

test("Codex keeps the order its own runtime advertises, nothing of ours beside it", () => {
  assert.deepEqual(
    listCodevalancheStudioPermissionModeIds({ harnessId: "codex", advertisedModeIds: CODEX_ADVERTISED }),
    [":read-only", ":workspace", ":danger-full-access"],
  )
})

test("with nothing picked Claude Code and Codex run on their own setting: no mode of ours", () => {
  assert.equal(
    resolveCodevalancheStudioHarnessDefaultPermissionModeId({
      harnessId: "claude-code",
      listedModeIds: ["auto", "manual", "acceptEdits", "plan", "bypassPermissions"],
    }),
    HARNESS_DEFAULT,
  )
  assert.equal(
    resolveCodevalancheStudioHarnessDefaultPermissionModeId({
      harnessId: "codex",
      listedModeIds: [...CODEX_ADVERTISED],
    }),
    HARNESS_DEFAULT,
  )
  // The older Codex tuple ids preselect nothing of ours either.
  assert.equal(
    resolveCodevalancheStudioHarnessDefaultPermissionModeId({
      harnessId: "codex",
      listedModeIds: ["on-request:read-only", "never:workspace-write", "never:danger-full-access"],
    }),
    HARNESS_DEFAULT,
  )
  // A harness that advertises modes but names no default takes the first one
  // rather than inventing a "no selection" state.
  assert.equal(
    resolveCodevalancheStudioHarnessDefaultPermissionModeId({
      harnessId: "deepseek-harness",
      listedModeIds: ["ask", "auto"],
    }),
    "ask",
  )
  assert.equal(
    resolveCodevalancheStudioHarnessDefaultPermissionModeId({ harnessId: "codex", listedModeIds: [] }),
    null,
  )
})

test("precedence inside a project is conversation, then workspace, then app, then harness default", () => {
  const base = {
    harnessId: "claude-code" as const,
    advertisedModeIds: CLAUDE_ADVERTISED,
    entryPoint: "project" as const,
  }
  assert.deepEqual(
    resolveCodevalancheStudioPermissionModeSelection({
      ...base,
      conversationModeId: "plan",
      workspaceModeId: "acceptEdits",
      appModeId: "manual",
    }),
    { modeId: "plan", source: "conversation" },
  )
  assert.deepEqual(
    resolveCodevalancheStudioPermissionModeSelection({
      ...base,
      conversationModeId: null,
      workspaceModeId: "acceptEdits",
      appModeId: "manual",
    }),
    { modeId: "acceptEdits", source: "workspace" },
  )
  assert.deepEqual(
    resolveCodevalancheStudioPermissionModeSelection({
      ...base,
      conversationModeId: null,
      workspaceModeId: null,
      appModeId: "manual",
    }),
    { modeId: "manual", source: "app" },
  )
  assert.deepEqual(
    resolveCodevalancheStudioPermissionModeSelection({ ...base }),
    { modeId: HARNESS_DEFAULT, source: "harness-default" },
  )
})

test("a new conversation inside an existing project inherits that project's last mode", () => {
  assert.deepEqual(
    resolveCodevalancheStudioPermissionModeSelection({
      harnessId: "codex",
      advertisedModeIds: CODEX_ADVERTISED,
      entryPoint: "project",
      conversationModeId: null,
      workspaceModeId: ":read-only",
      appModeId: ":danger-full-access",
    }),
    { modeId: ":read-only", source: "workspace" },
  )
})

test("a brand-new project has no project history, so the app-wide last used mode carries over", () => {
  assert.deepEqual(
    resolveCodevalancheStudioPermissionModeSelection({
      harnessId: "codex",
      advertisedModeIds: CODEX_ADVERTISED,
      entryPoint: "new-project",
      conversationModeId: null,
      // Present but irrelevant: a project created moments ago cannot own it.
      workspaceModeId: ":read-only",
      appModeId: ":workspace",
    }),
    { modeId: ":workspace", source: "app" },
  )
  // N4 / B19 (owner, 15 Oct 2026; corrects the earlier pin that carried Full
  // access over): an unrestricted (orange) mode is never inherited by a new
  // project — it starts on the harness's own setting.
  assert.deepEqual(
    resolveCodevalancheStudioPermissionModeSelection({
      harnessId: "codex",
      advertisedModeIds: CODEX_ADVERTISED,
      entryPoint: "new-project",
      conversationModeId: null,
      workspaceModeId: ":read-only",
      appModeId: ":danger-full-access",
    }),
    { modeId: HARNESS_DEFAULT, source: "harness-default" },
  )
  assert.deepEqual(
    resolveCodevalancheStudioPermissionModeSelection({
      harnessId: "codex",
      advertisedModeIds: CODEX_ADVERTISED,
      entryPoint: "new-project",
    }),
    { modeId: HARNESS_DEFAULT, source: "harness-default" },
  )
})

test("a task with no project starts at the harness default, carrying nothing over", () => {
  assert.deepEqual(
    resolveCodevalancheStudioPermissionModeSelection({
      harnessId: "claude-code",
      advertisedModeIds: CLAUDE_ADVERTISED,
      entryPoint: "projectless-task",
      workspaceModeId: "bypassPermissions",
      appModeId: "acceptEdits",
    }),
    { modeId: HARNESS_DEFAULT, source: "harness-default" },
  )
  // Its own remembered mode still wins once the task has one: "start from the
  // default" is about the FIRST open, not about forgetting a later choice.
  assert.deepEqual(
    resolveCodevalancheStudioPermissionModeSelection({
      harnessId: "claude-code",
      advertisedModeIds: CLAUDE_ADVERTISED,
      entryPoint: "projectless-task",
      conversationModeId: "plan",
      workspaceModeId: "bypassPermissions",
    }),
    { modeId: "plan", source: "conversation" },
  )
})

test("a remembered mode the runtime no longer advertises falls through to the default", () => {
  assert.deepEqual(
    resolveCodevalancheStudioPermissionModeSelection({
      harnessId: "claude-code",
      advertisedModeIds: ["auto", "manual"],
      entryPoint: "project",
      conversationModeId: "retiredMode",
      workspaceModeId: "alsoRetired",
    }),
    { modeId: HARNESS_DEFAULT, source: "harness-default" },
  )
})

test("a stored dontAsk is honoured even though it is never listed", () => {
  assert.deepEqual(
    resolveCodevalancheStudioPermissionModeSelection({
      harnessId: "claude-code",
      advertisedModeIds: CLAUDE_ADVERTISED,
      entryPoint: "project",
      conversationModeId: "dontAsk",
    }),
    { modeId: "dontAsk", source: "conversation" },
  )
})

test("the composer resolver always produces a selection, never an absence: the internal nothing-picked one when nothing is chosen", () => {
  const resolved = resolveWorkspaceNativePermissionPreference({
    harnessId: "codex",
    explicitlySelected: null,
    stored: null,
    catalog: codexCatalog(),
  })
  assert.deepEqual(resolved, {
    contractId: "codex",
    value: HARNESS_DEFAULT,
    native: { permissions: HARNESS_DEFAULT },
  })

  const claudeResolved = resolveWorkspaceNativePermissionPreference({
    harnessId: "claude-code",
    explicitlySelected: null,
    stored: null,
    catalog: claudeCatalog(),
  })
  assert.deepEqual(claudeResolved, {
    contractId: "claude-code",
    value: HARNESS_DEFAULT,
    native: { permissionMode: HARNESS_DEFAULT },
  })
})

test("the mode picked in this session outranks every remembered one", () => {
  const resolved = resolveWorkspaceNativePermissionPreference({
    harnessId: "codex",
    explicitlySelected: {
      contractId: "codex",
      value: ":read-only",
      native: { permissions: ":read-only" },
    },
    stored: {
      contractId: "codex",
      value: ":danger-full-access",
      native: { permissions: ":danger-full-access" },
    },
    conversationModeId: ":workspace",
    catalog: codexCatalog(),
  })
  assert.equal(resolved?.value, ":read-only")
})

test("the composer resolver reads conversation, then workspace, then app", () => {
  const stored = {
    contractId: "claude-code" as const,
    value: "acceptEdits",
    native: { permissionMode: "acceptEdits" },
  }
  const appStored = {
    contractId: "claude-code" as const,
    value: "manual",
    native: { permissionMode: "manual" },
  }
  assert.equal(
    resolveWorkspaceNativePermissionPreference({
      harnessId: "claude-code",
      explicitlySelected: null,
      stored,
      appStored,
      conversationModeId: "plan",
      catalog: claudeCatalog(),
    })?.value,
    "plan",
  )
  assert.equal(
    resolveWorkspaceNativePermissionPreference({
      harnessId: "claude-code",
      explicitlySelected: null,
      stored,
      appStored,
      catalog: claudeCatalog(),
    })?.value,
    "acceptEdits",
  )
  assert.equal(
    resolveWorkspaceNativePermissionPreference({
      harnessId: "claude-code",
      explicitlySelected: null,
      stored: null,
      appStored,
      catalog: claudeCatalog(),
    })?.value,
    "manual",
  )
  // A legacy stored blob that cannot be read as a permission is skipped rather
  // than blocking the chain.
  assert.equal(
    resolveWorkspaceNativePermissionPreference({
      harnessId: "claude-code",
      explicitlySelected: null,
      stored: { kind: "legacy", raw: { mode: "acceptEdits" } },
      appStored: null,
      catalog: claudeCatalog(),
    })?.value,
    HARNESS_DEFAULT,
  )
})

test("a harness with no discoverable permissions resolves to no native permission at all", () => {
  assert.equal(
    resolveWorkspaceNativePermissionPreference({
      harnessId: "deepseek-harness",
      explicitlySelected: null,
      stored: null,
      catalog: { harnessId: "deepseek-harness", providerSupported: false, profiles: [] },
    }),
    null,
  )
})

/**
 * The property the retired composer-mode selector stated in its own words, kept
 * alive for the harness-native one: an unrestricted mode is OFFERED, never
 * applied on the user's behalf. Nothing in the preselection chain may hand back
 * Full access, Bypass permissions or Don't ask unless a person put it there.
 */
test("no entry point ever preselects an unrestricted mode on the user's behalf", () => {
  const dangerous = new Set(["bypassPermissions", "dontAsk", ":danger-full-access", "never:danger-full-access"])
  for (const entryPoint of ["project", "new-project", "projectless-task"] as const) {
    for (const [harnessId, advertisedModeIds] of [
      ["claude-code", CLAUDE_ADVERTISED],
      ["codex", CODEX_ADVERTISED],
      ["codex", ["never:danger-full-access", "never:workspace-write"]],
      // A runtime that advertised ONLY unrestricted modes would have nothing
      // safer to fall back to; no shipped harness does, and inventing a mode
      // it never named would be worse than naming the one it did.
    ] as const) {
      const selection = resolveCodevalancheStudioPermissionModeSelection({
        harnessId,
        advertisedModeIds,
        entryPoint,
      })
      assert.equal(
        dangerous.has(selection.modeId ?? ""),
        false,
        `${harnessId} at ${entryPoint} preselected ${selection.modeId}`,
      )
    }
  }
  // Chosen by a person, it is honoured — that is the difference between
  // offering and applying.
  assert.deepEqual(
    resolveCodevalancheStudioPermissionModeSelection({
      harnessId: "codex",
      advertisedModeIds: CODEX_ADVERTISED,
      entryPoint: "project",
      conversationModeId: ":danger-full-access",
    }),
    { modeId: ":danger-full-access", source: "conversation" },
  )
})

// Linux tour, 23 Dec 2026: an older Claude Code lists its asking mode as `default`, and the
// composer showed that raw word, last in the menu.
test("an older Claude Code's `default` reads as Manual, in Manual's place", () => {
  assert.deepEqual(
    listCodevalancheStudioPermissionModeIds({ harnessId: "claude-code", advertisedModeIds: ["acceptEdits", "bypassPermissions", "default", "plan"] }),
    ["default", "acceptEdits", "plan", "bypassPermissions"],
  )
  const describe = (modeId: string) => describeCodevalancheStudioPermissionModePresentation({ harnessId: "claude-code", modeId })
  assert.ok(describe("default"))
  assert.deepEqual(describe("default"), describe("manual"))
})
