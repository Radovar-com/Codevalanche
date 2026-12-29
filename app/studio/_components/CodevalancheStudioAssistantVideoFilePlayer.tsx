"use client"
import { readMediaVolume, setMediaVolume } from "./codevalancheVoiceMediaFocus.ts"
import { VideoAnnotationAction } from "./VideoAnnotation"
import { MenuSurface } from "@/components/ui/dropdown-menu"

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react"
import {
  Check,
  ExternalLink,
  Film,
  LoaderCircle as Loader2,
  Maximize,
  Minimize,
  Pause,
  PanelRightOpen,
  PictureInPicture2,
  Play,
  Settings,
  Volume1,
  Volume2,
  VolumeX,
} from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { Range } from "@/components/ui/range"
import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { studioConversationMediaCopy } from "@/lib/localization/codevalancheStudioConversationMediaCopy"
import { useStudioVisualDock } from "./CodevalancheStudioVisualDock"
import { CODEVALANCHE_STUDIO_VIDEO_ACTION_CLASS } from "./CodevalancheStudioAssistantVideoEmbedCard"
import type { CodevalancheStudioVideoFile } from "./codevalancheStudioAssistantVideoSources"
import { handleCodevalancheStudioExternalLinkClick } from "./codevalancheStudioExternalLinkOpen"
import {
  CODEVALANCHE_STUDIO_VIDEO_CONTROLS_HIDE_MS,
  CODEVALANCHE_STUDIO_VIDEO_PLAYBACK_SPEEDS,
  clampCodevalancheStudioVideoTime,
  formatCodevalancheStudioPlaybackSpeed,
  formatCodevalancheStudioVideoTime,
  resolveCodevalancheStudioVideoAspect,
  resolveCodevalancheStudioVideoScrubTime,
  resolveCodevalancheStudioVideoSeekKey,
} from "./codevalancheStudioVideoPlayerModel"
import { readCodevalancheStudioMediaPosition, rememberCodevalancheStudioMediaPosition } from "./codevalancheStudioMediaPositionStore"

type PlaybackState = { phase: "paused" | "playing"; waiting: boolean } | { phase: "failed" }
type VideoControls =
  | { visibility: "hidden" }
  | { visibility: "visible"; menuOpen: boolean; overControls: boolean }

const visibleControls = { visibility: "visible", menuOpen: false, overControls: false } as const

/**
 * A video file named in an answer, played by the Studio's own player (owner,
 * 14 Oct 2026) rather than the browser's: the same controls in every webview,
 * drawn the way the cards around them are.
 *
 * The file is a plain `<video>` with `preload="none"`, so nothing is asked of
 * its host until the person presses play, and nothing plays by itself. The
 * browser's controls are off; this draws its own:
 *
 *  - a play button over the picture, and a click anywhere on it pauses;
 *  - a bottom bar -- a solid translucent one, the design rules have no dark
 *    gradient -- with a progress bar that scrubs by pointer and by keyboard
 *    (arrows move five seconds, Space plays and pauses), the time as "0:06 /
 *    0:19", mute with a volume slider, a speed menu, picture-in-picture where
 *    the browser has it, and fullscreen;
 *  - the bar leaves the picture 2.5 s after the pointer stops moving while
 *    the video plays, and comes back on any movement, key or focus.
 *
 * "Open on <host>" is under the player whatever happens: a file the browser
 * cannot play (a codec, a host that refuses) says so and leaves that way out.
 *
 * Markdown puts a link inside a paragraph, so everything is phrasing content:
 * spans, buttons, a video; none of them a block element.
 */
export function CodevalancheStudioAssistantVideoFilePlayer(input: {
  file: CodevalancheStudioVideoFile
  title: string
  docked?: boolean
  initialTime?: number
  /** Where the player is kept when the message unmounts (`codevalancheStudioMediaPositionKey`). */
  positionKey?: string
}) {
  const { file, title, docked, positionKey } = input
  // COR-M2: a message that comes back (conversation switch, virtualized
  // history) finds its film at the second it was left, in the state it was
  // left in: paused stays paused, playing plays on (mandate §5).
  const [start] = useState(() => input.initialTime
    ? { time: input.initialTime, playing: false }
    : readCodevalancheStudioMediaPosition(positionKey) ?? { time: 0, playing: false })
  const startTime = start.time
  const { translator } = useCodevalancheStudioLocalization()
  const labels = studioConversationMediaCopy(translator.locale)
  const dock = useStudioVisualDock()
  const register = dock?.register
  const dockId = useId()
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const restoredStartRef = useRef(false)
  const dockFile = useMemo(
    () => ({ url: file.url, host: file.host, fileName: file.fileName }),
    [file.url, file.host, file.fileName],
  )
  const dockItem = useMemo(() => ({
    id: dockId,
    title,
    render: () => <CodevalancheStudioAssistantVideoFilePlayer file={dockFile} title={title} docked initialTime={videoRef.current?.currentTime} />,
  }), [dockId, dockFile, title])
  useEffect(() => docked ? undefined : register?.(dockItem), [docked, dockItem, register])
  const wrapperRef = useRef<HTMLSpanElement | null>(null)
  const menuRootRef = useRef<HTMLSpanElement | null>(null)
  const settingsRef = useRef<HTMLButtonElement | null>(null)
  const hideTimer = useRef<number | null>(null)
  const [playback, setPlayback] = useState<PlaybackState>({ phase: "paused", waiting: false })
  const playing = playback.phase === "playing"
  const waiting = playback.phase !== "failed" && playback.waiting
  const failed = playback.phase === "failed"
  const [current, setCurrent] = useState(startTime)
  const [duration, setDuration] = useState(0)
  const [{ muted, volume }, setVolumeSnapshot] = useState({ muted: false, volume: 1 })
  const [rate, setRate] = useState(1)
  const [aspect, setAspect] = useState<number | null>(null)
  const [{ fullscreen, pictureInPicture }, setPresentation] = useState({ fullscreen: false, pictureInPicture: false })
  const switchingPresentation = useRef(false)
  // Read after mount: the server draws the card without them, and so does the first client render.
  const [supports, setSupports] = useState({ fullscreen: false, pictureInPicture: false })
  const [controls, setControls] = useState<VideoControls>(visibleControls)
  const menuOpen = controls.visibility === "visible" && controls.menuOpen
  const overControls = controls.visibility === "visible" && controls.overControls

  const setMenuOpen = (open: boolean | ((previous: boolean) => boolean)) => {
    setControls((state) => {
      const shown = state.visibility === "visible" ? state : visibleControls
      const menuOpen = typeof open === "function" ? open(shown.menuOpen) : open
      return menuOpen === shown.menuOpen ? state : { ...shown, menuOpen }
    })
  }
  const setOverControls = (overControls: boolean) => {
    setControls((state) => {
      const shown = state.visibility === "visible" ? state : visibleControls
      return overControls === shown.overControls ? state : { ...shown, overControls }
    })
  }

  // What the hide timer needs to know, without re-creating it on every change.
  const awake = useRef({ playing, menuOpen, overControls })
  awake.current = { playing, menuOpen, overControls }
  const wake = useCallback(() => {
    setControls((state) => state.visibility === "hidden" ? visibleControls : state)
    if (hideTimer.current !== null) window.clearTimeout(hideTimer.current)
    hideTimer.current = null
    const state = awake.current
    if (state.playing && !state.menuOpen && !state.overControls) {
      hideTimer.current = window.setTimeout(() => {
        hideTimer.current = null
        setControls((controls) => {
          if (!awake.current.playing || controls.visibility === "hidden" || controls.menuOpen || controls.overControls) return controls
          return { visibility: "hidden" }
        })
      }, CODEVALANCHE_STUDIO_VIDEO_CONTROLS_HIDE_MS)
    }
  }, [])
  useEffect(() => {
    wake()
  }, [playing, menuOpen, overControls, wake])
  useEffect(() => () => {
    if (hideTimer.current !== null) window.clearTimeout(hideTimer.current)
  }, [])

  useEffect(() => {
    setSupports({ fullscreen: document.fullscreenEnabled === true, pictureInPicture: document.pictureInPictureEnabled === true })
    const video = videoRef.current
    const readPresentation = () => setPresentation({
      fullscreen: wrapperRef.current !== null && document.fullscreenElement === wrapperRef.current,
      pictureInPicture: video !== null && document.pictureInPictureElement === video,
    })
    document.addEventListener("fullscreenchange", readPresentation)
    video?.addEventListener("enterpictureinpicture", readPresentation)
    video?.addEventListener("leavepictureinpicture", readPresentation)
    return () => {
      document.removeEventListener("fullscreenchange", readPresentation)
      video?.removeEventListener("enterpictureinpicture", readPresentation)
      video?.removeEventListener("leavepictureinpicture", readPresentation)
    }
  }, [])

  // Set as the message leaves: the pause the browser gives a removed element is not the person's.
  const left = useRef(false)
  const rememberPosition = useCallback((video: HTMLVideoElement) => {
    // Before its metadata the element's second is not the film's: keep what was remembered.
    if (left.current || video.readyState < HTMLMediaElement.HAVE_METADATA) return
    rememberCodevalancheStudioMediaPosition(positionKey, video.currentTime, !video.paused && !video.ended)
  }, [positionKey])
  // A layout cleanup runs while the element is still in the page and still playing.
  useLayoutEffect(() => {
    const video = videoRef.current
    left.current = false
    return () => {
      if (video) rememberPosition(video)
      left.current = true
    }
  }, [rememberPosition])

  // The speed menu closes on a press anywhere outside it, and starts on the speed in force.
  useEffect(() => {
    if (!menuOpen) return
    const root = menuRootRef.current
    root?.querySelector<HTMLElement>("[aria-checked=\"true\"]")?.focus()
  }, [menuOpen])

  const togglePlayback = () => {
    const video = videoRef.current
    if (!video) return
    if (video.paused || video.ended) {
      void video.play().catch((error: unknown) => {
        // A pause that interrupts the start is an AbortError and no failure.
        if (error instanceof DOMException && error.name === "NotSupportedError") setPlayback({ phase: "failed" })
      })
    } else {
      video.pause()
    }
  }
  const pausePlayback = () => setPlayback((state) => state.phase === "playing" ? { ...state, phase: "paused" } : state)
  const markWaiting = (waiting: boolean) => setPlayback((state) => (
    state.phase !== "failed" && state.waiting !== waiting ? { ...state, waiting } : state
  ))
  const seekTo = (time: number) => {
    const video = videoRef.current
    if (!video) return
    const next = clampCodevalancheStudioVideoTime(time, video.duration)
    video.currentTime = next
    setCurrent(next)
  }
  const toggleMute = () => {
    const video = videoRef.current
    if (!video) return
    video.muted = !video.muted
    if (!video.muted && readMediaVolume(video) === 0) setMediaVolume(video, 0.5)
  }
  const changeVolume = (value: number) => {
    const video = videoRef.current
    if (!video) return
    setMediaVolume(video, Math.min(1, Math.max(0, value)))
    video.muted = value === 0
  }
  const changeRate = (speed: number) => {
    const video = videoRef.current
    if (video) video.playbackRate = speed
    setMenuOpen(false)
    settingsRef.current?.focus()
  }
  const togglePresentation = async (target: "pip" | "fullscreen") => {
    const video = videoRef.current
    const wrapper = wrapperRef.current
    if (!video || !wrapper || switchingPresentation.current) return
    switchingPresentation.current = true
    try {
      // The fullscreen element is the wrapper. Its video can otherwise remain in PiP.
      if (document.pictureInPictureElement === video) {
        await document.exitPictureInPicture()
        if (target === "pip") return
      } else if (document.fullscreenElement === wrapper) {
        await document.exitFullscreen()
        if (target === "fullscreen") return
      }
      if (videoRef.current !== video || wrapperRef.current !== wrapper) return
      if (target === "pip") await video.requestPictureInPicture()
      else await wrapper.requestFullscreen()
    } catch {
      // The browser may refuse, e.g. before the first frame: the buttons stay in view for another try.
      wake()
    } finally {
      switchingPresentation.current = false
    }
  }
  const onWrapperKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    wake()
    if (event.key === "Escape" && menuOpen) {
      // The menu closes; the fullscreen the same key would also leave stays.
      event.preventDefault()
      event.stopPropagation()
      setMenuOpen(false)
      settingsRef.current?.focus()
    }
  }
  const onMenuKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    event.preventDefault()
    const items = [...(menuRootRef.current?.querySelectorAll<HTMLElement>("[role=\"menuitemradio\"]") ?? [])]
    const index = items.indexOf(document.activeElement as HTMLElement)
    items[(index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus()
  }

  const known = Number.isFinite(duration) && duration > 0
  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2
  const controlsShown = controls.visibility === "visible" || !playing
  const iconButton = "inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-[var(--cv-radius-control)] text-white hover:bg-white/20"
  const openLabel = studioT("studio.message.videoOpen", { source: file.host })
  const playLabel = studioT(playing ? "studio.message.player.pause" : "studio.message.player.play")
  return (
    <span
      data-testid="studio-assistant-video-card"
      data-video-source="file"
      data-video-host={file.host}
      className="my-2 flex w-[var(--cv-size-assistant-video-embed-card-w)] max-w-full flex-col overflow-hidden rounded-[var(--cv-chat-radius)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] text-start shadow-sm"
    >
      <span
        ref={wrapperRef}
        role="group"
        aria-label={studioT("studio.message.player.region")}
        data-testid="studio-assistant-video-player"
        data-state={failed ? "failed" : playing ? "playing" : "paused"}
        data-controls={controlsShown ? "visible" : "hidden"}
        data-fullscreen={fullscreen ? "true" : "false"}
        onPointerMove={wake}
        onPointerDown={wake}
        onFocusCapture={wake}
        onKeyDown={onWrapperKeyDown}
        className="relative block w-full select-none overflow-hidden bg-black text-white"
        style={fullscreen ? undefined : { aspectRatio: String(aspect ?? 16 / 9), maxHeight: "min(36rem, 75vh)" }}
      >
        <video
          ref={videoRef}
          data-cv-voice-media=""
          data-testid="studio-assistant-video"
          aria-label={studioT("studio.message.player.video", { title: input.title })}
          src={file.url}
          preload={startTime ? "metadata" : "none"}
          playsInline
          onPlay={() => setPlayback((state) => ({ phase: "playing", waiting: state.phase !== "failed" && state.waiting }))}
          onPause={(event) => {
            rememberPosition(event.currentTarget)
            pausePlayback()
          }}
          onEnded={pausePlayback}
          onWaiting={() => markWaiting(true)}
          onPlaying={() => markWaiting(false)}
          onCanPlay={() => markWaiting(false)}
          onTimeUpdate={(event) => {
            setCurrent(event.currentTarget.currentTime)
            rememberPosition(event.currentTarget)
          }}
          onDurationChange={(event) => setDuration(event.currentTarget.duration)}
          onLoadedMetadata={(event) => {
            const video = event.currentTarget
            if (!restoredStartRef.current) {
              restoredStartRef.current = true
              if (startTime && Number.isFinite(video.duration)) {
                video.currentTime = clampCodevalancheStudioVideoTime(startTime, video.duration)
              }
              // Left playing: plays on. A webview that refuses playback without a gesture
              // (WebView2 autoplay) leaves it paused at that second, the normal paused state.
              if (start.playing && video.paused) void video.play().catch(() => undefined)
            }
            setDuration(event.currentTarget.duration)
            setAspect(resolveCodevalancheStudioVideoAspect(event.currentTarget.videoWidth, event.currentTarget.videoHeight))
          }}
          onVolumeChange={(event) => {
            const media = event.currentTarget
            const next = { muted: media.muted, volume: readMediaVolume(media) }
            setVolumeSnapshot(prev => prev.muted === next.muted && prev.volume === next.volume ? prev : next)
          }}
          onRateChange={(event) => setRate(event.currentTarget.playbackRate)}
          onError={() => setPlayback({ phase: "failed" })}
          className="absolute inset-0 h-full w-full bg-black object-contain"
        />
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          data-testid="studio-assistant-video-surface"
          aria-label={playLabel}
          disabled={failed}
          onClick={togglePlayback}
          className={`absolute inset-0 block h-full w-full rounded-none ${!controlsShown ? "cursor-none" : "cursor-pointer"}`}
        >
          {!playing && !failed ? (
            <span className="absolute inset-0 flex items-center justify-center" aria-hidden="true">
              <span className="inline-flex h-14 w-14 items-center justify-center rounded-full bg-black/60 text-white">
                <Play className="ms-1 h-6 w-6" />
              </span>
            </span>
          ) : null}
          {playing && waiting ? (
            <span className="absolute inset-0 flex items-center justify-center" aria-hidden="true" data-testid="studio-assistant-video-buffering">
              <Loader2 className="h-8 w-8 animate-spin text-white" />
            </span>
          ) : null}
        </Button>
        {failed ? (
          <span
            role="alert"
            data-testid="studio-assistant-video-error"
            className="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 px-4 text-center text-platform-caption text-white"
          >
            {studioT("studio.message.player.unavailable")}
          </span>
        ) : (
          <span
            data-testid="studio-assistant-video-controls"
            onPointerEnter={() => setOverControls(true)}
            onPointerLeave={() => setOverControls(false)}
            className={`absolute inset-x-0 bottom-0 z-10 flex flex-col gap-1 bg-black/55 px-2 pb-2 pt-1 transition-opacity duration-150 ${
              controlsShown ? "opacity-100" : "pointer-events-none opacity-0 focus-within:pointer-events-auto focus-within:opacity-100"
            }`}
          >
            <VideoProgress current={current} duration={duration} onSeek={seekTo} onTogglePlayback={togglePlayback} />
            <span className="flex items-center gap-1">
              <Button
                variant="unstyled"
                size="unstyled"
                type="button"
                data-testid="studio-assistant-video-toggle"
                aria-label={playLabel}
                onClick={togglePlayback}
                className={iconButton}
              >
                {playing ? <Pause className="size-[var(--cv-icon)]" aria-hidden="true" /> : <Play className="size-[var(--cv-icon)]" aria-hidden="true" />}
              </Button>
              <span className="group flex items-center">
                <Button
                  variant="unstyled"
                  size="unstyled"
                  type="button"
                  data-testid="studio-assistant-video-mute"
                  aria-label={studioT(muted || volume === 0 ? "studio.message.player.unmute" : "studio.message.player.mute")}
                  aria-pressed={muted || volume === 0}
                  onClick={toggleMute}
                  className={iconButton}
                >
                  <VolumeIcon className="size-[var(--cv-icon)]" aria-hidden="true" />
                </Button>
                {/* The slider opens beside the button on hover or focus. It lives in a clipped
                    box: a native range's thumb paints and takes pointer events outside a box
                    of no width, which would sit on top of the button it is meant to follow. */}
                <span className="flex w-0 items-center overflow-hidden opacity-0 transition-all duration-150 group-focus-within:w-[var(--cv-size-preview-label)] group-focus-within:opacity-100 group-hover:w-[var(--cv-size-preview-label)] group-hover:opacity-100">
                  <Range
                    data-testid="studio-assistant-video-volume"
                    aria-label={studioT("studio.message.player.volume")}
                    min={0}
                    max={1}
                    step={0.05}
                    value={muted ? 0 : volume}
                    onChange={(event) => changeVolume(Number(event.currentTarget.value))}
                    className="mx-1 h-1 w-16 shrink-0 cursor-pointer accent-white"
                  />
                </span>
              </span>
              <span
                data-testid="studio-assistant-video-time"
                dir="ltr"
                aria-hidden="true"
                className="ms-1 whitespace-nowrap text-platform-caption tabular-nums"
              >
                {formatCodevalancheStudioVideoTime(current)} / {formatCodevalancheStudioVideoTime(known ? duration : 0)}
              </span>
              <span className="ms-auto flex items-center gap-1">
                <Button
                  ref={settingsRef}
                  variant="unstyled"
                  size="unstyled"
                  type="button"
                  data-testid="studio-assistant-video-settings"
                  aria-label={studioT("studio.core.settings")}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() => setMenuOpen((open) => !open)}
                  className={iconButton}
                >
                  <Settings className="size-[var(--cv-icon)]" aria-hidden="true" />
                </Button>
                {supports.pictureInPicture ? (
                  <Button
                    variant="unstyled"
                    size="unstyled"
                    type="button"
                    data-testid="studio-assistant-video-pip"
                    aria-label={studioT("studio.message.player.pip")}
                    aria-pressed={pictureInPicture}
                    onClick={() => void togglePresentation("pip")}
                    className={iconButton}
                  >
                    <PictureInPicture2 className="size-[var(--cv-icon)]" aria-hidden="true" />
                  </Button>
                ) : null}
                {supports.fullscreen ? (
                  <Button
                    variant="unstyled"
                    size="unstyled"
                    type="button"
                    data-testid="studio-assistant-video-fullscreen"
                    aria-label={studioT(fullscreen ? "studio.message.player.exitFullscreen" : "studio.message.player.fullscreen")}
                    onClick={() => void togglePresentation("fullscreen")}
                    className={iconButton}
                  >
                    {fullscreen ? <Minimize className="size-[var(--cv-icon)]" aria-hidden="true" /> : <Maximize className="size-[var(--cv-icon)]" aria-hidden="true" />}
                  </Button>
                ) : null}
              </span>
            </span>
          </span>
        )}
        {menuOpen ? (
          <MenuSurface onClose={()=>setMenuOpen(false)}><span
            ref={menuRootRef}
            role="menu"
            aria-label={studioT("studio.message.player.speed")}
            data-testid="studio-assistant-video-speed-menu"
            onKeyDown={onMenuKeyDown}
            onPointerEnter={() => setOverControls(true)}
            onPointerLeave={() => setOverControls(false)}
            className="absolute bottom-14 end-2 z-20 flex max-h-[var(--cv-size-assistant-video-file-player-max-h)] min-w-36 flex-col overflow-y-auto rounded-[var(--cv-radius-control)] bg-black/85 p-1 text-white shadow-lg"
          >
            <span className="px-2 py-1 text-platform-caption text-white/70">{studioT("studio.message.player.speed")}</span>
            {CODEVALANCHE_STUDIO_VIDEO_PLAYBACK_SPEEDS.map((speed) => (
              <Button
                key={speed}
                variant="unstyled"
                size="unstyled"
                type="button"
                role="menuitemradio"
                aria-checked={rate === speed}
                data-testid={`studio-assistant-video-speed-${speed}`}
                onClick={() => changeRate(speed)}
                className="flex h-[var(--cv-control-sm)] w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--cv-radius-control)] px-2 text-platform-caption hover:bg-white/20"
              >
                <span>{formatCodevalancheStudioPlaybackSpeed(speed)}</span>
                {rate === speed ? <Check className="size-[var(--cv-icon)]" aria-hidden="true" /> : null}
              </Button>
            ))}
          </span></MenuSurface>
        ) : null}
      </span>
      <span className="flex min-w-0 items-start gap-2 px-3 py-2">
        <Film className="mt-1 size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" aria-hidden="true" />
        <span className="flex min-w-0 flex-col">
          <span dir="auto" className="line-clamp-2 text-platform-caption font-medium text-[var(--cv-fg)] [overflow-wrap:anywhere]">
            {input.title}
          </span>
          {file.host && <span className="text-platform-caption text-[var(--cv-fg-muted)]">
            {studioT("studio.message.videoOnSource", { source: file.host })}
          </span>}
        </span>
      </span>
      <span className="flex flex-wrap items-center gap-1 border-t border-[var(--cv-border-subtle)] px-2 py-2">
        {!docked && !playing && !failed && !waiting && <VideoAnnotationAction videoRef={videoRef} file={file} />}
        {dock && !docked && <Button variant="ghost" size="xs" type="button" data-testid="studio-video-dock" aria-label={labels.dock} title={labels.dock} onClick={() => {
          videoRef.current?.pause()
          dock.open(dockItem)
        }}>
          <PanelRightOpen aria-hidden />{labels.dock}
        </Button>}
        {file.host && (
        <Button asChild variant="unstyled" size="unstyled" className={CODEVALANCHE_STUDIO_VIDEO_ACTION_CLASS}>
          <a
            data-testid="studio-assistant-video-open"
            href={file.url}
            target="_blank"
            rel="noopener noreferrer"
            title={openLabel}
            onClick={(event) => handleCodevalancheStudioExternalLinkClick(event, file.url)}
            onAuxClick={(event) => handleCodevalancheStudioExternalLinkClick(event, file.url)}
          >
            <ExternalLink className="size-[var(--cv-icon)]" aria-hidden="true" />
            {openLabel}
          </a>
        </Button>
        )}
      </span>
    </span>
  )
}

/**
 * The progress bar: a slider the pointer drags and the keyboard steps. It is
 * not a native range because an arrow key here moves five seconds while a drag
 * is as fine as the pixel under it, and Space belongs to play and pause.
 */
function VideoProgress(input: {
  current: number
  duration: number
  onSeek: (time: number) => void
  onTogglePlayback: () => void
}) {
  const trackRef = useRef<HTMLSpanElement | null>(null)
  const dragging = useRef(false)
  const known = Number.isFinite(input.duration) && input.duration > 0
  const fraction = known ? Math.min(1, Math.max(0, input.current / input.duration)) : 0
  const timeAt = (clientX: number) => {
    const box = trackRef.current?.getBoundingClientRect()
    return box ? resolveCodevalancheStudioVideoScrubTime(clientX, box.left, box.width, input.duration) : 0
  }
  return (
    <span
      ref={trackRef}
      role="slider"
      dir="ltr"
      tabIndex={0}
      data-testid="studio-assistant-video-progress"
      aria-label={studioT("studio.message.player.seek")}
      aria-valuemin={0}
      aria-valuemax={known ? Math.floor(input.duration) : 0}
      aria-valuenow={Math.floor(input.current)}
      aria-valuetext={studioT("studio.message.player.time", {
        current: formatCodevalancheStudioVideoTime(input.current),
        total: formatCodevalancheStudioVideoTime(known ? input.duration : 0),
      })}
      aria-disabled={!known}
      onKeyDown={(event) => {
        if (event.key === " " || event.key === "Spacebar") {
          event.preventDefault()
          input.onTogglePlayback()
          return
        }
        const target = resolveCodevalancheStudioVideoSeekKey(event.key, input.current, input.duration)
        if (target === null) return
        event.preventDefault()
        input.onSeek(target)
      }}
      onPointerDown={(event) => {
        if (!known || event.button !== 0) return
        dragging.current = true
        event.currentTarget.setPointerCapture(event.pointerId)
        input.onSeek(timeAt(event.clientX))
      }}
      onPointerMove={(event) => {
        if (dragging.current) input.onSeek(timeAt(event.clientX))
      }}
      onPointerUp={(event) => {
        dragging.current = false
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
      }}
      onPointerCancel={() => { dragging.current = false }}
      className="group relative flex h-4 w-full cursor-pointer touch-none items-center rounded-[var(--cv-radius-control)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
    >
      <span className="relative block h-1 w-full overflow-hidden rounded-full bg-white/30 transition-all group-hover:h-1.5">
        <span className="absolute inset-y-0 start-0 block bg-white" style={{ width: `${fraction * 100}%` }} />
      </span>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 block size-[var(--cv-icon)] -translate-y-1/2 rounded-full bg-white shadow"
        style={{ insetInlineStart: `${fraction * 100}%`, marginInlineStart: "-0.375rem" }}
      />
    </span>
  )
}
