import type { CodevalancheAcpManagementRequest } from "../../../../lib/desktop/codevalancheDesktopAcpManagement.ts"
import type { AiConnectionsOwnedCompletion } from "./aiConnectionsOperationOwner.ts"
import { CodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"
import { createCodevalancheSettingsMessage as message } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import { isRecord } from "../../../../lib/isRecord.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

/** Streams the existing native setup's browser challenge; retains no OAuth token or credential file. */
export function startAiConnectionsAcpAuthentication(request: Extract<CodevalancheAcpManagementRequest, { action: "authenticate" }>, input: {
  fetchImpl: typeof fetch; openExternal: (url: string) => Promise<void>; isCurrent: () => boolean
}): AiConnectionsOwnedCompletion {
  const controller = new AbortController()
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined, settled: AiConnectionsOwnedCompletion | undefined, instructions: string | undefined
  const failure = (): AiConnectionsOwnedCompletion => ({ state: "failed", connectionId: request.connectionId, message: message("settings.aiConnections.operationFailed") })
  const pending = (): AiConnectionsOwnedCompletion => ({ state: "pending", connectionId: request.connectionId, phase: "waiting",
    pendingMessage: instructions ? message("settings.aiConnections.nativeSignInInstructions", { instructions }) : message("settings.aiConnections.operationPending"),
    reconcile: async () => settled ?? pending(), cancel: async () => {
      controller.abort(); await reader?.cancel().catch(() => undefined)
      settled = { state: "cancelled", connectionId: request.connectionId }; return settled
    } })
  void (async () => {
    try {
      if (!input.isCurrent()) throw new CodevalancheSettingsError("connection_profile_changed")
      const response = await input.fetchImpl(codevalancheRoutePath("/api/codevalanche-desktop/providers/acp/connections"), { method: "PATCH", cache: "no-store", signal: controller.signal,
        headers: { "content-type": "application/json", accept: "application/x-ndjson" }, body: JSON.stringify(request) })
      if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("application/x-ndjson")) throw new CodevalancheSettingsError("authentication_transport_invalid")
      reader = response.body.getReader()
      const decoder = new TextDecoder("utf-8", { fatal: true })
      let buffered = "", count = 0, final: AiConnectionsOwnedCompletion | undefined
      while (!controller.signal.aborted) {
        const frame = await reader.read()
        buffered += decoder.decode(frame.value, { stream: !frame.done })
        if (buffered.length > 32_768) throw new CodevalancheSettingsError("authentication_frame_invalid")
        let boundary: number
        while ((boundary = buffered.indexOf("\n")) >= 0) {
          const line = buffered.slice(0, boundary); buffered = buffered.slice(boundary + 1)
          if (++count > 4 || final || !input.isCurrent() || controller.signal.aborted) throw new CodevalancheSettingsError("authentication_frame_invalid")
          const event: unknown = JSON.parse(line)
          if (!isRecord(event)) throw new CodevalancheSettingsError("authentication_frame_invalid")
          if (event.type === "authentication_url") {
            const url = new URL(typeof event.url === "string" ? event.url : "")
            if (url.protocol !== "https:" || url.username || url.password || !["auth.openai.com", "github.com", "auth.kimi.com", "auth.kimi.ai", "accounts.google.com"].includes(url.hostname)) throw new CodevalancheSettingsError("authentication_url_invalid")
            const nativeInstructions = typeof event.instructions === "string" && event.instructions.length <= 8192 ? event.instructions : ""
            instructions = nativeInstructions.includes(url.href) ? nativeInstructions : [nativeInstructions, url.href].filter(Boolean).join("\n")
            if (event.openBrowser !== false) await input.openExternal(url.href)
          } else if (event.type === "result") final = event.ok === true && event.connectionId === request.connectionId && event.state === "initialized"
            ? { state: "completed", connectionId: request.connectionId, catalogContextChanged: true } : failure()
          else throw new CodevalancheSettingsError("authentication_frame_invalid")
        }
        if (frame.done) { if (buffered.trim() || !final) throw new CodevalancheSettingsError("authentication_completion_missing"); settled = final; break }
      }
    } catch { if (!controller.signal.aborted) settled = failure() }
    finally { await reader?.cancel().catch(() => undefined) }
  })()
  return pending()
}
