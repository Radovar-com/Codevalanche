import { CODEVALANCHE_EXTERNAL_IMAGE_PROXY_MAX_URL_CHARACTERS } from "../../../lib/generated/contracts/image-response.ts"
import { buildProducedChatAttachmentPreviewUrl } from "./codevalancheStudioChatPanelModel.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

/**
 * WHERE AN IMAGE IN AN ANSWER MAY COME FROM (owner decision, 13 Oct 2026).
 *
 * Assistant Markdown is untrusted model output. Until this decision every
 * `![...](...)` was replaced by "[Image omitted]": a plain `<img src>` turns
 * rendering into an automatic request, and inside the desktop webview that
 * request could name the local engine itself. The owner wants answers to look
 * like Claude's and Codex's -- the museums of Rome WITH their photos -- so an
 * image is now drawn, but only through one of three doors, and the browser is
 * never handed the model's URL:
 *
 *  - a WORKSPACE-RELATIVE raster file goes through the produced-file route
 *    (`.../chat-attachments/produced?path=`), the one door that already serves
 *    workspace bytes with its containment checks (lexical, reparse points,
 *    credential paths, extension allowlist). No second file door exists.
 *  - an http(s) URL goes through the server-side image proxy
 *    (`/api/codevalanche-desktop/image-proxy`), which leaves through the
 *    governed egress door: public addresses only, pinned per hop.
 *  - a `data:image/(png|jpeg|gif|webp);base64` URI is drawn as it is, up to a
 *    size cap; it costs no request.
 *
 * Everything else stays blocked and shows its alt text: absolute paths (even
 * inside the project), `..`, `file:`, `blob:`, `javascript:`, protocol-relative
 * `//host`, SVG in a data URI, and any other scheme.
 */

export const CODEVALANCHE_STUDIO_EXTERNAL_IMAGE_PROXY_ROUTE = codevalancheRoutePath("/api/codevalanche-desktop/image-proxy")
const CODEVALANCHE_STUDIO_ASSISTANT_IMAGE_MAX_ALT_CHARACTERS = 240
/** Longer remote URLs are refused before a request: an image needs no novel in its address. */
export const CODEVALANCHE_STUDIO_ASSISTANT_IMAGE_MAX_URL_CHARACTERS = CODEVALANCHE_EXTERNAL_IMAGE_PROXY_MAX_URL_CHARACTERS
export const CODEVALANCHE_STUDIO_ASSISTANT_DATA_IMAGE_MAX_CHARACTERS = 1024 * 1024
const WORKSPACE_IMAGE_PATH_MAX_CHARACTERS = 1024
const WORKSPACE_IMAGE_EXTENSION = /\.(?:png|jpe?g|webp|gif)$/iu
const DATA_IMAGE_URL = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/u

type CodevalancheStudioAssistantImageBlockReason =
  | "empty"
  | "scheme"
  | "absolute-path"
  | "outside-project"
  | "type"
  | "too-long"
  | "no-project"

export type CodevalancheStudioAssistantImageSource =
  | { readonly kind: "workspace"; readonly url: string; readonly path: string }
  | { readonly kind: "external"; readonly url: string }
  | { readonly kind: "data"; readonly url: string }
  | { readonly kind: "blocked"; readonly reason: CodevalancheStudioAssistantImageBlockReason }

export function normalizeCodevalancheStudioAssistantImageAlt(alt: unknown): string {
  return typeof alt === "string" ? alt.trim().slice(0, CODEVALANCHE_STUDIO_ASSISTANT_IMAGE_MAX_ALT_CHARACTERS) : ""
}

/** The only `data:` URLs the Markdown URL transform lets through to `src`. */
export function isCodevalancheStudioAssistantDataImageUrl(value: unknown): boolean {
  return typeof value === "string"
    && value.length <= CODEVALANCHE_STUDIO_ASSISTANT_DATA_IMAGE_MAX_CHARACTERS
    && DATA_IMAGE_URL.test(value)
}

/**
 * The proxy URL for a remote image, or `null` when the address is not one the
 * proxy would ever fetch (another scheme, credentials, no host, too long). The
 * fragment is dropped: it never reaches a server anyway.
 */
export function buildCodevalancheStudioExternalImageProxyUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== "string") return null
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > CODEVALANCHE_STUDIO_ASSISTANT_IMAGE_MAX_URL_CHARACTERS) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || !url.hostname) return null
  url.hash = ""
  return `${CODEVALANCHE_STUDIO_EXTERNAL_IMAGE_PROXY_ROUTE}?url=${encodeURIComponent(url.href)}`
}

export function resolveCodevalancheStudioAssistantImageSource(
  src: unknown,
  context: { readonly workspaceId: string | null | undefined },
): CodevalancheStudioAssistantImageSource {
  const raw = typeof src === "string" ? src.trim() : ""
  if (!raw) return { kind: "blocked", reason: "empty" }
  if (/^data:/iu.test(raw)) {
    return isCodevalancheStudioAssistantDataImageUrl(raw) ? { kind: "data", url: raw } : { kind: "blocked", reason: "scheme" }
  }
  // A drive letter parses as a one-letter scheme; name it for what it is.
  if (/^[A-Za-z]:[\\/]/u.test(raw) || /^(?:\/|\\|~)/u.test(raw)) {
    return { kind: "blocked", reason: raw.startsWith("//") || raw.startsWith("\\\\") ? "scheme" : "absolute-path" }
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(raw)) {
    if (!/^https?:/iu.test(raw)) return { kind: "blocked", reason: "scheme" }
    if (raw.length > CODEVALANCHE_STUDIO_ASSISTANT_IMAGE_MAX_URL_CHARACTERS) return { kind: "blocked", reason: "too-long" }
    const url = buildCodevalancheStudioExternalImageProxyUrl(raw)
    return url ? { kind: "external", url } : { kind: "blocked", reason: "scheme" }
  }
  const path = resolveWorkspaceImagePath(raw)
  if (typeof path !== "string") return { kind: "blocked", reason: path.reason }
  const workspaceId = context.workspaceId?.trim()
  const url = workspaceId ? buildProducedChatAttachmentPreviewUrl(workspaceId, path) : null
  return url ? { kind: "workspace", url, path } : { kind: "blocked", reason: "no-project" }
}

/**
 * A workspace-relative raster path, or why not. The produced-file route
 * re-checks all of this physically; this pass only decides whether to ask.
 * Markdown percent-encodes a destination (`<my chart.png>` arrives as
 * `my%20chart.png`), so it is decoded once, and checked again after decoding.
 */
function resolveWorkspaceImagePath(raw: string): string | { reason: CodevalancheStudioAssistantImageBlockReason } {
  let value = raw.replace(/[?#][\s\S]*$/u, "")
  try {
    value = decodeURIComponent(value)
  } catch {
    return { reason: "outside-project" }
  }
  value = value.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "")
  if (!value || value.length > WORKSPACE_IMAGE_PATH_MAX_CHARACTERS) return { reason: "outside-project" }
  if (/^(?:\/|~)/u.test(value) || /^[A-Za-z]:/u.test(value)) return { reason: "absolute-path" }
  if ([...value].some((character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f)) return { reason: "outside-project" }
  if (value.split("/").some((segment) => segment === ".." || segment === "." || segment === "")) return { reason: "outside-project" }
  if (!WORKSPACE_IMAGE_EXTENSION.test(value)) return { reason: "type" }
  return value
}

/**
 * YOUTUBE LINKS (same decision): a link to a video is drawn as a card with
 * its thumbnail, as Claude's and ChatGPT's apps do. The card plays the video
 * where it stands only after a click (owner, 14 Oct 2026): until then it is a
 * still and a button, and the browser has asked YouTube for nothing. Which
 * links are videos -- this one's and every other platform's -- is decided in
 * `codevalancheStudioAssistantVideoSources.ts`; this is its YouTube reader.
 */
const YOUTUBE_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/u
const YOUTUBE_WATCH_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com"])
const YOUTUBE_NOCOOKIE_HOSTS = new Set(["youtube-nocookie.com", "www.youtube-nocookie.com"])

export function resolveCodevalancheStudioYouTubeVideoId(href: unknown): string | null {
  if (typeof href !== "string" || href.length > CODEVALANCHE_STUDIO_ASSISTANT_IMAGE_MAX_URL_CHARACTERS) return null
  let url: URL
  try {
    url = new URL(href.trim())
  } catch {
    return null
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.port) return null
  const host = url.hostname.toLowerCase()
  let candidate: string | null = null
  if (host === "youtu.be") {
    candidate = /^\/([^/]+)\/?$/u.exec(url.pathname)?.[1] ?? null
  } else if (YOUTUBE_WATCH_HOSTS.has(host)) {
    candidate = url.pathname === "/watch" || url.pathname === "/watch/"
      ? url.searchParams.get("v")
      : /^\/(?:shorts|embed|live)\/([^/]+)\/?$/u.exec(url.pathname)?.[1] ?? null
  } else if (YOUTUBE_NOCOOKIE_HOSTS.has(host)) {
    candidate = /^\/embed\/([^/]+)\/?$/u.exec(url.pathname)?.[1] ?? null
  }
  return candidate && YOUTUBE_VIDEO_ID.test(candidate) ? candidate : null
}

/** The video's still, fetched like any other remote image: through the proxy. */
export function buildCodevalancheStudioYouTubeThumbnailProxyUrl(videoId: string): string | null {
  if (!YOUTUBE_VIDEO_ID.test(videoId)) return null
  return buildCodevalancheStudioExternalImageProxyUrl(`https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`)
}
