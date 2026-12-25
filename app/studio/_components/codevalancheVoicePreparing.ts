/** An engine that is already loaded answers sooner than this; only a real wait is said on screen. */
const CODEVALANCHE_VOICE_PREPARING_AFTER_MS = 1_200

/**
 * Says when the speech engine is still loading (Maintainer, 23 Dec 2026: on a busy
 * computer it took a minute, the composer said "Listening" all along, and
 * voice mode looked dead). The warm call answers once the engine is ready.
 */
export function watchCodevalancheVoicePreparing(
  warm: () => unknown,
  onPreparing: (preparing: boolean) => void,
  timers: Pick<typeof globalThis, "setTimeout" | "clearTimeout"> = globalThis,
): { warm(): void; stop(): void } {
  let pending = 0
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const settle = () => {
    if (timer !== null) timers.clearTimeout(timer)
    timer = null
    onPreparing(false)
  }
  return {
    warm() {
      const answer = warm()
      if (!(answer instanceof Promise)) return
      pending += 1
      timer ??= timers.setTimeout(() => { if (!stopped) onPreparing(true) }, CODEVALANCHE_VOICE_PREPARING_AFTER_MS)
      const done = () => { pending -= 1; if (pending === 0 && !stopped) settle() }
      void answer.then(done, done)
    },
    stop() { stopped = true; settle() },
  }
}
