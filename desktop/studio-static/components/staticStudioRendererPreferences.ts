import { CODEVALANCHE_STUDIO_BOOT_GATE_LIMIT_MS } from '../../../app/studio/_components/boot/codevalancheStudioBootGateModel.ts'
import { adoptStudioUiStateCache } from '../../../app/studio/_components/containers/studioUiStateCacheOwner.ts'
import { normalizeStudioAppUiStateDocument } from '../../../lib/codevalanche/studio/studioUiStateDocument.ts'
import type { CodevalancheAccountSubject } from '../../../lib/codevalanche/session/sessionTypes.ts'

export type StaticStudioPreferenceSubject = CodevalancheAccountSubject
type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** Shares the server's tolerant schema and closed preference allowlist. */
export function seedStaticStudioRendererPreferences(
  value: unknown,
  subject: StaticStudioPreferenceSubject,
  storage: PreferenceStorage,
  soleLocalIdentity = false,
): boolean {
  const read = normalizeStudioAppUiStateDocument(value)
  const document = read && read.tenantId === subject.tenantId && read.userId === subject.userId ? read : null
  let seeded = false
  try {
    // Another account's rows leave the cache before anything is seeded into it.
    adoptStudioUiStateCache(document, subject, storage, soleLocalIdentity)
    if (!document) return false
    for (const [key, preference] of Object.entries(document.rendererPreferences)) {
      if (typeof preference === 'string' && storage.getItem(key) === null) {
        storage.setItem(key, preference)
        seeded = true
      }
    }
  } catch {
    // As with the server seed, denied storage keeps the renderer's defaults:
    // what was written before the refusal stays, and nothing else is tried.
    return seeded
  }
  return seeded
}

/** The desktop's own route can refuse for a moment while it starts; one more read costs less than a session's changes. */
const RETRY_AFTER_MS = 250

export async function readStaticStudioRendererPreferences(input: {
  readonly signal: AbortSignal
  readonly fetch?: typeof fetch
  readonly deadlineMs?: number
}): Promise<unknown> {
  const controller = new AbortController()
  const cancel = () => controller.abort(input.signal.reason)
  input.signal.addEventListener('abort', cancel, { once: true })
  if (input.signal.aborted) cancel()
  const aborted = new Promise<null>(resolve => {
    if (controller.signal.aborted) resolve(null)
    else controller.signal.addEventListener('abort', () => resolve(null), { once: true })
  })
  const deadline = setTimeout(() => controller.abort(), input.deadlineMs ?? CODEVALANCHE_STUDIO_BOOT_GATE_LIMIT_MS)
  const read = async (retry: boolean): Promise<unknown> => {
    const again = async () => {
      if (!retry) return null
      await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS))
      return read(false)
    }
    try {
      if (controller.signal.aborted) return null
      const response = await (input.fetch ?? fetch)('/api/codevalanche/studio-ui-state', {
        method: 'GET', cache: 'no-store', credentials: 'same-origin', signal: controller.signal,
      })
      if (response.status >= 500 && !controller.signal.aborted) return again()
      if (!response.ok || controller.signal.aborted) return null
      const payload: unknown = await response.json()
      if (controller.signal.aborted || !payload || typeof payload !== 'object') return null
      const answer = payload as { ok?: unknown; studioUiState?: unknown }
      return answer.ok === true ? answer.studioUiState ?? null : null
    } catch {
      return again()
    }
  }
  try {
    return await Promise.race([read(true), aborted])
  } finally {
    clearTimeout(deadline)
    input.signal.removeEventListener('abort', cancel)
  }
}
