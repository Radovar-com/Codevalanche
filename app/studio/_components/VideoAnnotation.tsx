"use client"
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react"
import { createPortal } from "react-dom"
import { Button } from "@/components/ui/button"
import { Pencil, X } from "@/components/ui/icons"
import { producedAttachmentPath } from "@/lib/agent/codevalancheWorkspaceAttachments"
import { buildCodevalanchePreviewAnnotationChip, CODEVALANCHE_PREVIEW_ANNOTATION_CHIP_LIMIT } from "@/lib/codevalanche/workspace/workspacePreviewAnnotationChips"
import { CODEVALANCHE_ANNOTATION_REAL_CROP_MAX_EDGE } from "@/lib/codevalanche/workspace/workspacePreviewAnnotationRealCrop"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { COMPOSER_PREVIEW_CHIP_CLASS, inlineChipClassName } from "@/lib/ui/inline-chip-styles"
import type { StudioAnnotationChip, StudioAnnotationChipSink } from "./containers/useStudioAnnotationChips"
import type { CodevalancheStudioVideoFile } from "./codevalancheStudioAssistantVideoSources"
import { formatCodevalancheStudioVideoTime } from "./codevalancheStudioVideoPlayerModel"
import { MediaDrawingEditor } from "./ComposerImageDrawing"
import { pointNotes, type MediaMark } from "./mediaAnnotation"

type FrameSession = { workspaceId: string; scope: string; sink: StudioAnnotationChipSink | null }
const Session = createContext<FrameSession | null>(null)

export function VideoAnnotationProvider({ children, remove, ...session }: FrameSession & {
  children: ReactNode
  remove: (id: string) => void
}) {
  // The shared chip store is per workspace/conversation. Its key can outlive
  // a change of signed-in user, so also check the owner before allowing Send.
  const { sink, scope } = session
  useLayoutEffect(() => {
    for (const chip of sink?.chips ?? []) {
      if (!chip.previewKey?.startsWith("video-frame:")) continue
      const frame = chip.image && drafts.get(chip.image.file)
      if (!frame || frame.scope !== scope) remove(chip.id)
    }
  }, [scope, sink, remove])
  return <Session.Provider value={session}>{children}</Session.Provider>
}

type VideoFrameDraft = {
  source: Blob
  width: number
  height: number
  ms: number
  fileName: string
  marks: MediaMark[]
  scope: string
}

// Only the composer owns the pristine snapshot. Dropping its file releases the
// editable layers too. Reopening never seeks or reads the workspace again.
const drafts = new WeakMap<File, VideoFrameDraft>()

function time(frame: VideoFrameDraft) {
  return formatCodevalancheStudioVideoTime(frame.ms / 1000)
}

function caption(frame: VideoFrameDraft) {
  return time(frame) + "." + String(frame.ms % 1000).padStart(3, "0") + " · " + frame.fileName
}

function saveFrame(sink: StudioAnnotationChipSink, frame: VideoFrameDraft, blob: Blob, previous?: StudioAnnotationChip) {
  if (previous && !sink.chips.includes(previous)) return false
  const { width, height, marks } = frame
  const id = previous?.id ?? crypto.randomUUID?.() ?? "frame-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2)
  const file = new File([blob], "frame.png", { type: "image/png" })
  const chip = buildCodevalanchePreviewAnnotationChip({
    id, createdAt: new Date().toISOString(), previewKey: "video-frame:" + id, pageUrl: null,
    evidence: {
      ariaLabel: null, className: null, id: null, role: null, pickId: id,
      tagName: "video", text: caption(frame), selector: "video", pageRoute: frame.fileName,
      rect: { left: 0, top: 0, width, height }, viewport: { width, height, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
    },
  })
  const previewUrl = URL.createObjectURL(file)
  const note = [...pointNotes(marks), ...marks.filter(m => m.tool === "text").map(m => m.text)].join("\n")
  const next = { ...chip, image: { file, previewUrl, askBeforeSending: false }, note }
  drafts.set(file, frame)
  const result = previous ? sink.replaceByPick(id, next) : sink.add(next)
  if (!result.added) {
    URL.revokeObjectURL(previewUrl)
    if (result.reason === "full") sink.notify(studioT("studio.previewAnnotation.turn.limitReached", { limit: CODEVALANCHE_PREVIEW_ANNOTATION_CHIP_LIMIT }))
  }
  return result.added
}

function FrameEditor({ frame, sink, previous, close }: {
  frame: VideoFrameDraft
  sink: StudioAnnotationChipSink
  previous?: StudioAnnotationChip
  close(): void
}) {
  return createPortal(<MediaDrawingEditor source={frame.source} initial={frame.marks} caption={caption(frame)}
    close={close} apply={(blob, marks) => saveFrame(sink, { ...frame, marks }, blob, previous)} />, document.body)
}

function isLocalVideo(file: CodevalancheStudioVideoFile, workspaceId: string) {
  if (file.host || !workspaceId || !/\.(?:mp4|webm|mov|m4v)$/iu.test(file.fileName)) return false
  try {
    const url = new URL(file.url, location.href)
    return url.origin === location.origin && url.searchParams.get("path")?.split("/").at(-1) === file.fileName &&
      url.pathname === producedAttachmentPath(workspaceId)
  } catch { return false }
}

type Player = { videoRef: RefObject<HTMLVideoElement | null>; file: CodevalancheStudioVideoFile }

export function VideoAnnotationAction(input: Player) {
  const session = useContext(Session)
  if (!session?.sink || typeof location === "undefined" || !isLocalVideo(input.file, session.workspaceId)) return null
  return <PauseAction key={JSON.stringify([session.workspaceId, session.scope, input.file.url])} {...input} scope={session.scope} sink={session.sink} />
}

function canCapture(video: HTMLVideoElement, file: CodevalancheStudioVideoFile) {
  return video.paused && !video.seeking && !video.error && video.readyState >= 2 &&
    video.videoWidth > 0 && video.videoHeight > 0 && video.currentSrc === new URL(file.url, location.href).href
}

function PauseAction({ file, videoRef, sink, scope }: Player & { sink: StudioAnnotationChipSink; scope: string }) {
  const [frame, setFrame] = useState<VideoFrameDraft | null>(null)
  const busy = useRef(false)
  const follow = useCallback((changed: () => void) => {
    const video = videoRef.current
    if (!video) return () => undefined
    const events = ["loadeddata", "canplay", "seeked", "seeking", "emptied", "ended", "pause", "play"]
    events.forEach(event => video.addEventListener(event, changed))
    return () => events.forEach(event => video.removeEventListener(event, changed))
  }, [videoRef])
  // The player itself says whether a frame can be taken.
  const ready = useSyncExternalStore(follow, () => videoRef.current !== null && canCapture(videoRef.current, file), () => false)

  function capture() {
    const video = videoRef.current
    if (!video || !canCapture(video, file) || busy.current) return
    const ms = Math.round(video.currentTime * 1000)
    const scale = Math.min(1, CODEVALANCHE_ANNOTATION_REAL_CROP_MAX_EDGE / Math.max(video.videoWidth, video.videoHeight))
    const canvas = document.createElement("canvas")
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
    const { width, height } = canvas
    const fail = () => { busy.current = false; sink.notify(studioT("studio.composer.annotationFailed")) }
    try {
      const ctx = canvas.getContext("2d")
      if (!ctx) { fail(); return }
      busy.current = true
      ctx.drawImage(video, 0, 0, width, height)
      canvas.toBlob(source => {
        busy.current = false
        if (!source) { fail(); return }
        setFrame({ source, width, height, ms, fileName: file.fileName, marks: [], scope })
      }, "image/png")
    } catch { fail() }
  }
  return ready ? <>
    <Button variant="ghost" size="xs" type="button" data-testid="video-annotate" onClick={capture}>
      <Pencil aria-hidden />{studioT("studio.remaining.annotate")}
    </Button>
    {frame && <FrameEditor frame={frame} sink={sink} close={() => setFrame(null)} />}
  </> : null
}

export function VideoMomentChip({ chip, disabled, onRemove }: {
  chip: StudioAnnotationChip
  disabled?: boolean
  onRemove(id: string): void
}) {
  const session = useContext(Session)
  const [editing, setEditing] = useState<VideoFrameDraft | null>(null)
  const frame = chip.image && drafts.get(chip.image.file)
  if (!frame || !chip.image || frame.scope !== session?.scope) return null
  const label = caption(frame)
  return <span data-testid="video-moment" className={inlineChipClassName({ fill: "soft", standalone: true, tone: "neutral", className: COMPOSER_PREVIEW_CHIP_CLASS })}>
    <Button type="button" size="unstyled" variant="unstyled" data-testid="video-moment-open"
      className="inline-flex items-center gap-2 text-platform-caption font-semibold tabular-nums"
      title={label} aria-label={label} disabled={disabled || !session.sink} onClick={() => setEditing(frame)}>
      <img src={chip.image.previewUrl} alt="" className="h-6 w-9 rounded-cv-control object-contain" />
      <bdi dir="ltr">{time(frame)}</bdi>
    </Button>
    {!disabled && <Button type="button" size="unstyled" variant="unstyled" data-testid="video-moment-remove"
      className="inline-flex items-center px-1 text-[var(--cv-fg-muted)] hover:text-[var(--cv-fg)]"
      aria-label={studioT("studio.previewAnnotation.chip.remove", { label })} onClick={() => onRemove(chip.id)}>
      <X aria-hidden className="size-[var(--cv-icon)]" />
    </Button>}
    {!disabled && editing === frame && session.sink && <FrameEditor frame={frame} sink={session.sink} previous={chip} close={() => setEditing(null)} />}
  </span>
}
