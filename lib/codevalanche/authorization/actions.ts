import { SESSION_ACTIONS, type Action } from "../session/sessionTypes.ts"

export const CODEVALANCHE_ACTIONS = {
  WORKSPACE_READ: "workspace.read",
  WORKSPACE_EDIT: "workspace.edit",
  WORKSPACE_DELETE: "workspace.delete",
  WORKSPACE_EXPORT: "workspace.export",
  WORKSPACE_PREVIEW: "workspace.preview",
  SPEC_READ: "spec.read",
  SPEC_WRITE: "spec.write",
  SPEC_DELETE: "spec.delete",
  SPEC_RESTRICT: "spec.restrict",
  PROJECT_SPEC_READ: "project_spec.read",
  PROJECT_SPEC_WRITE: "project_spec.write",
  PROJECT_SPEC_DELETE: "project_spec.delete",
  AGENT_RUN: "agent.run",
  TOOL_INVOKE: "tool.invoke",
  AUDIT_READ: "audit.read",
  ADMIN_CONFIG_READ: "admin.config_read",
  ADMIN_CONFIG_WRITE: "admin.config_write",
  DESKTOP_SETTINGS_READ: "desktop.settings_read",
  DESKTOP_SETTINGS_WRITE: "desktop.settings_write",
} as const satisfies Record<string, Action>

export const ALL_CODEVALANCHE_ACTIONS: readonly Action[] = SESSION_ACTIONS

export type CodevalancheActionName = keyof typeof CODEVALANCHE_ACTIONS
