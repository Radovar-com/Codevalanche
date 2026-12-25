/**
 * The picture inside the reasoning-effort rail: a stream that runs into the knob.
 *
 * One number, `energy` (0 at the first step, 1 at the last), decides everything
 * a person can see: how fast the stream runs, how many bubbles it carries,
 * when round bubbles stretch into streaks, when the filaments and the sparks
 * come in. Nothing here knows the name of a step, so a model with three steps
 * and one with six both run from calm to full.
 */

type FlowColor = readonly [number, number, number]
/** Tail, middle, head and the light that drifts over them, for one stop of the scale. */
export type EffortFlowStop = readonly [FlowColor, FlowColor, FlowColor, FlowColor]

export type EffortFlowTarget = {
  /** Where the active step sits, 0..1. */
  readonly energy: number
  /** False when no step is active: the rail stays empty. */
  readonly filled: boolean
  /** The native faster speed is on. */
  readonly fast: boolean
  /** Persistent: the stream fills the whole rail and never ends at a knob. */
  readonly endless: boolean
}

type Bubble = { x: number; lane: number; size: number; pace: number; phase: number; light: number }
type Spark = { x: number; y: number; vx: number; vy: number; age: number; life: number; size: number }

/** Room around the rail for the glow and the sparks, in px; `.cv-effort-flow` hangs out by the same. */
const EFFORT_FLOW_BLEED = 14
/** Stream always visible before the first step, so even the calmest one shows its bubbles, in px; `--cv-effort-lead`. */
export const EFFORT_FLOW_LEAD = 36
const MAX_BUBBLES = 64
const MAX_SPARKS = 48
const GLIDE_SECONDS = 0.3

const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value))
const mix = (from: number, to: number, share: number) => from + (to - from) * share
const smooth = (low: number, high: number, value: number) => {
  const share = clamp((value - low) / (high - low))
  return share * share * (3 - 2 * share)
}
const ink = (color: FlowColor, alpha: number) => `rgba(${color[0] | 0},${color[1] | 0},${color[2] | 0},${clamp(alpha).toFixed(3)})`
const mixInk = (from: FlowColor, to: FlowColor, share: number): FlowColor => [mix(from[0], to[0], share), mix(from[1], to[1], share), mix(from[2], to[2], share)]
const WHITE: FlowColor = [255, 255, 255]

/** The glide the CSS layers use, cubic-bezier(0.32, 0.72, 0, 1), so knob and stream travel together. */
function glide(progress: number): number {
  let low = 0, high = 1, t = progress
  for (let step = 0; step < 14; step++) {
    const x = 3 * (1 - t) * (1 - t) * t * 0.32 + t * t * t
    if (x < progress) low = t; else high = t
    t = (low + high) / 2
  }
  return 3 * (1 - t) * (1 - t) * t * 0.72 + 3 * (1 - t) * t * t + t * t * t
}

/** Small repeatable generator: the same frames every time the panel opens. */
function createRandom(seed: number) {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

/** How fast the stream runs, in px per second. Each step is clearly faster than the one before it. */
function effortFlowSpeed(energy: number, fast: number): number {
  return 11 * Math.pow(21, clamp(energy)) * (1 + 0.7 * fast)
}

export function createEffortFlowRenderer(context: CanvasRenderingContext2D) {
  const random = createRandom(20261223)
  const bubbles: Bubble[] = Array.from({ length: MAX_BUBBLES }, () => ({
    x: random(), lane: random() * 2 - 1, size: random(), pace: 0.65 + random() * 0.7, phase: random() * Math.PI * 2, light: 0.45 + random() * 0.55,
  }))
  const sparks: Spark[] = []
  let stops: readonly EffortFlowStop[] = []
  let width = 0, height = 0, scale = 1, rtl = false
  let target: EffortFlowTarget = { energy: 0, filled: false, fast: false, endless: false }
  let energy = 0, glideFrom = 0, glideAge = GLIDE_SECONDS, fast = 0, endless = 0, filled = 0
  let drift = 0, clock = 0, pulse = 0, sparkDebt = 0, arcIn = 0.35, arcAge = 1, arc: number[] = []

  function settle() {
    energy = target.energy; glideFrom = energy; glideAge = GLIDE_SECONDS
    fast = target.fast ? 1 : 0; endless = target.endless ? 1 : 0; filled = target.filled || target.endless ? 1 : 0
    pulse = 0; sparks.length = 0; arcAge = 1
  }

  /** The knob's centre on the rail: the same travel the CSS layers use. */
  function knobAt(at: number) {
    const radius = height / 2 - EFFORT_FLOW_BLEED
    return EFFORT_FLOW_LEAD + radius + at * (width - EFFORT_FLOW_BLEED * 2 - EFFORT_FLOW_LEAD - radius * 2)
  }

  function colors(at: number): EffortFlowStop {
    const position = clamp(at) * (stops.length - 1), index = Math.min(stops.length - 2, Math.floor(position)), share = position - index
    const from = stops[index], to = stops[index + 1]
    if (!from || !to) return [WHITE, WHITE, WHITE, WHITE]
    return [mixInk(from[0], to[0], share), mixInk(from[1], to[1], share), mixInk(from[2], to[2], share), mixInk(from[3], to[3], share)]
  }

  function advance(seconds: number) {
    clock += seconds
    if (glideAge < GLIDE_SECONDS) {
      glideAge = Math.min(GLIDE_SECONDS, glideAge + seconds)
      energy = mix(glideFrom, target.energy, glide(glideAge / GLIDE_SECONDS))
    }
    const ease = 1 - Math.exp(-seconds * 9)
    fast = mix(fast, target.fast ? 1 : 0, ease)
    endless = mix(endless, target.endless ? 1 : 0, ease)
    filled = mix(filled, target.filled || target.endless ? 1 : 0, ease)
    pulse *= Math.exp(-seconds * 4.2)
  }

  function spark(x: number, y: number, power: number, spread: number) {
    if (sparks.length >= MAX_SPARKS) return
    const angle = (random() - 0.5) * spread, speed = (26 + random() * 74) * power
    sparks.push({ x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, age: 0, life: 0.35 + random() * 0.5, size: 0.6 + random() * 0.9 })
  }

  function drawStream(palette: EffortFlowStop, end: number, railTop: number, railHeight: number, seconds: number, speed: number, power: number) {
    const [tail, middle, head, light] = palette
    const radius = railHeight / 2, centre = railTop + radius
    context.save()
    context.beginPath()
    context.roundRect(0, railTop, end, railHeight, radius)
    context.clip()

    // The body: tail to head, with the whole rail's colours sliding by when endless.
    const body = context.createLinearGradient(0, 0, end, 0)
    body.addColorStop(0, ink(tail, 1)); body.addColorStop(0.55, ink(middle, 1)); body.addColorStop(1, ink(head, 1))
    context.fillStyle = body
    context.fillRect(0, railTop, end, railHeight)

    // Soft clouds of light carried by the stream.
    context.globalCompositeOperation = "lighter"
    for (let index = 0; index < 3; index++) {
      const span = end + 160, x = ((drift * (0.34 + index * 0.13) + index * span * 0.37) % span) - 80
      const y = centre + Math.sin(clock * (0.5 + index * 0.23) + index * 2.1) * radius * 0.7
      const reach = 34 + index * 12 + power * 22
      const cloud = context.createRadialGradient(x, y, 0, x, y, reach)
      const color = index === 1 ? light : head
      cloud.addColorStop(0, ink(color, 0.24 + power * 0.14)); cloud.addColorStop(1, ink(color, 0))
      context.fillStyle = cloud
      context.fillRect(x - reach, railTop, reach * 2, railHeight)
    }

    context.globalCompositeOperation = "source-over"

    // Filaments: two threads of light that appear past the middle of the scale.
    const thread = smooth(0.42, 0.95, power)
    if (thread > 0.01) {
      context.lineCap = "round"
      for (let line = 0; line < 2; line++) {
        context.beginPath()
        for (let x = 0; x <= end; x += 4) {
          const grow = 0.25 + 0.75 * (x / Math.max(1, end))
          const y = centre + Math.sin(x * (0.045 + line * 0.018) - drift * (0.036 + line * 0.014) + line * 2.4) * radius * 0.62 * grow
            * Math.cos(x * 0.013 + clock * (0.9 + line * 0.5))
          if (x === 0) context.moveTo(x, y); else context.lineTo(x, y)
        }
        context.strokeStyle = ink(light, 0.2 * thread); context.lineWidth = 5; context.stroke()
        context.strokeStyle = ink(mixInk(light, WHITE, 0.6), 0.62 * thread); context.lineWidth = 1; context.stroke()
      }
    }

    // Bubbles. Round and lazy at the start, stretched into streaks at the top.
    const count = Math.round(13 + (MAX_BUBBLES - 13) * power), stretch = smooth(0.35, 0.85, power + fast * 0.15)
    for (let index = 0; index < count; index++) {
      const bubble = bubbles[index]!
      const share = bubble.x
      // The knob pulls: the closer a bubble gets, the faster it goes.
      const pull = mix(0.62 + 1.25 * share * share, 1, endless)
      const velocity = speed * bubble.pace * pull
      bubble.x += (velocity * seconds) / Math.max(40, end)
      if (bubble.x > 1.04) { bubble.x = -0.04 - random() * 0.05; bubble.lane = random() * 2 - 1; bubble.light = 0.45 + random() * 0.55 }
      const squeeze = mix(mix(0.8, 0.8 - 0.42 * share, power), 0.72, endless)
      // One in nine is a comet: bigger, brighter, with a long coloured tail.
      const comet = index % 9 === 4
      const size = mix(1 + bubble.size * 2.4, comet ? 1.5 : 0.4 + bubble.size * 0.75, stretch)
      const bob = Math.sin(clock * (0.8 + bubble.size) + bubble.phase) * mix(2.2, 0.7, stretch)
      const x = bubble.x * end, y = centre + bubble.lane * (radius - 3) * squeeze + bob
      const alpha = bubble.light * smooth(-0.02, 0.1, bubble.x)
      const streak = Math.min(comet ? 54 : 30, velocity * (comet ? 0.16 : 0.07)) * stretch
      if (streak > size * 2) {
        // A tapered tail, thin at the back, that ends in the bubble itself.
        const trail = context.createLinearGradient(x - streak, 0, x, 0)
        trail.addColorStop(0, ink(light, 0)); trail.addColorStop(1, ink(comet ? mixInk(light, WHITE, 0.55) : WHITE, alpha * 0.8))
        context.fillStyle = trail
        context.beginPath(); context.moveTo(x - streak, y); context.lineTo(x, y - size); context.lineTo(x, y + size); context.closePath(); context.fill()
        context.beginPath(); context.arc(x, y, size, 0, Math.PI * 2)
        context.fillStyle = ink(WHITE, comet ? 1 : alpha); context.fill()
      } else {
        context.beginPath(); context.arc(x, y, size, 0, Math.PI * 2)
        context.fillStyle = ink(WHITE, alpha * mix(0.3, 0.95, clamp(stretch * 1.6 + (bubble.size < 0.35 ? 0.7 : 0)))); context.fill()
        if (size > 1.7) {
          context.strokeStyle = ink(WHITE, alpha * 0.75); context.lineWidth = 0.7; context.stroke()
          context.beginPath(); context.arc(x - size * 0.34, y - size * 0.36, size * 0.24, 0, Math.PI * 2)
          context.fillStyle = ink(WHITE, alpha); context.fill()
        }
      }
    }

    // Fast: a thin discharge that runs the rail and lands in the knob.
    if (arcAge < 0.26 && arc.length > 1) {
      const fade = 1 - arcAge / 0.26, start = end * 0.12, step = (end - start) / (arc.length - 1)
      context.lineJoin = "round"
      context.beginPath()
      arc.forEach((offset, index) => { const y = centre + offset * radius * 0.72; if (index === 0) context.moveTo(start, y); else context.lineTo(start + index * step, y) })
      context.strokeStyle = ink(light, 0.5 * fade * fast); context.lineWidth = 3.5; context.stroke()
      context.strokeStyle = ink(WHITE, 0.95 * fade * fast); context.lineWidth = 1; context.stroke()
    }

    // A glassy edge along the top, so the rail reads as a tube.
    const gloss = context.createLinearGradient(0, railTop, 0, railTop + railHeight)
    gloss.addColorStop(0, ink(WHITE, 0.3)); gloss.addColorStop(0.36, ink(WHITE, 0.03)); gloss.addColorStop(1, "rgba(0,0,0,0.16)")
    context.fillStyle = gloss
    context.fillRect(0, railTop, end, railHeight)
    context.restore()
  }

  function draw(seconds: number, still: boolean) {
    if (still) settle(); else advance(seconds)
    context.setTransform(scale, 0, 0, scale, 0, 0)
    context.clearRect(0, 0, width, height)
    if (stops.length < 2 || width <= 0 || filled < 0.01) return
    const railWidth = width - EFFORT_FLOW_BLEED * 2, railHeight = height - EFFORT_FLOW_BLEED * 2, radius = railHeight / 2
    const power = Math.max(energy, endless), palette = colors(power)
    const speed = effortFlowSpeed(power, fast) * mix(1, 0.55, endless)
    drift += speed * seconds
    const knob = knobAt(energy)
    const end = mix(knob + radius, railWidth, endless)
    context.save()
    if (rtl) { context.translate(width, 0); context.scale(-1, 1) }
    context.translate(EFFORT_FLOW_BLEED, 0)
    context.globalAlpha = filled

    // Light the rail throws on the panel around it.
    const breath = 0.85 + 0.15 * Math.sin(clock * mix(1.4, 4.6, power))
    const reach = Math.min(height / 2, radius + 6 + power * 8 + pulse * 6)
    const centre = EFFORT_FLOW_BLEED + radius
    const haloX = mix(knob, railWidth - radius, endless)
    const halo = context.createRadialGradient(haloX, centre, radius * 0.6, haloX, centre, reach)
    halo.addColorStop(0, ink(palette[2], (0.22 + 0.5 * power) * breath)); halo.addColorStop(1, ink(palette[2], 0))
    context.fillStyle = halo
    context.fillRect(haloX - reach, 0, reach * 2, height)

    if (!still) {
      arcAge += seconds; arcIn -= seconds
      if (fast > 0.5 && arcIn <= 0) {
        arcIn = 0.75 + random() * 0.7; arcAge = 0
        // Fine joints over a slow wander, so it reads as electricity and not as a zigzag.
        const joints = Math.max(8, Math.round(end / 6)), turn = random() * Math.PI * 2, bend = 0.05 + random() * 0.05
        arc = Array.from({ length: joints }, (_, index) => (Math.sin(index * 6 * bend + turn) * 0.55 + (random() - 0.5) * 0.7) * Math.min(1, (joints - 1 - index) / 5))
      }
    }
    drawStream(palette, end, EFFORT_FLOW_BLEED, railHeight, still ? 0 : seconds, speed, power)

    // Sparks leave the knob from the upper half of the scale on.
    if (!still && endless < 0.5) {
      sparkDebt += seconds * 30 * smooth(0.5, 1, power) * (1 + fast * 0.6)
      while (sparkDebt >= 1) { sparkDebt--; spark(knob + radius * 0.5, centre, 0.55 + power * 0.5, 3.4) }
    }
    for (let index = sparks.length - 1; index >= 0; index--) {
      const item = sparks[index]!
      item.age += seconds
      if (item.age >= item.life) { sparks.splice(index, 1); continue }
      item.x += item.vx * seconds; item.y += item.vy * seconds; item.vx *= 1 - seconds * 1.6; item.vy *= 1 - seconds * 1.6
      const fade = 1 - item.age / item.life
      context.beginPath(); context.arc(item.x, item.y, item.size * (0.5 + fade * 0.6), 0, Math.PI * 2)
      context.fillStyle = ink(mixInk(palette[2], palette[3], 0.45), fade); context.fill()
    }

    // A step change lands: one ring opens around the knob.
    if (pulse > 0.03 && endless < 0.5) {
      context.beginPath(); context.arc(knob, centre, radius - 2 + (1 - pulse) * 13, 0, Math.PI * 2)
      context.strokeStyle = ink(palette[2], pulse * 0.8); context.lineWidth = 0.5 + pulse * 2; context.stroke()
    }
    context.restore()
  }

  return {
    draw,
    setStops(next: readonly EffortFlowStop[]) { stops = next },
    setDirection(value: "ltr" | "rtl") { rtl = value === "rtl" },
    resize(nextWidth: number, nextHeight: number, nextScale: number) { width = nextWidth; height = nextHeight; scale = nextScale },
    setTarget(next: EffortFlowTarget, still: boolean) {
      const moved = next.energy !== target.energy || (next.endless !== target.endless) || (next.fast && !target.fast)
      const wasFilled = target.filled
      if (next.energy !== target.energy) { glideFrom = energy; glideAge = 0 }
      if (next.fast && !target.fast) arcIn = 0
      target = next
      if (still || !wasFilled) return settle()
      if (moved) {
        pulse = 1
        const burst = Math.round(5 + next.energy * 15)
        for (let index = 0; index < burst; index++) spark(knobAt(next.energy), height / 2, 0.8 + next.energy * 0.5, Math.PI * 2)
      }
    },
  }
}
