/**
 * Regression: session autosave must record the run that is in flight.
 *
 * The snapshot source read the stored run id with an empty authority identity,
 * while every writer stores it under `JSON.stringify([tenantId, userId,
 * workspaceId])`. The read always missed, the snapshot always said `run: null`,
 * and a crash mid-run relaunched into a clean session with nothing to replay.
 * It also only re-read on a draft write, so a run that started after the last
 * draft write was never seen even with the right key.
 */
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createRequire, register } from "node:module"
import test, { mock } from "node:test"

// The hook imports through the `@/` alias; plain Node needs the same mapping.
register("../scripts/codevalanche-tsconfig-alias-resolver.mjs", import.meta.url)

// b883be16e: the hook computes the snapshot in render (useMemo) and keeps only a
// storage revision in state; a stored-run event bumps the revision, and the next
// render reads the run. The fixture renders by calling the hook again.
let state: unknown = undefined
let mounted = false
const cleanups: Array<() => void> = []
// Modules the hook reaches import other hooks; only these are driven here.
const realReact = createRequire(import.meta.url)("react") as Record<string, unknown>
mock.module("react", {
  namedExports: {
    ...realReact,
    useState: (initial: unknown) => {
      if (state === undefined) state = initial
      return [state, (next: unknown) => { state = typeof next === "function" ? (next as (value: unknown) => unknown)(state) : next }]
    },
    useMemo: (factory: () => unknown) => factory(),
    useCallback: (callback: unknown) => callback,
    // Effects run once, on the first render (mount).
    useEffect: (effect: () => void | (() => void)) => {
      if (mounted) return
      const cleanup = effect()
      if (typeof cleanup === "function") cleanups.push(cleanup)
    },
  },
})

const { useCodevalancheSessionSnapshotSource } = await import(
  "../app/studio/_components/containers/useCodevalancheSessionSnapshotSource.ts"
)
const { clearStoredDesktopAgentRunId, writeStoredDesktopAgentRunId } = await import(
  "../app/studio/_components/containers/codevalancheDesktopAgentRunStorage.ts"
)

const read = (relative: string) => readFile(new URL(`../${relative}`, import.meta.url), "utf8")

test("the snapshot records the run AgentChatContainer stored, and follows it starting and settling", (t) => {
  const values = new Map<string, string>()
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => { values.set(key, value) },
        removeItem: (key: string) => { values.delete(key) },
      },
    }),
  })
  t.after(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete (globalThis as { window?: unknown }).window
  })
  const subject = { tenantId: "tenant", userId: "user" }
  // Exactly what AgentChatContainer builds and every run-id writer passes.
  const identity = JSON.stringify([subject.tenantId, subject.userId, "ws"])
  const render = () => {
    const content = useCodevalancheSessionSnapshotSource({
      subject,
      workspaceId: "ws",
      workspaceLabel: "Project",
      workspaceRoot: "C:/project",
      conversationId: "conv",
      modelAuthorityIdentity: identity,
    }) as { run: { runId: string } | null } | null
    mounted = true
    return content
  }
  const run = () => render()?.run ?? null
  assert.equal(run(), null, "nothing is in flight yet")

  // The run starts after the last draft write: no draft event, no `storage` event.
  let revision = state
  writeStoredDesktopAgentRunId("ws", "conv", "C:/project", "run_live", identity)
  assert.notEqual(state, revision, "the stored-run event asks for a new render")
  assert.equal(run()?.runId, "run_live")

  revision = state
  clearStoredDesktopAgentRunId("ws", "conv", "C:/project", identity)
  assert.notEqual(state, revision, "the settled-run event asks for a new render")
  assert.equal(run(), null, "a settled run is no longer pointed at")
})

test("the Studio shell keys the snapshot read on the same identity as AgentChatContainer", async () => {
  const shell = await read("app/studio/_components/CodevalancheStudioShell.tsx")
  const call = shell.slice(
    shell.indexOf("useCodevalancheSessionSnapshotSource({"),
    shell.indexOf("const sessionAutosave = useCodevalancheSessionAutosave"),
  )
  assert.match(
    call,
    /modelAuthorityIdentity: selectedWorkspace\s*\?\s*JSON\.stringify\(\[composerDraftStorageSubject\.tenantId, composerDraftStorageSubject\.userId, selectedWorkspace\.id\]\)/,
  )
  const container = await read("app/studio/_components/containers/useAgentChatSessionState.ts")
  assert.match(
    container,
    /const modelAuthorityIdentity = JSON\.stringify\(\[\s*input\.composerDraftStorageSubject\.tenantId,\s*input\.composerDraftStorageSubject\.userId,\s*input\.selectedWorkspace\.id,\s*\]\)/,
    "the container still builds the identity from the same triple",
  )
})
