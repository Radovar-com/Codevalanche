import {
  describeCodevalancheProfileProvider,
  normalizeCodevalancheProfileIdentity,
  resolveCodevalancheProfileAvatar,
  type CodevalancheProfileIdentity,
  type CodevalancheProfileSnapshot,
} from "../../_components/codevalancheProfileSettingsModel.ts"
import type { CodevalancheProfileTopProvider } from "../../../../lib/ai-usage/codevalancheProfileStats.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { translateCodevalancheSettings as settingsT } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"

export const CODEVALANCHE_PROFILE_SHARE_CARD_WIDTH = 860
export const CODEVALANCHE_PROFILE_SHARE_CARD_HEIGHT = 440
export const CODEVALANCHE_PROFILE_SHARE_CARD_HEATMAP_DAYS = 183

/**
 * The ONE palette of the share card, shared by both render paths.
 *
 * The card has two renderers that must agree: the React preview in
 * CodevalancheProfileShareDialog.tsx (what the user looks at) and
 * `drawCodevalancheProfileShareCard` below (what `renderCodevalancheProfileSharePng`
 * rasterises and the user posts publicly). They used to carry two private copies
 * of the same literals, so repainting one silently made the preview stop
 * predicting the saved file. Every colour BOTH paths draw lives here now, and
 * neither path may hold a colour literal of its own.
 *
 * The card is a FIXED light surface — a PNG for social posts — so it must not
 * read theme variables and these are deliberately literal hexes.
 *
 * Brand purple is #6C5CFF (BRAND-SPEC-20260905 section 1). The heatmap ramp is
 * tints and shades of that one hue with the brand itself at level 3, replacing a
 * violet/fuchsia ramp (#D8B4FE #C084FC #A855F7 #7E22CE) that was a second accent
 * on the most public surface the product emits. Measured against the white card:
 * 1.23 / 1.78 / 2.68 / 4.55 / 7.41, adjacent steps 1.44 / 1.51 / 1.70 / 1.63 —
 * at least the separation of the ramp it replaces (1.43 / 1.49 / 1.50 / 1.76).
 */
export const CODEVALANCHE_PROFILE_SHARE_BRAND_PURPLE = "#6C5CFF"

export const CODEVALANCHE_PROFILE_SHARE_HEATMAP_COLORS = [
  "#E2E8F0",
  "#C1BBFF",
  "#9B90FF",
  CODEVALANCHE_PROFILE_SHARE_BRAND_PURPLE,
  "#4F43B9",
] as const

/** Fill for an avatar whose colour token does not resolve. */
export const CODEVALANCHE_PROFILE_SHARE_AVATAR_FALLBACK = CODEVALANCHE_PROFILE_SHARE_BRAND_PURPLE

/** Fill for the "no top provider yet" dot. */
export const CODEVALANCHE_PROFILE_SHARE_PROVIDER_EMPTY = "#CBD5E1"

export type CodevalancheProfileShareCardData = {
  readonly brand: "Codevalanche"
  readonly identity: {
    readonly displayName: string
    readonly handle: string
    readonly initials: string
    readonly avatarColorToken: string
    readonly avatarImageDataUrl: string | null
  }
  readonly stats: {
    readonly lifetimeTokens: number | null
    readonly peakDayTokens: number | null
    readonly currentStreakDays: number | null
    readonly longestStreakDays: number | null
  }
  readonly heatmap: readonly {
    readonly date: string
    readonly tokens: number
    readonly runs: number
  }[]
  readonly topProvider: {
    readonly driverId: string
    readonly label: string
    readonly percent: number | null
  } | null
}

export type CodevalancheProfileShareProjectionInput = {
  readonly identity?: CodevalancheProfileIdentity | null
  readonly snapshot: CodevalancheProfileSnapshot
  readonly peakDayTokens?: number | null
  readonly topProvider?: CodevalancheProfileTopProvider | null
}

export type CodevalancheProfileShareTarget = "x" | "linkedin" | "reddit"
export type CodevalancheProfileShareCopyResult = "copied" | "unavailable" | "failed"

// The app repository is private (moved to Radovar-com, 18 Oct 2026); a shared
// post links the public product site instead.
const CODEVALANCHE_PROFILE_SHARE_URL = "https://codevalanche.com"
function codevalancheProfileShareText(): string {
  return settingsT("settings.profileShare.postText")
}

function finiteNonNegative(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : null
}

function localCodevalancheProfileAvatarDataUrl(value: string): string | null {
  return /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/i.test(value) ? value : null
}

export function createCodevalancheProfileShareCardData(
  input: CodevalancheProfileShareProjectionInput,
): CodevalancheProfileShareCardData {
  const identity = normalizeCodevalancheProfileIdentity(input.identity)
  const avatar = resolveCodevalancheProfileAvatar(identity)
  const ready = input.snapshot.kind === "ready" ? input.snapshot : null
  const full = ready?.stage === "full" ? ready : null
  const topProvider = input.topProvider
    ? {
        driverId: input.topProvider.driverId,
        label: describeCodevalancheProfileProvider(input.topProvider.driverId).label,
        percent: finiteNonNegative(input.topProvider.percentOfTokens),
      }
    : null

  return {
    brand: "Codevalanche",
    identity: {
      displayName: identity.displayName,
      handle: identity.handle,
      initials: avatar.initials,
      avatarColorToken: avatar.colorToken,
      avatarImageDataUrl: localCodevalancheProfileAvatarDataUrl(avatar.imageUrl),
    },
    stats: {
      lifetimeTokens: finiteNonNegative(full?.stats.totalTokens),
      peakDayTokens: finiteNonNegative(input.peakDayTokens),
      currentStreakDays: finiteNonNegative(ready?.stats.currentStreakDays),
      longestStreakDays: finiteNonNegative(ready?.stats.longestStreakDays),
    },
    heatmap: (full?.heatmap ?? []).slice(-CODEVALANCHE_PROFILE_SHARE_CARD_HEATMAP_DAYS).map((cell) => ({
      date: cell.date,
      tokens: Math.max(0, Number.isFinite(cell.tokens) ? cell.tokens : 0),
      runs: Math.max(0, Number.isFinite(cell.runs) ? cell.runs : 0),
    })),
    topProvider,
  }
}

export function codevalancheProfileShareIntentUrl(target: CodevalancheProfileShareTarget): string {
  switch (target) {
    case "x":
      return `https://x.com/intent/tweet?text=${encodeURIComponent(codevalancheProfileShareText())}`
    case "linkedin":
      return `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(CODEVALANCHE_PROFILE_SHARE_URL)}`
    case "reddit":
      return `https://www.reddit.com/submit?url=${encodeURIComponent(CODEVALANCHE_PROFILE_SHARE_URL)}&title=${encodeURIComponent(settingsT("settings.profileShare.redditTitle"))}`
  }
}

type CodevalancheProfileShareExternalEnvironment = {
  readonly openExternal?: ((url: string) => Promise<{ readonly ok?: boolean } | unknown>) | null
  readonly openWindow?: ((url: string, target: string, features: string) => unknown) | null
}

function readCodevalancheProfileShareExternalEnvironment(): CodevalancheProfileShareExternalEnvironment {
  if (typeof window === "undefined") return { openExternal: null, openWindow: null }
  const desktop = (window as typeof window & {
    codevalancheDesktop?: {
      openExternal?: (url: string) => Promise<{ readonly ok?: boolean } | unknown>
    }
  }).codevalancheDesktop
  return {
    openExternal: typeof desktop?.openExternal === "function"
      ? desktop.openExternal.bind(desktop)
      : null,
    openWindow: window.open.bind(window),
  }
}

export async function openCodevalancheProfileShareIntent(
  target: CodevalancheProfileShareTarget,
  environment: CodevalancheProfileShareExternalEnvironment = readCodevalancheProfileShareExternalEnvironment(),
): Promise<boolean> {
  const url = codevalancheProfileShareIntentUrl(target)
  if (environment.openExternal) {
    try {
      const result = await environment.openExternal(url)
      if (typeof result !== "object" || result === null || !("ok" in result) || result.ok === true) {
        return true
      }
    } catch {
      // The explicit browser fallback below is still safe: every URL is built
      // locally by codevalancheProfileShareIntentUrl, never supplied by the profile.
    }
  }
  return environment.openWindow?.(url, "_blank", "noopener,noreferrer") != null
}

type CodevalancheClipboardItemConstructor = new (items: Record<string, Blob>) => unknown

type CodevalancheProfileShareClipboardEnvironment = {
  readonly ClipboardItemCtor?: CodevalancheClipboardItemConstructor | null
  readonly write?: ((items: unknown[]) => Promise<void>) | null
}

function readCodevalancheProfileShareClipboardEnvironment(): CodevalancheProfileShareClipboardEnvironment {
  if (typeof navigator === "undefined") return { ClipboardItemCtor: null, write: null }
  return {
    ClipboardItemCtor: typeof ClipboardItem === "undefined" ? null : ClipboardItem,
    write: typeof navigator.clipboard?.write === "function"
      ? navigator.clipboard.write.bind(navigator.clipboard) as unknown as (items: unknown[]) => Promise<void>
      : null,
  }
}

export async function copyCodevalancheProfileSharePng(
  blob: Blob,
  environment: CodevalancheProfileShareClipboardEnvironment = readCodevalancheProfileShareClipboardEnvironment(),
): Promise<CodevalancheProfileShareCopyResult> {
  if (!environment.ClipboardItemCtor || !environment.write) return "unavailable"
  try {
    const item = new environment.ClipboardItemCtor({ "image/png": blob })
    await environment.write([item])
    return "copied"
  } catch {
    return "failed"
  }
}

type CodevalancheProfileShareDownloadEnvironment = {
  readonly createObjectURL: (blob: Blob) => string
  readonly revokeObjectURL: (url: string) => void
  readonly clickDownload: (url: string, filename: string) => void
}

function readCodevalancheProfileShareDownloadEnvironment(): CodevalancheProfileShareDownloadEnvironment | null {
  if (typeof document === "undefined" || typeof URL === "undefined") return null
  return {
    createObjectURL: URL.createObjectURL.bind(URL),
    revokeObjectURL: URL.revokeObjectURL.bind(URL),
    clickDownload: (url, filename) => {
      const anchor = document.createElement("a")
      anchor.href = url
      anchor.download = filename
      anchor.rel = "noopener"
      anchor.click()
    },
  }
}

export function downloadCodevalancheProfileSharePng(
  blob: Blob,
  filename: string,
  environment: CodevalancheProfileShareDownloadEnvironment | null = readCodevalancheProfileShareDownloadEnvironment(),
): boolean {
  if (!environment) return false
  let objectUrl = ""
  try {
    objectUrl = environment.createObjectURL(blob)
    environment.clickDownload(objectUrl, filename)
    return true
  } catch {
    return false
  } finally {
    if (objectUrl) environment.revokeObjectURL(objectUrl)
  }
}

export function codevalancheProfileShareFilename(today?: string): string {
  const safeDate = typeof today === "string" && /^\d{4}-\d{2}-\d{2}$/.test(today)
    ? today
    : new Date().toISOString().slice(0, 10)
  return `codevalanche-stats-${safeDate}.png`
}

type CodevalancheProfileShareCanvasOptions = {
  readonly createCanvas?: () => HTMLCanvasElement
  readonly resolveAvatarColor?: (token: string) => string
  readonly loadLocalImage?: (dataUrl: string) => Promise<CanvasImageSource | null>
}

function createCodevalancheProfileShareCanvas(): HTMLCanvasElement {
  return document.createElement("canvas")
}

function resolveCodevalancheProfileShareAvatarColor(token: string): string {
  if (typeof document === "undefined") return CODEVALANCHE_PROFILE_SHARE_AVATAR_FALLBACK
  const resolved = getComputedStyle(document.documentElement).getPropertyValue(token).trim()
  return resolved || CODEVALANCHE_PROFILE_SHARE_AVATAR_FALLBACK
}

async function loadCodevalancheProfileShareLocalImage(dataUrl: string): Promise<CanvasImageSource | null> {
  if (!dataUrl.startsWith("data:image/") || typeof Image === "undefined") return null
  return new Promise((resolve) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => resolve(null)
    image.src = dataUrl
  })
}

export function formatCodevalancheProfileShareCount(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—"
  const safe = Math.max(0, value)
  if (Math.round(safe) < 1_000) return `${Math.round(safe)}`
  // The unit is picked after rounding, as on the Profile page: 999_960 reads "1m", never "1000k".
  for (const [threshold, unit] of [[1_000, "k"], [1_000_000, "m"]] as const) {
    const scaled = Math.round((safe / threshold) * 10) / 10
    if (scaled < 1_000) return `${scaled}${unit}`
  }
  return `${Math.round((safe / 1_000_000_000) * 10) / 10}b`
}

export function codevalancheProfileShareTileLabels() {
  return {
    lifetime: studioT("studio.profile.lifetimeTokens"),
    peakDay: studioT("studio.profile.peakDay"),
    currentStreak: studioT("studio.profile.currentStreak"),
    longestStreak: studioT("studio.profile.longestStreak"),
  }
}

export function formatCodevalancheProfileShareDays(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—"
  const days = Math.max(0, Math.round(value))
  return settingsT("settings.profileShare.dayCount", { count: days })
}

const CODEVALANCHE_PROFILE_SHARE_PROVIDER_BADGE_COLORS = [
  "#f97316",
  CODEVALANCHE_PROFILE_SHARE_BRAND_PURPLE,
  "#2563eb",
  "#0891b2",
  "#059669",
] as const

export function codevalancheProfileShareProviderBadgeColor(driverId: string): string {
  let hash = 0
  for (let index = 0; index < driverId.length; index += 1) {
    hash = (Math.imul(hash, 31) + driverId.charCodeAt(index)) >>> 0
  }
  return CODEVALANCHE_PROFILE_SHARE_PROVIDER_BADGE_COLORS[
    hash % CODEVALANCHE_PROFILE_SHARE_PROVIDER_BADGE_COLORS.length
  ]!
}

export function codevalancheProfileShareHeatmapLevel(
  activity: number,
  maxActivity: number,
): 0 | 1 | 2 | 3 | 4 {
  if (!(activity > 0) || !(maxActivity > 0)) return 0
  const ratio = activity / maxActivity
  if (ratio <= 0.25) return 1
  if (ratio <= 0.5) return 2
  if (ratio <= 0.75) return 3
  return 4
}

function drawCodevalancheProfileShareText(
  context: CanvasRenderingContext2D,
  value: string,
  x: number,
  y: number,
  maxWidth: number,
  /** Always drawn whole after the text, which gives up the room for it. */
  suffix = "",
): void {
  if (context.measureText(value + suffix).width <= maxWidth) {
    context.fillText(value + suffix, x, y)
    return
  }
  let truncated = value
  while (truncated.length > 1 && context.measureText(`${truncated}…${suffix}`).width > maxWidth) {
    truncated = truncated.slice(0, -1)
  }
  context.fillText(`${truncated}…${suffix}`, x, y)
}

function drawCodevalancheProfileShareCard(
  context: CanvasRenderingContext2D,
  data: CodevalancheProfileShareCardData,
  avatarColor: string,
  avatarImage: CanvasImageSource | null,
): void {
  context.fillStyle = "#ffffff"
  context.fillRect(0, 0, CODEVALANCHE_PROFILE_SHARE_CARD_WIDTH, CODEVALANCHE_PROFILE_SHARE_CARD_HEIGHT)

  context.save()
  context.beginPath()
  context.arc(82, 80, 32, 0, Math.PI * 2)
  context.clip()
  context.fillStyle = avatarColor
  context.fillRect(50, 48, 64, 64)
  if (avatarImage) context.drawImage(avatarImage, 50, 48, 64, 64)
  context.restore()
  if (!avatarImage) {
    context.fillStyle = "#ffffff"
    context.font = "600 18px system-ui, sans-serif"
    context.textAlign = "center"
    context.textBaseline = "middle"
    context.fillText(data.identity.initials, 82, 81)
  }

  context.textAlign = "left"
  context.textBaseline = "alphabetic"
  context.fillStyle = "#0f172a"
  context.font = "400 24px system-ui, sans-serif"
  drawCodevalancheProfileShareText(context, data.identity.displayName, 132, 76, 420)
  context.fillStyle = "#94a3b8"
  context.font = "400 16px system-ui, sans-serif"
  drawCodevalancheProfileShareText(context, data.identity.handle, 132, 100, 420)
  context.fillStyle = "#475569"
  context.font = "500 20px system-ui, sans-serif"
  context.textAlign = "right"
  context.fillText(data.brand, 812, 83)

  const heatmap = data.heatmap
  const maxActivity = Math.max(0, ...heatmap.map((cell) => cell.tokens || cell.runs))
  const cellSize = 20
  const cellGap = 4
  const heatmapStartX = 50
  const heatmapStartY = 142
  for (let index = 0; index < CODEVALANCHE_PROFILE_SHARE_CARD_HEATMAP_DAYS; index += 1) {
    const cell = heatmap[index - (CODEVALANCHE_PROFILE_SHARE_CARD_HEATMAP_DAYS - heatmap.length)]
    const column = Math.floor(index / 7)
    const row = index % 7
    const activity = cell ? cell.tokens || cell.runs : 0
    const level = codevalancheProfileShareHeatmapLevel(activity, maxActivity)
    context.fillStyle = CODEVALANCHE_PROFILE_SHARE_HEATMAP_COLORS[level]
    const x = heatmapStartX + column * (cellSize + cellGap)
    const y = heatmapStartY + row * (cellSize + cellGap)
    if (typeof context.roundRect === "function") {
      context.beginPath()
      context.roundRect(x, y, cellSize, cellSize, 4)
      context.fill()
    } else {
      context.fillRect(x, y, cellSize, cellSize)
    }
  }
  const labels = codevalancheProfileShareTileLabels()
  const tiles = [
    [formatCodevalancheProfileShareCount(data.stats.lifetimeTokens), labels.lifetime],
    [formatCodevalancheProfileShareCount(data.stats.peakDayTokens), labels.peakDay],
    [formatCodevalancheProfileShareDays(data.stats.currentStreakDays), labels.currentStreak],
    [formatCodevalancheProfileShareDays(data.stats.longestStreakDays), labels.longestStreak],
  ] as const
  const tileWidth = 152
  context.textAlign = "left"
  tiles.forEach(([value, label], index) => {
    const x = 50 + index * tileWidth
    context.fillStyle = "#0f172a"
    context.font = "400 22px system-ui, sans-serif"
    context.fillText(value, x, 386)
    context.fillStyle = "#94a3b8"
    context.font = "400 13px system-ui, sans-serif"
    context.fillText(label, x, 409, tileWidth - 12)
  })

  const providerX = 50 + 4 * tileWidth
  context.fillStyle = data.topProvider
    ? codevalancheProfileShareProviderBadgeColor(data.topProvider.driverId)
    : CODEVALANCHE_PROFILE_SHARE_PROVIDER_EMPTY
  context.beginPath()
  context.arc(providerX + 9, 379, 9, 0, Math.PI * 2)
  context.fill()
  context.fillStyle = "#0f172a"
  context.font = "400 17px system-ui, sans-serif"
  const providerPercent = data.topProvider?.percent == null ? "" : ` ${Math.round(data.topProvider.percent)}%`
  drawCodevalancheProfileShareText(context, data.topProvider?.label ?? "—", providerX + 24, 386,
    CODEVALANCHE_PROFILE_SHARE_CARD_WIDTH - 24 - (providerX + 24), providerPercent)
  context.fillStyle = "#94a3b8"
  context.font = "400 13px system-ui, sans-serif"
  context.fillText(settingsT("settings.profileShare.topProvider"), providerX, 409)
}

export async function renderCodevalancheProfileSharePng(
  data: CodevalancheProfileShareCardData,
  options: CodevalancheProfileShareCanvasOptions = {},
): Promise<Blob | null> {
  if (typeof document === "undefined" && !options.createCanvas) return null
  try {
    const canvas = (options.createCanvas ?? createCodevalancheProfileShareCanvas)()
    canvas.width = CODEVALANCHE_PROFILE_SHARE_CARD_WIDTH * 2
    canvas.height = CODEVALANCHE_PROFILE_SHARE_CARD_HEIGHT * 2
    const context = canvas.getContext("2d")
    if (!context) return null
    context.scale(2, 2)
    const avatarColor = (options.resolveAvatarColor ?? resolveCodevalancheProfileShareAvatarColor)(
      data.identity.avatarColorToken,
    )
    const avatarImage = data.identity.avatarImageDataUrl
      ? await (options.loadLocalImage ?? loadCodevalancheProfileShareLocalImage)(data.identity.avatarImageDataUrl)
      : null
    drawCodevalancheProfileShareCard(context, data, avatarColor, avatarImage)
    return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"))
  } catch {
    return null
  }
}
