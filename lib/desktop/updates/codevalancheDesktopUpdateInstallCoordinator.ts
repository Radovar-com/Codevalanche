export const CODEVALANCHE_DESKTOP_UPDATE_INSTALL_COUNTDOWN_MS = 10_000

export type CodevalancheDesktopUpdateInstallAction = "install" | "open-installer" | "development"
export type CodevalancheDesktopUpdateInstallPhase = "idle" | "checking" | "countdown" | "deferred" | "blocked" | "launching"
export type CodevalancheDesktopUpdateInstallSnapshot = Readonly<{
  version: string
  phase: CodevalancheDesktopUpdateInstallPhase
  remainingSeconds: number
  error: string
}>
export type CodevalancheDesktopUpdateInstallResult = Readonly<{
  outcome: "launched" | "deferred" | "blocked" | "cancelled"
  error?: string
}>

/** Renderer scheduling only. Every launcher still needs the native final idle/freeze gate. */
export function createCodevalancheDesktopUpdateInstallCoordinator(input: {
  readReadiness: (version: string) => Promise<{ free: boolean; error?: string }>
  now?: () => number
  schedule?: (callback: () => void, delayMs: number) => unknown
  cancelTimer?: (handle: unknown) => void
}) {
  const now = input.now ?? (() => performance.now())
  const schedule = input.schedule ?? ((callback, delay) => setTimeout(callback, delay))
  const cancelTimer = input.cancelTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const listeners = new Set<() => void>()
  const deferredVersions = new Set<string>()
  let generation = 0
  let state: CodevalancheDesktopUpdateInstallSnapshot = { version: "", phase: "idle", remainingSeconds: 0, error: "" }
  let completed: { version: string; generation: number; automatic: boolean } | null = null
  type Attempt = {
    version: string
    generation: number
    /** Asked by the lifecycle, not a click: quiet until its countdown starts. */
    automatic: boolean
    deadline: number | null
    timer: unknown
    launch: () => Promise<{ ok: boolean; error?: string }>
    promise: Promise<CodevalancheDesktopUpdateInstallResult>
    resolve: (result: CodevalancheDesktopUpdateInstallResult) => void
  }
  let pending: Attempt | null = null

  function publish(next: CodevalancheDesktopUpdateInstallSnapshot) {
    if (state.version === next.version && state.phase === next.phase && state.remainingSeconds === next.remainingSeconds && state.error === next.error) return
    state = Object.freeze(next)
    for (const listener of listeners) listener()
  }
  const current = (attempt: Attempt) => pending === attempt && generation === attempt.generation
  function finish(attempt: Attempt, result: CodevalancheDesktopUpdateInstallResult, phase: CodevalancheDesktopUpdateInstallPhase) {
    if (!current(attempt)) return
    if (attempt.timer !== null) cancelTimer(attempt.timer)
    pending = null
    if (result.outcome !== "launched") completed = null
    publish({ version: attempt.version, phase, remainingSeconds: 0, error: result.error ?? "" })
    attempt.resolve(result)
  }
  function cancel(outcome: "cancelled" | "deferred", phase: "idle" | "deferred") {
    const attempt = pending
    if (attempt) finish(attempt, { outcome }, phase)
    generation++
    completed = null
  }
  async function probe(attempt: Attempt): Promise<void> {
    if (!current(attempt)) return
    if (attempt.deadline !== null) {
      const seconds = Math.max(0, Math.ceil((attempt.deadline - now()) / 1_000))
      publish({ version: attempt.version, phase: seconds ? "countdown" : "checking", remainingSeconds: seconds, error: "" })
    }
    let ready: { free: boolean; error?: string } | undefined
    try { ready = await input.readReadiness(attempt.version) } catch { ready = undefined }
    if (!current(attempt)) return
    if (ready?.free !== true) {
      finish(attempt, { outcome: "blocked", error: ready?.error || "update_activity_unavailable" }, "blocked")
      return
    }
    if (attempt.deadline === null) attempt.deadline = now() + CODEVALANCHE_DESKTOP_UPDATE_INSTALL_COUNTDOWN_MS
    const remaining = Math.max(0, attempt.deadline - now())
    if (remaining > 0) {
      publish({ version: attempt.version, phase: "countdown", remainingSeconds: Math.ceil(remaining / 1_000), error: "" })
      const elapsed = CODEVALANCHE_DESKTOP_UPDATE_INSTALL_COUNTDOWN_MS - remaining
      const untilNextSecond = 1_000 - (elapsed % 1_000)
      attempt.timer = schedule(() => { attempt.timer = null; void probe(attempt) }, Math.min(untilNextSecond, remaining))
      return
    }
    // This probe is a new observation at the deadline, never the initial clear answer.
    completed = { version: attempt.version, generation: attempt.generation, automatic: attempt.automatic }
    publish({ version: attempt.version, phase: "launching", remainingSeconds: 0, error: "" })
    let result: { ok: boolean; error?: string }
    try { result = await attempt.launch() } catch { result = { ok: false, error: "staged_installer_failed" } }
    if (!current(attempt)) return
    finish(attempt, result.ok ? { outcome: "launched" } : { outcome: "blocked", error: result.error || "staged_installer_failed" }, result.ok ? "launching" : "blocked")
  }

  return {
    snapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    request(request: { version: string; action: CodevalancheDesktopUpdateInstallAction; automatic?: boolean; launch: () => Promise<{ ok: boolean; error?: string }> }): Promise<CodevalancheDesktopUpdateInstallResult> {
      const version = request.version.trim()
      if (!version) return Promise.resolve({ outcome: "blocked", error: "update_version_unavailable" })
      if (completed?.version === version && completed.generation === generation) return Promise.resolve({ outcome: "launched" })
      if (request.automatic && deferredVersions.has(version)) return Promise.resolve({ outcome: "deferred" })
      if (pending?.version === version) {
        // A click joins the automatic attempt already asking: it becomes the
        // person's intent (Later no longer holds it back, a settings change no
        // longer withdraws it) and it shows that it is being checked.
        if (!request.automatic && pending.automatic) {
          pending.automatic = false
          deferredVersions.delete(version)
          if (pending.deadline === null) publish({ version, phase: "checking", remainingSeconds: 0, error: "" })
        }
        return pending.promise
      }
      cancel("cancelled", "idle")
      if (!request.automatic) deferredVersions.delete(version)
      let resolve!: Attempt["resolve"]
      const promise = new Promise<CodevalancheDesktopUpdateInstallResult>((settle) => { resolve = settle })
      const attempt: Attempt = { version, generation, automatic: request.automatic === true, deadline: null, timer: null, launch: request.launch, promise, resolve }
      pending = attempt
      // #137 (12 Oct 2026): an AUTOMATIC attempt asks quietly. Publishing
      // "checking" here drew "Install and restart · Later" for the moment the
      // readiness answer took, and a busy answer took it away again - on every
      // 5 s poll while a run was active. Only a free answer, which starts the
      // countdown, makes an automatic attempt visible; a click shows at once.
      if (!attempt.automatic) publish({ version, phase: "checking", remainingSeconds: 0, error: "" })
      void probe(attempt)
      return promise
    },
    defer(version: string) {
      deferredVersions.add(version)
      if ((pending && pending.version !== version) || (completed && completed.version !== version)) return
      cancel("deferred", "deferred")
      publish({ version, phase: "deferred", remainingSeconds: 0, error: "" })
    },
    observeVersion(version: string | null) {
      const next = version ?? ""
      if ((pending && pending.version !== next) || (completed && completed.version !== next)) {
        cancel("cancelled", "idle")
        publish({ version: next, phase: "idle", remainingSeconds: 0, error: "" })
      }
    },
    cancelAutomatic() { if (pending?.automatic || completed?.automatic) cancel("cancelled", "idle") },
    cancel() { cancel("cancelled", "idle") },
    hasCompletedCountdown(version: string) { return completed?.version === version && completed.generation === generation },
  }
}
