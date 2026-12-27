import { z } from "zod"
import { Status, Prepared, Published, Invalid, Confirmation, Failed, Denied, Location, status } from "../../generated/contracts/workspace-routes/publish-results.ts"

const noIssue = z.never().optional()
const clean = { error: noIssue, errorCode: noIssue, issues: noIssue, findings: noIssue }
// Closed over the declared fields: a field the engine no longer declares stops the type check here.
const publishState = z.object({ ...Status.shape, ...clean, url: Status.shape.url.unwrap().url().startsWith("https://").optional() })
const failed = z.object({
  ...Failed.shape,
  findings: z.array(Location.nullable().catch(null)).optional(),
})
export type PublishSnapshot = Partial<Pick<z.output<typeof publishState>,
  "available" | "published" | "pending" | "repo" | "visibility" | "url" | "code">> & {
  findings?: z.output<typeof Location>[]
}

function failure(raw: unknown, response: Response) {
  const invalid = { ok: false as const, kind: "invalid" as const, code: "failed", findings: undefined }
  if (!response.ok) {
    if (response.status === status.mismatch && Denied.safeParse(raw).success) {
      return { ...invalid, kind: "refused" as const }
    }
    const error = failed.safeParse(raw).data
    if (response.status === status.failed && error?.code) {
      return { ...invalid, kind: "refused" as const, code: error.code,
        findings: error.findings?.filter(row => row !== null) }
    }
    if (response.status >= 500 || !response.status) return { ...invalid, kind: "unavailable" as const }
  }
  return invalid
}

export function readPublishStatus(raw: unknown, response: Response) {
  const data = publishState.safeParse(raw).data
  if (response.ok && response.status === status.ok && data && data.workspaceId &&
    (data.available ? typeof data.published === "boolean" : data.published === undefined) &&
    (data.published ? !!data.repo && !!data.visibility : !data.repo && !data.url && !data.pending && !data.code)) {
    return { ok: true as const, workspaceId: data.workspaceId, value: data }
  }
  return failure(raw, response)
}

const prepared = z.object({ ...Prepared.shape, ...clean, code: noIssue, published: noIssue })
const published = z.object({ ...Published.shape, ...clean, token: noIssue, url: Published.shape.url.unwrap().url().startsWith("https://").optional() })
export type PublishPlan = z.output<typeof prepared>

export function readPublishAction(raw: unknown, response: Response, preparing: boolean) {
  if (response.ok && response.status === status.ok) {
    if (preparing) {
      const plan = prepared.safeParse(raw).data
      if (plan?.workspaceId && plan.repo && plan.token) return { ok: true as const, workspaceId: plan.workspaceId, plan, value: undefined }
    } else {
      const value = published.safeParse(raw).data
      if (value?.workspaceId && (value.published ? !!value.repo && !!value.visibility : !value.repo && !value.url && !value.pending && !value.code)) {
        const view: PublishSnapshot = value
        return { ok: true as const, workspaceId: value.workspaceId, value: view }
      }
    }
  }
  const rejected = failure(raw, response)
  if (!response.ok && ((response.status === status.forbidden && Denied.safeParse(raw).success)
    || (response.status === status.failed && (Invalid.safeParse(raw).success || Confirmation.safeParse(raw).success)))) {
    return { ...rejected, kind: "refused" as const }
  }
  return rejected
}
