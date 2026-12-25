import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import { resolveCodevalancheStudioBootPermissionBinding } from "../../app/studio/_components/codevalancheStudioNativePermissionModel.ts"
import { resolveCodevalancheStudioModelSelection } from "../../app/studio/_components/codevalancheStudioResolvedModelSelection.ts"
import type { CodevalancheChatModelOption } from "../../app/studio/_components/codevalancheStudioModelPickerCatalog.ts"

/**
 * N29, 13 Oct: THE BOOT ASKS FOR THE PERMISSION POLICY ONCE, FOR THE
 * CONNECTION IT WILL SEND ON.
 *
 * Every boot sent two `d/permissions` reads. The shell's preload (a layout
 * effect, ~952 ms) asked for the conversation's durable model with NO
 * connection, because the shell cannot see the model list; the container's
 * first catalog visit asked the same and joined it. One render later (~1008 ms,
 * the interactive commit) the composer restored its selection, the scope gained
 * the row's connection, and the real read went out behind every boot read
 * already queued for WebView2's six connections. The first read could not
 * abort (it carried no signal) and its answer (~1432 ms) was for a scope no
 * longer current: an answer for "no connection" is held in another server
 * slot and may come from another profile home, so it can never stand in for a
 * connection's policy.
 *
 * The container already holds, at its first render, the same account-adjusted
 * list (replayed from the discovery cache) the selection resolves against one
 * render later. When the durable model has a row there, the boot binding is
 * the one the live selection will produce — same model, harness and
 * connection — so the first visit's read IS the real read, and the shell's
 * preload, which could only ever duplicate it or be discarded, is gone.
 */

function row(id: string, harnessId: string | undefined, connectionId: string, driverId: string): CodevalancheChatModelOption {
  return {
    id,
    label: id,
    provider: driverId,
    source: "live-discovery",
    modelChoice: {
      modelId: id.slice(id.indexOf(":") + 1),
      driverId,
      connectionId,
      ...(harnessId ? { harnessId } : {}),
    },
  } as unknown as CodevalancheChatModelOption
}

const LISTED: CodevalancheChatModelOption[] = [
  row("codex:gpt-5.6-sol", "codex", "codex:account-b", "codex"),
  row("claude:claude-opus-5-5", "claude-code", "claude:account-a", "claude"),
]

/** Exactly how the container derives the live binding for a selection. */
function liveBindingFor(modelId: string, options: readonly CodevalancheChatModelOption[]) {
  const selected = options.find((option) => option.id === modelId) ?? null
  const resolved = resolveCodevalancheStudioModelSelection({ requestedModelId: modelId, options, connections: [] })
  return {
    liveModelId: selected?.id ?? null,
    liveHarnessId: resolved.harnessId ?? selected?.modelChoice?.harnessId ?? null,
    liveConnectionId: selected?.modelChoice?.connectionId ?? null,
  }
}

test("a durable model the composer's list holds starts with the binding the live selection will have", () => {
  for (const durable of LISTED) {
    const atMount = resolveCodevalancheStudioBootPermissionBinding({
      liveModelId: null,
      liveHarnessId: null,
      liveConnectionId: null,
      durableModelId: durable.id,
      listedModels: LISTED,
    })
    const atInteractive = resolveCodevalancheStudioBootPermissionBinding({
      ...liveBindingFor(durable.id, LISTED),
      durableModelId: durable.id,
      listedModels: LISTED,
    })
    assert.deepEqual(atMount, atInteractive, `${durable.id}: one scope, so one request`)
    assert.equal(atMount.connectionId, durable.modelChoice?.connectionId)
  }
})

test("a durable model with no row still never invents a connection", () => {
  assert.deepEqual(resolveCodevalancheStudioBootPermissionBinding({
    liveModelId: null,
    liveHarnessId: null,
    liveConnectionId: null,
    durableModelId: "codex:gpt-5.6-sol",
    listedModels: [],
  }), { modelId: "codex:gpt-5.6-sol", harnessId: "codex", connectionId: null })
  // A row that names no connection binds none either.
  const unbound = { id: "codex:gpt-5.6-sol", label: "x", provider: "codex" } as unknown as CodevalancheChatModelOption
  assert.equal(resolveCodevalancheStudioBootPermissionBinding({
    liveModelId: null,
    liveHarnessId: null,
    liveConnectionId: null,
    durableModelId: "codex:gpt-5.6-sol",
    listedModels: [unbound],
  }).connectionId, null)
})

test("the live selection still supersedes every field the listed durable row supplied", () => {
  assert.deepEqual(resolveCodevalancheStudioBootPermissionBinding({
    ...liveBindingFor("claude:claude-opus-5-5", LISTED),
    durableModelId: "codex:gpt-5.6-sol",
    listedModels: LISTED,
  }), { modelId: "claude:claude-opus-5-5", harnessId: "claude-code", connectionId: "claude:account-a" })
})

const REPO_ROOT = path.join(import.meta.dirname, "../..")

test("the composer's catalog visit reads the list it holds, and the shell sends no permission read of its own", () => {
  const shell = fs.readFileSync(path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioShell.tsx"), "utf8")
  assert.doesNotMatch(shell, /preloadCodevalancheStudioNativePermissionCatalog/u,
    "a shell preload has no model list, so its scope can never be the composer's")
  const discovery = fs.readFileSync(
    path.join(REPO_ROOT, "app/studio/_components/containers/useAgentChatNativePermissionState.ts"), "utf8")
  assert.match(discovery, /listedModels: chatModelOptions/u)
  const container = fs.readFileSync(
    path.join(REPO_ROOT, "app/studio/_components/containers/useAgentChatModelAccess.ts"), "utf8")
  assert.match(container, /useAgentChatNativePermissionDiscovery\(\{[^}]*chatModelOptions: accountAdjustedChatModelOptions/u,
    "the same account-adjusted list the live selection resolves against")
})
