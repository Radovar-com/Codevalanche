import { announceCodevalancheDurableRendererPreference } from "../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import { codevalancheRendererRowsForWrite } from "../../../lib/ui/codevalancheRendererRowsForWrite.ts"
import { PROJECT_ICON_NAMES } from "../../../components/ui/icons/project-icon-data.ts"

/**
 * Project icons (Maintainer, 30 Oct 2026): a project can wear a Lucide icon, an
 * emoji or a one-to-two letter monogram, each icon and monogram in a colour
 * from one palette. Kept like the pinned projects: this window's
 * `localStorage`, mirrored to the durable renderer preferences so a restart
 * keeps it. A project with no entry shows the folder it always showed.
 */
const CODEVALANCHE_STUDIO_PROJECT_ICONS_STORAGE_KEY = "codevalanche-studio:project-icons:v1"
const CHANGE_EVENT = "codevalanche:project-icons-changed"

/** Keep each mission's icon separate from the containing project. */
export function codevalancheStudioMissionIconKey(workspaceId: string, conversationId: string): string {
  return JSON.stringify(["mission", workspaceId, conversationId])
}

/** The picker's palette, in its order. Colour values, not words: nothing here is read aloud. */
export const CODEVALANCHE_STUDIO_DEFAULT_PROJECT_ICON_COLOR = "#3b82f6"

export const CODEVALANCHE_STUDIO_PROJECT_ICON_COLORS = [
  "#6b7280", "#ef4444", "#f97316", "#f59e0b", "#eab308", "#84cc16", "#22c55e", "#10b981", "#14b8a6",
  "#06b6d4", "#0ea5e9", CODEVALANCHE_STUDIO_DEFAULT_PROJECT_ICON_COLOR, "#6366f1", "#8b5cf6", "#a855f7", "#d946ef", "#ec4899", "#f43f5e",
] as const
export type CodevalancheStudioProjectIconColor = (typeof CODEVALANCHE_STUDIO_PROJECT_ICON_COLORS)[number]

/** The Lucide icons the picker offers, by their kebab-case names. */
export const CODEVALANCHE_STUDIO_PROJECT_ICON_NAMES = [
  "folder-code", "code", "terminal", "globe", "server", "database", "bot", "sparkles", "smartphone", "monitor",
  "cloud-cog", "box", "book-open", "flask-conical", "shield-check", "rocket", "gamepad-2", "music", "image", "shopping-bag",
  "git-branch", "workflow", "wrench", "layers", "briefcase", "building-2", "heart", "star", "zap", "palette",
  "camera", "map", "landmark", "graduation-cap", "wallet", "chart-line", "cpu", "puzzle", "leaf", "flame",
] as const
/** Every icon name in the installed Lucide catalog, including its supported aliases. */
export const CODEVALANCHE_STUDIO_ALL_PROJECT_ICON_NAMES: readonly string[] = PROJECT_ICON_NAMES
const allLucideNames = new Set(CODEVALANCHE_STUDIO_ALL_PROJECT_ICON_NAMES)
export type CodevalancheStudioProjectIconName = string

export const CODEVALANCHE_STUDIO_PROJECT_EMOJIS = [
  "💻", "🛠️", "🚀", "🤖", "✨", "⚡", "🌐", "📱", "🖥️", "⌨️",
  "⚙️", "🗄️", "☁️", "📦", "📚", "🧪", "🔒", "🎮", "🎵", "🎬",
  "🖼️", "🛍️", "🔥", "💡", "🧩", "📊", "🧠", "🦄", "🐙", "🌱",
] as const

export type CodevalancheStudioProjectIcon =
  | { kind: "icon"; name: CodevalancheStudioProjectIconName; color: CodevalancheStudioProjectIconColor }
  | { kind: "emoji"; emoji: string }
  | { kind: "monogram"; letters: string; color: CodevalancheStudioProjectIconColor }

const isColor = (value: unknown): value is CodevalancheStudioProjectIconColor =>
  typeof value === "string" && (CODEVALANCHE_STUDIO_PROJECT_ICON_COLORS as readonly string[]).includes(value)

/** One or two letters or digits, in any script, upper-cased where the script has case. */
export function normalizeCodevalancheStudioProjectMonogram(value: string): string {
  return Array.from(value.normalize("NFC").replace(/[^\p{L}\p{N}]/gu, "")).slice(0, 2).join("").toLocaleUpperCase()
}

/** A single emoji (one grapheme with at least one pictographic code point), or null. */
export function normalizeCodevalancheStudioProjectEmoji(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed || !/\p{Extended_Pictographic}/u.test(trimmed)) return null
  const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null
  const first = segmenter ? segmenter.segment(trimmed)[Symbol.iterator]().next().value?.segment ?? null : Array.from(trimmed)[0]
  return first && /\p{Extended_Pictographic}/u.test(first) && first.length <= 16 ? first : null
}

export function sanitizeCodevalancheStudioProjectIcon(value: unknown): CodevalancheStudioProjectIcon | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.kind === "icon" && isColor(record.color)
    && typeof record.name === "string" && allLucideNames.has(record.name)) {
    return { kind: "icon", name: record.name as CodevalancheStudioProjectIconName, color: record.color }
  }
  if (record.kind === "emoji" && typeof record.emoji === "string") {
    const emoji = normalizeCodevalancheStudioProjectEmoji(record.emoji)
    return emoji ? { kind: "emoji", emoji } : null
  }
  if (record.kind === "monogram" && typeof record.letters === "string" && isColor(record.color)) {
    const letters = normalizeCodevalancheStudioProjectMonogram(record.letters)
    return letters ? { kind: "monogram", letters, color: record.color } : null
  }
  return null
}

let cache: { raw: string | null; icons: Readonly<Record<string, CodevalancheStudioProjectIcon>> } | null = null

export function readCodevalancheStudioProjectIcons(): Readonly<Record<string, CodevalancheStudioProjectIcon>> {
  if (typeof window === "undefined") return EMPTY
  let raw: string | null = null
  try { raw = window.localStorage.getItem(CODEVALANCHE_STUDIO_PROJECT_ICONS_STORAGE_KEY) } catch { raw = null }
  if (cache && cache.raw === raw) return cache.icons
  const icons: Record<string, CodevalancheStudioProjectIcon> = {}
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {}
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [workspaceId, value] of Object.entries(parsed)) {
        const icon = sanitizeCodevalancheStudioProjectIcon(value)
        if (workspaceId && icon) icons[workspaceId] = icon
      }
    }
  } catch { /* A value this build cannot read is "no custom icons". */ }
  cache = { raw, icons }
  return icons
}
const EMPTY: Readonly<Record<string, CodevalancheStudioProjectIcon>> = Object.freeze({})

/** `null` returns the project to its automatic folder icon. */
export function writeCodevalancheStudioProjectIcon(workspaceId: string, icon: CodevalancheStudioProjectIcon | null): boolean {
  if (typeof window === "undefined" || !workspaceId) return false
  let next: Record<string, unknown>
  try { next = codevalancheRendererRowsForWrite(window.localStorage, CODEVALANCHE_STUDIO_PROJECT_ICONS_STORAGE_KEY) } catch { return false }
  if (icon) next[workspaceId] = icon
  else delete next[workspaceId]
  const serialized = JSON.stringify(next)
  try {
    window.localStorage.setItem(CODEVALANCHE_STUDIO_PROJECT_ICONS_STORAGE_KEY, serialized)
    if (window.localStorage.getItem(CODEVALANCHE_STUDIO_PROJECT_ICONS_STORAGE_KEY) !== serialized) return false
  } catch { return false }
  announceCodevalancheDurableRendererPreference(CODEVALANCHE_STUDIO_PROJECT_ICONS_STORAGE_KEY, serialized)
  window.dispatchEvent(new Event(CHANGE_EVENT))
  return true
}

export function subscribeCodevalancheStudioProjectIcons(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const onStorage = (event: StorageEvent) => { if (event.key === CODEVALANCHE_STUDIO_PROJECT_ICONS_STORAGE_KEY) listener() }
  window.addEventListener(CHANGE_EVENT, listener)
  window.addEventListener("storage", onStorage)
  return () => { window.removeEventListener(CHANGE_EVENT, listener); window.removeEventListener("storage", onStorage) }
}

export function readCodevalancheStudioProjectIconsServerSnapshot(): Readonly<Record<string, CodevalancheStudioProjectIcon>> {
  return EMPTY
}

function channel(value: number): number {
  const c = value / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function luminance(rgb: readonly [number, number, number]): number {
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2])
}

/** WCAG contrast of white letters on this colour. */
export function codevalancheStudioWhiteContrast(rgb: readonly [number, number, number]): number {
  return 1.05 / (luminance(rgb) + 0.05)
}

/**
 * A monogram's square and letters (Maintainer, 22 Nov 2026: "CR" in blue on a dark
 * blue tint was unreadable, worst in dark mode). The square is the chosen colour
 * itself, deepened only as far as white letters need for WCAG AA (4.5:1), so it
 * reads the same on the light and the dark themes and keeps its hue.
 */
export function codevalancheStudioMonogramPaint(color: string): { backgroundColor: string; color: string } {
  const hex = /^#([0-9a-f]{6})$/iu.exec(color)?.[1]
  if (!hex) return { backgroundColor: "var(--cv-surface-hover)", color: "var(--cv-fg)" }
  const base = [0, 2, 4].map(i => Number.parseInt(hex.slice(i, i + 2), 16)) as [number, number, number]
  let rgb = base
  for (let step = 0; step <= 20 && codevalancheStudioWhiteContrast(rgb) < 4.6; step++) {
    const keep = 1 - step * 0.04
    rgb = base.map(v => Math.round(v * keep)) as [number, number, number]
  }
  const out = `#${rgb.map(v => v.toString(16).padStart(2, "0")).join("")}`
  return { backgroundColor: out, color: "#ffffff" }
}
