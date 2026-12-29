"use client"

import { useCallback, useLayoutEffect, useRef, useState } from "react"
import { Download, Pause, Play, Volume2, VolumeX } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { studioConversationMediaCopy } from "@/lib/localization/codevalancheStudioConversationMediaCopy"
import { readCodevalancheStudioMediaPosition, rememberCodevalancheStudioMediaPosition } from "./codevalancheStudioMediaPositionStore"

const BARS = [28, 52, 74, 44, 88, 65, 92, 48, 70, 82, 36, 62, 95, 58, 76, 42, 85, 68, 50, 90, 64, 46, 78, 55, 40, 72, 60, 34]
const SPEEDS = [1, 1.25, 1.5, 2]

function fmt(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00"
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${String(s).padStart(2, "0")}`
}

export function CodevalancheStudioAssistantAudioPlayer(input: {
  url: string
  title: string
  /** Where the player is kept when the message unmounts (`codevalancheStudioMediaPositionKey`). */
  positionKey?: string
}) {
  const { translator, t } = useCodevalancheStudioLocalization()
  const labels = studioConversationMediaCopy(translator.locale)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [playback, setPlayback] = useState<"paused" | "playing" | "failed">("paused")
  const [muted, setMuted] = useState(false)
  // COR-M2: a message that comes back finds its sound at the second it was left, in the state it was left in.
  const [start] = useState(() => readCodevalancheStudioMediaPosition(input.positionKey) ?? { time: 0, playing: false })
  const startTime = start.time
  const [current, setCurrent] = useState(startTime)
  const [duration, setDuration] = useState(0)
  const [speedIdx, setSpeedIdx] = useState(0)

  const positionKey = input.positionKey
  // Set as the message leaves: the pause the browser gives a removed element is not the person's.
  const left = useRef(false)
  const rememberPosition = useCallback((audio: HTMLAudioElement) => {
    // Before its metadata the element's second is not the sound's: keep what was remembered.
    if (left.current || audio.readyState < HTMLMediaElement.HAVE_METADATA) return
    rememberCodevalancheStudioMediaPosition(positionKey, audio.currentTime, !audio.paused && !audio.ended)
  }, [positionKey])
  // A layout cleanup runs while the element is still in the page and still playing.
  useLayoutEffect(() => {
    const audio = audioRef.current
    left.current = false
    return () => {
      if (audio) rememberPosition(audio)
      left.current = true
    }
  }, [rememberPosition])

  const playing = playback === "playing"
  const progress = duration > 0 ? Math.min(1, current / duration) : 0

  function finishPlayback() {
    setPlayback(phase => phase === "playing" ? "paused" : phase)
  }

  function togglePlay() {
    const el = audioRef.current
    if (!el) return
    if (el.paused || el.ended) {
      void el.play().catch((error: unknown) => {
        // Pausing or replacing a pending source can interrupt play without a media failure.
        if (error instanceof DOMException && error.name === "AbortError") return
        setPlayback("failed")
      })
    } else {
      el.pause()
    }
  }

  function cycleSpeed() {
    const nextIdx = (speedIdx + 1) % SPEEDS.length
    setSpeedIdx(nextIdx)
    if (audioRef.current) audioRef.current.playbackRate = SPEEDS[nextIdx]!
  }

  function seekRatio(ratio: number) {
    const el = audioRef.current
    if (!el || !Number.isFinite(el.duration) || el.duration <= 0) return
    el.currentTime = Math.max(0, Math.min(el.duration, ratio * el.duration))
    setCurrent(el.currentTime)
  }

  return (
    <span
      data-testid="studio-assistant-audio-player"
      className="my-2 flex w-full max-w-[480px] flex-col gap-2 rounded-[var(--cv-chat-radius)] border border-[var(--cv-border-subtle)] bg-[var(--cv-chat-surface)] p-3 text-start"
    >
      <audio
        ref={audioRef}
        data-cv-voice-media=""
        src={input.url}
        preload="metadata"
        onPlay={() => setPlayback("playing")}
        onPause={(e) => {
          rememberPosition(e.currentTarget)
          finishPlayback()
        }}
        onEnded={finishPlayback}
        onTimeUpdate={(e) => {
          setCurrent(e.currentTarget.currentTime)
          rememberPosition(e.currentTarget)
        }}
        onLoadedMetadata={(e) => {
          const el = e.currentTarget
          if (startTime > 0 && Number.isFinite(el.duration)) el.currentTime = Math.min(startTime, el.duration)
          // Left playing: plays on; refused without a gesture (WebView2 autoplay), it stays paused there.
          if (start.playing && el.paused) void el.play().catch(() => undefined)
          setDuration(el.duration)
        }}
        onError={() => setPlayback("failed")}
      />
      <span className="flex items-center gap-2">
        <Button
          type="button"
          variant="unstyled"
          size="unstyled"
          onClick={togglePlay}
          aria-label={t(playing ? "studio.message.player.pause" : "studio.message.player.play")}
          className="inline-flex size-[var(--cv-control-lg)] shrink-0 items-center justify-center rounded-full bg-[var(--cv-accent)] text-[var(--cv-accent-contrast)] transition hover:opacity-90"
        >
          {playing ? <Pause className="size-4" aria-hidden /> : <Play className="size-4" aria-hidden />}
        </Button>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex items-center justify-between gap-2">
            <span className="truncate text-platform-caption font-medium text-[var(--cv-fg)]">{input.title}</span>
            <span className="shrink-0 font-mono text-platform-caption tabular-nums text-[var(--cv-fg-muted)]">
              {fmt(current)} / {fmt(duration)}
            </span>
          </span>
          <span
            role="slider"
            dir="ltr"
            tabIndex={0}
            aria-label={labels.seekAudio}
            aria-valuemin={0}
            aria-valuemax={Math.round(duration || 100)}
            aria-valuenow={Math.round(current)}
            onKeyDown={event => {
              if (!duration || !audioRef.current) return
              const time = audioRef.current.currentTime
              const seek = { ArrowLeft: time - 5, ArrowRight: time + 5, Home: 0, End: duration }[event.key]
              if (seek === undefined) return
              event.preventDefault()
              seekRatio(seek / duration)
            }}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect()
              if (rect.width > 0) seekRatio((e.clientX - rect.left) / rect.width)
            }}
            className="flex h-[var(--cv-control-sm)] cursor-pointer items-center gap-[calc(var(--cv-u)*3)]"
          >
            {BARS.map((h, i) => {
              const active = i / BARS.length <= progress
              return (
                <span
                  key={i}
                  style={{ height: `${h}%` }}
                  className={`flex-1 rounded-full transition-colors ${active ? "bg-[var(--codevalanche-teal)]" : "bg-[var(--cv-border-strong)]"}`}
                />
              )
            })}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1">
          <Button type="button" variant="ghost" size="xs" aria-label={`${t("studio.message.player.speed")} · ${SPEEDS[speedIdx]}×`} onClick={cycleSpeed} className="font-mono">
            {SPEEDS[speedIdx]}×
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-[var(--cv-control-sm)] text-[var(--cv-fg-muted)]"
            aria-label={t(muted ? "studio.message.player.unmute" : "studio.message.player.mute")}
            onClick={() => {
              if (!audioRef.current) return
              audioRef.current.muted = !audioRef.current.muted
              setMuted(audioRef.current.muted)
            }}
          >
            {muted ? <VolumeX size="sm" aria-hidden /> : <Volume2 size="sm" aria-hidden />}
          </Button>
          <a
            href={input.url}
            download
            title={t("studio.onboarding.models.action.download")}
            aria-label={`${t("studio.onboarding.models.action.download")} ${input.title}`}
            className="inline-flex size-[var(--cv-control-sm)] items-center justify-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] ui-hover-surface"
          >
            <Download size="sm" aria-hidden />
          </a>
        </span>
      </span>
      {playback === "failed" ? (
        <span className="text-platform-caption text-[var(--cv-warning)]">
          {labels.audioUnavailable}
        </span>
      ) : null}
    </span>
  )
}
