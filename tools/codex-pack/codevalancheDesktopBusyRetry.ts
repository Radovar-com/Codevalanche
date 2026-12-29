/**
 * Windows keeps a folder "in use" for a moment after the last process that
 * held it has exited (handle release, antivirus scan, the CLI's own helpers
 * closing). Codex 0.175 and later hold their CODEX_HOME a little longer than
 * 0.174 did, and one immediate EBUSY on cleanup made the canary and the
 * harness robot's qualifier refuse every newer Codex (robot run 48366974931,
 * 9 Dec 2026), so no new model reached the app.
 *
 * Retries one filesystem step while it fails with a transient "busy" code;
 * any other error, and the last busy one, is thrown unchanged.
 */
const BUSY_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"])

export async function retryCodevalancheWhileBusy<T>(
  step: () => T,
  options: { readonly attempts?: number; readonly delayMs?: number; readonly sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 40)
  const delayMs = Math.max(0, options.delayMs ?? 250)
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  for (let attempt = 1; ; attempt++) {
    try {
      return step()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (attempt >= attempts || !code || !BUSY_CODES.has(code)) throw error
      await sleep(delayMs)
    }
  }
}
