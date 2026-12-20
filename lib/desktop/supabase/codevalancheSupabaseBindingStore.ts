// The Supabase folder bindings file and the in-memory state tied to it. The
// connector service clears it on disconnect without loading the Supabase
// client, which itself depends on the connector service for access tokens.
import { rm } from "node:fs/promises"
import path from "node:path"
import { withCodevalancheConnectorLock } from "../codevalancheDesktopConnectorStore.ts"

type BindingStoreDeps = Readonly<{ env?: NodeJS.ProcessEnv }>
export type SupabaseLocalResult = { profile: string; folder: string; revision: string; text: string; expires: number }

export function file(deps: BindingStoreDeps): string {
  const root = (deps.env ?? process.env).CODEVALANCHE_DESKTOP_USER_DATA_DIR
  if (!root || !path.isAbsolute(root)) throw new Error("supabase_storage_unavailable")
  return path.join(/*turbopackIgnore: true*/ root, "supabase-folders.json")
}
export const lock = <T>(deps: BindingStoreDeps, action: () => Promise<T>) =>
  withCodevalancheConnectorLock(`supabase:${file(deps)}`, action)
const EPOCHS = Symbol.for("codevalanche.supabase.connectionEpochs")
export function epochs(): Map<string, number> {
  const holder = globalThis as unknown as Record<symbol, Map<string, number>>
  return (holder[EPOCHS] ??= new Map())
}
function epoch(deps: BindingStoreDeps): number {
  return epochs().get(file(deps)) ?? 0
}
const RESULTS = Symbol.for("codevalanche.supabase.localResults")
export function results(): Map<string, SupabaseLocalResult> {
  const global = globalThis as unknown as Record<symbol, Map<string, SupabaseLocalResult>>
  return (global[RESULTS] ??= new Map())
}
export async function clearSupabaseBindings(deps: BindingStoreDeps = {}) {
  epochs().set(file(deps), epoch(deps) + 1)
  await lock(deps, async () => {
    await rm(file(deps), { force: true })
    for (const [id, r] of results()) if (r.profile === file(deps)) results().delete(id)
  })
}
