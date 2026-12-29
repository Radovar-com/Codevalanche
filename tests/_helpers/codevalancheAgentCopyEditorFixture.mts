import { createHash } from "node:crypto"
import * as copyScope from "../../app/studio/_components/codevalancheStudioAgentCopyScope.ts"
import { createHookHost, loadWholeModule } from "./repair-r13/searchReplaceHookHarness.mts"

const COMPONENTS = "app/studio/_components/"
const PATH = "demo.txt"

/**
 * The real file editor controller, watcher, reducer, drafts and copy scope over
 * two folders that hold a file of the same name: the project's and an agent's
 * copy. React's scheduling, storage and the engine are stand-ins; the engine
 * answers as the native Files routes do (`agentCopy`, and 409 for the copy).
 * As in the Shell, the file on screen comes from its own read, asked again when
 * a change of the files is announced.
 */
export function createAgentCopyEditorFixture() {
  const storage = new Map<string, string>()
  const project: Record<string, string | undefined> = { [PATH]: "same" }
  const copies: Record<string, Record<string, string | undefined> | undefined> = { agent: { [PATH]: "same" }, second: { [PATH]: "same" } }
  const requests: { method: string; copy: string | null; path: string }[] = []
  let conversation = "ordinary"
  let poll: ((signal: AbortSignal) => Promise<void>) | null = null
  let announced = false
  const errors: unknown[] = []

  Object.assign(globalThis, {
    document: { visibilityState: "visible" },
    window: {
      location: { pathname: "/studio", search: `?workspaceId=ws&path=${PATH}&tab=code` }, addEventListener() {}, removeEventListener() {},
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, value) },
        removeItem: (key: string) => { storage.delete(key) },
      },
    },
  })

  async function engine(url: string, init: { method?: string; body?: string }) {
    const asked = new URL(url, "http://fixture.invalid")
    const named = asked.searchParams.get("agentConversationId")
    const copy = named && copies[named] ? named : null
    const disk = copy ? copies[copy]! : project
    const method = init.method ?? "GET"
    requests.push({ method, copy, path: asked.pathname.split("/").slice(5).join("/") })
    if (method !== "GET") {
      if (copy || asked.searchParams.has("agentCopyShown")) return Response.json({ code: "agent_copy_scope_refused", error: "read-only" }, { status: 409 })
      const body = JSON.parse(init.body!)
      const now = disk[body.path]
      if (body.expectedPreviousContentSha256 !== (now === undefined ? "absent" : sha256(now))) {
        return Response.json({ ok: false, code: "workspace_file_conflict" }, { status: 409 })
      }
      disk[body.path] = body.content
      return Response.json({ ok: true, workspace: { id: "ws" }, path: body.path })
    }
    const content = disk[asked.searchParams.get("path")!]
    if (asked.pathname.endsWith("/status")) {
      return Response.json({ ok: true, path: asked.searchParams.get("path"), agentCopy: copy, probe: content === undefined ? { state: "absent" }
        : { state: "present", kind: "text", sizeBytes: content.length, sha256: sha256(content) } })
    }
    return content === undefined ? Response.json({ ok: false, code: "workspace_file_not_found" }, { status: 404 })
      : Response.json({ ok: true, path: asked.searchParams.get("path"), agentCopy: copy, content })
  }
  globalThis.fetch = ((url: string, init: { method?: string; body?: string }) => engine(url, init)) as typeof fetch

  const host = createHookHost()
  const react = { ...host.react, startTransition: (run: () => void) => run() }
  const slice = loadWholeModule("app/studio/_state/studioFileEditorSlice.ts", { react })
  const { useFileEditorController } = loadWholeModule(`${COMPONENTS}containers/FileEditorContainer.tsx`, {
    react,
    "next/navigation": { useRouter: () => ({ refresh() {}, push() {}, replace() {} }) },
    "next/dynamic": () => () => null,
    "@/components/ui/confirm-dialog": {}, "@/components/ui/screen-states": {},
    "../../../../lib/desktop/notifications/observeStateWithQuietFallback.ts": {
      observeStateWithQuietFallback: (_: string, read: typeof poll) => { poll = read; return { release() { poll = null } } },
    },
    "./useCodevalancheStudioSearchReplaceController": { useCodevalancheStudioSearchReplaceController: () => ({}) },
    "@/app/studio/_state/studioFileEditorSlice": slice,
    "@/app/studio/_state/studioReducer": {
      createInitialStudioState: (input: unknown) => ({ fileEditor: slice.createInitialStudioFileEditorState(input) }),
      selectStudioFileEditorState: (state: { fileEditor: unknown }) => state.fileEditor,
      studioReducer: slice.reduceStudioFileEditor,
    },
    "../codevalancheStudioAgentCopyScope.ts": copyScope,
    "@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent": {
      dispatchCodevalancheStudioWorkspaceFilesChanged: () => { announced = true },
    },
    "@/lib/client-runtime/codevalancheRouteRequest": { requestCodevalancheRoute: engine },
  })

  let shown = readShown()
  function readShown() {
    copyScope.setCodevalancheStudioAgentCopyScope("ws", conversation)
    const copy = copies[conversation] ? conversation : null
    return { copy, content: (copy ? copies[copy]! : project)[PATH] ?? null }
  }
  const render = () => host.render(() => useFileEditorController({
    selectedWorkspace: { id: "ws" }, conversationId: conversation, selectedPath: PATH,
    selectedFileContent: shown.content, agentCopy: { conversationId: conversation, shown: shown.copy },
    selectedFileUnsupported: null, setError: (error: unknown) => { if (error) errors.push(error) },
  }))
  /** Renders until the effects' own state changes are on screen, and answers what the person sees. */
  function show() {
    for (let pass = 0; pass < 3; pass++) render()
    return render()
  }
  function look() {
    const { state, isDirty } = show()
    return { text: state.codeContent as string, dirty: isDirty as boolean, conflict: (state.conflict?.kind ?? null) as string | null }
  }
  show()
  return {
    path: PATH, storage, project, copies, requests, errors, look, show,
    open(next: string) { conversation = next; shown = readShown(); return look() },
    type(text: string) { show().dispatch({ type: "fileEditor/setCodeContent", content: text }); return look() },
    async save() { await show().onSaveFile(); return look() },
    async resolve(action: string) { await show().onResolveConflict(action); return look() },
    async click() { await show().onSelectPath(PATH); return look() },
    /** The watcher's next look, then the Shell's answer to whatever it announced. */
    async poll() {
      show()
      await poll!(new AbortController().signal)
      if (announced) { announced = false; shown = readShown() }
      return look()
    },
    close() { host.dispose() },
  }
}

function sha256(text: string) {
  return createHash("sha256").update(text).digest("hex")
}
