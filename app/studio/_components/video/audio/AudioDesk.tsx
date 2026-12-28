"use client"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Range } from "@/components/ui/range"
import { EmptyState } from "@/components/ui/screen-states"
import { loudnessUnit, mixKeys, mixName } from "../../../../../lib/contracts/mix/names.ts"
import { measure } from "../measure.ts"
import { cleanup } from "../../../../../lib/desktop/video/cleanup.ts"

import { CreativeVisible } from "../../studioCreativeDock"
import { useContext, useLayoutEffect, useEffect, useMemo, useRef, useState } from "react"
import { apply, applyProposals, duration, init, redo, undo, type MixHistory, type Interval, type Montage, type Operation, type Proposal } from "../../../../../lib/desktop/video/model.ts"
import { localTime, locate } from "../player.ts"
import { effectiveSound, unity } from "../../../../../lib/desktop/video/renderPlan.ts"
import { Assistant } from "../Assistant.tsx"
import { Glyph, inUnit, type Words } from "../ui.tsx"
import { decodeSound, levels, mixSound, mountedPeakGain, silences, wav } from "./engine.ts"
import type { MixSound } from "../../../../../lib/desktop/video/model.ts"
import { changeVoice, voiceEnabled, voiceLabel, voiceMix, type VoiceMix } from "./voiceMix.ts"
import "./audioDesk.css"

type AudioDeskProps = { l: Words, file: File, onBack: () => void, dirty: { current: boolean } }
type Decoded = { file: File, buffer: AudioBuffer, initial: MixHistory, pauses: Interval[] }
const lengthMs = (s: Interval) => s.endMs - s.startMs
const stamp = (ms: number) => [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60]
  .map(n => String(n).padStart(2, "0")).join(":") + "." + String(ms % 1000).padStart(3, "0")

// Protect a point inside the first audible run, leaving both ends available for trimming.
function firstMarker(segment: Interval, pauses: Interval[]) {
  let start = segment.startMs
  for (const gap of pauses) {
    if (gap.endMs <= start) continue
    if (gap.startMs > start) return Math.floor((start + Math.min(gap.startMs, segment.endMs)) / 2)
    start = gap.endMs
    if (start >= segment.endMs) return segment.startMs
  }
  return Math.floor((start + segment.endMs) / 2)
}

// Keep the source coordinates for edits and the mounted coordinates for listening.
function project(m: Montage, ranges: Interval[], fromSource: boolean) {
  let offset = 0
  return m.segments.flatMap(s => {
    const shift = offset - s.startMs
    offset += lengthMs(s)
    return ranges.flatMap(r => {
      const startMs = Math.max(s.startMs, fromSource ? r.startMs : r.startMs - shift)
      const endMs = Math.min(s.endMs, fromSource ? r.endMs : r.endMs - shift)
      return endMs > startMs ? [{ startMs, endMs, at: startMs + shift }] : []
    })
  })
}

export function AudioDesk({ l, file, onBack, dirty }: AudioDeskProps) {
  const [decoded, setDecoded] = useState<Decoded | null>(null)
  const returnButton=useRef<HTMLButtonElement>(null)
  const [failed, setFailed] = useState<File | null>(null)
  useEffect(() => {
    const task = new AbortController()
    setDecoded(null)
    setFailed(null)
    decodeSound(file, task.signal).then(buffer => {
      if (task.signal.aborted) return
      const initial = init(Math.round(buffer.duration * 1000), "youtube")
      setDecoded({ file, buffer, initial, pauses: silences(buffer) })
    }).catch(() => { if (!task.signal.aborted) setFailed(file) })
    return () => task.abort()
  }, [file])

  useLayoutEffect(()=>{ if(failed===file)returnButton.current?.focus() },[failed,file])
  if (decoded?.file === file) return <Desk {...decoded} l={l} onBack={onBack} dirty={dirty}/>
  return <section className="cvcut-audio">
    <div className="ad-loading">
      {failed === file
        ? <p className="cvcut-notice" role="alert">{l("mix.audio.unreadable")}</p>
        : <><progress/><strong role="status">{l("mix.audio.reading")}</strong></>}
      <Button variant="native" size="unstyled" ref={returnButton} onClick={onBack}><Glyph name="left" turns/>{l("mix.workbench.back")}</Button>
    </div>
  </section>
}

function useTransport(onError: () => void) {
  const context = useRef<AudioContext | null>(null)
  const source = useRef<AudioBufferSourceNode | null>(null)
  const frame = useRef(0)
  const [time, setTime] = useState(0)
  const [playback, setPlayback] = useState<"paused" | "playing">("paused")
  const playing = playback === "playing"

  function disconnect() {
    cancelAnimationFrame(frame.current)
    const node = source.current
    source.current = null
    if (node) {
      node.onended = null
      if (node.buffer) node.stop()
      node.disconnect()
    }
  }
  useEffect(() => () => {
    disconnect()
    void cleanup("audio-context", () => context.current?.close())
    context.current = null
  }, [])

  const visible=useContext(CreativeVisible)
  useLayoutEffect(()=>{if(!visible)pause()},[visible])
  function pause(at?: number) {
    disconnect()
    setPlayback("paused")
    if (at !== undefined) setTime(at)
  }
  async function play(buffer: AudioBuffer, start: number, end: number) {
    pause(start)
    let node: AudioBufferSourceNode | null = null
    try {
      const ctx = context.current ??= new AudioContext()
      node = ctx.createBufferSource()
      source.current = node
      setPlayback("playing")
      if (ctx.state !== "running") await ctx.resume()
      if (source.current !== node) return
      node.buffer = buffer
      node.connect(ctx.destination)
      const origin = ctx.currentTime
      node.onended = () => { if (node === source.current) pause(end) }
      node.start(origin, start / 1000, (end - start) / 1000)
      function tick() {
        if (node !== source.current) return
        setTime(Math.min(end, start + Math.round((ctx.currentTime - origin) * 1000)))
        frame.current = requestAnimationFrame(tick)
      }
      tick()
    } catch {
      if (node === source.current) { pause(); onError() }
    }
  }
  return { time, playing, pause, play }
}

function Wave({ buffer, zoom }: { buffer: AudioBuffer, zoom: number }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current!
    const ctx = canvas.getContext("2d")
    if (!ctx) return
    const resize = new ResizeObserver(() => {
      const count = Math.min(4096, Math.max(1, Math.round(canvas.clientWidth / 3)), buffer.length)
      canvas.width = count * 4
      canvas.height = 400
      const peaks = levels(buffer, count)
      ctx.fillStyle = getComputedStyle(canvas).color
      peaks.forEach((value, i) => {
        const height = Math.max(1, value * 194)
        ctx.fillRect(i * 4, 200 - height, 3, 2 * height)
      })
    })
    resize.observe(canvas)
    return () => resize.disconnect()
  }, [buffer, zoom])
  return <canvas aria-hidden="true" ref={ref}/>
}

function Desk({ l, file, onBack, dirty, initial, buffer, pauses }: AudioDeskProps & Decoded) {
  const [history, setHistory] = useState(initial)
  const [marker, setMarker] = useState(() => firstMarker(initial.present.segments[0], pauses))
  const [agentResult, setAgentResult] = useState("")
  const [notice, setNotice] = useState("")
  const [zoom, setZoom] = useState(1)
  const [selection, select] = useState<Interval | null>(null)
  const [excluded, exclude] = useState<string[]>([])
  const [draft, setDraft] = useState<MixSound | null>(null)
  const [download, setDownload] = useState("")
  const scroll = useRef<HTMLDivElement>(null)
  const wave = useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{wave.current?.focus({preventScroll:true})}, [])
  const sliding = useRef(false)
  const anchor = useRef<number | null>(null)
  const { time, playing, pause, play } = useTransport(() =>
    setNotice(l("mix.audio.playbackFailed")))
  const m = history.present
  const total = duration(m)
  const maxFade = Math.min(total, 5000)
  const sound = useMemo(() => effectiveSound(total, m.sound), [m, total])
  const voice = voiceEnabled(m)
  const revision = history.revision
  const [processed, setProcessed] = useState<{ revision: number, mix: VoiceMix | null } | null>(null)
  useEffect(() => {
    setProcessed(null)
    if (!voice) return
    const task = new AbortController()
    const finish = (mix: VoiceMix | null) => {
      if (!task.signal.aborted) setProcessed({ revision, mix })
    }
    void voiceMix(buffer, m, sound, task.signal).then(finish, () => finish(null))
    return () => task.abort()
  }, [buffer, m, sound, voice, revision])
  const processing = voice && processed?.revision !== revision
  const ready = voice && !processing ? processed?.mix : null
  const mix = useMemo(() => {
    if (voice) return ready?.buffer ?? null
    try { return mixSound(buffer, m, sound) } catch { return null }
  }, [buffer, m, sound, voice, ready])
  const gaps = useMemo(() => project(m, pauses, true).map(g => ({ ...g, key: g.startMs + "-" + g.endMs })), [m, pauses])
  const markerAt = localTime(m, marker)
  const info = useMemo(() => ({
    duration: buffer.duration, width: 0, height: 0, thumbnails: [], audio: "decoded" as const,
    pauses: gaps.map(g => ({ startMs: g.startMs, endMs: g.endMs })),
  }), [buffer, gaps])
  const checked = gaps.filter(g => !excluded.includes(g.key))
  const removed = checked.reduce((sum, g) => sum + lengthMs(g), 0)
  const { segment, index, offset } = locate(m, time)
  const percent = (ms: number) => (100 * ms / total) + "%"
  const split = l("mix.audio.split")
  const cut = l("mix.audio.cutSelection")
  const remove = l("mix.audio.deleteSegment")
  const clean = l("mix.audio.cutPauses")
  const normalize = l("mix.audio.normalize")
  const undoLabel = l("mix.audio.undo")
  const redoLabel = l("mix.audio.redo")
  const playLabel = playing ? l("mix.monitor.pause") : l("mix.audio.play")
  const cursorLabel = l("mix.audio.playbackPosition")

  useEffect(() => () => { if (download) URL.revokeObjectURL(download) }, [download])
  useEffect(() => {
    const pane = scroll.current
    if (!pane) return
    const x = time / total * pane.scrollWidth
    if (x < pane.scrollLeft || x > pane.scrollLeft + pane.clientWidth) pane.scrollLeft = x - pane.clientWidth / 4
  }, [zoom, time, total])

  function change(next: MixHistory, at = time) {
    pause(Math.max(0, Math.min(at, duration(next.present))))
    setDraft(null)
    setNotice("")
    setAgentResult("")
    if (next.revision === history.revision) return
    if (localTime(next.present, marker) === null) setMarker(firstMarker(next.present.segments[0], pauses))
    select(null)
    setDownload("")
    const snapshot = next.present
    dirty.current = voiceEnabled(snapshot) || snapshot.segments.length !== 1 ||
      snapshot.segments[0].startMs !== 0 || snapshot.segments[0].endMs !== initial.sourceDurationMs ||
      (snapshot.sound?.gain ?? 1) !== 1 || !!snapshot.sound?.fadeInMs || !!snapshot.sound?.fadeOutMs
    setHistory(next)
  }
  function accept(selection: Proposal[]) {
    try {
      const result = applyProposals(history, selection)
      change(result.history)
      setAgentResult(l("mix.audio.changesApplied") + " · " + (selection.length - result.skipped) +
        (result.skipped ? l("mix.workbench.skippedPrefix") + result.skipped : ""))
    } catch {
      pause()
      setAgentResult(l("mix.workbench.outdatedPlan"))
    }
  }
  function edit(operations: Operation[], label: string, at?: number) {
    try { change(apply(history, operations, label), at) }
    catch { setNotice(l("mix.audio.editFailed")) }
  }
  function cutRanges(ranges: Interval[], label: string, at: number) {
    edit(ranges.map(({ startMs, endMs }) => ({ type: "cut", startMs, endMs })), label, at)
  }
  function move(direction: number) {
    const neighbor = m.segments[index + direction]
    if (neighbor) edit([{ type: "move", id: segment.id, toIndex: index + direction }],
      l("mix.audio.moveSegment"), offset + direction * lengthMs(neighbor))
  }
  function setSound(next: MixSound, label: string) {
    if (sound.gain === next.gain && sound.fadeInMs === next.fadeInMs && sound.fadeOutMs === next.fadeOutMs) {
      setDraft(null)
      return
    }
    edit([{ type: "sound", sound: next }], label)
  }
  function normalizeVolume() {
    try {
      const gain = mountedPeakGain(buffer, m, sound)
      setSound({ ...sound, gain }, normalize)
    } catch { setNotice(l("mix.audio.volumeFailed")) }
  }
  function toggle() {
    if (playing) pause()
    else if (mix) {
      const start = selection?.startMs ?? 0, end = selection?.endMs ?? total
      void play(mix, time < start || time >= end ? start : time, end)
    }
  }
  function seek(ms: number, start?: number) {
    const at = Math.max(0, Math.min(ms, total))
    pause(at)
    select(start === undefined || start === at ? null : { startMs: Math.min(start, at), endMs: Math.max(start, at) })
  }
  function exportWav() {
    if (!mix) return
    try {
      const url = URL.createObjectURL(wav(mix))
      setDownload(url)
      setNotice("")
      const link = document.createElement("a")
      link.download = filename
      link.href = url
      link.click()
    } catch { setNotice(l("mix.audio.exportFailed")) }
  }
  const filename = file.name.replace(/\.[^.]*$/, "") + "-" + mixName + ".wav"

  function slider(key: keyof MixSound, label: string) {
    const volume = key === "gain"
    const value = (draft ?? sound)[key]
    const commit = () => {
      sliding.current = false
      if (draft) setSound(draft, label)
    }
    return <label className="ad-control">
      <span>{label}</span>
      <Range min={0} max={volume ? 200 : maxFade} step={1} aria-label={label}
        aria-valuetext={volume ? Math.round(value * 100) + "%" : value + " ms"}
        value={volume ? Math.round(value * 100) : value}
        onPointerDown={e => {
          if (!e.isPrimary || e.button !== 0) return
          sliding.current = true
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onChange={e => {
          pause()
          const num = e.currentTarget.valueAsNumber
          const next = { ...sound, [key]: volume ? num / 100 : num }
          if (sliding.current) setDraft(next)
          else setSound(next, label)
        }}
        onPointerUp={commit} onPointerCancel={() => { sliding.current = false; setDraft(null) }} onBlur={commit}/>
      <output>{volume ? Math.round(value * 100) + "%" : inUnit(l, value, "millisecond")}</output>
    </label>
  }
  const steps = zoom * 4
  const selectionRange=selection?stamp(selection.startMs)+" – "+stamp(selection.endMs):""
  function clearRange(){
    seek(time)
    wave.current?.focus({preventScroll:true})
  }
  let start = 0
  return <section className="cvcut-audio" aria-label={l("mix.audio.heading")}
    onKeyDown={e => {
      if(e.defaultPrevented||e.nativeEvent.isComposing||e.altKey||(e.target as HTMLElement).closest("textarea,summary,input:not([type=range]),[role=combobox],[contenteditable=true]"))return
      if(e.key==="Escape"&&selection){
        e.preventDefault()
        clearRange()
        return
      }
      const key=e.key.toLowerCase()
      const redoKey=e.ctrlKey&&!e.metaKey&&!e.shiftKey&&key==="y"
      if (((e.ctrlKey || e.metaKey) && key==="z") || redoKey) {
        e.preventDefault()
        change(e.shiftKey||redoKey ? redo(history) : undo(history))
      } else if (e.code === "Space" && !(e.target as HTMLElement).closest("button,input,a,textarea")) {
        e.preventDefault()
        if (!e.repeat) toggle()
      }
    }}>
    <div className="ad-head cvcut-row">
      <Button variant="native" size="unstyled" aria-label={l("mix.workbench.back")} onClick={onBack}><Glyph name="left" turns/></Button>
      <div className="ad-name"><strong title={file.name}>{file.name}</strong>
        <small>{buffer.sampleRate / 1000} {l("mix.audio.kilohertz")} · {buffer.numberOfChannels === 1 ? l("mix.audio.mono") : buffer.numberOfChannels === 2 ? l("mix.audio.stereo") :
          buffer.numberOfChannels + l("mix.audio.channelsSuffix")}</small></div>
      <div className="cvcut-row">
        <Button variant="native" size="unstyled" aria-label={undoLabel} title={undoLabel} disabled={!history.past.length} onClick={() => change(undo(history))}><Glyph name="undo"/></Button>
        <Button variant="native" size="unstyled" aria-label={redoLabel} title={redoLabel} disabled={!history.future.length} onClick={() => change(redo(history))}><Glyph name="redo"/></Button>
        {download && <a download={filename} href={download}>{l("mix.audio.downloadAgain")}</a>}
        <Button variant="native" size="unstyled" className="primary" data-testid="audio-export" disabled={!mix || !!draft} onClick={exportWav}><Glyph name="save"/>
          {l("mix.audio.exportWav")}</Button>
      </div>
    </div>
    {(!mix && !processing || notice) && <p role="alert">{!mix && !processing ? l("mix.audio.processingFailed") : notice}</p>}
    <div className="ad-transport cvcut-row">
      <Button variant="native" size="unstyled" className="ad-play" disabled={!mix} aria-label={playLabel} title={playLabel} onClick={toggle}>
        <Glyph name={playing ? "pause" : "play"}/></Button>
      <Button variant="native" size="unstyled" aria-label={l("mix.audio.goToStart")} title={l("mix.audio.goToStart")} onClick={() => seek(0)}><Glyph name="reset"/></Button>
      <div className="ad-clock">{stamp(time)} <small>/ {stamp(total)}</small></div>
      <span className="cvcut-grow"/>
      <div className="cvcut-row ad-zoom">
        <Button variant="native" size="unstyled" aria-label={l("mix.audio.zoomOut")} disabled={zoom === 1} onClick={() => setZoom(zoom / 2)}>−</Button>
        <span>{zoom}×</span>
        <Button variant="native" size="unstyled" aria-label={l("mix.audio.zoomIn")} disabled={zoom === 8} onClick={() => setZoom(zoom * 2)}><Glyph name="add"/></Button>
      </div>
    </div>
    <div className="ad-scroll" ref={scroll}>
      <div className="ad-track" ref={wave} data-testid="audio-wave" data-zoom={zoom}
        role="slider" aria-label={cursorLabel} aria-valuenow={time} aria-valuemin={0} aria-valuemax={total}
        aria-valuetext={selectionRange||stamp(time)} tabIndex={0}
        onKeyDown={e => {
          const step = e.ctrlKey ? 1 : 100
          const target = { ArrowLeft: time - step, ArrowRight: time + step, Home: 0, End: total }[e.key]
          if (target === undefined) return
          e.preventDefault()
          const origin = selection ? (time === selection.startMs ? selection.endMs : selection.startMs) : time
          seek(target, e.shiftKey ? origin : undefined)
        }}
        onPointerDown={e => {
          if (!e.isPrimary || e.button !== 0) return
          const rect = e.currentTarget.getBoundingClientRect()
          e.currentTarget.setPointerCapture(e.pointerId)
          anchor.current = Math.round((e.clientX - rect.left) / rect.width * total)
          seek(anchor.current)
          e.currentTarget.focus({preventScroll:true})
        }}
        onPointerMove={e => {
          if (anchor.current === null || !e.currentTarget.hasPointerCapture(e.pointerId)) return
          const rect = e.currentTarget.getBoundingClientRect()
          seek(Math.round((e.clientX - rect.left) / rect.width * total), anchor.current)
        }}
        onLostPointerCapture={() => { anchor.current = null }}>
        <div className="ad-ruler">{Array.from({ length: steps + 1 }, (_, i) =>
          <span key={i} ref={measure({ "--at": (100 * i / steps) + "%" })}>{inUnit(l, total * i / steps / 1000, "second", total < 1000 * zoom ? 2 : 1)}</span>)}</div>
        <div className="ad-lane">
          {m.segments.map((s, i) => {
            const left = start
            start += lengthMs(s)
            return <div key={s.id} className={"ad-clip" + (i === index && !selection ? " current" : "")}
              ref={measure({ "--at": percent(left), "--span": percent(lengthMs(s)) })}>{i + 1}</div>
          })}
          {mix && <Wave buffer={mix} zoom={zoom}/>}
          {checked.map(g => <i className="ad-gap" key={g.key} ref={measure({ "--at": percent(g.at), "--span": percent(lengthMs(g)) })}/>)}
          {selection && <i className="ad-selection" ref={measure({ "--at": percent(selection.startMs), "--span": percent(lengthMs(selection)) })}/>}
          {markerAt !== null && <i className="ad-marker" ref={measure({ "--at": percent(markerAt) })}><Glyph name="mark"/></i>}
          <i className="ad-needle" ref={measure({ "--at": percent(time) })}/>
        </div>
      </div>
    </div>
    <div className="ad-edit cvcut-row">
      {selection ? <>
        <strong className="ad-range" dir="ltr">{selectionRange} <span>· {stamp(lengthMs(selection))}</span></strong>
        <Button variant="native" size="unstyled" className="primary" disabled={lengthMs(selection) >= total}
          onClick={() => cutRanges(project(m, [selection], false), cut, selection.startMs)}><Glyph name="cut"/>{cut}</Button>
        <Button variant="native" size="unstyled" aria-label={l("mix.audio.clearSelection")} title={[l("mix.audio.clearSelection"),mixKeys.clear].join(" · ")} onClick={clearRange}><Glyph name="close"/></Button>
      </> : <>
        <Button variant="native" size="unstyled" disabled={time === offset || time >= total} data-testid="audio-split"
          onClick={() => {
            edit([{ type: "split", id: segment.id, atMs: segment.startMs + time - offset }], split)
            // Split disables its own button. Keep keyboard Undo inside the editor.
            wave.current?.focus({ preventScroll: true })
          }}>
          <Glyph name="cut"/>{split}</Button>
        <small>{l("mix.audio.segment")} {index + 1} / {m.segments.length}</small>
        <span className="cvcut-move" dir="ltr">
          <Button variant="native" size="unstyled" aria-label={l("mix.timeline.moveLeft")} disabled={!index} onClick={() => move(-1)}><Glyph name="left"/></Button>
          <Button variant="native" size="unstyled" aria-label={l("mix.timeline.moveRight")} disabled={index === m.segments.length - 1} onClick={() => move(1)}><Glyph name="right"/></Button>
        </span>
        <Button variant="native" size="unstyled" disabled={m.segments.length === 1} onClick={() => edit([{ type: "remove", id: segment.id }], remove, offset)}>{remove}</Button>
      </>}
      <span className="cvcut-grow"/>
      <small>{l("mix.audio.selectionHint")}</small>
    </div>
    <div className="ad-tools">
      <section>
        <div className="cvcut-row"><h3><Glyph name="sound"/>{l("mix.audio.volumeAndFades")}</h3>
          <span className="cvcut-grow"/>
          <Button variant="native" size="unstyled" onClick={normalizeVolume} disabled={!mix || voice}>{normalize}</Button>
          <Button variant="native" size="unstyled" aria-label={l("mix.audio.reset")} onClick={() => voice
            ? change(changeVoice(history, false, l("mix.audio.resetLabel")))
            : setSound(unity, l("mix.audio.resetLabel"))}><Glyph name="reset"/></Button>
        </div>
        <div className="cvcut-row">
          <Button variant="native" size="unstyled" type="button" data-testid="audio-voice-studio" aria-pressed={voice} aria-busy={processing}
            disabled={!!draft || buffer.numberOfChannels > 2 || buffer.sampleRate !== 48000}
            onClick={() => change(changeVoice(history, !voice))}>
            <Glyph name={voice ? "check" : "agent"}/><bdi>{voiceLabel}</bdi>
          </Button>
          {processing && <progress aria-label={voiceLabel}/>}
          {ready && (ready.lufs === null || Math.abs(ready.lufs + 14) >= 0.05) &&
            <small role="status" dir="ltr">{ready.lufs === null ? "—" :
            "≈ " + ready.lufs.toLocaleString(l.formatLocale, { maximumFractionDigits: 1 })} {loudnessUnit}</small>}
        </div>
        {slider("gain", l("mix.audio.volume"))}
        {slider("fadeInMs", l("mix.audio.fadeIn"))}
        {slider("fadeOutMs", l("mix.audio.fadeOut"))}
      </section>
      <section>
        <div className="cvcut-row"><h3>{l("mix.audio.pauses")} <span>{gaps.length}</span></h3>
          <span className="cvcut-grow"/>
          {!!gaps.length && <Button variant="native" size="unstyled" className="ad-clean" data-testid="audio-cut-pauses" disabled={!removed || removed >= total}
            onClick={() => cutRanges(checked, clean, Math.max(0, checked[0].at - 500))}>
            <Glyph name="cut"/>{clean} · {inUnit(l, removed / 1000, "second", 2)}</Button>}
        </div>
        {!gaps.length ? <EmptyState variant="inline" className="text-platform-caption" message={l("mix.audio.noPauses")}/> :
          <><small>{l("mix.audio.listenHint")}</small>
            <div className="ad-pauses">{gaps.map(g => <div key={g.key} className="cvcut-row">
              <label><Checkbox checked={!excluded.includes(g.key)} onChange={e =>
                exclude(e.currentTarget.checked ? excluded.filter(k => k !== g.key) : [...excluded, g.key])}/>
                {stamp(g.at)} – {stamp(g.at + lengthMs(g))}</label>
              <span className="cvcut-grow"/>
              <Button variant="native" size="unstyled" disabled={!mix} aria-label={l("mix.audio.listenAtPrefix") + stamp(g.at)}
                onClick={() => {
                  select(null)
                  if (mix) void play(mix, Math.max(0, g.at - 650), Math.min(total, g.at + lengthMs(g) + 650))
                }}><Glyph name="play"/>{inUnit(l, lengthMs(g) / 1000, "second", 2)}</Button>
            </div>)}</div>
          </>}
      </section>
    </div>
    <details className="ad-agent" data-testid="audio-agent" onToggle={e => {
      if (e.currentTarget.open) e.currentTarget.scrollIntoView({ block: "nearest" })
    }}>
      <summary><Glyph name="agent"/>{l("mix.audio.agent")}
        <small>{l("mix.audio.optional")}</small></summary>
      {agentResult && <p role="status">{agentResult}</p>}
      <Assistant audioOnly l={l} info={info} history={history} marker={marker}
        mark={() => {
          pause()
          setMarker(locate(m, time).sourceMs)
          setAgentResult("")
        }}
        apply={accept} seek={ms => { seek(ms); scroll.current?.scrollIntoView({ block: "nearest" }) }}
        highlight={() => {}} disabled={!!draft}/>
    </details>
  </section>
}
