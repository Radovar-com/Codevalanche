/**
 * Minimal fetch-compatible function signature.
 * Callers inject a real fetch or a test double.
 *
 * `redirect` is declared because every request built on this seam goes to a
 * base URL the USER configured, which is untrusted input. Leaving the field off
 * the type made the chat side's `redirect: "error"` only structurally tolerated
 * and left the discovery GET silently on fetch's `"follow"` default — an
 * endpoint could 302 Codevalanche's `/v1/models` probe to an arbitrary host and
 * populate the model picker from the response. Declaring it here makes every
 * call site's containment visible to the type checker.
 */
export type CodevalancheDesktopFetchLike = (
  url: string,
  init?: {
    method?: string
    cache?: RequestCache
    priority?: "high" | "low" | "auto"
    redirect?: RequestRedirect
    signal?: AbortSignal
    headers?: Record<string, string>
    body?: string
  },
) => Promise<{
  ok: boolean
  status?: number
  body?: ReadableStream<Uint8Array> | null
  json(): Promise<unknown>
}>
