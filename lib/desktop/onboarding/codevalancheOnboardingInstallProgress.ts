import { isCodevalancheDesktopHostCliUpdateProgressEvent } from "../host-contract/codevalancheDesktopHostCliUpdateSchemas.ts"

/**
 * What the walk draws while a CLI is being installed: which one, and which of
 * the installer's own phases it is in. There is no percentage and no byte
 * count here because the installer publishes neither; a bar that moved by
 * itself would be a drawing, not a measurement.
 */
export type CodevalancheOnboardingInstallProgress = {
  readonly cliId: "claude" | "codex"
  readonly phase: "validating" | "updating" | "rechecking"
}

type CliProgressHost = {
  readonly codevalancheDesktop?: {
    readonly cliUpdates?: { readonly onProgress?: (callback: (frame: unknown) => void) => (() => void) | void }
  }
}

/**
 * The CLI bridge's progress frames for one install, reduced to the phase the
 * walk draws. Frames for another CLI, malformed frames and the two terminal
 * phases (the install call's own answer reports those) are ignored. Returns
 * the unsubscribe; with no bridge (a browser tab) it is a no-op.
 */
export function subscribeToCodevalancheOnboardingCliProgress(
  cliId: string,
  onPhase: (phase: CodevalancheOnboardingInstallProgress["phase"]) => void,
  host: CliProgressHost = globalThis as never,
): () => void {
  const subscribe = host.codevalancheDesktop?.cliUpdates?.onProgress
  if (typeof subscribe !== "function") return () => {}
  const unsubscribe = subscribe((frame) => {
    if (!isCodevalancheDesktopHostCliUpdateProgressEvent(frame) || frame.cliId !== cliId) return
    if (frame.phase === "validating" || frame.phase === "updating" || frame.phase === "rechecking") onPhase(frame.phase)
  })
  return typeof unsubscribe === "function" ? unsubscribe : () => {}
}
