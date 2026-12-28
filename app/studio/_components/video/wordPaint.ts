import { filmColors } from "../../../../lib/desktop/video/demoMotion.ts"
import type { SpokenWord } from "../../../../lib/desktop/video/captions.ts"
import type { DemoStyle } from "../../../../lib/desktop/video/demoMotion.ts"

type Line = { first: number; end: number; width: number }

// Wrap the whole cue once per draw. Highlighting must never change word positions.
function wrap(widths: number[], gap: number, limit: number) {
  const lines: Line[] = []
  widths.forEach((width, index) => {
    const line = lines.at(-1)
    if (!line || line.width + gap + width > limit) {
      lines.push({ first: index, end: index + 1, width })
    } else {
      line.width += gap + width
      line.end++
    }
  })
  // Balance a short last line without changing the order or adding a row.
  const last = lines.at(-1), previous = lines.at(-2)
  if (previous && last) {
    while (previous.end - previous.first > 1) {
      const transfer = gap + widths[previous.end - 1]
      if (last.width + transfer >= previous.width) break
      previous.width -= transfer
      last.width += transfer
      previous.end--
      last.first--
    }
  }
  return lines
}

export function paintWords(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, words: readonly SpokenWord[],
  atMs: number, upper = false, preset:DemoStyle["preset"]="Karaoke") {
  if (!words.length) return
  const { width, height } = ctx.canvas
  const portrait = height > width
  const pill=preset==="Editorial Pill", tech=preset==="Tech Bold"
  const safe=preset==="TikTok · Reels", mono=preset==="Mono"
  const accent=filmColors.words[pill?"pill":tech?"tech":safe?"safe":mono?"mono":"karaoke"]
  const font = Math.min(width, height) * (portrait ? .062 : .055) * (safe || mono ? .91 : 1)
  const gap = font * .48
  // Reserve the right control rail in a vertical feed. Include the dark
  // backdrop and the active word's padding in the available width.
  const left = width * (portrait ? .08 : .07)
  const right = width * (portrait ? (safe ? .76 : .82) : .93)
  const limit = Math.min(right - left - font, font * 24)
  ctx.save()
  try {
    ctx.font = (tech?'900 ':'700 ') + font + (pill?'px Georgia, serif':mono?'px Consolas, monospace':'px "Segoe UI", Arial, sans-serif')
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    const widths = words.map(word => Math.min(limit, ctx.measureText(word.text).width))
    const lines = wrap(widths, gap, limit)
    // Keep the last spoken line during gaps, but light only the half-open active interval.
    let anchor = 0
    while (anchor + 1 < words.length && words[anchor + 1].startMs <= atMs) anchor++
    const active = words[anchor].startMs <= atMs && atMs < words[anchor].endMs ? anchor : -1
    const row = lines.findIndex(line => anchor < line.end)
    const first = Math.max(0, row - 1)
    const visible = lines.slice(first, first + 2)
    const lineHeight = font * 1.48
    const boxWidth = Math.max(...visible.map(line => line.width)) + font
    const boxHeight = visible.length * lineHeight + font * .4
    // At 9:16 two rows occupy 66–78%, below the enlarged detail.
    const top = upper && !portrait ? height * .21 - boxHeight / 2 :
      height * (portrait ? (safe ? .755 : .78) : .89) - boxHeight
    const center = (left + right) / 2
    ctx.fillStyle = filmColors.plates[pill ? "pill" : tech ? "tech" : mono ? "mono" : "dark"]
    ctx.beginPath()
    ctx.roundRect(center - boxWidth / 2, top, boxWidth, boxHeight, font * (pill ? .88 : tech ? .07 : .42))
    ctx.fill()

    const rtl = /^[^\p{L}]*[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(words[0].text)
    ctx.direction = rtl ? "rtl" : "ltr"
    visible.forEach((line, index) => {
      const y = top + font * .2 + (index + .5) * lineHeight
      let offset = -line.width / 2
      for (let i = line.first; i < line.end; i++) {
        const w = widths[i]
        const x = center + (rtl ? -1 : 1) * (offset + w / 2)
        if (i === active) {
          ctx.fillStyle = accent
          ctx.beginPath()
          // Segoe UI places uppercase accents higher than the middle baseline.
          ctx.roundRect(x - w / 2 - font * .2, y - font * .74, w + font * .4, font * 1.32, font * (pill ? .66 : tech ? .06 : .32))
          ctx.fill()
        }
        ctx.fillStyle = i === active ? filmColors.wordOn : filmColors.wordOff
        ctx.fillText(words[i].text, x, y, limit)
        offset += w + gap
      }
    })
  } finally {
    ctx.restore()
  }
}
