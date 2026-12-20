import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"
import ts from "typescript"

import {
  CODEVALANCHE_DESKTOP_PROVIDER_RUNTIME_CHANGED_EVENT,
  publishCodevalancheDesktopCliAutoUpdated,
  publishCodevalancheDesktopProviderRuntimeChanged,
} from "../../app/studio/settings/_components/codevalancheDesktopProviderRuntimeEvents.ts"

/**
 * Audit finding #7: `publishCodevalancheDesktopProviderRuntimeChanged` fires
 * BOTH `provider-runtime-changed` and `settings-changed`, and
 * AgentChatContainer subscribes the SAME handler to both - so one sign-in
 * invalidated the model authority twice and issued two fresh model loads, the
 * first of which was thrown away as stale. The owner's two 401s on
 * /api/codevalanche-desktop/models, 13 ms apart on 2026-09-10T20:18:42, are
 * that pair.
 *
 * The second event still has to reach every OTHER subscriber (the AI Providers
 * panel, the account menu, the terminal/companion/localization readers), which
 * is why the fix is not "stop publishing it".
 */

/** Extracts the real in-component handler and runs it with injected bindings. */
async function loadHandler(file: string, name: string, bindings: Record<string, unknown>) {
  const source = await fs.readFile(file, "utf8")
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let declaration = ""
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node.getText(tree)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(declaration, `actual ${name} must be present`)
  const code = ts.transpileModule(declaration, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  return new Function(...Object.keys(bindings), `${code};return ${name}`)(...Object.values(bindings))
}

async function mountReloadDesktopModels(target: EventTarget) {
  const counts = { invalidations: 0, loads: 0, freshLoads: 0 }
  const reload = await loadHandler(
    "app/studio/_components/containers/useAgentChatModelCatalog.ts",
    "reloadDesktopModels",
    {
      readCodevalancheDesktopModeFromGlobal: () => ({ enabled: true }),
      modelAuthoritySettingsRevisionRef: { current: 0 },
      latestModelAuthoritySurfaceRef: { current: {} },
      input: { selectedWorkspace: { id: "workspace" } },
      activeConversationKey: "workspace:A",
      modelAuthorityIdentity: "user:workspace",
      replaceStudioConversationChatAuthoritySurface: () => {},
      abortStaleModelAuthorityContinuations: () => {},
      modelDiscovery: { invalidateModelAuthority: () => { counts.invalidations += 1 } },
      setModelAuthoritySettingsRevision: () => {},
      loadCodevalancheChatModels: async (options?: { fresh?: boolean }) => {
        counts.loads += 1
        if (options?.fresh === true) counts.freshLoads += 1
      },
    },
  ) as (event: Event) => void
  // Exactly the pair AgentChatContainer subscribes.
  target.addEventListener("codevalanche-desktop-settings-changed", reload)
  target.addEventListener(CODEVALANCHE_DESKTOP_PROVIDER_RUNTIME_CHANGED_EVENT, reload)
  return { counts, reload }
}

test("one provider sign-in reloads the model list exactly once", async () => {
  const target = new EventTarget()
  const { counts } = await mountReloadDesktopModels(target)
  publishCodevalancheDesktopProviderRuntimeChanged(target)
  assert.equal(counts.invalidations, 1, "one sign-in, one invalidation")
  assert.equal(counts.loads, 1, "the second load was only ever thrown away as stale")
  assert.equal(counts.freshLoads, 1, "and the one that runs still bypasses the probe caches")
})

test("the companion settings-changed event still reaches every other subscriber", async () => {
  const target = new EventTarget()
  await mountReloadDesktopModels(target)
  let otherSubscriber = 0
  target.addEventListener("codevalanche-desktop-settings-changed", () => { otherSubscriber += 1 })
  publishCodevalancheDesktopProviderRuntimeChanged(target)
  assert.equal(
    otherSubscriber,
    1,
    "the AI Providers panel, account menu and preference readers listen only to this one",
  )
})

test("an ordinary settings save still reloads the models", async () => {
  const target = new EventTarget()
  const { counts } = await mountReloadDesktopModels(target)
  target.dispatchEvent(new Event("codevalanche-desktop-settings-changed"))
  assert.equal(counts.loads, 1)
  target.dispatchEvent(new CustomEvent("codevalanche-desktop-settings-changed", {
    detail: { modelAuthorityChanged: true },
  }))
  assert.equal(counts.loads, 2)
  target.dispatchEvent(new CustomEvent("codevalanche-desktop-settings-changed", {
    detail: { modelAuthorityChanged: false },
  }))
  assert.equal(counts.loads, 2, "a preference save that cannot change the model list still loads nothing")
})

test("a bare runtime-changed event with no companion still reloads", async () => {
  const target = new EventTarget()
  const { counts } = await mountReloadDesktopModels(target)
  target.dispatchEvent(new Event(CODEVALANCHE_DESKTOP_PROVIDER_RUNTIME_CHANGED_EVENT))
  assert.equal(counts.loads, 1)
})

// T02 (probe 1.1.85.2, run #3): an automatic CLI update (a Codex runtime pack,
// 23 s, answered at 13:53:48.803Z) landed as a Claude turn started its first
// tool. Its publish retired the composer's model authority: the picker said
// "Loading...", the permission modes were read again (~6 s), the running turn's
// state was reset, and a Send pressed then was refused without a word. An
// update changes no account, key or connection: the list is read again behind
// the one on screen, and the authority stands.
test("an automatic CLI update refreshes the models without retiring the model authority", async () => {
  const target = new EventTarget()
  const { counts } = await mountReloadDesktopModels(target)
  let otherSubscribers = 0
  target.addEventListener(CODEVALANCHE_DESKTOP_PROVIDER_RUNTIME_CHANGED_EVENT, () => { otherSubscribers += 1 })
  target.addEventListener("codevalanche-desktop-settings-changed", () => { otherSubscribers += 1 })
  publishCodevalancheDesktopCliAutoUpdated({ cliId: "codex", version: "0.180.0", atMs: 1 }, target)
  assert.equal(counts.invalidations, 0, "no Loading..., no new permission read, no reset of a running turn")
  assert.equal(counts.loads, 1, "one read of the list")
  assert.equal(counts.freshLoads, 1, "and it bypasses the probe caches, to see the new version's models")
  assert.equal(otherSubscribers, 2, "Settings rows, inventory and account readers still hear both events")
})

test("a sign-in still retires the model authority (only a CLI update keeps it)", async () => {
  const target = new EventTarget()
  const { counts } = await mountReloadDesktopModels(target)
  publishCodevalancheDesktopProviderRuntimeChanged(target)
  assert.equal(counts.invalidations, 1)
})
