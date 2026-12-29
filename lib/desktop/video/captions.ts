import { MixError } from "./error.ts"
import type { Montage } from "./timeline.ts"
import type { VoiceReplies } from "../../generated/contracts/native-voice.ts"

type Writable<T> = { -readonly [K in keyof T]: T[K] }
type HeardSpeech = Extract<VoiceReplies["TranscribePost"], { text: string }>
/** One word or phrase with its place in the recording, as the speech engine sends it. */
export type SpokenWord = Writable<NonNullable<HeardSpeech["words"]>[number]>
export type Caption = SpokenWord & { words?: SpokenWord[] }
export const maxCaptions = 512
export const minCaptionMs = 34
export const maxCaptionChars = 120

function requireCaption(ok: unknown, code = "invalid_video_caption"): asserts ok {
  if (!ok) throw new MixError(code)
}

/** Validate even captions currently hidden by a cut. Never retain caller-owned objects. */
export function readCaptions(value: unknown, limit: number): Caption[] {
  requireCaption(Array.isArray(value) && value.length <= maxCaptions)
  const captions: Caption[] = []
  for (const item of value) {
    requireCaption(item && typeof item === "object" && !Array.isArray(item) &&
      Object.keys(item).length === (Object.hasOwn(item, "words") ? 4 : 3) && ["startMs", "endMs", "text"].every(k => Object.hasOwn(item, k)))
    const { startMs, endMs, text } = item
    requireCaption(Number.isSafeInteger(startMs) && Number.isSafeInteger(endMs) &&
      startMs >= 0 && endMs <= limit && endMs - startMs >= minCaptionMs)
    requireCaption(typeof text === "string" && text.length <= 2 * maxCaptionChars && text.trim() &&
      Array.from(text).length <= maxCaptionChars && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(text))
    const caption: Caption = { startMs, endMs, text }
    if (Object.hasOwn(item, "words")) {
      requireCaption(Array.isArray(item.words) && item.words.length > 0 && item.words.length <= maxCaptionChars)
      let cursor = startMs
      const words: SpokenWord[] = []
      for (const word of item.words) {
        requireCaption(word && Object.keys(word).length === 3 && Number.isSafeInteger(word.startMs) &&
          Number.isSafeInteger(word.endMs) && word.startMs >= cursor && word.endMs > word.startMs &&
          word.endMs <= endMs && typeof word.text === "string" && word.text.trim() &&
          word.text.length <= 2 * maxCaptionChars && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(word.text))
        cursor = word.endMs
        words.push({ startMs: word.startMs, endMs: word.endMs, text: word.text })
      }
      requireCaption(words.map(word => word.text).join("").replace(/\s/gu, "") === text.replace(/\s/gu, ""))
      caption.words = words
    }
    captions.push(caption)
  }
  captions.sort((a, b) => a.startMs - b.startMs)
  for (let i = 1; i < captions.length; i++) {
    requireCaption(captions[i - 1].endMs <= captions[i].startMs, "overlapping-video-captions")
  }
  return captions
}

/** Walk in playback order. Only join consecutive pieces of the very same source cue. */
export function mountedCaptions(m: Montage): Caption[] {
  if (m.captions === undefined) return []
  const source = readCaptions(m.captions, 300_000)
  const out: Caption[] = []
  let offset = 0
  let previous: Caption | undefined
  for (const segment of m.segments) {
    for (const cue of source) {
      if (cue.startMs >= segment.endMs) break
      if (cue.endMs <= segment.startMs) continue
      const startMs = offset + Math.max(0, cue.startMs - segment.startMs)
      const endMs = offset + Math.min(segment.endMs, cue.endMs) - segment.startMs
      const words = cue.words?.filter(word => word.endMs > segment.startMs && word.startMs < segment.endMs)
        .map(word => ({
          startMs: Math.max(startMs, offset + word.startMs - segment.startMs),
          endMs: Math.min(endMs, offset + word.endMs - segment.startMs),
          text: word.text,
        }))
      const last = out[out.length - 1]
      if (previous === cue && last.endMs === startMs) {
        last.endMs = endMs
        if (words?.length) {
          const joined = last.words ?? []
          const tail = joined.at(-1)
          // A split through one spoken word should not display that word twice.
          if (tail && tail.text === words[0].text && tail.endMs === words[0].startMs &&
            cue.words?.some(word => word.startMs < segment.startMs && segment.startMs < word.endMs)) {
            tail.endMs = words[0].endMs
            words.shift()
          }
          last.words = [...joined, ...words]
          last.text = last.words.map(word => word.text).join(" ")
        }
      } else {
        requireCaption(out.length < maxCaptions, "too_many_video_captions")
        if (words?.length) out.push({ startMs, endMs, words, text: words.map(word => word.text).join(" ") })
        else out.push({ startMs, endMs, text: cue.text })
        previous = cue
      }
    }
    offset += segment.endMs - segment.startMs
  }
  requireCaption(out.every(c => c.endMs - c.startMs >= minCaptionMs), "short_video_caption")
  return out
}

/** Use output timecodes so removed speech cannot leak into a sidecar. */
export function formatSrt(captions: readonly Caption[]) {
  function stamp(ms:number) {
    const pad=(n:number)=>String(Math.floor(n)).padStart(2,"0")
    return pad(ms/3600000)+":"+pad(ms/60000%60)+":"+pad(ms/1000%60)+","+String(ms%1000).padStart(3,"0")
  }
  return captions.map(({startMs,endMs,text},index)=>
    [String(index+1),stamp(startMs)+" --> "+stamp(endMs),text.replaceAll("-->","→"),""].join("\r\n")
  ).join("\r\n")
}

function timestamp(s: string) {
  const match = /^(\d{2}):([0-5]\d):([0-5]\d)[,.](\d{3})$/.exec(s)
  requireCaption(match)
  return ((Number(match[1]) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000 + Number(match[4])
}

/** Plain SRT, with original timecodes. A malformed block invalidates the whole import. */
export function parseSrt(s: string): Caption[] {
  requireCaption(s.length <= 128 * 1024)
  const blocks = s.replace(/\r\n?/g, "\n").trim().split(/\n(?:[ \t]*\n)+/)
  requireCaption(blocks.length <= maxCaptions)
  return readCaptions(blocks.map(block => {
    const lines = block.split("\n")
    if (/^\d+$/.test(lines[0].trim())) lines.shift()
    const times = lines.shift()?.split("-->").map(t => t.trim())
    requireCaption(times?.length === 2 && !lines.some(line => line.includes("-->")))
    return { startMs: timestamp(times[0]), endMs: timestamp(times[1]), text: lines.join(" ").trim() }
  }), 300_000)
}
