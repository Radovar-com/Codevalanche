/**
 * The Content-Security-Policy every response of the app carries (S1-CSP,
 * 15 Oct 2026). `proxy.ts` stamps it; this module only builds it.
 *
 * WHAT CHANGED. The policy used to reach `/studio` alone and allowed every
 * inline script (`'unsafe-inline'`), with no `default-src` and no
 * `connect-src`: one injected `<script>` anywhere in the Studio ran with the
 * page's full authority and could talk to anything. Now:
 *
 *  - every document gets the policy, not only `/studio`;
 *  - a script runs only if it is the app's own file (`'self'`) or carries this
 *    request's nonce. Next.js reads the nonce from the request's
 *    `Content-Security-Policy` header and puts it on every script it renders;
 *    the app's own inline scripts read it from
 *    {@link CODEVALANCHE_CSP_NONCE_REQUEST_HEADER};
 *  - `default-src` and `connect-src` are explicit.
 *
 * `/api` routes answer machines; they get a policy that lets nothing load
 * ({@link CODEVALANCHE_API_CONTENT_SECURITY_POLICY}), except the few that serve
 * a document or a file and write their own, stricter, policy
 * ({@link codevalancheRouteOwnsContentSecurityPolicy}). Those are left alone
 * because Next.js keeps the proxy's header over the route's when both set one.
 */
import { agentMessageRoutes } from "../generated/contracts/agent-message/index.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"

/** The request header that carries this request's nonce to server components. */
export const CODEVALANCHE_CSP_NONCE_REQUEST_HEADER = "x-codevalanche-csp-nonce"

/**
 * The origins a video in an answer plays from (owner, 14 Oct 2026): each
 * platform's own embed origin, one per provider in
 * `app/studio/_components/codevalancheStudioAssistantVideoSources.ts`, and
 * nothing broader -- not `https:`, not a platform's other hosts. A player is
 * only ever mounted after a click. A test holds this list to the providers.
 */
const CODEVALANCHE_STUDIO_VIDEO_EMBED_ORIGINS =
  "https://www.youtube-nocookie.com https://player.vimeo.com https://platform.twitter.com https://www.facebook.com https://www.instagram.com https://www.tiktok.com https://www.dailymotion.com https://www.loom.com https://streamable.com"

/** A local preview server (any loopback port), which the Studio frames and probes. */
const CODEVALANCHE_LOCAL_HTTP_ORIGINS = "http://localhost:* http://127.0.0.1:*"

/** A fresh, unguessable nonce: 128 random bits, base64. One per request. */
export function createCodevalancheCspNonce(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/**
 * The policy for a document (a page, a refusal page, a not-found page).
 *
 * `'unsafe-eval'` is added in development ONLY: Turbopack's dev runtime
 * evaluates every lazily-fetched chunk through `eval`, and without it
 * `next/dynamic` silently resolves to nothing. A packaged build runs with
 * NODE_ENV=production, where chunks are plain scripts.
 *
 * `style-src 'unsafe-inline'` stays: React's `style` attributes, next/font and
 * KaTeX write inline styles, and a style cannot run code.
 */
export function buildCodevalancheDocumentContentSecurityPolicy(input: {
  nonce: string
  development?: boolean
}): string {
  const scriptSources = ["'self'", `'nonce-${input.nonce}'`, "'wasm-unsafe-eval'"]
  if (input.development) scriptSources.push("'unsafe-eval'")
  return [
    "default-src 'self'",
    `script-src ${scriptSources.join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    // Answers show images from anywhere on https (an address the model wrote,
    // a site's favicon, a video thumbnail), and attachments preview as blobs.
    `img-src 'self' data: blob: https: ${CODEVALANCHE_LOCAL_HTTP_ORIGINS}`,
    `media-src 'self' data: blob: https: ${CODEVALANCHE_LOCAL_HTTP_ORIGINS}`,
    "font-src 'self' data:",
    // The app's own API (and, in development, its HMR socket) plus the local
    // preview servers the browser panel checks, plus the Tauri IPC protocol
    // (http://ipc.localhost on Windows, ipc: on macOS), which Tauri's IPC
    // tries first before its slower postMessage fallback. No other origin.
    `connect-src 'self' ipc: http://ipc.localhost ${CODEVALANCHE_LOCAL_HTTP_ORIGINS} ws://localhost:* ws://127.0.0.1:*`,
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    `frame-src 'self' http://localhost:* http://127.0.0.1:* ${CODEVALANCHE_STUDIO_VIDEO_EMBED_ORIGINS}`,
    `child-src 'self' http://localhost:* http://127.0.0.1:* ${CODEVALANCHE_STUDIO_VIDEO_EMBED_ORIGINS}`,
  ].join("; ")
}

/** The policy for an `/api` answer: JSON for a machine, never a document that loads anything. */
export const CODEVALANCHE_API_CONTENT_SECURITY_POLICY =
  "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

/**
 * The routes that serve a document or a user file and write their own policy
 * on the response. The proxy must not stamp one there, because Next.js keeps
 * the proxy's header and drops the route's.
 *
 *  - the live-visual frame (`codevalancheDesktopLiveVisualFrame.ts`);
 *  - the external image proxy (`codevalancheDesktopExternalImageProxy.ts`);
 *  - chat attachments (`workspaceChatAttachmentResponseHeaders.ts`).
 *
 * A test walks every route under `app/api` and fails if one writes a policy
 * and is not covered here.
 */
export function codevalancheRouteOwnsContentSecurityPolicy(pathname: string): boolean {
  return pathname === codevalancheRoutePath("/api/codevalanche-desktop/visual-frame")
    || pathname === codevalancheRoutePath("/api/codevalanche-desktop/page-frame")
    || pathname === codevalancheRoutePath("/api/codevalanche-desktop/image-proxy")
    || pathname === agentMessageRoutes["chatAttachments.upload"].path
    || /^\/api\/codevalanche\/workspaces\/[^/]+\/chat-attachments(?:\/(?:generated|produced))?$/u.test(pathname)
}
