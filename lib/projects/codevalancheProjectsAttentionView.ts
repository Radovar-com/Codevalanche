import { z } from "zod"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"
import type { ProjectsAttentionStatus } from "./codevalancheProjectsAttentionContracts.ts"

export function codevalancheProjectsRoute(workspaceId: string): string {
  return codevalancheRoutePath("/api/codevalanche/workspaces/:param/projects", workspaceId)
}

const id = z.string().min(1).max(2048), revision = z.number().int().nonnegative()
const status = ["unresolved", "approved", "answered", "answered_declined", "superseded"] as const satisfies readonly ProjectsAttentionStatus[]
/** Authorized display of one original occurrence; these fields never grant permission. */
const questionFields = { runId: id, requestId: id, complete: z.boolean(), expiresAt: z.string(),
  questions: z.array(z.object({ id, prompt: z.string().min(1).max(2000), header: z.string().max(256).optional(),
    multiSelect: z.boolean(), allowOther: z.boolean(), options: z.array(z.object({ id, label: z.string().min(1).max(256),
      description: z.string().max(1000).optional() }).strict()).max(12),
  }).strict()).min(1).max(8),
}
const ProjectsAttentionRequestViewSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("approval"), runId: id, approvalId: id, scope: id,
    command: z.string().max(8192).nullable(), cwd: z.string().max(4096).nullable(), complete: z.boolean(),
    risk: z.enum(["benign", "risky", "unknown", "outside_project"]),
  }).strict(),
  z.object({ kind: z.literal("question"), ...questionFields }).strict(),
  // n10 V5 (C-6 missions request_card): an MCP server's form or link, named by its server. It is answered on
  // its own card in the agent's chat or DECISIONS; here it is shown and opened, never answered inline.
  z.object({ kind: z.literal("elicitation"), ...questionFields, serverName: z.string().min(1).max(200),
    mode: z.enum(["form", "url"]), requestedAt: z.string().max(64).optional() }).strict(),
])
const ProjectsAttentionItemViewSchema = z.object({ itemId: id, requestRevision: revision.min(1), requestReceiptRef: id,
  itemRevision: revision.min(1), status: z.enum(status), label: z.string().min(1).max(2000), threadId: id, conversationId: id,
  requestEventRef: id.optional(),
  createdAt: z.string().optional(), request: ProjectsAttentionRequestViewSchema.optional(),
  delivery: z.object({ state: z.enum(["not_applicable", "pending", "delivered", "not_delivered", "unknown"]) }).strict().optional(),
}).strict()
const ProjectsAttentionBlockViewSchema = z.object({ blockRef: id, messageId: id, conversationId: id,
  publicationReceiptRef: id, items: z.array(ProjectsAttentionItemViewSchema),
}).strict()
export const ProjectsAttentionViewSchema = z.object({ registryRevision: revision, materializationRevision: revision,
  blocks: z.array(ProjectsAttentionBlockViewSchema),
}).strict()
export const ProjectsAttentionDiscoverySchema = z.object({ scopeKey: id, workspaceId: id, conversationId: id,
  readUrl: id, streamUrl: id, materializationRevision: revision.optional(),
}).strict().superRefine((value, context) => {
  const base = codevalancheRoutePath("/api/codevalanche/workspaces/:param/projects/attention", value.workspaceId)
  for (const [key, expected] of [["readUrl", base], ["streamUrl", `${base}/stream`]] as const) {
    try {
      const url = new URL(value[key], "https://projects.invalid")
      if (value[key].startsWith("/") && url.origin === "https://projects.invalid" && url.pathname === expected
        && url.searchParams.get("conversationId") === value.conversationId) continue
    } catch { /* A malformed locator is never an external fetch target. */ }
    context.addIssue({ code: "custom", path: [key], message: "Expected the scoped local Projects route" })
  }
})
export type ProjectsAttentionItemView = z.infer<typeof ProjectsAttentionItemViewSchema>
export type ProjectsAttentionView = z.infer<typeof ProjectsAttentionViewSchema>
export type ProjectsAttentionDiscovery = z.infer<typeof ProjectsAttentionDiscoverySchema>
export type ProjectsAttentionRevisionHint = Pick<ProjectsAttentionView, "registryRevision" | "materializationRevision">
