import { Play } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import type { MixPlatform } from "../../../../lib/desktop/video/model.ts"
import { names, ratio } from "./ui.tsx"
import type { ShelfVideo } from "./videoShelfRows.ts"
import "./videoCard.css"

function videoLength(ms: number) {
  const seconds = Math.max(ms > 0 ? 1 : 0, Math.round(ms / 1000))
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0")
}
const videoFormat = (format: MixPlatform | null) => format && names[format] + " · " + ratio(format)

/** One frame of the video as people will see it, its length and the play sign. Nothing plays here. */
export function VideoCover({ video }: { video: Pick<ShelfVideo, "poster" | "format" | "lengthMs"> }) {
  const { poster, format, lengthMs } = video
  return <span className="cv-video-cover" aria-hidden="true">
    {poster && <img className="cv-video-cover-back" src={poster} alt="" draggable={false} />}
    <span className="cv-video-cover-frame" data-format={format ?? undefined}>{poster && <img src={poster} alt="" draggable={false} />}</span>
    <span className="cv-video-cover-play"><Play /></span>
    {format && <bdi dir="ltr" className="cv-video-cover-ratio">{ratio(format)}</bdi>}
    {lengthMs > 0 && <bdi dir="ltr" className="cv-video-cover-length">{videoLength(lengthMs)}</bdi>}
  </span>
}

/** The video in its conversation: the whole card opens it in the editor. */
export function VideoCard({ video, onOpen }: { video: ShelfVideo; onOpen: () => void }) {
  const details = [t("studio.video.name"), videoFormat(video.format)].filter(Boolean).join(" · ")
  return <Button variant="unstyled" size="unstyled" type="button" className="cv-video-card" data-testid="conversation-video"
    aria-label={[t("studio.mix.record.editVideo"), video.name, details, videoLength(video.lengthMs)].join(" · ")} title={video.name} onClick={onOpen}>
    <VideoCover video={video} />
    <span className="cv-video-card-words">
      <bdi className="block truncate text-platform-body font-semibold">{video.name}</bdi>
      <span className="block truncate text-platform-caption text-[var(--cv-fg-muted)]">{details}</span>
    </span>
  </Button>
}
