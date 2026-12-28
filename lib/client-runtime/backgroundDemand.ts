/** A passive refresh can be deferred by native admission. This hint never grants access. */
export const backgroundDemandHeaders: Readonly<Record<string, string>> = { "x-codevalanche-demand": "background" }

/** Follow the native guard's deadline so a periodic read cannot miss every fresh window.
 * Ordinary service errors still follow the consumer's existing recovery path. */
export function backgroundRetryMs(reply?: Partial<Pick<Response, "headers" | "status">> | null): number | undefined {
  if (reply?.status !== 503 || reply.headers?.get("x-codevalanche-demand") !== "background") return
  const seconds = Number(reply.headers.get("retry-after"))
  if (Number.isSafeInteger(seconds) && seconds > 0 && seconds * 1_000 <= 0x7fff_ffff) return seconds * 1_000
}
