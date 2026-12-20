import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../client-runtime/codevalancheRouteRequest.ts"
import { compareCodevalancheDesktopReleaseVersions } from "./updates/codevalancheDesktopReleaseHistory.ts"
import type {
  CodevalancheDesktopWhatsNewCopy,
  CodevalancheDesktopWhatsNewNotes,
  CodevalancheDesktopWhatsNewSection,
} from "./codevalancheDesktopWhatsNew.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"

/**
 * "What's new" read from codevalanche.com (25 Nov 2026), so a wording fix
 * needs no new build. The shell asks the site (the page may not reach the
 * internet itself) through `GET /api/codevalanche-desktop/whats-new-online`,
 * and the page calls it only while the What's new window is open. Anything
 * that fails, or a file without this version, keeps the installer's text:
 * nothing is shown about it. The text is shown as plain text only.
 */
export const CODEVALANCHE_DESKTOP_WHATS_NEW_ONLINE_PATH = codevalancheRoutePath("/api/codevalanche-desktop/whats-new-online")

const LIMITS = { headline: 120, summary: 240, title: 80, body: 400, detail: 600, sections: 8 } as const

function plain(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null
  const text = value.trim()
  // eslint-disable-next-line no-control-regex
  if (text.length === 0 || [...text].length > max || /[\u0000-\u001f\u007f-\u009f<>‪-‮⁦-⁩]/u.test(text)) return null
  return text
}

function section(value: unknown): CodevalancheDesktopWhatsNewSection | null {
  if (!value || typeof value !== "object") return null
  const record = value as Record<string, unknown>
  const title = plain(record.title, LIMITS.title)
  const body = plain(record.body, LIMITS.body)
  if (!title || !body) return null
  if (record.detail === undefined) return { title, body }
  const detail = plain(record.detail, LIMITS.detail)
  return detail ? { title, body, detail } : null
}

function copy(value: unknown): CodevalancheDesktopWhatsNewCopy | null {
  if (!value || typeof value !== "object") return null
  const record = value as Record<string, unknown>
  const headline = plain(record.headline, LIMITS.headline)
  const summary = plain(record.summary, LIMITS.summary)
  if (!headline || !summary || !Array.isArray(record.sections)) return null
  if (record.sections.length === 0 || record.sections.length > LIMITS.sections) return null
  const sections = record.sections.map(section)
  return sections.every((entry) => entry !== null)
    ? { headline, summary, sections: sections as CodevalancheDesktopWhatsNewSection[] }
    : null
}

/** The shell's answer, checked again here; `[]` for anything off the shape. */
export function parseCodevalancheDesktopWhatsNewOnline(body: unknown): readonly CodevalancheDesktopWhatsNewNotes[] {
  if (!body || typeof body !== "object") return []
  const record = body as Record<string, unknown>
  if (record.ok !== true || !Array.isArray(record.notes)) return []
  const notes: CodevalancheDesktopWhatsNewNotes[] = []
  for (const raw of record.notes) {
    if (!raw || typeof raw !== "object") return []
    const entry = raw as Record<string, unknown>
    if (typeof entry.version !== "string" || !entry.copy || typeof entry.copy !== "object") return []
    const copies: Record<string, CodevalancheDesktopWhatsNewCopy> = {}
    for (const [tag, value] of Object.entries(entry.copy as Record<string, unknown>)) {
      const checked = copy(value)
      if (!checked) return []
      copies[tag] = checked
    }
    if (!copies.en) return []
    notes.push({ version: entry.version, copy: copies as CodevalancheDesktopWhatsNewNotes["copy"] })
  }
  return notes
}

/** The site's notes for exactly this version, or `null` (keep the bundled text). */
export function selectCodevalancheDesktopWhatsNewOnlineNotes(
  notes: readonly CodevalancheDesktopWhatsNewNotes[],
  version: string,
): CodevalancheDesktopWhatsNewNotes | null {
  // The app names a test build 1.1.75+3; the site writes it as people read it, 1.1.75.3.
  const same = (left: string) => left.replace("+", ".")
  return notes.find((entry) => compareCodevalancheDesktopReleaseVersions(same(entry.version), same(version)) === 0) ?? null
}

const fetchOnlineNotes = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

/** One request, only when asked; never throws, `null` on any failure. */
export async function fetchCodevalancheDesktopWhatsNewOnline(
  version: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetchOnlineNotes,
): Promise<CodevalancheDesktopWhatsNewNotes | null> {
  try {
    const response = await fetchImpl(CODEVALANCHE_DESKTOP_WHATS_NEW_ONLINE_PATH, { cache: "no-store", signal })
    if (!response.ok) return null
    return selectCodevalancheDesktopWhatsNewOnlineNotes(parseCodevalancheDesktopWhatsNewOnline(await response.json()), version)
  } catch {
    return null
  }
}
