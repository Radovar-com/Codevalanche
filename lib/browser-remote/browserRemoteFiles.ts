import { completeAttachment, mirrorAttachment, workspaceUpload } from "../agent/codevalancheWorkspaceAttachments.ts"
import type { BrowserRemoteTransport } from "./browserRemoteTransportContracts.ts"

const REQUEST_MAX_BYTES = workspaceUpload.maxBodyBytes
const RESPONSE_MAX_BYTES = 16 * 1024 * 1024
const READ_REQUEST_MAX_BYTES = 16 * 1024
const ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,159}$/u
const assetMimeTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/svg+xml", "application/svg+xml", "application/pdf", "text/plain", "text/markdown", "application/json", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"])
const fail = (status: number, error: string, delivery?: "unknown") => Response.json({ ok: false, error, ...(delivery ? { delivery } : {}) }, { status, headers: { "Cache-Control": "no-store" } })
const identifier = (value: string) => ID.test(value) && !value.includes("..")
const relativePath = (value: string) => value.length > 0 && value.length <= 4096 && !/^[/\\]|^[A-Za-z]:/u.test(value) && !value.includes("://")
  && ![...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) && !value.split(/[/\\]/u).some(part => part === "." || part === "..")

/** Closed attachment request adapter. Returns null only for unrelated paths.
 * Install before the generic JSON adapter; never route arbitrary file/PC URLs. */
export function createBrowserRemoteFilesFetch(options: {
  transport: Pick<BrowserRemoteTransport, "request">
  origin: string
  getBinding?: () => string | null
}): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response | null> {
  const origin = new URL(options.origin).origin
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), origin)
    const match = /^\/api\/codevalanche\/workspaces\/([^/]+)\/chat-attachments(?:\/(produced))?$/u.exec(url.pathname)
    if (!match) return null
    if (url.origin !== origin || url.username || url.password) return fail(501, "browser_remote_file_route_unavailable")
    let workspaceId: string
    try { workspaceId = decodeURIComponent(match[1]) } catch { return fail(400, "browser_remote_file_params_invalid") }
    if (!identifier(workspaceId)) return fail(400, "browser_remote_file_params_invalid")
    const binding = options.getBinding?.()
    const request = new Request(input instanceof Request ? input.clone() : url, init)
    request.signal.throwIfAborted()
    let bridgePath: string, method: "GET" | "POST", body: unknown, responseMode: "bytes" | undefined
    const upload = request.method === "POST" && !match[2]
    if (upload) {
      if (url.search || request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return fail(415, "browser_remote_file_body_unsupported")
      const reader = request.body?.getReader(), chunks: Uint8Array[] = []
      let size = 0
      if (!reader) return fail(400, "browser_remote_file_body_invalid")
      try {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          size += chunk.value.byteLength
          if (size > REQUEST_MAX_BYTES) { await reader.cancel(); return fail(413, "browser_remote_file_too_large") }
          chunks.push(chunk.value)
        }
      } finally { reader.releaseLock() }
      const bytes = new Uint8Array(size); let offset = 0
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
      let payload: unknown
      try { payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) } catch { return fail(400, "browser_remote_file_body_invalid") }
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.keys(payload).some(key => !workspaceUpload.fields.some(field => field === key))) return fail(400, "browser_remote_file_body_invalid")
      body = { operationId: workspaceUpload.operationId, params: { workspaceId }, payload }
      // The existing wire limit applies to the COMPLETE dispatch envelope.
      if (new TextEncoder().encode(JSON.stringify(body)).byteLength > REQUEST_MAX_BYTES) return fail(413, "browser_remote_file_too_large")
      bridgePath = workspaceUpload.dispatchPath; method = workspaceUpload.method
    } else if (request.method === "GET") {
      const expected = match[2] ? "path" : "attachmentId"
      if ([...url.searchParams.keys()].some(key => key !== expected) || url.searchParams.getAll(expected).length !== 1) return fail(400, "browser_remote_file_params_invalid")
      const value = url.searchParams.get(expected)!
      if (match[2]) {
        if (!relativePath(value)) return fail(400, "browser_remote_file_params_invalid")
        body = { operationId: "attachments.produced.read", params: { workspaceId, path: value } }
        if (new TextEncoder().encode(JSON.stringify(body)).byteLength > READ_REQUEST_MAX_BYTES) return fail(413, "browser_remote_file_too_large")
        bridgePath = "/companion/browser/attachments/read"; method = "POST"
      } else {
        if (!identifier(value)) return fail(400, "browser_remote_file_params_invalid")
        const target = mirrorAttachment(workspaceId, value)
        bridgePath = target.path; method = target.method
      }
      responseMode = "bytes"
    } else return fail(405, "browser_remote_file_method_unsupported")
    request.signal.throwIfAborted()
    if (options.getBinding && options.getBinding() !== binding) return fail(409, "browser_remote_binding_changed")
    const reply = await options.transport.request({ method, path: bridgePath, ...(body === undefined ? {} : { body }), ...(responseMode ? { responseMode } : {}), signal: request.signal })
    request.signal.throwIfAborted()
    if (options.getBinding && options.getBinding() !== binding) return fail(409, "browser_remote_binding_changed", upload ? "unknown" : undefined)
    const headers = new Headers(reply.headers); headers.set("Cache-Control", "no-store")
    if (responseMode && reply.status >= 200 && reply.status < 300) {
      if (!(reply.body instanceof Uint8Array)) return fail(502, "browser_remote_file_bytes_invalid")
      if (reply.body.byteLength > RESPONSE_MAX_BYTES) return fail(413, "browser_remote_file_too_large")
      if (!match[2] && !completeAttachment(reply.status, headers, reply.body)) return fail(502, "browser_remote_file_bytes_invalid")
      if (!assetMimeTypes.has((headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase())) return fail(502, "browser_remote_file_type_invalid")
      headers.set("X-Content-Type-Options", "nosniff")
      if (!headers.has("Content-Security-Policy")) headers.set("Content-Security-Policy", "default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'; script-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'")
      return new Response(reply.body.slice(), { status: reply.status, headers })
    }
    // JSON failures and upload receipts stay JSON; never present them as bytes
    // or manufacture a success while an accepted write remains unknown.
    if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json")
    return new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? null), { status: reply.status, headers })
  }
}
