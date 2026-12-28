"use client"
import { Button } from "@/components/ui/button"
import { Range } from "@/components/ui/range"
import { useEffect, useMemo, useRef, useState } from "react"
import { duration, type Montage, type Operation } from "../../../../../lib/desktop/video/model.ts"
import { clock } from "../player.ts"
import { effectiveSound, unity as original } from "../../../../../lib/desktop/video/renderPlan.ts"
import { Glyph, inUnit, type Words } from "../ui.tsx"
import { decodeSound, levels, mixSound, mountedPeakGain, wav } from "./engine.ts"
import type { MixSound } from "../../../../../lib/desktop/video/model.ts"

type TrackProps = {
  l: Words
  m: Montage
  file: File
  edit: (op: Operation, label: string) => void
  disabled: boolean
}

// Switching inspector tabs unmounts Track. Keep the unmute level only while its file is open.
const lastAudible = new WeakMap<File, number>()

export function Track({ l, m, file, edit, disabled }: TrackProps) {
  const [decoded, setDecoded] = useState<{ file: File, buffer: AudioBuffer | null } | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    const finish = (buffer: AudioBuffer | null) => {
      if (!controller.signal.aborted) setDecoded({ file, buffer })
    }
    void decodeSound(file, controller.signal).then(finish, () => finish(null))
    return () => controller.abort()
  }, [file])

  return <section className="cvcut-panel" data-testid="clip-audio-panel">
    <h3><Glyph name="sound"/>{l("mix.track.heading")}</h3>
    {decoded?.file !== file ?
      <small role="status">{l("mix.track.reading")}</small> :
      decoded.buffer ? <TrackTools l={l} m={m} file={file} buffer={decoded.buffer} edit={edit} disabled={disabled}/> :
      <small role="status">{l("mix.track.missing")}</small>}
  </section>
}

function TrackTools({ l, m, file, buffer, edit, disabled }: TrackProps & { buffer: AudioBuffer }) {
  const sound = m.sound ?? original
  const { gain, fadeInMs, fadeOutMs } = sound
  const [failure, setFailure] = useState("")
  const ms = duration(m)
  // The mixer scales both fades together if a subsequent cut made the clip shorter.
  const { fadeInMs:inMs, fadeOutMs:outMs } = effectiveSound(ms, sound)
  const muted = gain === 0
  useEffect(() => { if (gain > 0) lastAudible.set(file, gain) }, [file, gain])

  // The playback clock can advance without rebuilding the mix.
  const mix = useMemo(() => {
    try {
      const current = mixSound(buffer, m, sound)
      const bars = levels(current, 96)
      return { current, bars, peak: Math.max(0, ...bars) }
    } catch { return null }
  }, [buffer, m, sound])

  if (!mix) return <small role="alert">{l("mix.track.prepareFailed")}</small>

  function change(patch: Partial<MixSound>, label: string) {
    if (disabled) return
    setFailure("")
    const next = { ...sound, ...patch }
    if (next.gain !== gain || next.fadeInMs !== fadeInMs || next.fadeOutMs !== fadeOutMs) {
      edit({ type: "sound", sound: next }, label)
    }
  }

  function adjust() {
    try {
      change({ gain: mountedPeakGain(buffer, m, sound) }, l("mix.track.autoLevel"))
    } catch { setFailure(l("mix.track.autoLevelFailed")) }
  }

  function download() {
    if (!mix || disabled) return
    try {
      const link = document.createElement("a")
      const url = URL.createObjectURL(wav(mix.current))
      window.setTimeout(() => URL.revokeObjectURL(url), 10000)
      link.href = url
      link.download = "Codevalanche-audio.wav"
      link.click()
      setFailure("")
    } catch { setFailure(l("mix.track.wavFailed")) }
  }

  const number = new Intl.NumberFormat(l.formatLocale, { maximumFractionDigits: 3 })
  const peak = mix.peak > 0 ? l("mix.track.peakPrefix") + number.format(Math.round(200 * Math.log10(mix.peak)) / 10) + " " + l("mix.track.decibels") : l("mix.track.silent")
  const seconds = (value: number) => inUnit(l, value / 1000, "second", 3, 0)
  return <>
    <div>
      <svg role="img" aria-label={l("mix.track.editedLevels")} data-testid="clip-waveform"
        viewBox="0 0 288 66" preserveAspectRatio="none" className="cvcut-levels">
        <path d="M0 33h288"/>
        {mix.bars.map((value, i) => <rect key={i} x={3 * i + .5} y={33 - value * 30} width={2}
          rx={1} height={value * 60} data-peak={value >= .999 || undefined}/>)}
      </svg>
      <div className="cvcut-row"><small>{clock(ms)}</small><span className="cvcut-grow"/>
        <small>{muted ? l("mix.track.muted") : peak}</small>
      </div>
    </div>
    <Control id="gain" disabled={disabled} title={l("mix.audio.volume")} value={Math.round(gain * 100)}
      max={200} step={1} format={n => n + "%"} save={n => change({ gain: n / 100 }, l("mix.audio.volume"))}/>
    <div className="cvcut-row">
      <Button variant="native" size="unstyled" type="button" disabled={disabled} aria-pressed={muted} data-testid="clip-audio-mute"
        onClick={() => change({ gain: muted ? lastAudible.get(file) ?? 1 : 0 }, l("mix.workbench.sound"))}>
        <Glyph name={muted ? "muted" : "sound"}/>{muted ? l("mix.track.unmute") : l("mix.track.mute")}
      </Button>
      <Button variant="native" size="unstyled" type="button" disabled={disabled || muted || mix.peak === 0} onClick={adjust} data-testid="clip-audio-auto">
        {l("mix.track.autoLevel")}
      </Button>
    </div>
    {mix.peak >= .999 && <small role="status">{l("mix.track.clippingWarning")}</small>}
    <Control id="fade-in" title={l("mix.track.fadeIn")} disabled={disabled}
      value={inMs} max={Math.min(5000, ms - outMs)} step={1} format={seconds}
      save={fadeInMs => change({ fadeInMs, fadeOutMs: outMs }, l("mix.track.fadeInLabel"))}/>
    <Control id="fade-out" title={l("mix.track.fadeOut")} disabled={disabled}
      value={outMs} max={Math.min(5000, ms - inMs)} step={1} format={seconds}
      save={fadeOutMs => change({ fadeInMs: inMs, fadeOutMs }, l("mix.track.fadeOutLabel"))}/>
    <Button variant="native" size="unstyled" type="button" className="subtle" disabled={disabled || (gain === 1 && !fadeInMs && !fadeOutMs)}
      data-testid="clip-audio-reset" onClick={() => change(original, l("mix.track.original"))}>
      <Glyph name="reset"/>{l("mix.track.reset")}
    </Button>
    <hr/>
    <Button variant="native" size="unstyled" type="button" className="primary" data-testid="clip-audio-wav" disabled={disabled} onClick={download}>
      <Glyph name="save"/>{l("mix.track.download")}
    </Button>
    <small>{muted ? l("mix.track.mutedDownload") :
      l("mix.track.downloadHint")}</small>
    {failure && <small role="alert">{failure}</small>}
  </>
}

// Holding a slider down changes its readout locally. Releasing it commits one undoable edit.
function Control({ id, title, value, max, step, format, save, disabled }: {
  id: string, title: string, value: number, max: number, step: number,
  format: (n: number) => string, save: (n: number) => void, disabled: boolean
}) {
  const [draft, setDraft] = useState<number | null>(null)
  const pointer = useRef<number | null>(null)
  function release(n: number) {
    if (pointer.current === null) return
    pointer.current = null
    setDraft(null)
    if (!disabled && n !== value) save(n)
  }
  return <label className="cvcut-dial">
    <span className="cvcut-row"><strong>{title}</strong><span className="cvcut-grow"/>
      <span>{format(draft ?? value)}</span>
    </span>
    <Range min={0} max={max} step={step} disabled={disabled || max <= 0}
      data-testid={"clip-audio-" + id} aria-label={title} aria-valuetext={format(draft ?? value)}
      value={draft ?? value}
      onPointerDown={e => {
        if (e.button !== 0 || !e.isPrimary) return
        pointer.current = e.pointerId
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onChange={e => pointer.current === null ? save(e.currentTarget.valueAsNumber) : setDraft(e.currentTarget.valueAsNumber)}
      onPointerUp={e => { if (pointer.current === e.pointerId) release(e.currentTarget.valueAsNumber) }}
      onPointerCancel={() => { pointer.current = null; setDraft(null) }}
      onLostPointerCapture={e => { if (pointer.current === e.pointerId) release(e.currentTarget.valueAsNumber) }}
      onBlur={e => release(e.currentTarget.valueAsNumber)}/>
  </label>
}
