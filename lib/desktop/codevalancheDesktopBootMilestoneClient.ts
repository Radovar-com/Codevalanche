/**
 * The page's one way to put a boot milestone in the shell's own timeline.
 *
 * WHY IT EXISTS. Lot 6 measured the boot of the installed EXE 125 times
 * (`_build/plan-20260912/lot6/README.md`): between `proxy.ready` at 2,480 ms
 * p50 and `studio.did-finish-load` at 10,307 ms p50 the shell's boot timeline
 * carries NO milestones — 7.8 s of median boot with nothing inside it — because
 * the three facts that fill it can only be asserted by the renderer:
 *
 * * `session.restored` — the session store published `authenticated`.
 * * `selection.authorized` — the composer's resolved model selection became
 *   runnable.
 * * `studio.interactive` — the composer is mounted and enabled AND the submit
 *   gate is open, i.e. the first prompt would be accepted.
 *
 * WHAT IT DELIBERATELY IS NOT. It is not a metrics client and not a queue. One
 * call per fact, no retry, no buffering, nothing kept if the host is absent.
 * A browser tab, `next dev`, a Playwright page and a server render all take the
 * no-op path, because `session.restored` in a browser is a milestone of a boot
 * that did not happen.
 *
 * IT MUST NEVER THROW. It runs inside the render path of the Studio's boot; a
 * throw here would turn an observability gap into a blank window. Every read is
 * guarded and a rejected invoke is swallowed — a milestone that failed to be
 * recorded is a missing line in a log, and the log is not worth the page.
 */
import {
  CODEVALANCHE_DESKTOP_BOOT_MILESTONE_NAMES,
  type CodevalancheDesktopBootMilestoneDetail,
  type CodevalancheDesktopBootMilestoneName,
} from "./codevalancheDesktopHostContract.ts"

type CodevalancheDesktopBootMilestoneBridge = {
  reportMilestone(
    event: string,
    extra?: CodevalancheDesktopBootMilestoneDetail | null,
  ): unknown
}

type CodevalancheDesktopBootMilestoneGlobalLike = {
  readonly codevalancheDesktop?: {
    readonly capabilities?: { readonly bootMilestones?: unknown } | null
    readonly boot?: Partial<CodevalancheDesktopBootMilestoneBridge> | null
  } | null
}

/**
 * Reported once per DOCUMENT, latched here.
 *
 * The shell latches the same three once per PROCESS, which is the guard that
 * matters for the log: a reload re-runs every emitter in the page and gets a
 * fresh module instance, so this set alone would let a second boot line be
 * written. Both latches exist because they answer different questions — this
 * one stops a re-render from making a second call, the shell's stops a reload
 * from making a second LINE.
 */
const reported = new Set<CodevalancheDesktopBootMilestoneName>()

/**
 * The bridge, or null when there is no host that keeps a boot timeline.
 *
 * Gated on the capability flag AND on the function, the same way every other
 * client in this directory is: a host that advertises the capability without
 * the method, or the method without the capability, is a host this page must
 * not call.
 */
export function readCodevalancheDesktopBootMilestoneBridge(
  globalLike: unknown = globalThis,
): CodevalancheDesktopBootMilestoneBridge | null {
  try {
    const host = (globalLike as CodevalancheDesktopBootMilestoneGlobalLike | null | undefined)
      ?.codevalancheDesktop
    if (!host || host.capabilities?.bootMilestones !== true) return null
    const report = host.boot?.reportMilestone
    return typeof report === "function"
      ? { reportMilestone: (event, extra) => report.call(host.boot, event, extra) }
      : null
  } catch {
    return null
  }
}

/** Whether this document has already reported `event`. */
export function hasReportedCodevalancheDesktopBootMilestone(
  event: CodevalancheDesktopBootMilestoneName,
): boolean {
  return reported.has(event)
}

/**
 * Report one milestone, at most once per document.
 *
 * Returns true only when the call reached the host — so a test can tell "no
 * host" from "already reported" from "reported now" without reading the log.
 */
export function reportCodevalancheDesktopBootMilestone(
  event: CodevalancheDesktopBootMilestoneName,
  extra?: CodevalancheDesktopBootMilestoneDetail | null,
  globalLike: unknown = globalThis,
): boolean {
  // An unknown name never reaches the host: the shell would refuse it, and a
  // refusal the page could have prevented is noise in a boot log.
  if (!(CODEVALANCHE_DESKTOP_BOOT_MILESTONE_NAMES as readonly string[]).includes(event)) return false
  if (reported.has(event)) return false
  const bridge = readCodevalancheDesktopBootMilestoneBridge(globalLike)
  if (bridge === null) return false
  // Latched BEFORE the call. A host that throws synchronously must not leave
  // the milestone unlatched and get called again on the next render.
  reported.add(event)
  try {
    const answer = bridge.reportMilestone(event, extra ?? null)
    if (answer && typeof (answer as { catch?: unknown }).catch === "function") {
      ;(answer as Promise<unknown>).catch(() => {})
    }
  } catch {
    // Deliberate: see the module comment. A log line is not worth the page.
  }
  return true
}

/** Test seam. The latch is module state and every test needs its own. */
export function resetCodevalancheDesktopBootMilestonesForTesting(): void {
  reported.clear()
}
