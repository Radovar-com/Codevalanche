/**
 * One JSON read that cannot outlive `limitMs`.
 *
 * The setup guide is built on live reads, and a live read that never answers
 * used to leave its row on "Checking" for ever: no request in the guide had a
 * deadline (measured 14 Nov 2026 on the reference system: an inventory read of
 * 228 s and a usage read of 348 s). Every read the guide makes now goes
 * through here.
 *
 * The request is aborted at the deadline AND the wait is raced against the
 * same clock: a transport that ignores its signal (a mocked one, or a native
 * bridge that buffers) still cannot hold the caller. The rejection is named
 * `TimeoutError`, which the guide tells as "the answer took too long" in the
 * reader's language. An abort from the caller's own signal rejects at once as
 * `AbortError`, so a superseded read frees its timer immediately.
 */
export const CODEVALANCHE_ONBOARDING_READ_DEADLINE_MS = 8_000
/** A fresh inventory spawns each CLI once; it is given longer than a plain read. */
export const CODEVALANCHE_ONBOARDING_INVENTORY_DEADLINE_MS = 15_000
/** The quota is a bonus line; it is dropped rather than waited for. */
export const CODEVALANCHE_ONBOARDING_USAGE_BUDGET_MS = 4_000

export async function readCodevalancheOnboardingJsonWithin(
  fetchImpl: typeof fetch,
  path: string,
  init: RequestInit,
  limitMs: number,
): Promise<unknown> {
  const controller = new AbortController()
  const outer = init.signal ?? null
  let timer: ReturnType<typeof setTimeout> | null = null
  let rejectWait: (reason: Error) => void = () => {}
  const wait = new Promise<never>((_, reject) => { rejectWait = reject })
  const named = (name: "TimeoutError" | "AbortError"): Error => {
    const failure = new Error(name === "TimeoutError" ? "timed out" : "aborted")
    failure.name = name
    return failure
  }
  const onOuterAbort = () => {
    controller.abort()
    rejectWait(named("AbortError"))
  }
  if (outer) {
    if (outer.aborted) onOuterAbort()
    else outer.addEventListener("abort", onOuterAbort, { once: true })
  }
  timer = setTimeout(() => {
    rejectWait(named("TimeoutError"))
    controller.abort()
  }, limitMs)
  try {
    return await Promise.race([
      (async () => {
        const response = await fetchImpl(path, { ...init, signal: controller.signal })
        return await response.json().catch(() => null)
      })(),
      wait,
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
    outer?.removeEventListener("abort", onOuterAbort)
  }
}
