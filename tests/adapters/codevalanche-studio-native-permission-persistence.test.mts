import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"
import { runInNewContext } from "node:vm"
import { sliceSourceFunction } from "../helpers/agentChatContainerSources.mts"
import { CODEVALANCHE_NATIVE_PERMISSION_HARNESS_IDS } from "../../lib/ai/codevalancheNativePermission.ts"
import { isStudioDurableRendererPreferenceKey } from "../../lib/codevalanche/studio/studioUiStateDocument.ts"

import {
  getWorkspaceNativePermissionPreferenceStorageKey,
  readStoredWorkspaceNativePermissionPreference,
  resolveWorkspaceNativePermissionPreference,
  selectWorkspaceNativePermissionSelections,
  writeStoredWorkspaceNativePermissionPreference,
} from "../../app/studio/_components/containers/studioComposerDraftStorage.ts"

const OWNER_A = { tenantId: "tenant-a", userId: "owner-a" }
const OWNER_B = { tenantId: "tenant-a", userId: "owner-b" }
const WORKSPACE = { id: "workspace-shared", rootDir: "C:\\work\\alpha" }

const CODEX_FULL_ACCESS = {
  contractId: "codex" as const,
  value: ":danger-full-access" as const,
  native: { permissions: ":danger-full-access" as const },
}
const LEGACY_CLAUDE_PLAN = {
  contractId: "claude-code" as const,
  value: "plan" as const,
  native: { permissionMode: "plan" as const },
}

test("a permission selection from another harness cannot write this workspace's preference", () => {
  const file = "app/studio/_components/containers/useAgentChatNativePermissionState.ts"
  const source = readFileSync(path.resolve(file), "utf8")
  const handlerSource = sliceSourceFunction(source, "handleSelectNativePermission")
  const sharedNodeModules = process.env.CODEVALANCHE_SHARED_NODE_MODULES || path.resolve("node_modules")
  const ts = createRequire(path.join(sharedNodeModules, "package.json"))("typescript") as typeof import("typescript")
  const compiled = ts.transpileModule(`${handlerSource}\nhandleSelectNativePermission;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  const calls: string[] = []
  const handle = runInNewContext(compiled, {
    selectedHarnessId: "codex",
    modelAuthorityIdentity: "authority-a",
    input: { composerDraftStorageSubject: OWNER_A, selectedWorkspace: WORKSPACE },
    setNativePermissionSelections: () => { calls.push("memory") },
    writeStoredWorkspaceNativePermissionPreference: () => { calls.push("workspace") },
    writeStoredAppNativePermissionPreference: () => { calls.push("app") },
    persistConversationPermissionMode: () => { calls.push("conversation") },
  }) as (permission: typeof LEGACY_CLAUDE_PLAN) => void
  handle(LEGACY_CLAUDE_PLAN)
  assert.deepEqual(calls, [])
})

test("an explicit native permission survives remounts and conversation switches for its owner, folder, and harness", () => {
  withFakeWindow(() => {
    writeStoredWorkspaceNativePermissionPreference({
      subject: OWNER_A,
      workspaceId: WORKSPACE.id,
      workspaceRoot: WORKSPACE.rootDir,
      permission: CODEX_FULL_ACCESS,
    })

    // A remounted composer and a new/side conversation use the same scoped
    // workspace preference rather than a conversation-local selection.
    assert.deepEqual(readStoredWorkspaceNativePermissionPreference({
      subject: OWNER_A,
      workspaceId: WORKSPACE.id,
      workspaceRoot: WORKSPACE.rootDir,
      harnessId: "codex",
    }), CODEX_FULL_ACCESS)
    assert.deepEqual(readStoredWorkspaceNativePermissionPreference({
      subject: OWNER_A,
      workspaceId: WORKSPACE.id,
      workspaceRoot: WORKSPACE.rootDir,
      harnessId: "codex",
    }), CODEX_FULL_ACCESS)

    assert.equal(
      getWorkspaceNativePermissionPreferenceStorageKey({
        subject: OWNER_A,
        workspaceId: WORKSPACE.id,
        workspaceRoot: WORKSPACE.rootDir,
        harnessId: "codex",
      }),
      "codevalanche-studio:workspace-native-permission:v1:tenant-a:owner-a:workspace-shared:C%3A%5Cwork%5Calpha:codex",
    )
  })
})

test("the remembered mode of every harness with modes of its own is kept across a restart", () => {
  for (const harnessId of CODEVALANCHE_NATIVE_PERMISSION_HARNESS_IDS) {
    const key = getWorkspaceNativePermissionPreferenceStorageKey({
      subject: OWNER_A,
      workspaceId: WORKSPACE.id,
      workspaceRoot: WORKSPACE.rootDir,
      harnessId,
    })
    assert.ok(isStudioDurableRendererPreferenceKey(key), key)
    assert.ok(isStudioDurableRendererPreferenceKey(`codevalanche-studio:app-native-permission:v1:tenant-a:owner-a:${harnessId}`), harnessId)
  }
  assert.equal(isStudioDurableRendererPreferenceKey("codevalanche-studio:app-native-permission:v1:tenant-a:owner-a:cursor"), false)
})

test("native permission preferences isolate owners, workspace folders, and Codex versus Claude", () => {
  withFakeWindow(() => {
    writeStoredWorkspaceNativePermissionPreference({
      subject: OWNER_A,
      workspaceId: WORKSPACE.id,
      workspaceRoot: WORKSPACE.rootDir,
      permission: CODEX_FULL_ACCESS,
    })
    assert.deepEqual(readStoredWorkspaceNativePermissionPreference({
      subject: OWNER_A,
      workspaceId: WORKSPACE.id,
      workspaceRoot: WORKSPACE.rootDir,
      harnessId: "codex",
    }), CODEX_FULL_ACCESS)
    assert.equal(readStoredWorkspaceNativePermissionPreference({
      subject: OWNER_A,
      workspaceId: WORKSPACE.id,
      workspaceRoot: WORKSPACE.rootDir,
      harnessId: "claude-code",
    }), null)
    assert.equal(readStoredWorkspaceNativePermissionPreference({
      subject: OWNER_B,
      workspaceId: WORKSPACE.id,
      workspaceRoot: WORKSPACE.rootDir,
      harnessId: "codex",
    }), null)
    assert.equal(readStoredWorkspaceNativePermissionPreference({
      subject: OWNER_A,
      workspaceId: WORKSPACE.id,
      workspaceRoot: "C:\\work\\beta",
      harnessId: "codex",
    }), null)
    assert.equal(readStoredWorkspaceNativePermissionPreference({
      subject: OWNER_A,
      workspaceId: "workspace-other",
      workspaceRoot: WORKSPACE.rootDir,
      harnessId: "codex",
    }), null)
  })
})

test("missing or malformed native preferences leave the harness at its Ask default", () => {
  withFakeWindow(() => {
    const scope = {
      subject: OWNER_A,
      workspaceId: WORKSPACE.id,
      workspaceRoot: WORKSPACE.rootDir,
      harnessId: "codex",
    } as const
    assert.equal(readStoredWorkspaceNativePermissionPreference(scope), null)

    window.localStorage.setItem(
      getWorkspaceNativePermissionPreferenceStorageKey(scope),
      JSON.stringify(LEGACY_CLAUDE_PLAN),
    )
    assert.deepEqual(readStoredWorkspaceNativePermissionPreference(scope), {
      kind: "legacy",
      raw: LEGACY_CLAUDE_PLAN,
    })
  })
})

test("a materialized draft's native permission stays fixed while a later preference only supplies future defaults", () => {
  const materializedPermission = CODEX_FULL_ACCESS
  const laterPreference = {
    contractId: "codex" as const,
    value: ":workspace" as const,
    native: { permissions: ":workspace" as const },
  }
  const catalog = {
    harnessId: "codex" as const,
    providerSupported: true,
    profiles: [
      { id: ":read-only", description: "Ask", allowed: true },
      { id: ":workspace", description: "Workspace", allowed: true },
      { id: ":danger-full-access", description: "Full", allowed: true },
    ],
  }

  assert.deepEqual(resolveWorkspaceNativePermissionPreference({
    harnessId: "codex",
    explicitlySelected: materializedPermission,
    stored: { kind: "native", permission: laterPreference },
    catalog,
  }), materializedPermission)
  assert.deepEqual(resolveWorkspaceNativePermissionPreference({
    harnessId: "codex",
    explicitlySelected: null,
    stored: { kind: "native", permission: laterPreference },
    catalog,
  }), laterPreference)
  // Nothing stored anywhere: the resolver answers the permission-mode policy's
  // default for a project entry point — not null. That is what the composer
  // paints on a fresh project since the durable UI state landed; the
  // materialized draft above still wins over it. #54 (owner, 11 Oct 2026): that
  // default is now "Harness default" (no profile sent; Codex's own config
  // applies), no longer `:workspace`.
  assert.deepEqual(resolveWorkspaceNativePermissionPreference({
    harnessId: "codex",
    explicitlySelected: null,
    stored: null,
    catalog,
  }), { contractId: "codex", value: "codevalanche:harness-default", native: { permissions: "codevalanche:harness-default" } })
  assert.equal(resolveWorkspaceNativePermissionPreference({
    harnessId: "codex",
    explicitlySelected: materializedPermission,
    stored: null,
    catalog: { ...catalog, profiles: catalog.profiles.map((profile) => ({ ...profile, allowed: false })) },
  }), null)
})

test("a transient selection from another authority cannot override this workspace's persisted permission", () => {
  assert.deepEqual(selectWorkspaceNativePermissionSelections({
    selectionsAuthorityIdentity: "tenant-a:owner-a:workspace-a",
    currentAuthorityIdentity: "tenant-a:owner-a:workspace-b",
    selections: { codex: CODEX_FULL_ACCESS },
  }), {})
  assert.deepEqual(selectWorkspaceNativePermissionSelections({
    selectionsAuthorityIdentity: "tenant-a:owner-a:workspace-a",
    currentAuthorityIdentity: "tenant-a:owner-a:workspace-a",
    selections: { codex: CODEX_FULL_ACCESS },
  }), { codex: CODEX_FULL_ACCESS })
})

function withFakeWindow(run: () => void) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const values = new Map<string, string>()
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem(key: string) { return values.get(key) ?? null },
        setItem(key: string, value: string) { values.set(key, value) },
        removeItem(key: string) { values.delete(key) },
      },
    },
  })
  try {
    run()
  } finally {
    if (previousWindow) {
      Object.defineProperty(globalThis, "window", previousWindow)
    } else {
      Reflect.deleteProperty(globalThis, "window")
    }
  }
}
