export type AsciiMotionOptions = { requestFrame: (callback: FrameRequestCallback) => number; cancelFrame: (id: number) => void; draw: (seconds: number) => void }
/** One owned frame chain; visibility and reduced motion are independent gates. */
export function createAsciiMotionDriver(options: AsciiMotionOptions) {
  let visible = false, reduced = false, disposed = false
  let frame: number | null = null, lastPaint = -Infinity, lastSample: number | null = null, elapsed = 0
  const cancel = () => { if (frame !== null) options.cancelFrame(frame); frame = null }
  const queue = () => { if (!disposed && visible && !reduced && frame === null) frame = options.requestFrame(tick) }
  const tick: FrameRequestCallback = time => {
    frame = null
    if (disposed || !visible || reduced) return
    if (lastSample !== null) elapsed += Math.min(.1, Math.max(0, time - lastSample) / 1000)
    lastSample = time
    if (time - lastPaint >= 1000 / 30) { lastPaint = time; options.draw(elapsed) }
    queue()
  }
  return {
    setVisible(value: boolean) {
      if (disposed || value === visible) return
      visible = value; cancel(); lastPaint = -Infinity; lastSample = null
      if (visible) { if (reduced) options.draw(elapsed); else queue() }
    },
    setReducedMotion(value: boolean) {
      if (disposed || value === reduced) return
      reduced = value; cancel(); lastPaint = -Infinity; lastSample = null
      if (visible) { if (reduced) options.draw(elapsed); else queue() }
    },
    invalidate() { if (!disposed && visible) { if (reduced) options.draw(elapsed); else queue() } },
    dispose() { disposed = true; visible = false; cancel() },
  }
}
