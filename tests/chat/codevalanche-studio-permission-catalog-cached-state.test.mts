import assert from "node:assert/strict"
import test from "node:test"
import * as permissionModel from "../../app/studio/_components/codevalancheStudioNativePermissionModel.ts"
import { hasCurrentCodevalancheStudioNativePermission } from "../../app/studio/_components/codevalancheStudioComposerSubmitGate.ts"
import { CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID } from "../../lib/ai/codevalancheNativePermission.ts"
const CATALOG = { harnessId: "codex", providerSupported: true, profiles: [
  { id: ":workspace", description: null, allowed: true },
  { id: ":danger-full-access", description: null, allowed: true },
] } as const
const scope: permissionModel.CodevalancheStudioNativePermissionScope = {
  tenantId: "t", userId: "u", workspaceId: "w", workspaceRoot: "C:/synthetic/w", modelId: "codex:gpt-5",
  harnessId: "codex", connectionId: "account", authorityEpoch: "epoch-1",
}
function withStorage(run: (entries: Map<string, string>) => void) {
  const entries = new Map<string, string>()
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value) },
  } })
  try { run(entries) } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous)
    else Reflect.deleteProperty(globalThis, "localStorage")
  }
}
for (const status of ["cached", "refreshing", "loading", "error"] as const) {
  test(`${status} retains preferred label but offers no executable cached choices`, () => {
    const view = permissionModel.resolveCodevalancheStudioNativePermissionPickerView({
      harnessId: "codex", catalog: CATALOG, selectedProfileId: ":danger-full-access", discoveryStatus: status, policyReady: false,
    })
    assert.equal(view.rows.length, 0)
    assert.equal(view.trigger.labelKey, permissionModel.describeCodevalancheStudioNativePermissionProfile({ harnessId: "codex", profileId: ":danger-full-access" }).labelKey)
    assert.equal(view.canRetry, status === "cached" || status === "error")
    assert.equal(view.trigger.descriptionKey, status === "cached" || status === "error" ? "studio.permission.status.unavailable.description" : "studio.permission.status.checking.description")
  })
}
test("fresh current policy offers native choices and keeps the selected profile", () => {
  const view = permissionModel.resolveCodevalancheStudioNativePermissionPickerView({harnessId: "codex", catalog: CATALOG, selectedProfileId: ":danger-full-access", policyReady: true, discoveryStatus: "ready"})
  // Owner, 11 Oct 2026: exactly the two native profiles, nothing of Codevalanche's beside them.
  assert.equal(view.rows.length, 2); assert.equal(view.canRetry, false)
  assert.equal(view.checkedProfileId, ":danger-full-access")
})
test("a different harness cannot supply executable choices", () => {
  const view = permissionModel.resolveCodevalancheStudioNativePermissionPickerView({harnessId: "claude-code", catalog: CATALOG, selectedProfileId: null, policyReady: true, discoveryStatus: "loading"})
  assert.equal(view.rows.length, 0)
})
test("cache roundtrip stores vocabulary only, never allowed or providerSupported", () => withStorage(entries => {
  permissionModel.writeCodevalancheStudioNativePermissionCatalogCache(scope, CATALOG)
  assert.deepEqual(permissionModel.readCodevalancheStudioNativePermissionCatalogCache(scope), {harnessId: "codex", profiles: CATALOG.profiles.map(({id,description}) => ({id,description}))})
  const raw = [...entries.values()][0]; assert.equal(raw.includes('"allowed"'), false); assert.equal(raw.includes('"providerSupported"'), false)
}))
for (const field of ["tenantId", "userId", "workspaceId", "workspaceRoot", "modelId", "harnessId", "connectionId", "authorityEpoch"] as const) {
  test(`vocabulary does not cross ${field}`, () => withStorage(() => {
    permissionModel.writeCodevalancheStudioNativePermissionCatalogCache(scope, CATALOG)
    assert.equal(permissionModel.readCodevalancheStudioNativePermissionCatalogCache({...scope, [field]: "different"}), null)
  }))
}
test("legacy unscoped allowed catalog is ignored", () => withStorage(entries => {
  entries.set("codevalanche-studio:permission-catalog:v1:codex\u0000account", JSON.stringify({ok:true,...CATALOG}))
  assert.equal(permissionModel.readCodevalancheStudioNativePermissionCatalogCache(scope), null)
}))
test("corrupt vocabulary is absent; valid-looking allowed extras cannot become grants", () => withStorage(entries => {
  permissionModel.writeCodevalancheStudioNativePermissionCatalogCache(scope, CATALOG)
  const key = [...entries.keys()][0]; const parsed = JSON.parse(entries.get(key)!)
  parsed.vocabulary.profiles[0].allowed = true; entries.set(key, JSON.stringify(parsed))
  assert.equal("allowed" in permissionModel.readCodevalancheStudioNativePermissionCatalogCache(scope)!.profiles[0], false)
  entries.set(key, "{broken"); assert.equal(permissionModel.readCodevalancheStudioNativePermissionCatalogCache(scope), null)
}))
test("Send is never held back by the permission read, remembered or not", () => {
  const permission = {contractId: "codex", value: ":workspace", native: {permissions: ":workspace"}}
  assert.equal(hasCurrentCodevalancheStudioNativePermission({harnessId: "codex", permission, policyReady: false}), true)
  // Nothing remembered is the harness default, bound as its own intent since a2416e0de (4 Nov); an
  // intent that is missing or invalid is refused instead (codevalanche-studio-composer-submit-gate).
  const unremembered = {contractId: "codex", value: CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID,
    native: {permissions: CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID}}
  assert.equal(hasCurrentCodevalancheStudioNativePermission({harnessId: "codex", permission: unremembered, policyReady: false}), true)
})
test("cache is optional when browser storage is unavailable", () => {
  assert.equal(permissionModel.readCodevalancheStudioNativePermissionCatalogCache(scope), null)
  assert.equal(permissionModel.writeCodevalancheStudioNativePermissionCatalogCache(scope, CATALOG).profiles.length, 2)
})
test("fresh discovery refuses a response for a different harness", async () => {
  const result = await permissionModel.fetchCodevalancheStudioNativePermissionCatalog({workspaceRoot: scope.workspaceRoot, modelId: scope.modelId!, harnessId: "claude-code", connectionId: scope.connectionId,
    fetchImpl: async () => new Response(JSON.stringify({ok:true,...CATALOG}), {status:200}),
  })
  assert.equal(result.status, "error")
})

test("boot permission scope starts from the durable model while live discovery is still pending", () => {
  assert.deepEqual(permissionModel.resolveCodevalancheStudioBootPermissionBinding({
    liveModelId: null,
    liveHarnessId: null,
    liveConnectionId: null,
    durableModelId: "codex:gpt-5.6-sol",
  }), {
    modelId: "codex:gpt-5.6-sol",
    harnessId: "codex",
    connectionId: null,
  })
  assert.deepEqual(permissionModel.resolveCodevalancheStudioBootPermissionBinding({
    liveModelId: "claude:claude-sonnet-4-6",
    liveHarnessId: "claude-code",
    liveConnectionId: "claude-account-a",
    durableModelId: "codex:gpt-5.6-sol",
  }), {
    modelId: "claude:claude-sonnet-4-6",
    harnessId: "claude-code",
    connectionId: "claude-account-a",
  }, "the live catalog atomically supersedes every speculative binding field")
})

test("critical permission discovery requests the next loopback socket at high priority", async () => {
  let requestInit: (RequestInit & { priority?: string }) | undefined
  await permissionModel.fetchCodevalancheStudioNativePermissionCatalog({
    workspaceRoot: scope.workspaceRoot,
    modelId: scope.modelId!,
    harnessId: scope.harnessId,
    connectionId: scope.connectionId,
    fetchImpl: async (_url, init) => {
      requestInit = init
      return new Response(JSON.stringify({ ok: true, ...CATALOG }), { status: 200 })
    },
  })
  assert.equal(requestInit?.priority, "high")
})

test("boot permission preload carries workspace identity and joins an identical in-flight request", async () => {
  let requests = 0
  let requestedUrl = ""
  let release!: () => void
  const blocked = new Promise<void>((resolve) => { release = resolve })
  const preload = (permissionModel as unknown as {
    preloadCodevalancheStudioNativePermissionCatalog: (input: {
      workspaceId: string
      workspaceRoot: string
      modelId: string
      harnessId: string | null
      connectionId: string | null
      fetchImpl: typeof fetch
    }) => Promise<unknown>
  }).preloadCodevalancheStudioNativePermissionCatalog
  let first!: Promise<unknown>
  let second!: Promise<unknown>
  assert.doesNotThrow(() => {
    const input = {
      workspaceId: scope.workspaceId,
      workspaceRoot: scope.workspaceRoot,
      modelId: scope.modelId!,
      harnessId: scope.harnessId,
      connectionId: scope.connectionId,
      fetchImpl: async (url: string | URL | Request) => {
        requests += 1
        requestedUrl = String(url)
        await blocked
        return new Response(JSON.stringify({ ok: true, ...CATALOG }), { status: 200 })
      },
    }
    first = preload(input)
    second = preload(input)
  })
  assert.equal(requests, 1)
  assert.match(requestedUrl, /(?:\?|&)workspaceId=w(?:&|$)/u)
  assert.match(requestedUrl, /(?:\?|&)boot=1(?:&|$)/u)
  release()
  await Promise.all([first, second])
})
