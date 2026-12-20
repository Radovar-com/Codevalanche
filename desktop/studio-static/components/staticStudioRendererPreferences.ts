import { CODEVALANCHE_STUDIO_BOOT_GATE_LIMIT_MS } from '../../../app/studio/_components/boot/codevalancheStudioBootGateModel.ts'
import { normalizeStudioAppUiStateDocument } from '../../../lib/codevalanche/studio/studioUiStateDocument.ts'

export type StaticStudioPreferenceSubject = { readonly tenantId: string; readonly userId: string }
type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>

/** Shares the server's tolerant schema and closed preference allowlist. */
export function seedStaticStudioRendererPreferences(
  value: unknown,
  subject: StaticStudioPreferenceSubject,
  storage: PreferenceStorage,
): boolean {
  const document = normalizeStudioAppUiStateDocument(value)
  if (!document || document.tenantId !== subject.tenantId || document.userId !== subject.userId) return false
  let seeded = false
  try {
    for (const [key, preference] of Object.entries(document.rendererPreferences)) {
      if (typeof preference === 'string' && storage.getItem(key) === null) {
        storage.setItem(key, preference)
        seeded = true
      }
    }
  } catch {
    // As with the server seed, denied storage keeps the renderer's defaults.
  }
  return seeded
}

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
  const read = async (): Promise<unknown> => {
    try {
      if (controller.signal.aborted) return null
      const response = await (input.fetch ?? fetch)('/api/codevalanche/studio-ui-state', {
        method: 'GET', cache: 'no-store', credentials: 'same-origin', signal: controller.signal,
      })
      if (!response.ok || controller.signal.aborted) return null
      const payload: unknown = await response.json()
      if (controller.signal.aborted || !payload || typeof payload !== 'object') return null
      const answer = payload as { ok?: unknown; studioUiState?: unknown }
      return answer.ok === true ? answer.studioUiState ?? null : null
    } catch {
      return null
    }
  }
  try {
    return await Promise.race([read(), aborted])
  } finally {
    clearTimeout(deadline)
    input.signal.removeEventListener('abort', cancel)
  }
}
