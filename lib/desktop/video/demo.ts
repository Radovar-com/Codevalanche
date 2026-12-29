import { MixError } from "./error.ts"
import { apply, duration, init, type Interval, type MixHistory, type Montage, type Operation } from "./timeline.ts"
import { firstSubFrame } from "./renderPlan.ts"
import { maxCaptionChars, maxCaptions, readCaptions, type Caption, type SpokenWord } from "./captions.ts"

export type DemoTake = {
  demo?: import("./demoMotion.ts").DemoStyle
  captions: Caption[]
  status: "silent" | "noSpeech" | "noWhisper" | "ready"
  approximate: boolean
}

export function asTranscript(segments: Caption[], length: number) {
  const cues: Caption[] = []
  let approximate = false
  let cursor = 0
  for (const segment of segments) {
    const start = Math.max(cursor, Math.round(segment.startMs))
    const end = Math.min(length, Math.round(segment.endMs))
    const text = segment.text.replace(/\s+/gu, " ").trim()
    if (!text || end - start < 34) continue
    const tokens = text.split(" ")
    const measured: SpokenWord[] = []
    for (const word of segment.words ?? []) {
      const startMs = Math.max(start, Math.round(word.startMs))
      const endMs = Math.min(end, Math.round(word.endMs))
      const value = word.text.trim()
      if (!value || !(endMs > startMs) || startMs < (measured.at(-1)?.endMs ?? start)) continue
      measured.push({ text: value, startMs, endMs })
    }
    const words: SpokenWord[] = []
    let position = 0
    function fillGap(until: number, anchor?: SpokenWord) {
      if (until === position) return
      approximate = true
      const missing = tokens.slice(position, until)
      const previous = words.at(-1)
      const from = previous?.endMs ?? start
      const to = anchor?.startMs ?? end
      // Touching anchors leave no time to assign. Display adjacent text together
      // rather than moving a measured boundary or losing a word.
      if (to - from < missing.length) {
        const label = missing.join(" ")
        if (to > from) words.push({ text:label, startMs:from, endMs:to })
        else if (previous) previous.text += " " + label
        else if (anchor) anchor.text = label + " " + anchor.text
        return
      }
      const total = missing.reduce((size, token) => size + Math.max(2, token.length), 0)
      let count = 0
      let last = from
      for (const [index, token] of missing.entries()) {
        count += Math.max(2, token.length)
        const next = Math.min(to - missing.length + index + 1,
          Math.max(last + 1, from + Math.round((to - from) * count / total)))
        words.push({ startMs:last, endMs:next, text:token })
        last = next
      }
    }
    if (measured.map(w => w.text).join("").replace(/\s/gu, "") === tokens.join("")) {
      words.push(...measured)
    } else {
      // Reserve later matches first. If a word repeats, prefer the occurrence
      // nearest its measured time without taking a later word's only match.
      const matches: { anchor: SpokenWord; latest: number }[] = []
      let before = tokens.length
      for (let i = measured.length - 1; i >= 0 && before; i--) {
        const anchor = measured[i]
        const latest = tokens.lastIndexOf(anchor.text, before - 1)
        if (latest < 0) continue
        matches.push({ anchor, latest })
        before = latest
      }
      for (const { anchor, latest } of matches.reverse()) {
        let index = tokens.indexOf(anchor.text, position)
        const midpoint = ((anchor.startMs + anchor.endMs) / 2 - start) / (end - start) * tokens.length - 0.5
        for (let i = index + 1; i <= latest; i++) {
          if (tokens[i] === anchor.text && Math.abs(i - midpoint) < Math.abs(index - midpoint)) index = i
        }
        fillGap(index, anchor)
        words.push(anchor)
        position = index + 1
      }
      fillGap(tokens.length)
    }
    let group: SpokenWord[] = []
    function flush() {
      if (!group.length) return
      // A sub-frame word still has accurate times. Pad its containing caption only.
      const startMs = Math.min(group[0].startMs, end - 34)
      const endMs = Math.max(group[group.length - 1].endMs, startMs + 34)
      const phrase = group.map(word => word.text).join(" ")
      if (endMs - startMs >= 34 && Array.from(phrase).length <= maxCaptionChars) {
        cues.push({ startMs, endMs, text:phrase, words:group })
        cursor = endMs
      }
      group = []
    }
    for (const word of words) {
      const previous = group.at(-1)
      if (previous && previous.endMs - group[0].startMs >= 34 && end - previous.endMs >= 34 &&
          (word.startMs - previous.endMs > 480 || group.length >= 7 ||
          /[.!?…]$/u.test(previous.text) || group.map(w => w.text).join(" ").length + word.text.length > 39)) flush()
      group.push(word)
    }
    flush()
  }
  if (cues.length > maxCaptions) throw new MixError("too_many_video_captions")
  return { captions:readCaptions(cues, length), approximate }
}

export function recordedHistory(ms: number, take: DemoTake, pauses: Interval[], label: string) {
  const original = init(ms, "youtube")
  const actions: Operation[] = [{ type:"variant", variant:{ platform:"tiktok", mode:"fit", position:0.5 } }]
  if (take.demo) actions.push({ type:"demo", demo:take.demo })
  if (take.captions.length) actions.push({ type:"captions", captions:take.captions })
  // Keep a margin by speech and UI changes. No still-and-quiet evidence means no cut.
  const clicks = [...(take.demo?.clicks ?? [])].sort((a,b)=>a.timeMs-b.timeMs)
  for (const pause of pauses) {
    let startMs = Math.max(0, pause.startMs + 150)
    const endMs = Math.min(ms, pause.endMs - 150)
    if (actions.length >= 255 || endMs - startMs < 350 || take.captions.some(c => c.startMs < endMs && c.endMs > startMs)) continue
    // Keep the gesture, not the entire pause following it. Preserve 150 ms
    // ahead of a click and its complete 1.65 s lens animation.
    for (const {timeMs} of clicks) {
      if (timeMs - 150 >= endMs || actions.length >= 255) break
      if (timeMs + 1650 <= startMs) continue
      if (timeMs - 150 - startMs >= 350) actions.push({type:"cut",startMs,endMs:timeMs-150})
      startMs = Math.max(startMs, timeMs + 1650)
    }
    if (endMs - startMs >= 350 && actions.length < 255) actions.push({type:"cut", startMs, endMs})
  }
  const edited = apply(original, actions, label)
  return firstSubFrame(edited.present.segments) < 0 ? edited :
    apply(original, actions.filter(action => action.type !== "cut"), label)
}

/** A phrase in playback time can cross cuts or reordered sections. Map each piece back to source. */
export function removePhrase(history: MixHistory, phrase: Caption, label:string): MixHistory {
  const montage: Montage = history.present
  if (phrase.endMs - phrase.startMs >= duration(montage)) throw new MixError("empty_demo")
  const actions: Operation[] = []
  let offset = 0
  for (const segment of montage.segments) {
    const next = offset + segment.endMs - segment.startMs
    const start = Math.max(phrase.startMs, offset), end = Math.min(phrase.endMs, next)
    if (end > start) actions.push({type:"cut",
      startMs:segment.startMs + start - offset, endMs:segment.startMs + end - offset})
    offset = next
  }
  const result = apply(history, actions, label)
  if (firstSubFrame(result.present.segments) !== -1) throw new MixError("short_fragment")
  return result
}
