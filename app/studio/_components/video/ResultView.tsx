"use client"
import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/ui/screen-states"
import { movieFormat } from "../../../../lib/contracts/mix/names.ts"
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { defaultVariant, duration, redo, undo, type MixHistory, type MixVariant } from "../../../../lib/desktop/video/model.ts"
import { mountedCaptions, type Caption } from "../../../../lib/desktop/video/captions.ts"
import { ExportSrt } from "./Captions.tsx"
import { removePhrase } from "../../../../lib/desktop/video/demo.ts"
import type { OpenClip } from "./Editor.tsx"
import { ExportPanel } from "./ExportPanel.tsx"
import { Monitor } from "./Monitor.tsx"
import { clock } from "./player.ts"
import { Glyph, ratio, type Words } from "./ui.tsx"
import "./resultView.css"

type ResultViewProps = {
  clip: OpenClip
  history: MixHistory
  edit: () => void
  exit: () => void
  change: (next: MixHistory) => void
  l: Words
  copyPanel?: ReactNode
}

// Short recordings retain both exports. A long recording owns only the selected panel.
function ResultExports({ clip, history, formats, selected, single, l }: Pick<ResultViewProps, "clip" | "history" | "l"> & {
  formats: MixVariant[], selected: number, single: boolean
}) {
  const [queue, update] = useState({
    first: selected, busy: null as number | null, both: false, otherTried: false, ready: [false, false],
  })
  const { first, busy, both, ready } = queue

  function lock(index: number, running: boolean) {
    update(q => {
      if (running) return { ...q, busy: index, otherTried: q.otherTried || index !== first }
      // onReady and unlock can be batched. Only advance after both signals.
      // A failure leaves the other format available for a manual attempt.
      if (!single && index === first && q.ready[first] && !q.otherTried)
        return { ...q, both: true, busy: 1 - first }
      return { ...q, busy: null }
    })
  }

  return <div className="result-export">
    {formats.map((variant, index) => {
      if (single && index !== selected) return null
      const waiting = busy !== null && index !== busy
      return <fieldset key={variant.platform} className="result-variant" hidden={selected !== index}
        data-testid={"result-export-" + variant.platform} aria-busy={busy === index}
        disabled={waiting} aria-label={clip.recordText(index ? "portrait" : "landscape")}>
        {waiting && !ready[index] && <small role="status">
          {l("mix.result.waiting")}</small>}
        <ExportPanel l={l} clip={clip} m={history.present} v={variant}
          autoStart={index === first || both} lock={running => lock(index, running)}
          onReady={() => update(q => ({ ...q, ready: q.ready.map((done, i) => done || i === index) }))} />
      </fieldset>
    })}
  </div>
}

export function ResultView({ clip, history, edit, exit, change, l, copyPanel }: ResultViewProps) {
  const t = clip.recordText
  const heading = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => {
    const node = heading.current
    if (!node) return
    const doc = node.ownerDocument
    if (doc.activeElement === doc.body || doc.activeElement === node.closest("dialog")) {
      node.focus({ preventScroll: true })
    }
  }, [])
  const m = history.present
  const total = duration(m)
  const single = history.sourceDurationMs > 60_000
  const saved = Math.max(0, history.sourceDurationMs - total)
  const [shape, setShape] = useState<"landscape" | "portrait">("landscape")
  const portrait = shape === "portrait"
  const [layout, setLayout] = useState<"single" | "compare">("compare")
  const compare = layout === "compare"
  const [playback, setPlayback] = useState<"paused" | "playing">("paused")
  const playing = playback === "playing"
  const play = useCallback((on: boolean) => setPlayback(on ? "playing" : "paused"), [])
  const [time, seek] = useState(0)
  const [outcome, setOutcome] = useState<"clear" | "failed">("clear")
  const failed = outcome === "failed"
  const position = Math.min(time, total)
  const phrases = useMemo(() => mountedCaptions(m), [m])
  const formats = useMemo(() => {
    const wide = m.variants.find(v => v.platform === "youtube") ?? defaultVariant("youtube")
    const tall = m.variants.find(v => v.platform !== "youtube") ?? { ...defaultVariant("tiktok"), mode: "fit" as const }
    return [wide, tall]
  }, [m])
  const current = formats[portrait ? 1 : 0]
  const previews = useMemo(() => compare ? formats : [current], [compare, formats, current])
  const empty = clip.take && clip.take.status !== "ready" ? t(clip.take.status)
    : l("mix.result.noPhrases")

  function jump(at: number) {
    setPlayback("paused")
    seek(at)
  }
  function apply(next: MixHistory, at: number) {
    jump(Math.min(at, Math.max(0, duration(next.present) - 1)))
    setOutcome("clear")
    change(next)
  }
  function cut(phrase: Caption) {
    try {
      apply(removePhrase(history, phrase, t("cutPhrase")), phrase.startMs)
    } catch { setOutcome("failed") }
  }
  return <section className="cvcut-result" data-testid="record-result">
    <header className="cvcut-bar">
      <strong className="cvcut-brand"><Glyph name="film"/>{l("mix.name")}</strong>
      <h2 ref={heading} tabIndex={-1}>{t("ready")}</h2>
      <span className="cvcut-grow"/>
      <Button variant="native" size="unstyled" type="button" data-testid="result-edit" onClick={edit}><Glyph name="cut"/>{t("editVideo")}</Button>
      <Button variant="native" size="unstyled" type="button" data-testid="result-close" onClick={() => { setPlayback("paused"); exit() }}>
        <Glyph name="close"/>{l("mix.editor.close")}</Button>
    </header>
    <div className="result-body">
      <div className="result-main">
        <div className="result-formats" role="group" aria-label={t("chooseFormat")}>
          {formats.map((v, i) => <Button variant="native" size="unstyled" type="button" key={v.platform}
            data-testid={i ? "result-portrait" : "result-landscape"} aria-pressed={v === current}
            onClick={() => setShape(i === 1 ? "portrait" : "landscape")}>
            <span className="result-ratio" aria-hidden="true"/>
            {t(i ? "portrait" : "landscape")} <bdi>{ratio(v.platform)}</bdi>
          </Button>)}
          <Button variant="native" size="unstyled" type="button" data-testid="result-compare" aria-pressed={compare} onClick={() => setLayout(compare ? "single" : "compare")}>
            <Glyph name="cut"/>{l("mix.result.compare")}</Button>
        </div>
        {single && <small role="status" data-testid="result-format-warning">
          {l("mix.result.switchWarning")}
        </small>}
        <div className="result-player" data-compare={compare} data-portrait={portrait}>
          <Monitor l={l} url={clip.url} m={m} current={current} variants={previews}
            time={position} seek={seek} playing={playing} play={play} disabled={false}/>
        </div>
        <div className="result-summary">
          <div aria-live="polite" aria-atomic="true" data-testid="result-saved">
            <span>{l("mix.result.duration")} <bdi>{clock(total)}</bdi></span>
            <span>{l("mix.result.timeSaved")} <bdi>{clock(saved)}</bdi></span>
          </div>
          <div className="result-history">
            <Button variant="native" size="unstyled" type="button" data-testid="result-undo" disabled={!history.past.length}
              onClick={() => apply(undo(history), position)} title={history.pastLabels.at(-1)}>
              <Glyph name="undo"/>{t("undo")}</Button>
            <Button variant="native" size="unstyled" type="button" data-testid="result-redo" disabled={!history.future.length}
              onClick={() => apply(redo(history), position)} title={history.futureLabels.at(-1)}>
              <Glyph name="redo"/>{t("redo")}</Button>
          </div>
        </div>
        <section className="result-transcript">
          <div className="cvcut-row">
            <h3>{t("transcript")}</h3>
            <ExportSrt phrases={phrases} l={l}/>
            {phrases.length > 0 && clip.take?.approximate && <small>{t("approx")}</small>}
          </div>
          {failed && <p role="alert">{t("cutError")}</p>}
          {phrases.length === 0 ? <EmptyState variant="inline" className="text-platform-caption" message={empty}/> :
            <ol>{phrases.map((phrase, index) =>
              <li key={phrase.startMs} aria-current={position >= phrase.startMs && position < phrase.endMs ? "true" : undefined}>
                <Button variant="native" size="unstyled" type="button" data-testid={"result-seek-" + index} onClick={() => jump(phrase.startMs)}>
                  <bdi>{clock(phrase.startMs)}</bdi><span dir="auto">{phrase.text}</span>
                </Button>
                <Button variant="native" size="unstyled" type="button" data-testid={"result-cut-" + index} title={t("cutPhrase")}
                  aria-label={t("cutPhrase") + " · " + phrase.text} onClick={() => cut(phrase)}>
                  <Glyph name="cut"/>{t("remove")}
                </Button>
              </li>)}</ol>}
        </section>
      </div>
      <aside className="result-side" aria-label={movieFormat}>
        <ResultExports key={single ? history.revision + "-" + current.platform : history.revision}
          single={single} clip={clip} history={history} formats={formats}
          selected={portrait ? 1 : 0} l={l}/>
        {copyPanel}
      </aside>
    </div>
  </section>
}
