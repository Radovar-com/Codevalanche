import { codevalancheRouteFetch } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import type { WebRemoteOwnerCommand, WebRemoteOwnerResult, WebRemoteSnapshot } from "../../../lib/desktop/codevalancheDesktopWebRemoteContracts.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

const errors = new Set(["web_remote_unavailable", "web_remote_account_required", "web_remote_rate_limited", "web_remote_pairing_expired", "web_remote_offline"])
const record = (input: unknown): input is Record<string, unknown> => Boolean(input && typeof input === "object" && !Array.isArray(input))
const label = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 80
  && !Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 || /[\u202a-\u202e\u2066-\u2069]/u.test(character))
const id = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9-]{36}$/u.test(value)
const pairingRow = (row: unknown) => record(row) && id(row.requestId) && label(row.browser) && label(row.os)
  && typeof row.code === "string" && /^\d{6}$/u.test(row.code) && Number.isSafeInteger(row.expiresAt)
function readState(input: unknown): WebRemoteSnapshot | null {
  if (!record(input) || typeof input.available !== "boolean" || typeof input.enabled !== "boolean" || !["off", "connecting", "connected", "reconnecting", "disconnected"].includes(String(input.relay))
    || !Array.isArray(input.pending) || !Array.isArray(input.matching) || !Array.isArray(input.browsers)) return null
  const pairingCount = input.pending.length + input.matching.length
  if (pairingCount > 3 || pairingCount + input.browsers.length > 16 || !input.pending.every(pairingRow) || !input.matching.every(pairingRow)) return null
  if (!input.browsers.every(row => record(row) && id(row.requestId) && label(row.browser) && label(row.os) && (row.lastUsedAt === null || Number.isSafeInteger(row.lastUsedAt)))) return null
  return input as unknown as WebRemoteSnapshot
}
export function parseWebRemoteOwnerResult(input: unknown): WebRemoteOwnerResult {
  const failed = { ok: false, error: "web_remote_unavailable" } as const
  if (!record(input) || typeof input.ok !== "boolean") return failed
  if (!input.ok) return { ok: false, error: errors.has(String(input.error)) ? String(input.error) : failed.error }
  const state = readState(input.state)
  if (!state) return failed
  if (input.invitation !== undefined) {
    const invite = input.invitation
    // The native service returns only the displayed Crockford code and its expiry.
    if (!record(invite) || Object.keys(invite).length !== 2 || typeof invite.code !== "string"
      || !/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/u.test(invite.code)
      || typeof invite.expiresAt !== "number" || !Number.isSafeInteger(invite.expiresAt)) return failed
    return { ok: true, state, invitation: { code: invite.code, expiresAt: invite.expiresAt } }
  }
  return { ok: true, state }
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
