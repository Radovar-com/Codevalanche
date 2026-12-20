/** Private control for one child already spawned by an official login launcher. */
type CodevalancheDesktopOwnedLoginClose = Readonly<{ exitCode: number | null }>
export type CodevalancheDesktopOwnedLoginControl = Readonly<{
  /** Resolves only on close, never on exit, error or an accepted kill request. */
  closed: Promise<CodevalancheDesktopOwnedLoginClose>
  stopOwned: () => Promise<boolean>
  waitOwnedClosed: () => Promise<boolean>
}>
type OwnedLoginChild = {
  once(event: "close", listener: (exitCode: number | null) => void): unknown
  kill?: () => boolean
}
const CLOSE_TIMEOUT_MS = 2_000

export function createCodevalancheDesktopOwnedLoginControl(
  child: OwnedLoginChild,
  options: { timeoutMs?: number } = {},
): CodevalancheDesktopOwnedLoginControl {
  const timeoutMs = Math.min(30_000, Math.max(1, Math.trunc(options.timeoutMs ?? CLOSE_TIMEOUT_MS)))
  let observed = false
  let resolveClosed!: (value: CodevalancheDesktopOwnedLoginClose) => void
  const closed = new Promise<CodevalancheDesktopOwnedLoginClose>(resolve => { resolveClosed = resolve })
  const waiters = new Set<() => void>()
  child.once("close", exitCode => {
    if (observed) return
    observed = true
    resolveClosed(Object.freeze({ exitCode: typeof exitCode === "number" && Number.isFinite(exitCode) ? exitCode : null }))
    for (const resolve of waiters) resolve()
    waiters.clear()
  })
  const waitOwnedClosed = () => {
    if (observed) return Promise.resolve(true)
    return new Promise<boolean>(resolve => {
      const onClose = () => { clearTimeout(timer); waiters.delete(onClose); resolve(true) }
      const timer = setTimeout(() => { waiters.delete(onClose); resolve(false) }, timeoutMs)
      waiters.add(onClose)
      if (observed) onClose()
    })
  }
  let stopping: Promise<boolean> | undefined
  const stopOwned = () => {
    if (observed) return Promise.resolve(true)
    if (stopping) return stopping
    // Observe close before kill: an injected or native child can close synchronously.
    const waiting = waitOwnedClosed()
    try { child.kill?.() } catch { /* Keep ownership until close; no raw failure data leaves this control. */ }
    stopping = waiting.finally(() => { stopping = undefined })
    return stopping
  }
  return Object.freeze({ closed, stopOwned, waitOwnedClosed })
}
