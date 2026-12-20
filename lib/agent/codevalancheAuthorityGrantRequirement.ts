import {
  CODEVALANCHE_AGENT_ARTIFACT_READ_PAGE_CAPABILITY,
  CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY,
  CODEVALANCHE_AGENT_FS_EDIT_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_FS_LIST_DIR_CAPABILITY,
  CODEVALANCHE_AGENT_FS_READ_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_FS_SEARCH_CAPABILITY,
  CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY,
  CODEVALANCHE_AGENT_GIT_DIFF_CAPABILITY,
  CODEVALANCHE_AGENT_GIT_LOG_CAPABILITY,
  CODEVALANCHE_AGENT_GIT_STATUS_CAPABILITY,
  CODEVALANCHE_AGENT_MODEL_INVOKE_CAPABILITY,
  CODEVALANCHE_AGENT_WEB_FETCH_CAPABILITY,
  CODEVALANCHE_AGENT_WEB_SEARCH_CAPABILITY,
  CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY,
  CODEVALANCHE_AGENT_MCP_SEARCH_CAPABILITY,
  CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY,
  CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY,
} from "./codevalancheAgentCapabilityRegistry.ts"
import type { CodevalancheAgentPermissionGrant, CodevalancheAgentPermissionScope } from "./codevalancheAgentPlatformKernel.ts"

/**
 * Cycle-free authority requirement policy shared by grant derivation and
 * durable operation-envelope validation. Capability definitions remain owned
 * by the canonical registry; this module only projects the exact subset that
 * must carry a Codevalanche AuthorityGrant.
 */
export function isCodevalancheAuthorityGrantRequiredCapability(capabilityId: string): boolean {
  return capabilityId === CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id ||
    capabilityId === CODEVALANCHE_AGENT_FS_EDIT_FILE_CAPABILITY.id ||
    capabilityId === CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id ||
    capabilityId === CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.id
}

/** Permission scope and default grant of a capability (moved here from the platform kernel so the screen bundle does not load the kernel). */
export function getCodevalancheAgentCapabilityPermissionRequirement(capabilityId: string): {
  scope: CodevalancheAgentPermissionScope
  defaultGrant: CodevalancheAgentPermissionGrant
} | null {
  if (
    capabilityId === CODEVALANCHE_AGENT_ARTIFACT_READ_PAGE_CAPABILITY.id
    || capabilityId === CODEVALANCHE_AGENT_FS_READ_FILE_CAPABILITY.id
    || capabilityId === CODEVALANCHE_AGENT_FS_LIST_DIR_CAPABILITY.id
    || capabilityId === CODEVALANCHE_AGENT_FS_SEARCH_CAPABILITY.id
  ) return { scope: "fs.read", defaultGrant: "auto" }
  if (capabilityId === CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id || capabilityId === CODEVALANCHE_AGENT_FS_EDIT_FILE_CAPABILITY.id) {
    return { scope: "fs.write", defaultGrant: "batch" }
  }
  if (capabilityId === CODEVALANCHE_AGENT_TERMINAL_EXEC_CAPABILITY.id) return { scope: "terminal.exec", defaultGrant: "ask" }
  if (capabilityId === CODEVALANCHE_AGENT_MCP_SEARCH_CAPABILITY.id) return { scope: "plugin.execute", defaultGrant: "auto" }
  if (capabilityId === CODEVALANCHE_AGENT_MCP_CALL_CAPABILITY.id) return { scope: "plugin.execute", defaultGrant: "ask" }
  if (
    capabilityId === CODEVALANCHE_AGENT_GIT_STATUS_CAPABILITY.id
    || capabilityId === CODEVALANCHE_AGENT_GIT_DIFF_CAPABILITY.id
    || capabilityId === CODEVALANCHE_AGENT_GIT_LOG_CAPABILITY.id
  ) return { scope: "git.read", defaultGrant: "auto" }
  if (capabilityId === CODEVALANCHE_AGENT_MODEL_INVOKE_CAPABILITY.id || capabilityId === CODEVALANCHE_AGENT_PLANNER_PROPOSE_CAPABILITY.id) {
    return { scope: "model.invoke", defaultGrant: "auto" }
  }
  if (
    capabilityId === CODEVALANCHE_AGENT_WEB_FETCH_CAPABILITY.id
    || capabilityId === CODEVALANCHE_AGENT_WEB_SEARCH_CAPABILITY.id
  ) {
    // Read-class network access: fetching public pages and searching the web.
    // Private/loopback address space is refused inside the provider itself.
    return { scope: "network", defaultGrant: "auto" }
  }
  // This capability is only the transport boundary into the selected native
  // harness. It is not a Codevalanche permission and must never prompt or gate.
  return capabilityId === CODEVALANCHE_AGENT_EXTERNAL_AGENT_RUN_CAPABILITY.id ? { scope: "remote.execute", defaultGrant: "auto" } : null
}
