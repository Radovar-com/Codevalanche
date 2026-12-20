import { createCodevalancheOutboundFetch, discardCodevalancheOutboundResponse } from "../runtime/codevalancheOutboundHttpClient.ts"
import type { AuditEvent, AuditSink } from "./auditContract.ts"
import { CodevalancheObservabilityError } from "./observabilityErrors.ts"

/**
 * Audit egress is operator-configured (`CODEVALANCHE_AUDIT_SIEM_URL`) and therefore
 * attacker-influenceable if that configuration is ever wrong: it is exactly the
 * shape SSRF exploits. It leaves through the governed outbound door so the URL
 * is authorized, DNS is pinned, and the request is bounded like every other
 * remote API call.
 */
const webhookAuditOutboundFetch = createCodevalancheOutboundFetch("remote_api")

export interface WebhookAuditSinkOptions {
  url: string
  token?: string | null
  timeoutMs?: number
  fetcher?: (request: { url: string; init: RequestInit }) => Promise<Response>
}

const DEFAULT_WEBHOOK_TIMEOUT_MS = 4_000

/**
 * Generic webhook audit sink — POSTs each event to an HTTP endpoint. Used to
 * fan out to a SIEM / collector configured via generic env vars
 * (`CODEVALANCHE_AUDIT_SIEM_URL`, `CODEVALANCHE_AUDIT_SIEM_TOKEN`). The sink fails
 * silently to the caller; emit failures must NOT block the originating
 * action, but they ARE logged at warn level via the audit logger.
 */
export class WebhookAuditSink implements AuditSink {
  readonly name = "webhook"
  private readonly url: string
  private readonly token: string | null
  private readonly timeoutMs: number
  private readonly fetcher: NonNullable<WebhookAuditSinkOptions["fetcher"]>

  constructor(options: WebhookAuditSinkOptions) {
    this.url = options.url
    this.token = options.token ?? null
    this.timeoutMs = options.timeoutMs && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_WEBHOOK_TIMEOUT_MS
    this.fetcher = options.fetcher ?? (({ url, init }) => {
      // The door takes an explicit byte body, never an ambient stream. `emit`
      // always serializes to a string; anything else is refused rather than
      // quietly dropped, so a future caller cannot make the payload vanish.
      if (init.body !== undefined && init.body !== null && typeof init.body !== "string") {
        throw new TypeError("Webhook audit sink requires a string request body.")
      }
      return webhookAuditOutboundFetch(url, {
        method: init.method,
        headers: init.headers,
        body: init.body ?? null,
        signal: init.signal,
      })
    })
  }

  async emit(event: AuditEvent): Promise<void> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" }
      if (this.token) headers["Authorization"] = `Bearer ${this.token}`
      const payload = JSON.stringify({ event })
      const response = await this.fetcher({
        url: this.url,
        init: {
          method: "POST",
          headers,
          body: payload,
          signal: controller.signal,
        },
      })
      await discardCodevalancheOutboundResponse(response)
      if (!response.ok) throw new CodevalancheObservabilityError("audit_webhook_http_error", `Audit webhook answered HTTP ${response.status}.`)
    } finally {
      clearTimeout(timer)
    }
  }
}
