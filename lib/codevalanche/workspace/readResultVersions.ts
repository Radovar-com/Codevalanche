import { FileHistory, FileQuestion, FileRevision } from "../../generated/contracts/workspace-routes/artifact-replies.ts"
import { z } from "zod"
import { keepExtras } from "../../core/keepExtras.ts"
import { limitUnicodeScalars } from "../../limitUnicodeScalars.ts"
import {
  WORKSPACE_RESULT_VERSION_HEX_DIGITS, WORKSPACE_RESULT_QUESTION_SCALARS, WORKSPACE_RESULT_VERSION_LIMIT,
} from "../../generated/contracts/wire-constants/wire-constants.ts"
import type { WorkspaceArtifact } from "./workspaceArtifactsModel.ts"

const id = z.string().refine(value => value.trim().length > 0)
const digest = z.string().length(WORKSPACE_RESULT_VERSION_HEX_DIGITS).regex(/^[0-9a-f]+$/u)
// Older replies can lack scope fields. Recover rows independently and report incomplete histories.
const version = keepExtras(FileRevision).extend({ digest: id, turn: FileRevision.shape.turn.optional().catch(null) })
const question = keepExtras(FileQuestion).extend({
  text: FileQuestion.shape.text.refine(value => value === null || limitUnicodeScalars(value, WORKSPACE_RESULT_QUESTION_SCALARS) === value),
})
const details = keepExtras(FileHistory).extend({
  error: z.never().optional(), workspaceId: id, path: id,
  conversationId: id.nullish(), fromAgentCopy: FileHistory.shape.fromAgentCopy.optional(),
  current: id.nullable(), versions: z.array(z.unknown()).max(WORKSPACE_RESULT_VERSION_LIMIT),
  historyUnread: FileHistory.shape.historyUnread.optional(), asked: question.nullish().catch(null),
})

export function readResultVersions(value: unknown, workspaceId: string, row: WorkspaceArtifact) {
  const body = details.safeParse(value).data
  if (!body || body.workspaceId !== workspaceId || body.path !== row.path) return null
  const scoped = body.conversationId !== undefined || body.fromAgentCopy !== undefined || body.historyUnread !== undefined
  if (scoped) {
    if (body.current !== null && !digest.safeParse(body.current).success) return null
    if (row.conversationId && body.conversationId !== row.conversationId) return null
    if (body.fromAgentCopy !== Boolean(row.fromAgentCopy)) return null
  }
  const versions = body.versions.flatMap(raw => {
    const item = version.safeParse(raw).data
    return item && (!scoped || digest.safeParse(item.digest).success)
      ? [{ ...item, turn: item.turn ?? null }] : []
  })
  const { missing, size, modifiedAtMs, current, asked } = body
  return {
    missing, size, modifiedAtMs, current, versions,
    asked: { text: asked?.text?.trim() ? asked.text : null, messageId: asked?.messageId ?? null },
    historyUnread: body.historyUnread === true || versions.length !== body.versions.length,
  }
}
