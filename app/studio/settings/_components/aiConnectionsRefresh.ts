/** Refreshes the existing metadata projection, never starts another catalog owner. */
export async function refreshAiConnectionsInventory(input: {
  nativeAvailable: boolean
  readNative: () => Promise<{ ok: boolean; metadataState?: "current" | "pending" }>
  readModels: (options: { connectionsOnly: true }) => Promise<{ error: unknown; response: { configuredConnectionInventory?: unknown } }>
}): Promise<boolean> {
  let nativeCurrent = true
  if (input.nativeAvailable) {
    try { const result = await input.readNative(); nativeCurrent = result.ok && result.metadataState !== "pending" }
    catch { nativeCurrent = false }
  }
  try {
    const result = await input.readModels({ connectionsOnly: true })
    return nativeCurrent && result.error === null && !!result.response.configuredConnectionInventory
  } catch { return false }
}

/** Coalesces discovery work, including authentication arriving during an older cold poll. */
export function createAiConnectionsModelRefreshScheduler(input: { readFresh: () => Promise<unknown>; publishCurrent?: () => Promise<unknown>; finishCold: () => Promise<unknown> }) {
  let requested = false
  let pending: Promise<void> | null = null
  return (): Promise<void> => {
    requested = true
    if (pending) return pending
    pending = (async () => {
      do {
        requested = false
        await input.readFresh()
        // A later fast read may have overtaken the slow discovery's publisher ticket.
        // Read the now-computed canonical cache again; never replay an older payload.
        await input.publishCurrent?.()
        await input.finishCold()
      } while (requested)
    })().finally(() => { pending = null })
    return pending
  }
}
