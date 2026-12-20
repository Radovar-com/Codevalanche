import crypto from "node:crypto"
import { existsSync, realpathSync, readdirSync, lstatSync, unlinkSync } from "node:fs"
import { moveEntrySync } from "../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"
import { isCodevalancheRuntimePackId } from "./runtimePackDescriptor.ts"
import { readCodevalancheRuntimePackActivePointer, pointerPath } from "./runtimePackPointers.ts"
import { packFlights, packFlightId } from "./runtimePackFlight.ts"
import { removeOwnedRuntimePackTree } from "./runtimePackFilesystem.ts"

export function garbageCollectCodevalancheRuntimePacks(stateRoot: string, packId: string): { readonly ok: boolean; readonly code?: "runtime_pack_busy"; readonly removed?: readonly string[] } {
  const key = packFlightId(stateRoot, packId)
  if (packFlights.has(key)) return { ok: false, code: "runtime_pack_busy" }
  packFlights.add(key)
  try {
    const root = path.join(/*turbopackIgnore: true*/ stateRoot, "runtime-packs", "payloads")
    if (!path.isAbsolute(stateRoot) || !isCodevalancheRuntimePackId(packId) || !existsSync(/*turbopackIgnore: true*/ root) || realpathSync.native(/*turbopackIgnore: true*/ root) !== path.resolve(/*turbopackIgnore: true*/ root)) return { ok: true, removed: [] }
    const keep = new Set(["active", "previous"].flatMap(kind => {
      const pointer = readCodevalancheRuntimePackActivePointer(stateRoot, packId, kind as "active" | "previous")
      return pointer ? [path.resolve(/*turbopackIgnore: true*/ pointer.payloadRoot)] : []
    }))
    // An unreadable pointer is not permission to delete its selected payload.
    for (const kind of ["active", "previous"] as const) if (existsSync(/*turbopackIgnore: true*/ pointerPath(stateRoot, packId, kind))
      && !readCodevalancheRuntimePackActivePointer(stateRoot, packId, kind)) return { ok: true, removed: [] }
    const removed: string[] = []
    for (const name of readdirSync(/*turbopackIgnore: true*/ root)) {
      if (!new RegExp(`^${packId}-r[1-9][0-9]*$`, "u").test(name)) continue
      const candidate = path.join(/*turbopackIgnore: true*/ root, name)
      if (keep.has(path.resolve(/*turbopackIgnore: true*/ candidate)) || !lstatSync(/*turbopackIgnore: true*/ candidate).isDirectory() || lstatSync(/*turbopackIgnore: true*/ candidate).isSymbolicLink()) continue
      const trash = path.join(/*turbopackIgnore: true*/ root, `.trash-${crypto.randomUUID()}`)
      try {
        moveEntrySync(/*turbopackIgnore: true*/ candidate, /*turbopackIgnore: true*/ trash)
      } catch { continue }
      try {
        removeOwnedRuntimePackTree(trash, root)
        for (const suffix of [".manifest.json", ".manifest.json.sig"]) {
          const anchor = `${candidate}${suffix}`
          if (existsSync(/*turbopackIgnore: true*/ anchor) && lstatSync(/*turbopackIgnore: true*/ anchor).isFile() && !lstatSync(/*turbopackIgnore: true*/ anchor).isSymbolicLink()) unlinkSync(/*turbopackIgnore: true*/ anchor)
        }
        removed.push(name)
      } catch { /* a held or changed tree stays quarantined */ }
    }
    return { ok: true, removed }
  } finally { packFlights.delete(key) }
}
