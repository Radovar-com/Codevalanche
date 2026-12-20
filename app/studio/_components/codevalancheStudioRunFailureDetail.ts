/**
 * n10 U1a 0020 (contract §5): a run failure that names what the owner must fix, as a sentence in
 * the reader's language with that name in it. Today one: Codex refused to start because an MCP
 * server's name cannot be protected (S3b, `mcp_server_name_unsupported`, `error.detail.server`).
 * Null for any other failure, or when the name is missing, so each caller keeps its own text.
 */
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { codevalancheStudioVisibleText } from "./codevalancheStudioOwnerApprovalsModel.ts"

export function describeCodevalancheStudioRunFailureDetail(
  failedReason: string | null | undefined,
  failedDetail: Readonly<Record<string, string>> | null | undefined,
): string | null {
  const server = failedDetail?.server
  if (failedReason?.trim() !== "mcp_server_name_unsupported" || typeof server !== "string" || !server) return null
  return studioT("studio.runFailure.mcpServerNameUnsupported", { server: codevalancheStudioVisibleText(server) })
}
