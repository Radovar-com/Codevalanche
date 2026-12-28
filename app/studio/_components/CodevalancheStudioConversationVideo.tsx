"use client"

import { lazy, Suspense, useContext, useState, type ReactNode } from "react"
import { Film, X } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { maxSourceBytes } from "@/lib/desktop/video/renderPlan"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import { StudioMixGate } from "./CodevalancheStudioPaneMix"
import { requestStudioVideoOpen } from "./codevalancheStudioVideoOpen"

const Videos = lazy(() => import("./CodevalancheStudioConversationVideoCards"))

/** The conversation the editor beside it belongs to; null where the editor cannot open. */
function useVideoPlace(conversationId: string | null | undefined) {
  const scope = useContext(StudioMixGate)?.main?.scope
  if (!scope || !conversationId) return null
  const [, , workspaceId, , id]: string[] = JSON.parse(scope)
  return id === conversationId ? { scope, workspaceId, conversationId } : null
}

/** The conversation's videos, last in the conversation. `children` stand while there are none. */
export function CodevalancheStudioConversationVideos({ conversationId, children = null }: { conversationId: string; children?: ReactNode }) {
  const place = useVideoPlace(conversationId)
  if (!place) return children
  return <CodevalancheStudioPanelBoundary name="conversation-videos" resetKey={place.scope}>
    <Suspense fallback={children}><Videos key={place.scope} {...place}>{children}</Videos></Suspense>
  </CodevalancheStudioPanelBoundary>
}

const hasVideoName = (name: string) => /\.(?:mp4|mov|webm)$/iu.test(name)
const isVideo = (file: File) => hasVideoName(file.name) || /^video\/(?:mp4|quicktime|webm)$/iu.test(file.type)

/** A video on its way to the editor. One too large for a message arrives by name only, so the editor asks for it again. */
type OfferedVideo = File | { readonly name: string; readonly size: number; readonly lastModified?: undefined }
const sameFile = (a: OfferedVideo, b: OfferedVideo) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified

/**
 * Videos added to a message are offered to the editor, each on its own row. No agent reads a
 * video, so they do not join the message; the other files added with them do.
 */
export function useStudioVideoOffer<Options>(conversationId: string | null, add: (files: File[] | FileList, options?: Options) => unknown) {
  const place = useVideoPlace(conversationId)
  const [offer, setOffer] = useState<{ scope: string; files: readonly OfferedVideo[] } | null>(null)
  const shown = place && offer?.scope === place.scope ? offer.files : []
  const drop = (file: OfferedVideo) => setOffer(now => now && { ...now, files: now.files.filter(other => other !== file) })
  const show = (scope: string, videos: readonly OfferedVideo[]) => setOffer(now => ({ scope, files: videos.reduce<readonly OfferedVideo[]>(
    (list, file) => list.some(other => sameFile(other, file)) ? list : [...list, file], now?.scope === scope ? now.files : []) }))
  return {
    addLarge({ name, size }: { readonly name: string; readonly size: number }) {
      if (!place || !hasVideoName(name) || size > maxSourceBytes) return false
      show(place.scope, [{ name, size }])
      return true
    },
    add(files: File[] | FileList, options?: Options) {
      const all = Array.from(files), videos = all.filter(isVideo)
      if (!place || !videos.length) return void add(files, options)
      show(place.scope, videos)
      const others = all.filter(file => !isVideo(file))
      if (others.length) void add(others, options)
    },
    chip: place && shown.length ? <div role="status" className="mb-2 max-h-48 space-y-2 overflow-y-auto">
      {shown.map(file => <div key={JSON.stringify([file.name, file.size, file.lastModified])} data-testid="video-offer"
        className="flex min-w-0 items-center gap-2 rounded-cv-panel border border-[var(--ui-border-subtle)] px-3 py-2 text-platform-caption">
        <Film aria-hidden className="size-4 shrink-0 text-[var(--cv-fg-muted)]" />
        <span className="min-w-0 flex-1">
          <span className="block truncate" title={file.name}><bdi>{file instanceof File ? t("studio.video.isVideo", { name: file.name }) : file.name}</bdi></span>{" "}
          <span className="block text-[var(--cv-fg-muted)]">{t(file instanceof File ? "studio.video.notSent" : "studio.video.tooLarge")}</span>
        </span>
        <Button size="sm" variant="outline" type="button" data-testid="video-offer-edit" onClick={() => {
          drop(file)
          requestStudioVideoOpen({ workspaceId: place.workspaceId, conversationId: place.conversationId, start: file instanceof File ? { file } : { pick: "file" } })
        }}>{t(file instanceof File ? "studio.mix.record.editVideo" : "studio.video.openInVideo")}</Button>
        <Button size="icon-sm" variant="ghost" type="button" aria-label={t("studio.core.dismiss")} data-testid="video-offer-dismiss" onClick={() => drop(file)}><X aria-hidden /></Button>
      </div>)}
    </div> : null,
  }
}
