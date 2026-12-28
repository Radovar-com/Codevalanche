import type { DesktopHostArgs } from "../../generated/contracts/desktop-host/index.ts"
import type { MixHistory, MixVariant } from "./model.ts"

/** One private, host-staged source. The token must be scoped to the calling
 * window and revision. It is never interpreted as a filesystem path. */
type StagedClip = DesktopHostArgs<"mix_export_run">["request"]

export type { MixExportResult } from "../../generated/contracts/mix-replies.ts"

/** Fail closed for unrecognised edits. Call with the same snapshot used for
 * staging. Unknown audio, unsupported inputs and native errors stay on the
 * existing renderer. Never retry a cancelled job. */
export function mixExportRequest(
  sourceId: string, history: Pick<MixHistory,"present"|"sourceDurationMs">, variant: MixVariant, hasAudio: boolean | undefined,
): StagedClip | null {
  const { present, sourceDurationMs: durationMs } = history
  if (hasAudio !== false || !/^[A-Za-z0-9_-]{16,96}$/.test(sourceId) ||
      !Number.isSafeInteger(durationMs) || durationMs < 34 || durationMs > 300_000 ||
      variant.mode !== "fill" || !["youtube", "shorts", "tiktok", "reels"].includes(variant.platform) ||
      !Number.isFinite(variant.position) || variant.position < 0 || variant.position > 1 ||
      Object.keys(variant).some(k => !["platform", "mode", "position"].includes(k)) ||
      Object.keys(present).some(k => !["segments", "variants", "demo", "captions", "sound"].includes(k)) ||
      present.demo !== undefined || present.sound !== undefined ||
      (present.captions !== undefined && present.captions.length !== 0) || present.segments.length !== 1)
    return null
  const [clip] = present.segments
  if (!clip || clip.startMs !== 0 || clip.endMs !== durationMs ||
      Object.keys(clip).some(k => !["id", "startMs", "endMs"].includes(k))) return null
  const landscape = variant.platform === "youtube"
  return {
    sourceId, durationMs, width: landscape ? 1920 : 1080, height: landscape ? 1080 : 1920,
    bitrate: 8_000_000, position: variant.position, mode: "silent-fill-30-v1",
  }
}
