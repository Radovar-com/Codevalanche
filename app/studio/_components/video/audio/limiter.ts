// Several tracks can add up past full scale. Turn the loud stretch down smoothly instead of
// bending the wave: a flattened wave sounds harsh, and AAC then pushes it back over the limit.
const ceiling = 10 ** (-1 / 20)
/** Frames handled at once, and how far past them the peaks are read: about 5 ms. */
export const limiterStep = 256
// Share of the missing level regained per step, about 150 ms in all.
const regain = 1 - Math.exp(-limiterStep / 48_000 / .15)

/**
 * Limits successive blocks of one mix, in place. `channels` hold `count` frames to limit and, except at
 * the end of the mix, `limiterStep` more to look at. `count` is a multiple of `limiterStep` except at the end.
 */
export function createLimiter() {
  let gain: number | undefined
  return (channels: Float32Array[], count: number) => {
    const allowed = (from: number) => {
      let highest = 0
      for (const data of channels) {
        const last = Math.min(data.length, from + limiterStep)
        for (let i = from; i < last; i++) highest = Math.max(highest, Math.abs(data[i]))
      }
      return highest > ceiling ? ceiling / highest : 1
    }
    let here = allowed(0)
    for (let at = 0; at < count; at += limiterStep) {
      const ahead = allowed(at + limiterStep)
      const from = gain ?? here
      // Both ends of the step are low enough for its own peak, so every frame between them is too.
      const to = Math.min(here, ahead, from + (1 - from) * regain)
      if (from < 1 || to < 1) for (const data of channels) {
        const last = Math.min(count, at + limiterStep)
        for (let i = at; i < last; i++) data[i] *= from + (to - from) * (i - at) / limiterStep
      }
      gain = to
      here = ahead
    }
  }
}
