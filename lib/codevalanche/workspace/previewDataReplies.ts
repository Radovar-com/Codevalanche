import { z } from "zod"
import { keepExtras } from "../../core/keepExtras.ts"
import { iosEdit, proofRead, proofEdit } from "../../generated/contracts/workspace-routes/preview-replies.ts"

// Older web bridges returned only the detection flag or the current URL.
// A launch-bound confirmation still needs the actual running session.
const detection = keepExtras(proofRead.web).partial({ ok: true, url: true, session: true, web: true }).extend({
  session: proofRead.web.shape.session.partial().optional(),
  error: z.never().optional(),
})
const ready = keepExtras(proofEdit.known).extend({ error: z.never().optional() }).partial({ ok: true, launchId: true })
  .and(keepExtras(proofEdit.prepared).partial({ ok: true, launchId: true }))
export function readProofDetection(raw: unknown) {
  const data = detection.safeParse(raw).data
  if (data && (data.web || data.url || data.session)) return data
  if (keepExtras(proofRead.notWeb).partial({ ok: true }).safeParse(raw).success) {
    return { web: false as const, url: undefined, session: undefined }
  }
  return undefined
}
export function readProofPreparation(raw: unknown) {
  return ready.safeParse(raw).data
}

const frame = iosEdit.frame.shape.frame
const selection = keepExtras(frame.shape.selection)
const picture = keepExtras(frame).extend({
  selection,
  image: frame.shape.image.startsWith("data:image/png;base64,"),
  width: frame.shape.width.positive(), height: frame.shape.height.positive(),
})
const captured = keepExtras(iosEdit.frame).extend({ frame: picture })

export function readIosCapture(raw: unknown, workspaceId: string) {
  const data = captured.safeParse(raw).data
  if (data && data.workspaceId === workspaceId) return { frame: data.frame, error: undefined }
  const failure = keepExtras(iosEdit.failure).partial({ ok: true }).safeParse(raw).data
  return { frame: undefined, error: failure?.error }
}
