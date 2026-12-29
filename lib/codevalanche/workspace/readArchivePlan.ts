import { z } from "zod"
import { archiveImport } from "../../generated/contracts/import-source/archive-import.ts"
import { archivePolicy } from "../../desktop/automations/index.ts"

const envelope = archiveImport.ArchiveSweep.response.omit({ plan: true, settings: true })
  .extend({ error: z.never().optional(), errorCode: z.never().optional() })
  .refine(body => body.unevaluatedWorkspaceIds.every(id => id.trim().length > 0))

export function readArchivePlan(value: unknown, days: number) {
  const body = envelope.safeParse(value).data
  if (!body) return null
  const { confirmation } = body
  const { plan } = confirmation
  if (!Number.isSafeInteger(days) || days < 1 || plan.thresholdDays !== days ||
      plan.eligibleCount !== plan.eligible.length || !Number.isFinite(Date.parse(plan.evaluatedAt))) return null
  const expected = archivePolicy.buildCodevalancheArchiveFirstEnableConfirmation(plan)
  if (confirmation.eligibleCount !== expected.eligibleCount || confirmation.projectCount !== expected.projectCount ||
      confirmation.thresholdDays !== expected.thresholdDays || confirmation.requiresConfirmation !== expected.requiresConfirmation) return null
  const seen = new Set<string>()
  for (const row of [...plan.eligible, ...plan.skipped]) {
    const key = JSON.stringify([row.workspaceId, row.conversationId])
    if (!row.workspaceId.trim() || !row.conversationId.trim() || seen.has(key)) return null
    seen.add(key)
  }
  for (const row of plan.eligible) {
    if (row.inactiveDays < days || !Number.isFinite(Date.parse(row.lastActivityAt)) ||
        !Number.isFinite(Date.parse(row.expectedUpdatedAt))) return null
  }
  return body
}
