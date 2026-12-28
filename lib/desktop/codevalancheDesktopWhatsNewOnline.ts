import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../client-runtime/codevalancheRouteRequest.ts"
import { compareCodevalancheDesktopReleaseVersions } from "./updates/codevalancheDesktopReleaseHistory.ts"
import type {
  CodevalancheDesktopWhatsNewCopy,
  CodevalancheDesktopWhatsNewNotes,
  CodevalancheDesktopWhatsNewSection,
} from "./codevalancheDesktopWhatsNew.ts"
import { onlineRequest } from "../generated/contracts/workspace-routes/desktop-information-routes.ts"
import { online200 } from "../generated/contracts/workspace-routes/desktop-information.ts"

/**
 * "What's new" read from codevalanche.com (25 Nov 2026), so a wording fix
 * needs no new build. The shell asks the site (the page may not reach the
 * internet itself) through `GET /api/codevalanche-desktop/whats-new-online`,
 * and the page calls it only while the What's new window is open. Anything
 * that fails, or a file without this version, keeps the installer's text:
 * nothing is shown about it. The text is shown as plain text only.
 */
export const CODEVALANCHE_DESKTOP_WHATS_NEW_ONLINE_PATH = onlineRequest.path

const LIMITS = onlineRequest.limits.scalars

function plain(value: string, max: number): string | null {
  const text = value.trim()
  // eslint-disable-next-line no-control-regex
  if (text.length === 0 || [...text].length > max || /[\u0000-\u001f\u007f-\u009f<>‪-‮⁦-⁩]/u.test(text)) return null
  return text
}

function section(record: CodevalancheDesktopWhatsNewSection): CodevalancheDesktopWhatsNewSection | null {
  const title = plain(record.title, LIMITS.title)
  const body = plain(record.body, LIMITS.body)
  if (!title || !body) return null
  if (record.detail === undefined) return { title, body }
  const detail = plain(record.detail, LIMITS.detail)
  return detail ? { title, body, detail } : null
}

function copy(record: CodevalancheDesktopWhatsNewCopy): CodevalancheDesktopWhatsNewCopy | null {
  const headline = plain(record.headline, LIMITS.headline)
  const summary = plain(record.summary, LIMITS.summary)
  if (!headline || !summary) return null
  if (record.sections.length === 0 || record.sections.length > onlineRequest.limits.sections) return null
  const sections = record.sections.map(section)
  return sections.every((entry) => entry !== null)
    ? { headline, summary, sections }
    : null
}

/** The shell's answer, checked again here; `[]` for anything off the shape. */
export function parseCodevalancheDesktopWhatsNewOnline(body: unknown): readonly CodevalancheDesktopWhatsNewNotes[] {
  const parsed = online200.safeParse(body)
  if (!parsed.success || parsed.data.notes.length > onlineRequest.limits.notes) return []
  const notes: CodevalancheDesktopWhatsNewNotes[] = []
  for (const entry of parsed.data.notes) {
    const en = copy(entry.copy.en)
    if (!en) return []
    const copies: Record<string, CodevalancheDesktopWhatsNewCopy> = { en }
    for (const [tag, value] of Object.entries(entry.copy)) {
      if (tag === "en") continue
      if (!value) return []
      const checked = copy(value)
      if (!checked) return []
      copies[tag] = checked
    }
    notes.push({ version: entry.version, copy: { ...copies, en } })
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
    const response = await fetchImpl(CODEVALANCHE_DESKTOP_WHATS_NEW_ONLINE_PATH, { method: onlineRequest.method, cache: "no-store", signal })
    if (!response.ok) return null
    return selectCodevalancheDesktopWhatsNewOnlineNotes(parseCodevalancheDesktopWhatsNewOnline(await response.json()), version)
  } catch {
    return null
  }
}
