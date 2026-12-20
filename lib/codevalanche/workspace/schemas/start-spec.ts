import { z } from "zod"

/**
 * The start specification contract, kept in its own module because the Studio
 * start surface imports it in the browser. `manifest.ts` reaches the Node-only
 * tenant context, so anything the client needs has to live outside it.
 *
 * A specification document supplied at project start is stored as ordinary
 * project source at this fixed path, so the agent reads it the same way it
 * reads every other file. ProjectIntake references the same path as `spec`
 * source evidence; there is no second document store.
 */
export const CODEVALANCHE_WORKSPACE_START_SPEC_PATH = "docs/codevalanche-start-spec.md"
const CODEVALANCHE_WORKSPACE_START_SPEC_MAX_CHARS = 64_000

export const CodevalancheWorkspaceStartSpecDocumentSchema = z.object({
  fileName: z.string().trim().min(1).max(240),
  content: z.string().min(1).max(CODEVALANCHE_WORKSPACE_START_SPEC_MAX_CHARS),
}).strict()
export type CodevalancheWorkspaceStartSpecDocument = z.infer<
  typeof CodevalancheWorkspaceStartSpecDocumentSchema
>

/**
 * A screenshot supplied at project start travels with the creation request so
 * the workspace and its visual evidence land together. This bound only keeps a
 * hopeless payload from being decoded; the chat-attachment store stays the
 * authority on size, MIME/extension agreement, and content signature.
 */
const CODEVALANCHE_WORKSPACE_START_SCREENSHOT_MAX_BASE64_CHARS =
  Math.ceil((10 * 1024 * 1024) / 3) * 4

export const CodevalancheWorkspaceStartScreenshotSchema = z.object({
  fileName: z.string().trim().min(1).max(240),
  mimeType: z.string().trim().min(1).max(160),
  contentBase64: z.string().min(1).max(CODEVALANCHE_WORKSPACE_START_SCREENSHOT_MAX_BASE64_CHARS),
}).strict()

/**
 * Client-generated identity for one start attempt. Retrying a failed start
 * reuses it, so the workspace registry itself can answer "did this attempt
 * already create a project?" without a second ledger.
 */
export const CodevalancheWorkspaceStartRequestIdSchema = z.string()
  .trim()
  .regex(/^csr_[A-Za-z0-9_-]{8,64}$/, "Start request IDs look like csr_<token>.")
