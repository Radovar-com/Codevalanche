/**
 * The loopback redirect of an in-app connector sign-in (RFC 8252 §7.3).
 *
 * WHO OWNS IT: the sidecar, not the Tauri shell. The sidecar already owns
 * everything that happens after the callback — the token exchange, the
 * private token store and the plugin registry the launch reads — so the
 * authorization code never crosses from one process to another, and the PKCE
 * verifier and the state never leave this process's memory. The shell's only
 * part in a sign-in is the one it already has: `openExternal`, which hands an
 * http(s) URL to the system browser through ShellExecuteW.
 *
 * WHAT IT LISTENS ON: `127.0.0.1` literally, on a port the OS picks. Never
 * `0.0.0.0`, `::` or `localhost` (which can resolve to another interface), so
 * nothing on another machine can reach it, and Windows Firewall has nothing to
 * ask about. It answers one path. A request whose state is not the expected
 * one is refused and does not end the wait; the first request with the right
 * state is the one and only callback, after which the listener closes. A
 * timeout closes it too.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { timingSafeEqual } from "node:crypto"

export type CodevalancheConnectorLoopbackCallback =
  | Readonly<{ kind: "code"; code: string; iss: string | null }>
  | Readonly<{ kind: "error"; error: string }>

export type CodevalancheConnectorLoopbackOutcome =
  | Readonly<{ kind: "completed"; page: CodevalancheConnectorLoopbackPage }>
  | Readonly<{ kind: "timeout" }>
  | Readonly<{ kind: "closed" }>

/** Which page the browser tab shows once the sign-in is handled. */
export type CodevalancheConnectorLoopbackPage = "connected" | "denied" | "failed"

export type CodevalancheConnectorLoopbackHandle = Readonly<{
  redirectUri: string
  port: number
  /** Settles once: after the one valid callback is handled, at the timeout, or on close(). */
  outcome: Promise<CodevalancheConnectorLoopbackOutcome>
  close: () => void
}>

export const CODEVALANCHE_CONNECTOR_LOOPBACK_HOST = "127.0.0.1"
export const CODEVALANCHE_CONNECTOR_LOOPBACK_PATH = "/callback"

const MAX_CODE_LENGTH = 4096

function stateMatches(expected: string, received: string | null): boolean {
  if (!received) return false
  const left = Buffer.from(expected, "utf8")
  const right = Buffer.from(received, "utf8")
  return left.length === right.length && timingSafeEqual(left, right)
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char]!)
}

/** Plain words for the browser tab. Nothing from the request is echoed back. */
function renderPage(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>`
    + "<style>body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f7f9;color:#1d2330}"
    + "main{max-width:460px;padding:32px;text-align:center}h1{font-size:20px;margin:0 0 12px}p{font-size:15px;line-height:1.5;margin:0;color:#4a5263}"
    + "@media (prefers-color-scheme:dark){body{background:#12151c;color:#e8ebf2}p{color:#aab2c3}}</style></head>"
    + `<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></main></body></html>`
}

export type CodevalancheConnectorLoopbackCopy = Readonly<Record<CodevalancheConnectorLoopbackPage | "wrong", Readonly<{ title: string; body: string }>>>

export function buildCodevalancheConnectorLoopbackCopy(serviceName: string): CodevalancheConnectorLoopbackCopy {
  return {
    connected: {
      title: `Connected to ${serviceName}`,
      body: "You can close this tab and go back to Codevalanche.",
    },
    denied: {
      title: "Sign-in cancelled",
      body: `Codevalanche was not connected to ${serviceName}. You can close this tab.`,
    },
    failed: {
      title: "Sign-in didn't finish",
      body: `Codevalanche could not finish connecting to ${serviceName}. Close this tab and try again from Codevalanche.`,
    },
    wrong: {
      title: "This sign-in link has expired",
      body: "Codevalanche is not waiting for this sign-in. Start again from Codevalanche.",
    },
  }
}

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  // The callback URL carries the authorization code; nothing on this page may
  // pass it on as a referrer, and there is nothing on it to load.
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
}

/**
 * Starts listening. `handleCallback` runs for the one valid callback and
 * decides which page the tab shows; it is awaited, so the tab says
 * "Connected" only once the tokens are really stored.
 */
export async function startCodevalancheConnectorLoopback(input: {
  expectedState: string
  timeoutMs: number
  copy: CodevalancheConnectorLoopbackCopy
  handleCallback: (callback: CodevalancheConnectorLoopbackCallback) => Promise<CodevalancheConnectorLoopbackPage>
}): Promise<CodevalancheConnectorLoopbackHandle> {
  let settled = false
  let accepted = false
  let resolveOutcome!: (outcome: CodevalancheConnectorLoopbackOutcome) => void
  const outcome = new Promise<CodevalancheConnectorLoopbackOutcome>((resolve) => {
    resolveOutcome = resolve
  })
  let timer: ReturnType<typeof setTimeout> | null = null

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void handle(request, response)
  })
  server.keepAliveTimeout = 1_000

  const shutdown = (result: CodevalancheConnectorLoopbackOutcome) => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (!settled) {
      settled = true
      resolveOutcome(result)
    }
    server.close()
    server.closeAllConnections?.()
  }

  const send = (response: ServerResponse, status: number, page: Readonly<{ title: string; body: string }>) => {
    const html = renderPage(page.title, page.body)
    response.writeHead(status, { ...SECURITY_HEADERS, "content-length": Buffer.byteLength(html) })
    response.end(html)
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const port = (server.address() as AddressInfo | null)?.port
    // Only the exact origin the redirect URI names: a request that arrives
    // through another host name (DNS rebinding) is not the browser's redirect.
    const expectedHost = `${CODEVALANCHE_CONNECTOR_LOOPBACK_HOST}:${port}`
    if (request.headers.host !== expectedHost) {
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" })
      response.end("Bad request")
      return
    }
    let url: URL
    try {
      url = new URL(request.url ?? "/", `http://${expectedHost}`)
    } catch {
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" })
      response.end("Bad request")
      return
    }
    if (request.method !== "GET" || url.pathname !== CODEVALANCHE_CONNECTOR_LOOPBACK_PATH) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" })
      response.end("Not found")
      return
    }
    if (accepted || settled || !stateMatches(input.expectedState, url.searchParams.get("state"))) {
      // Not this sign-in's callback. It neither completes nor ends the wait.
      send(response, 400, input.copy.wrong)
      return
    }
    accepted = true
    const error = url.searchParams.get("error")
    const code = url.searchParams.get("code")
    let callback: CodevalancheConnectorLoopbackCallback
    if (error) {
      callback = { kind: "error", error: /^[A-Za-z0-9_.-]{1,64}$/u.test(error) ? error : "invalid_response" }
    } else if (code && code.length <= MAX_CODE_LENGTH) {
      callback = { kind: "code", code, iss: url.searchParams.get("iss") }
    } else {
      callback = { kind: "error", error: "invalid_response" }
    }
    let page: CodevalancheConnectorLoopbackPage = "failed"
    try {
      page = await input.handleCallback(callback)
    } catch {
      page = "failed"
    }
    send(response, page === "connected" ? 200 : 400, input.copy[page])
    response.once("finish", () => shutdown({ kind: "completed", page }))
    response.once("close", () => shutdown({ kind: "completed", page }))
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen({ host: CODEVALANCHE_CONNECTOR_LOOPBACK_HOST, port: 0, exclusive: true }, () => {
      server.off("error", reject)
      resolve()
    })
  })
  const address = server.address() as AddressInfo
  timer = setTimeout(() => {
    // A sign-in still being exchanged keeps its callback; only an idle wait ends.
    if (!accepted) shutdown({ kind: "timeout" })
  }, input.timeoutMs)
  timer.unref?.()
  return {
    redirectUri: `http://${CODEVALANCHE_CONNECTOR_LOOPBACK_HOST}:${address.port}${CODEVALANCHE_CONNECTOR_LOOPBACK_PATH}`,
    port: address.port,
    outcome,
    close: () => shutdown({ kind: "closed" }),
  }
}
