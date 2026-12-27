import { readWebRemoteReply } from "../../../lib/generated/contracts/web-remote-view.ts"
import { codevalancheRouteFetch } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import type { WebRemoteOwnerCommand, WebRemoteOwnerResult, WebRemotePending, WebRemoteSnapshot } from "../../../lib/desktop/codevalancheDesktopWebRemoteContracts.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

const errors = new Set(["web_remote_unavailable", "web_remote_account_required", "web_remote_rate_limited", "web_remote_pairing_expired", "web_remote_offline"])
const label = (value: string) => value.length > 0 && value.length <= 80
  && !Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 || /[\u202a-\u202e\u2066-\u2069]/u.test(character))
const browserRow = (row: { requestId: string; browser: string; os: string }) =>
  /^[a-f0-9-]{36}$/u.test(row.requestId) && label(row.browser) && label(row.os)
const pairingRow = (row: WebRemotePending) => browserRow(row) && /^\d{6}$/u.test(row.code)
function acceptsState(state: WebRemoteSnapshot): boolean {
  const pairing = [...state.pending, ...state.matching]
  return ["off", "connecting", "connected", "reconnecting", "disconnected"].includes(state.relay)
    && pairing.length <= 3 && pairing.length + state.browsers.length <= 16
    && pairing.every(pairingRow) && state.browsers.every(browserRow)
}
function parseWebRemoteOwnerResult(input: unknown): WebRemoteOwnerResult {
  const failed = { ok: false, error: "web_remote_unavailable" } as const
  const reply = readWebRemoteReply(input)
  if (!reply) return failed
  if (!reply.ok) return errors.has(reply.error) ? reply : failed
  // The native service returns only the displayed Crockford code and its expiry.
  const code = reply.invitation?.code
  return acceptsState(reply.state) && (code === undefined || /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/u.test(code)) ? reply : failed
}
export async function requestCodevalancheWebRemote(command?: WebRemoteOwnerCommand, fetcher: typeof fetch = codevalancheRouteFetch): Promise<WebRemoteOwnerResult> {
  try {
    const response = await fetcher(codevalancheRoutePath("/api/codevalanche-desktop/web-remote"), {
      method: command ? "POST" : "GET", credentials: "same-origin", redirect: "error", cache: "no-store",
      headers: command ? { "Content-Type": "application/json" } : undefined,
      body: command ? JSON.stringify(command) : undefined,
      signal: AbortSignal.timeout(15_000),
    })
    const reader = response.body?.getReader()
    if (!reader) throw Error("missing_body")
    const chunks: Uint8Array[] = []
    let size = 0
    while (true) {
      const next = await reader.read()
      if (next.done) break
      size += next.value.byteLength
      if (size > 32_768) { await reader.cancel(); throw Error("response_too_large") }
      chunks.push(next.value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    return parseWebRemoteOwnerResult(JSON.parse(new TextDecoder().decode(bytes)))
  } catch { return { ok: false, error: "web_remote_unavailable" } }
}
