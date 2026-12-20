/**
 * W4-F1 — ENDING A LOCAL RUN WHEN THE ENGINE HAS ALREADY DIED.
 *
 * The wave-4 acceptance killed `codevalanche-engine-control.exe` by pid while a
 * Claude Code run was executing against the loopback facade. The run ended with
 * the right reason — `local_engine_unavailable`, W3-F2's fix firing — but it
 * took **181.26 s** and ten `api_retry` attempts to get there, because the CLI
 * treats a refused connection as a transient network fault and works through
 * its own budget:
 *
 *     {"type":"system","subtype":"api_retry","attempt":N,"max_retries":10,
 *      "retry_delay_ms":32157,"error_status":null,"error":"unknown"}
 *
 * No status, no code, nothing the product can classify — and the product mirrors
 * it faithfully as `retryable:true, status:null, code:null, reason:"unknown"`.
 * So the existing non-retryable path (F-7, which ends the run on the first frame
 * carrying a permanent 4xx) never fires, and a user watches a run "work" for
 * three minutes against an engine whose process had already exited.
 *
 * THE PRODUCT CANNOT CLASSIFY WHAT THE HARNESS WILL NOT DESCRIBE — but it does
 * not have to. On this route the endpoint is Codevalanche's OWN engine, started
 * for this run, and asking whether it is still there is a direct observation
 * rather than an inference from a retry frame. That is what this watch does: on
 * each retry frame it probes the engine once, and the FIRST probe that says the
 * engine is gone ends the run.
 *
 * Three properties, each of them deliberate:
 *
 *   - IT NEVER ENDS A RUN THE ENGINE COULD STILL SERVE. A probe that says
 *     "reachable" does nothing at all, so a retry against a momentarily busy or
 *     restarting engine still goes through the harness's own ladder. This is why
 *     the watch re-probes on every frame instead of deciding once.
 *   - IT NEVER FAILS THE RUN ITSELF. A probe that throws is "no verdict": an
 *     observation that could not be made is not evidence of death.
 *   - IT IS DEAF ON THE CLOUD ROUTES. Nothing constructs it there, so Claude's
 *     and Codex's retry behaviour against a real API is byte-for-byte
 *     unchanged — which matters, because a cloud 5xx or a dropped stream
 *     genuinely is transient and the ladder is the correct response to it.
 */

type CodevalancheLocalEngineRetryFrame = {
  readonly attempt: number | null
  readonly status: number | null
  readonly code: string | null
  readonly reason: string
}

export type CodevalancheLocalEngineDeathWatch = {
  /**
   * Feed one transport-retry frame. Returns immediately: the probe it may start
   * is deliberately not awaited, because the caller is a stream handler and the
   * run must keep reading while the question is being answered.
   */
  observeRetryFrame(frame: CodevalancheLocalEngineRetryFrame): void
  /** True once the engine has been observed gone and the verdict delivered. */
  settled(): boolean
  /** Resolves when no probe is in flight. Tests need it; the product does not. */
  idle(): Promise<void>
}

export function createCodevalancheLocalEngineDeathWatch(input: {
  /**
   * Answers "does the engine this run is bound to still answer?". The product
   * passes the endpoint-trust probe, which reads the lock, matches the port and
   * requires the engine's own authenticated health identity — so a stale lock,
   * a port taken over by something else and a dead process all read as `false`.
   */
  readonly probeEngineReachable: () => Promise<boolean>
  /**
   * Called at most ONCE, on the first frame whose probe says the engine is
   * gone. The caller ends the run; this module decides nothing about how.
   */
  readonly onEngineGone: (verdict: {
    readonly attempt: number | null
    readonly reason: string
  }) => void
}): CodevalancheLocalEngineDeathWatch {
  let delivered = false
  // One probe at a time. Claude Code's frames arrive tens of seconds apart, but
  // a harness that emitted a burst of them must not open a burst of sockets
  // against an engine that is already struggling.
  let inFlight: Promise<void> | null = null

  const run = async (frame: CodevalancheLocalEngineRetryFrame) => {
    let reachable = true
    try {
      reachable = await input.probeEngineReachable()
    } catch {
      // An observation that could not be made is not evidence of death.
      return
    }
    if (reachable || delivered) return
    delivered = true
    input.onEngineGone({ attempt: frame.attempt, reason: frame.reason })
  }

  return {
    observeRetryFrame(frame) {
      if (delivered || inFlight) return
      inFlight = run(frame).finally(() => { inFlight = null })
      void inFlight.catch(() => { /* Termination belongs to onEngineGone; its failure must not dispatch a second death notification. */ })
    },
    settled: () => delivered,
    async idle() {
      while (inFlight) await inFlight.catch(() => { /* idle waits for the observer to settle; callback failure does not retry termination. */ })
    },
  }
}

/**
 * The one message a user reads when a local run ends this way.
 *
 * It names the engine first — the thing that stopped — and only then quotes
 * whatever the harness managed to say, verbatim and last, because on this path
 * the harness's own words are usually `unknown` and leading with them is how
 * W3-F2's "check your sign-in" reading happened in the first place.
 */
export function buildCodevalancheLocalEngineDeathMessage(input: {
  readonly harnessLabel: string
  readonly attempt: number | null
  readonly reason: string
}): string {
  const attempt = typeof input.attempt === "number" && input.attempt > 0
    ? ` on retry attempt ${input.attempt}`
    : ""
  return `The Codevalanche Local AI Engine stopped answering while this run was executing,`
    + ` so ${input.harnessLabel} could not continue. The engine was confirmed gone${attempt},`
    + ` so the run was ended instead of waiting out the harness's retries.`
    + ` Harness reason: ${input.reason}`
}
