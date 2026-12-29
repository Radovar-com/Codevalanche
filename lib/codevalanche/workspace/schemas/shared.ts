import { z } from "zod"
import { actorMetadataRow } from "../../../generated/contracts/workspace-routes/workspace-records.ts"

// Shared workspace schema primitives used across multiple schema domains.

/**
 * How many files one prompt may carry.
 *
 * Single-sourced HERE because the number has to hold in three unrelated places
 * — the upload guard, the persisted message schema and the conversation-entry
 * schema — and two of those spelled it as a bare `max(8)` that said nothing
 * about what it was capping.
 */
export { CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT } from "./chatAttachmentLimitContract.ts"
const CODEVALANCHE_WORKSPACE_TEMPLATE_IDS = ["general_code_project"] as const

export const CodevalancheWorkspaceTemplateIdSchema = z.enum(CODEVALANCHE_WORKSPACE_TEMPLATE_IDS)

export type CodevalancheWorkspaceTemplateId = z.infer<typeof CodevalancheWorkspaceTemplateIdSchema>

export type CodevalancheWorkspaceFidelityMode = "exact" | "close" | "inspired"

export const CodevalancheWorkspaceAssistantFileChangeSchema = z.object({
  path: z.string().min(1),
  changeType: z.enum(["created", "updated", "deleted", "noop"]),
  previousLineCount: z.number().int().nonnegative(),
  nextLineCount: z.number().int().nonnegative(),
  lineDelta: z.number().int(),
})

export type CodevalancheWorkspaceAssistantFileChange = z.infer<typeof CodevalancheWorkspaceAssistantFileChangeSchema>

/** Tighter readings of members the engine already writes; a member it does not write is refused here. */
export type Narrowed<Row extends z.ZodObject> = { [Key in keyof Row["shape"]]?: z.ZodType }

const actor = actorMetadataRow.shape
// Rows written before a member existed read back without it.
export const CodevalancheWorkspaceSessionActorMetadataSchema = actorMetadataRow.extend({
  actorUserId: actor.actorUserId.min(1),
  actorTenantId: actor.actorTenantId.min(1),
  requestId: actor.requestId.min(1),
  authProvider: actor.authProvider.min(1),
  entitlementSource: actor.entitlementSource.min(1),
}).partial()

export type CodevalancheWorkspaceSessionActorMetadata = z.infer<
  typeof CodevalancheWorkspaceSessionActorMetadataSchema
>

export const CodevalancheWorkspaceAgentToolNameSchema = z.enum([
  "list_files",
  "read_file",
  "write_file",
  "edit_file",
  "apply_operations",
  "run_checks",
  "run_command",
  "run_preview",
  "get_preview",
  "browser_observe",
  "browser_screenshot",
  "browser_click",
  "browser_hover",
  "browser_scroll",
  "browser_drag",
  "browser_type",
  "browser_press",
  "browser_navigate",
  "browser_history",
  "search_codebase",
  "codevalanche_get_active_goal",
  "codevalanche_context",
  "codevalanche_capabilities",
  "codevalanche_list_conversations",
  "codevalanche_read_conversation",
  "codevalanche_read_inbox",
  "codevalanche_send_message",
  "codevalanche_create_conversation",
  "codevalanche_create_conversations",
  "codevalanche_wait_for_conversations",
  "codevalanche_interrupt_conversation",
  "codevalanche_diagnose_run",
  // Automation harness verbs. Reads are the whole point of exposing automations
  // to an agent; the single write verb exists so the authority gate has something
  // real to refuse. Creating a schedule is deliberately NOT here.
  "codevalanche_list_automations",
  "codevalanche_read_automation",
  "codevalanche_list_automation_runs",
  "codevalanche_set_automation_enabled",
])

