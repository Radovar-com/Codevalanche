import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"
/**
 * LIVE VISUALS IN AN ANSWER (owner decision, 13 Oct 2026, 18:15).
 *
 * A fenced `svg` or `html` block in an assistant message is drawn, the way
 * Claude's app draws a chart or a diagram in the conversation. What the model
 * wrote is untrusted, so it never runs in the Studio's document. It runs in a
 * frame whose isolation is two independent things, and both are required:
 *
 * 1. THE FRAME ELEMENT carries `sandbox="allow-scripts"` and nothing else. No
 *    `allow-same-origin`, so the document has an opaque origin: it cannot read
 *    the Studio's DOM, storage or cookies, and every request it makes is
 *    cross-site to the app. No `allow-top-navigation`, `allow-popups`,
 *    `allow-forms` or `allow-modals`.
 *
 * 2. THE DOCUMENT'S OWN POLICY comes from a dedicated route's RESPONSE header
 *    (`CODEVALANCHE_LIVE_VISUAL_FRAME_CONTENT_SECURITY_POLICY`), not from the
 *    page around it. `srcdoc` was measured and refused: an `about:srcdoc`
 *    document inherits its parent's policy container, so it would run under
 *    the Studio's `script-src 'self' 'unsafe-inline'` -- the CDN chart
 *    libraries the owner asked for are blocked, images to any host are not,
 *    and a meta policy written inside can only narrow that further. The route
 *    answers a fixed shell; the source is handed over by `postMessage` and
 *    written into the shell's own document, which keeps the shell's policy
 *    (`tests/components/codevalanche-assistant-visual-media-mounted.test.mts`
 *    measures both in Chromium).
 *
 * The Studio's own CSP (`proxy.ts`) is unchanged: `frame-src 'self'` already
 * admits this same-origin route.
 *
 * This module is pure (no Node built-ins): the route and the client component
 * read the same protocol from it.
 */

/** The route that answers the frame shell. */
export const CODEVALANCHE_LIVE_VISUAL_FRAME_ROUTE = codevalancheRoutePath("/api/codevalanche-desktop/visual-frame")

/** The ONLY capability the frame element grants. */
export const CODEVALANCHE_LIVE_VISUAL_FRAME_SANDBOX = "allow-scripts"

/**
 * The frame document's policy. Scripts and styles inline or from the three
 * public CDNs a model reaches for (Chart.js, D3, Mermaid builds...); images
 * from https, data and blob; fonts from Google Fonts. No fetch/XHR/WebSocket,
 * no nested frames, no form posts, no `<base>`. `frame-ancestors 'self'` keeps
 * the shell from being framed anywhere but the app, and the `sandbox`
 * directive makes the shell opaque-origin even if it is opened on its own.
 */
export const CODEVALANCHE_LIVE_VISUAL_FRAME_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com",
  "style-src 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "img-src data: blob: https:",
  "connect-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
  `sandbox ${CODEVALANCHE_LIVE_VISUAL_FRAME_SANDBOX}`,
].join("; ")

/** Parent -> frame: the one document to draw. */
const CODEVALANCHE_LIVE_VISUAL_RENDER_MESSAGE = "cv-visual-render"

/** Frame -> parent: the drawn document's height. The only message the parent accepts. */
/** Ctrl+wheel inside a frame, for the window's zoom; read by useCodevalancheWheelZoom. */
export const CODEVALANCHE_FRAME_WHEEL_ZOOM_MESSAGE = "cv-frame-wheel-zoom"
const CODEVALANCHE_LIVE_VISUAL_HEIGHT_MESSAGE = "cv-visual-height"

/** Larger sources stay code: a visual is a figure, not an application. */
export const CODEVALANCHE_LIVE_VISUAL_MAX_SOURCE_CHARACTERS = 256 * 1024

/** What the frame accepts: the source plus the fixed wrapper and height reporter. */
const CODEVALANCHE_LIVE_VISUAL_MAX_DOCUMENT_CHARACTERS = CODEVALANCHE_LIVE_VISUAL_MAX_SOURCE_CHARACTERS + 8 * 1024

export const CODEVALANCHE_LIVE_VISUAL_HEIGHT_BOUNDS = { min: 32, max: 1600 } as const

/** Frame -> parent: the drawing failed (a mermaid source that does not parse, its library unreachable). */
const CODEVALANCHE_LIVE_VISUAL_FAILED_MESSAGE = "cv-visual-failed"

export type CodevalancheLiveVisualKind = "html" | "svg" | "mermaid"

export type CodevalancheLiveVisualTheme = "light" | "dark"

/**
 * The shell the route serves. It installs one listener, accepts exactly one
 * render message from its parent window, and writes that document over
 * itself. `document.open()` keeps the document -- and with it this
 * response's policy -- and drops every listener, so the shell takes nothing
 * after the first render.
 */
export function buildCodevalancheLiveVisualFrameShellDocument(): string {
  return [
    "<!doctype html>",
    "<html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"></head>",
    "<body><script>",
    "(function () {",
    `  var MAX = ${CODEVALANCHE_LIVE_VISUAL_MAX_DOCUMENT_CHARACTERS};`,
    "  function onMessage(event) {",
    "    if (event.source !== window.parent) return;",
    "    var data = event.data;",
    `    if (!data || data.type !== ${JSON.stringify(CODEVALANCHE_LIVE_VISUAL_RENDER_MESSAGE)} || typeof data.document !== "string" || data.document.length > MAX) return;`,
    "    window.removeEventListener(\"message\", onMessage);",
    "    document.open();",
    "    document.write(data.document);",
    "    document.close();",
    "  }",
    "  window.addEventListener(\"message\", onMessage);",
    "})();",
    "</script></body></html>",
  ].join("\n")
}

export function buildCodevalancheLiveVisualFrameResponseHeaders(): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    "Content-Security-Policy": CODEVALANCHE_LIVE_VISUAL_FRAME_CONTENT_SECURITY_POLICY,
    "Content-Type": "text/html; charset=utf-8",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  }
}

/**
 * How many times the frame element fires `load` for one drawing: once for the
 * shell, once more when the shell's `document.close()` finishes the written
 * document (measured in Chromium, which is what WebView2 runs). A load after
 * those means the drawn page navigated its own frame somewhere else.
 */
export const CODEVALANCHE_LIVE_VISUAL_FRAME_LOADS_PER_DRAWING = 2

/**
 * Reports the drawn document's height to the parent. It measures the content
 * (the root element's box, or the body's overflow when that is taller), never
 * the frame's viewport, so a short figure can shrink its frame. In a wrapped
 * fragment or SVG it runs from the head, so the frame is sized while a CDN
 * script further down is still loading; in a complete document it runs last.
 */
const CODEVALANCHE_LIVE_VISUAL_HEIGHT_REPORTER = [
  "<script>(function () {",
  "  var last = -1;",
  "  function measure() {",
  "    var root = document.documentElement, body = document.body;",
  "    var height = Math.ceil(Math.max(root ? root.getBoundingClientRect().height : 0, body ? body.scrollHeight : 0));",
  "    if (height === last) return;",
  "    last = height;",
  `    window.parent.postMessage({ type: ${JSON.stringify(CODEVALANCHE_LIVE_VISUAL_HEIGHT_MESSAGE)}, height: height }, "*");`,
  "  }",
  "  if (typeof ResizeObserver === \"function\") {",
  "    var observer = new ResizeObserver(measure);",
  "    if (document.documentElement) observer.observe(document.documentElement);",
  "    if (document.body) observer.observe(document.body);",
  "  }",
  "  window.addEventListener(\"load\", measure);",
  // document.open() dropped the shell's own listener (frame_wheel_zoom.js) with the empty page.
  "  window.addEventListener(\"wheel\", function (event) {",
  `    if (event.isTrusted && event.ctrlKey && !event.defaultPrevented) window.top.postMessage({ type: ${JSON.stringify(CODEVALANCHE_FRAME_WHEEL_ZOOM_MESSAGE)}, delta: event.wheelDeltaY }, "*");`,
  "  }, { passive: true });",
  "  measure();",
  "  setTimeout(measure, 250);",
  "})();</script>",
].join("\n")

const CODEVALANCHE_LIVE_VISUAL_SNIPPET_HEAD = [
  "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
  "<style>body{margin:0;padding:12px;font-family:system-ui,-apple-system,\"Segoe UI\",Roboto,sans-serif;font-size:14px;line-height:1.5;color:#1f2328;background:#fff}</style>",
  CODEVALANCHE_LIVE_VISUAL_HEIGHT_REPORTER,
  "</head><body>",
].join("")

const CODEVALANCHE_LIVE_VISUAL_SVG_HEAD = [
  "<!doctype html><html><head><meta charset=\"utf-8\">",
  "<style>html,body{margin:0;background:#fff}body{padding:8px}svg{display:block;margin:0 auto;max-width:100%}</style>",
  CODEVALANCHE_LIVE_VISUAL_HEIGHT_REPORTER,
  "</head><body>",
].join("")

/**
 * The Codex look for a diagram, from the app's own tokens: rounded nodes in a
 * deep navy (a pale blue in light) with blue text, dashed decisions, thin gray
 * connectors, edge labels as small pills, participant boxes with quiet
 * lifelines. Mermaid's `base` theme takes these as its variables.
 */
/**
 * The document the frame writes. A complete HTML document is kept byte for
 * byte, with the height reporter after it (the parser places a trailing script
 * in the body); a fragment or an SVG gets a minimal page around it, reporter in
 * its head. Mermaid is rendered separately as an inert image.
 * Over the size cap there is no document: the block stays code.
 */
export function buildCodevalancheLiveVisualDocument(
  kind: CodevalancheLiveVisualKind,
  source: string,
): string | null {
  if (typeof source !== "string" || !source.trim() || source.length > CODEVALANCHE_LIVE_VISUAL_MAX_SOURCE_CHARACTERS) return null
  if (kind === "mermaid") return null

  if (kind === "svg") return `${CODEVALANCHE_LIVE_VISUAL_SVG_HEAD}${source}</body></html>`
  const lead = source.replace(/^(?:\s|<!--[\s\S]*?-->)+/u, "")
  const isDocument = /^<!doctype\s+html/iu.test(lead) || /^<html[\s>]/iu.test(lead)
  return isDocument
    ? `${source}\n${CODEVALANCHE_LIVE_VISUAL_HEIGHT_REPORTER}`
    : `${CODEVALANCHE_LIVE_VISUAL_SNIPPET_HEAD}${source}</body></html>`
}

export function buildCodevalancheLiveVisualRenderMessage(document: string): { type: string; document: string } {
  return { type: CODEVALANCHE_LIVE_VISUAL_RENDER_MESSAGE, document }
}

/**
 * The one message the parent accepts from a frame, exactly
 * `{ type: "cv-visual-height", height: <finite number> }`, clamped. Anything
 * else -- another type, an extra key, a string height -- is `null`. The caller
 * has already checked that the message came from ITS frame's window.
 */
export function readCodevalancheLiveVisualHeightMessage(data: unknown): number | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null
  const record = data as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== 2 || record.type !== CODEVALANCHE_LIVE_VISUAL_HEIGHT_MESSAGE) return null
  const height = record.height
  if (typeof height !== "number" || !Number.isFinite(height)) return null
  const { min, max } = CODEVALANCHE_LIVE_VISUAL_HEIGHT_BOUNDS
  return Math.min(max, Math.max(min, Math.round(height)))
}

/**
 * The frame's other message: exactly `{ type: "cv-visual-failed" }`. The
 * caller has already checked that it came from ITS frame's window.
 */
export function readCodevalancheLiveVisualFailedMessage(data: unknown): boolean {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false
  const record = data as Record<string, unknown>
  return Object.keys(record).length === 1 && record.type === CODEVALANCHE_LIVE_VISUAL_FAILED_MESSAGE
}
