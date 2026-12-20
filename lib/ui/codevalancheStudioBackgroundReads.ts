"use client"

/**
 * Bulk sidebar and power-observation reads share this budget. Independent
 * per-surface limits still exhaust the browser's six HTTP/1 connections.
 * Foreground requests do not enter this queue. A slot covers the whole read,
 * including response.json(), and is never released merely because it aborted.
 */
export function createCodevalancheStudioBackgroundReads() {
  const pending: Array<{ start: () => void }> = []
  let active = 0
  const cancelled = () => new DOMException("Background read cancelled", "AbortError")
  const drain = () => {
    while (active < 2 && pending.length > 0) pending.shift()!.start()
  }

  function run<Result>(read: () => Promise<Result>, signal?: AbortSignal): Promise<Result> {
    if (signal?.aborted) return Promise.reject(cancelled())
    return new Promise<Result>((resolve, reject) => {
      const abortPending = () => {
        const index = pending.indexOf(entry)
        if (index < 0) return
        pending.splice(index, 1)
        signal?.removeEventListener("abort", abortPending)
        reject(cancelled())
      }
      const entry = { start: () => {
        signal?.removeEventListener("abort", abortPending)
        active += 1
        void Promise.resolve().then(() => {
          if (signal?.aborted) throw cancelled()
          return read()
        }).then(resolve, reject).finally(() => {
          active -= 1
          drain()
        })
      } }
      signal?.addEventListener("abort", abortPending, { once: true })
      pending.push(entry)
      drain()
    })
  }
  return { run }
}

/**
 * THE BOOT'S REQUEST BUDGET: nothing a first prompt does not need goes on the
 * wire before the first prompt is admissible.
 *
 * WHY IT EXISTS. On the installed 0.2.7717 the permission request that gates
 * `promptAdmissible` was created on the page clock at 754-2 032 ms and did not
 * reach `requestStart` for another 395-1 811 ms
 * (`_build/mandat-completion-20260916/m2-7717-fable-series-receipt.md`).
 * `connectStart === connectEnd === startTime` on every one of the five boots:
 * no connection was opened, so the delay is the WebView's per-host queue.
 * Thirteen requests are issued between navigation and admissibility and the
 * WebView keeps six connections per host, so the one request the boot was
 * waiting for sat behind reads for a sidebar, a badge and a runs list that
 * nobody can look at until the composer is live anyway.
 *
 * IT LIVES IN THIS FILE, not in one of its own, and that is deliberate. The
 * mounted suites compile this module into a closed module map in a real page
 * (`tests/codevalanche-studio-sidebar-background-reads-mounted.test.mts:137`
 * and the two beside it); a `require` of anything that is not in that map
 * throws and takes the page with it. The budget and the barrier are one
 * question — when may a background read go on the wire — so they are one
 * module with no imports rather than two with an edge between them.
 *
 * IT IS OPEN UNTIL SOMETHING DECLARES A BOOT. Same law as
 * `useCodevalancheStudioBootHold`'s absent register and
 * `CodevalancheStudioFirstSurfaceReadiness`'s default: a surface mounted
 * outside a booting Studio — the standalone settings route, a mounted test, a
 * Storybook-shaped harness — has no boot to wait for, and a default that turned
 * "no boot" into "never" would be the same bug those two already refuse.
 * `StudioLayoutChrome` holds it as it renders, `CodevalancheStudioShell` holds
 * it too (the browser-remote Studio has no chrome); the composer releases it.
 *
 * ONE BOOT PER DOCUMENT. Once the composer has admitted (or the bound has
 * passed), a later hold is not a boot: a remount, a reconnect or a navigation
 * back into `/studio` does not hold the sidebar again. A document that booted
 * outside `/studio` and has never admitted is held when it first enters it.
 *
 * THE FALLBACK IS NOT OPTIONAL. A boot with no runnable model never becomes
 * admissible, and a sidebar that never loads because the composer never opened
 * would be worse than a slow boot. The hold arms a bound and opens itself when
 * it expires. The bound is the boot gate's own
 * `CODEVALANCHE_STUDIO_BOOT_GATE_LIMIT_MS`: past it the gate has already given
 * up on the picture, so there is nothing left to protect. It counts from when
 * the Studio can mount (the session settled, or the shell rendered), never
 * from the chrome's first paint: on a cold boot the session alone can take
 * most of six seconds, and a bound spent before the composer exists protects
 * nothing.
 */
export const CODEVALANCHE_STUDIO_BOOT_ADMISSION_FALLBACK_MS = 6_000

type BootAdmissionScheduler = {
  readonly setTimeout: (callback: () => void, delayMs: number) => unknown
  readonly clearTimeout: (handle: unknown) => void
}

export function createCodevalancheStudioBootAdmission(input: {
  readonly fallbackMs?: number
  readonly scheduler?: BootAdmissionScheduler
} = {}) {
  const fallbackMs = Math.max(0, input.fallbackMs ?? CODEVALANCHE_STUDIO_BOOT_ADMISSION_FALLBACK_MS)
  const scheduler = input.scheduler ?? {
    setTimeout: (callback: () => void, delayMs: number) => globalThis.setTimeout(callback, delayMs),
    clearTimeout: (handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  }
  const abandoned = () => new DOMException("Boot admission cancelled", "AbortError")
  let held = false
  let admittedOnce = false
  let timer: unknown = null
  const waiting = new Set<() => void>()

  const admit = () => {
    admittedOnce = true
    if (!held) return
    held = false
    if (timer !== null) {
      scheduler.clearTimeout(timer)
      timer = null
    }
    // Copied before the walk: a resumed read may enqueue another one, and it
    // must go straight through rather than into a set being iterated.
    const resumable = [...waiting]
    waiting.clear()
    for (const resume of resumable) resume()
  }

  const startFallback = () => {
    if (!held || timer !== null) return
    timer = scheduler.setTimeout(() => {
      timer = null
      admit()
    }, fallbackMs)
  }

  const hold = (input: { readonly startFallback?: boolean } = {}) => {
    if (admittedOnce) return
    held = true
    if (input.startFallback !== false) startFallback()
  }

  function after<Result>(read: () => Promise<Result>, signal?: AbortSignal): Promise<Result> {
    if (!held) return read()
    if (signal?.aborted) return Promise.reject(abandoned())
    return new Promise<Result>((resolve, reject) => {
      const resume = () => {
        signal?.removeEventListener("abort", abandon)
        // A microtask, so a caller that admits from inside a React effect is
        // not re-entered synchronously by the reads it just released.
        void Promise.resolve().then(() => {
          if (signal?.aborted) throw abandoned()
          return read()
        }).then(resolve, reject)
      }
      const abandon = () => {
        if (!waiting.delete(resume)) return
        reject(abandoned())
      }
      signal?.addEventListener("abort", abandon, { once: true })
      waiting.add(resume)
    })
  }

  return { after, admit, hold, startFallback, isHeld: () => held, pendingCount: () => waiting.size }
}

// One module instance per renderer, shared by the two background consumers.
// No replacement of fetch, session state, agent admission, or the wake gate.
const backgroundReads = createCodevalancheStudioBackgroundReads()
const bootAdmission = createCodevalancheStudioBootAdmission()

/**
 * A Studio boot is starting: hold every background read until the composer says
 * a prompt would be accepted. Called as the chrome renders, so it is in force
 * before any descendant effect — including the streamed conversation — has had
 * a turn, and again as the shell renders. Idempotent, and a no-op once this
 * document has admitted: a second boot in one document is a reload.
 * `startFallback: false` holds without starting the bound; the chrome starts it
 * once the session has settled (see `startCodevalancheStudioBootAdmissionFallback`).
 */
export function holdCodevalancheStudioBootBackgroundReads(input?: { readonly startFallback?: boolean }): void {
  bootAdmission.hold(input)
}

/** Start the bound of a hold taken without one. Idempotent; never restarts it. */
export function startCodevalancheStudioBootAdmissionFallback(): void {
  bootAdmission.startFallback()
}

/**
 * The composer's one call, made from the same commit that reports
 * `studio.interactive`. Idempotent.
 */
export function admitCodevalancheStudioBootBackgroundReads(): void {
  bootAdmission.admit()
}

/**
 * Run this read once the first prompt is admissible — or immediately, when no
 * boot is holding. Rejects with an `AbortError` if `signal` fires while
 * waiting. For a one-shot boot read that must NOT also take a slot in the bulk
 * budget above.
 */
export function runAfterCodevalancheStudioBootAdmission<Result>(
  read: () => Promise<Result>,
  signal?: AbortSignal,
): Promise<Result> {
  return bootAdmission.after(read, signal)
}

/**
 * THE ONE READ THE BARRIER MUST NOT TOUCH: the rest of the payload a mounted
 * surface is ALREADY rendering.
 *
 * The rule the barrier follows is "a read that ADDS a surface waits". A read
 * that COMPLETES the payload the user is already looking at is the opposite
 * case, and deferring it is not free: it does not delay a surface, it re-keys
 * one, later, under the person using it.
 *
 * MEASURED, not reasoned. `app/studio/page.tsx:329` server-renders
 * `previewSession: null` and the studio-panels read supplies the real one; the
 * inspector treats a `pageUrl` transition as a NEW DOCUMENT and resets
 * (`InspectorContainer.tsx:366-368`). Behind the barrier that transition moved
 * from the first second of the page to whenever the composer became admissible
 * — on `8de0434f2` that was in the middle of an annotation the user had already
 * typed into, and `tests/e2e/codevalanche-studio-preview-annotation.spec.ts`
 * lost its annotate mode, its draft and its composer between `fill` and the
 * Enter that should have been refused by the stale-launch check.
 *
 * So the payload reads keep the two-slot budget they already had and nothing
 * else. A surface that is not on screen yet is what `runCodevalancheStudio-
 * BackgroundRead` is for.
 */
export function runCodevalancheStudioPayloadRead<Result>(
  read: () => Promise<Result>,
  signal?: AbortSignal,
): Promise<Result> {
  return backgroundReads.run(read, signal)
}

/**
 * The two-slot budget, BEHIND the boot barrier.
 *
 * The budget bounds how many bulk reads run at once; it says nothing about WHEN
 * the first of them may start, and on a boot that is the question. The barrier
 * is composed here rather than inside `createCodevalancheStudioBackgroundReads`
 * so the factory stays the pure, separately-tested budget it already is, and so
 * a slot is taken only once the read is actually allowed to run.
 *
 * For a read whose ANSWER ADDS a surface. See `runCodevalancheStudioPayloadRead`
 * for the case this must not be used for.
 */
export function runCodevalancheStudioBackgroundRead<Result>(
  read: () => Promise<Result>,
  signal?: AbortSignal,
): Promise<Result> {
  return bootAdmission.after(() => backgroundReads.run(read, signal), signal)
}
