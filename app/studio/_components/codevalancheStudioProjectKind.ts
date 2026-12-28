import { useSyncExternalStore } from "react"
import { announceCodevalancheDurableRendererPreference } from "../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import { codevalancheRendererRowsForWrite } from "../../../lib/ui/codevalancheRendererRowsForWrite.ts"

/**
 * What a project makes, chosen in the New project window (Maintainer, 28 Dec 2026).
 * It only decides which tools the bar shows from the start. Kept like the project
 * icons: this window's `localStorage`, mirrored to the durable renderer preferences.
 * A project without an entry, which is every project made before, shows every tool.
 */
const STORAGE_KEY = "codevalanche-studio:project-kinds:v1"
const KINDS_CHANGED = "codevalanche:project-kinds-changed"

export const CODEVALANCHE_STUDIO_PROJECT_KINDS = ["code", "video", "game", "document", "empty"] as const
export type CodevalancheStudioProjectPurpose = (typeof CODEVALANCHE_STUDIO_PROJECT_KINDS)[number]

/** `video` is the video editor, `game` the game workshop, `artifacts` the Pages pane. */
export const CODEVALANCHE_STUDIO_PROJECT_TOOLS = ["files", "changes", "terminal", "browser", "video", "game", "artifacts"] as const
export type CodevalancheStudioProjectTool = (typeof CODEVALANCHE_STUDIO_PROJECT_TOOLS)[number]

export type CodevalancheStudioProjectSetup = { kind: CodevalancheStudioProjectPurpose; tools: readonly CodevalancheStudioProjectTool[]
  /** Tools that were opened here. They hold the person's work, so no change of type hides them. */
  used?: readonly CodevalancheStudioProjectTool[] }

/** The tools each kind starts with. An empty project starts with the ones ticked in the window. */
export const CODEVALANCHE_STUDIO_PROJECT_KIND_TOOLS: Readonly<Record<CodevalancheStudioProjectPurpose, readonly CodevalancheStudioProjectTool[]>> = {
  code: ["files", "changes", "terminal", "browser"],
  video: ["files", "video"],
  game: ["files", "game"],
  document: ["files", "artifacts"],
  empty: ["files"],
}

type Setups = Readonly<Record<string, CodevalancheStudioProjectSetup>>
const EMPTY: Setups = Object.freeze({})

function readSetup(value: unknown): CodevalancheStudioProjectSetup | null {
  if (!value || typeof value !== "object" || !("kind" in value)) return null
  const kind = CODEVALANCHE_STUDIO_PROJECT_KINDS.find(item => item === value.kind)
  if (!kind) return null
  const saved: readonly unknown[] = "tools" in value && Array.isArray(value.tools) ? value.tools : CODEVALANCHE_STUDIO_PROJECT_KIND_TOOLS[kind]
  const used: readonly unknown[] = "used" in value && Array.isArray(value.used) ? value.used : []
  const kept = CODEVALANCHE_STUDIO_PROJECT_TOOLS.filter(tool => used.includes(tool))
  return { kind, tools: CODEVALANCHE_STUDIO_PROJECT_TOOLS.filter(tool => saved.includes(tool)), ...(kept.length ? { used: kept } : {}) }
}

let cache: { raw: string | null; setups: Setups } | null = null

function readAll(): Setups {
  if (typeof window === "undefined") return EMPTY
  let raw: string | null = null
  try { raw = window.localStorage.getItem(STORAGE_KEY) } catch { raw = null }
  if (cache && cache.raw === raw) return cache.setups
  const setups: Record<string, CodevalancheStudioProjectSetup> = {}
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {}
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [workspaceId, value] of Object.entries(parsed)) {
        const setup = readSetup(value)
        if (workspaceId && setup) setups[workspaceId] = setup
      }
    }
  } catch {
    // A value this build cannot read is "no kinds chosen".
    cache = { raw, setups: EMPTY }
    return EMPTY
  }
  cache = { raw, setups }
  return setups
}

/** `null` for a project that never chose: it looks the way projects always did. */
export function readCodevalancheStudioProjectSetup(workspaceId: string | null | undefined): CodevalancheStudioProjectSetup | null {
  return workspaceId ? readAll()[workspaceId] ?? null : null
}

/** Saves and reads back: `false` when the choice was not kept. */
export function writeCodevalancheStudioProjectSetup(workspaceId: string, setup: CodevalancheStudioProjectSetup): boolean {
  if (typeof window === "undefined" || !workspaceId) return false
  try {
    const next = codevalancheRendererRowsForWrite(window.localStorage, STORAGE_KEY)
    next[workspaceId] = setup
    const serialized = JSON.stringify(next)
    window.localStorage.setItem(STORAGE_KEY, serialized)
    if (window.localStorage.getItem(STORAGE_KEY) !== serialized) return false
    announceCodevalancheDurableRendererPreference(STORAGE_KEY, serialized)
  } catch { return false }
  window.dispatchEvent(new Event(KINDS_CHANGED))
  return true
}

function subscribe(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => { if (event.key === STORAGE_KEY) listener() }
  window.addEventListener(KINDS_CHANGED, listener)
  window.addEventListener("storage", onStorage)
  return () => { window.removeEventListener(KINDS_CHANGED, listener); window.removeEventListener("storage", onStorage) }
}

export function useCodevalancheStudioProjectSetup(workspaceId: string | null | undefined): CodevalancheStudioProjectSetup | null {
  const setups = useSyncExternalStore(subscribe, readAll, () => EMPTY)
  return workspaceId ? setups[workspaceId] ?? null : null
}
