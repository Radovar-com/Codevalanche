import { announceCodevalancheDurableRendererPreference } from '../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts'
import { sanitizeStudioAppearance, type StudioVisual } from './codevalancheStudioVisualAppearance.ts'

const KEY = 'codevalanche-studio:visual-appearance:v1'
const EVENT = 'codevalanche:visual-appearance-change'
export type VisualAppearanceState = {
  covers: Record<string, StudioVisual>
  projects: Record<string, StudioVisual>
  conversations: Record<string, StudioVisual>
}
const EMPTY: VisualAppearanceState = { covers: {}, projects: {}, conversations: {} }
let cachedRaw: string | null | undefined
let cached: VisualAppearanceState = EMPTY

export const visualConversationKey = (workspace: string, conversation: string) => JSON.stringify([workspace, conversation])

export function readVisualAppearance(): VisualAppearanceState {
  if (typeof window === 'undefined') return EMPTY
  let raw: string | null = null
  try { raw = localStorage.getItem(KEY) } catch { return cached }
  if (cachedRaw === raw) return cached
  const result: VisualAppearanceState = { covers: {}, projects: {}, conversations: {} }
  try {
    const parsed = JSON.parse(raw || '{}') as Record<string, unknown>
    for (const group of ['covers', 'projects', 'conversations'] as const) {
      const values = parsed[group]
      if (!values || typeof values !== 'object' || Array.isArray(values)) continue
      for (const [key, value] of Object.entries(values)) {
        const visual = sanitizeStudioAppearance(value)
        if (key && key.length <= 450 && visual) result[group][key] = visual
      }
    }
  } catch { /* A corrupt preference returns to the default. */ }
  cachedRaw = raw; cached = result; return result
}

export const readVisualAppearanceServer = () => EMPTY

export function subscribeVisualAppearance(fn: () => void) {
  window.addEventListener(EVENT, fn); window.addEventListener('storage', fn)
  return () => { window.removeEventListener(EVENT, fn); window.removeEventListener('storage', fn) }
}

function persistVisualAppearance(next: VisualAppearanceState): boolean {
  const raw = JSON.stringify(next)
  if (raw.length > 32000) return false
  try { localStorage.setItem(KEY, raw) } catch { return false }
  announceCodevalancheDurableRendererPreference(KEY, raw)
  window.dispatchEvent(new Event(EVENT))
  return true
}

export function writeVisualAppearance(group: 'covers' | 'projects' | 'conversations', key: string, value: StudioVisual | null): boolean {
  const current = readVisualAppearance()
  const entries = { ...current[group] }
  if (value) entries[key] = value; else delete entries[key]
  return persistVisualAppearance({ ...current, [group]: entries })
}
