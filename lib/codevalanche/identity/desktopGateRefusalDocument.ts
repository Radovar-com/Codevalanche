/**
 * What a REFUSED document navigation is shown.
 *
 * THE BUG THIS REPLACES. The gate used to answer a refused navigation with
 * `303 -> /studio?authError=unauthorized_sender`, so the welcome screen could
 * translate the code. But `/studio` is itself a gated path: the redirect was
 * refused identically and redirected again, forever. Measured 2026-09-03:
 *
 *   GET /studio                               -> 303  /studio?authError=...
 *   GET /studio?authError=unauthorized_sender -> 303  /studio?authError=...
 *
 * The browser gave up with `ERR_TOO_MANY_REDIRECTS` and a blank page, and the
 * branch written to avoid showing raw JSON was the one that produced it. Any
 * condition that makes the gate refuse a navigation — an unset or rotated
 * launch token, a `sec-fetch-site` the gate rejects — turned the whole app into
 * a redirect loop.
 *
 * WHY A DOCUMENT AND NOT A REDIRECT. There is no destination to send the
 * browser to. Every page of this app is behind the same gate, so any in-app
 * target is refused for the same reason, and an ungated page would be a new
 * hole in the surface the gate exists to close. The refusal therefore RENDERS:
 * one self-contained HTML page, served with the gate's own status, from the
 * middleware, before anything is admitted.
 *
 * THE GATE IS NOT WEAKENED. Nothing is let through, no route runs, no session
 * is created, and the status the gate chose is preserved for the log. The only
 * thing that changes is that a human sees a sentence instead of a machine's
 * JSON or a blank page.
 *
 * NO SCRIPT, NO NETWORK, NO STATE. Inline styles only, so the page cannot
 * depend on the very assets the gate is refusing to serve.
 */

/** `&` first, or the escapes escape each other. */
function escapeCodevalancheGateHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

const CODEVALANCHE_GATE_REFUSAL_STYLE = [
  "color-scheme:light dark",
  "font:15px/1.55 system-ui,-apple-system,'Segoe UI',sans-serif",
  "margin:0",
  "min-height:100vh",
  "display:grid",
  "place-items:center",
  "padding:24px",
  "background:Canvas",
  "color:CanvasText",
].join(";")

/**
 * The reason is rendered because it is the only thing that distinguishes "this
 * window was opened outside the app" from "this installation has no launch
 * token", and a user who cannot tell those apart cannot act on either. It is
 * escaped rather than trusted: it is assembled from request headers.
 */
export function buildCodevalancheDesktopGateRefusalDocument(input: {
  readonly reason: string
  readonly requestId: string
}): string {
  const reason = escapeCodevalancheGateHtml(input.reason.trim() || "the desktop request gate refused this request")
  const requestId = escapeCodevalancheGateHtml(input.requestId)
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Codevalanche cannot open this window</title></head>
<body style="${CODEVALANCHE_GATE_REFUSAL_STYLE}">
<main style="max-width:34rem" data-codevalanche-gate-refusal="1">
<h1 style="font-size:1.25rem;margin:0 0 .75rem">Codevalanche cannot open this window</h1>
<p style="margin:0 0 .75rem">This window did not come from the Codevalanche desktop app, so it was not allowed to load. Nothing was changed and no data was read.</p>
<p style="margin:0 0 .75rem">Open Codevalanche from its own icon. If it is already running, close this window and use the app's window instead.</p>
<p style="margin:0;opacity:.7;font-size:.875rem">Reason: ${reason}<br>Request: ${requestId}</p>
</main></body></html>`
}
