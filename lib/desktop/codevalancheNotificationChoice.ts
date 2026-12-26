import type { CodevalancheNotificationSettings } from "./settings/index.ts"

/**
 * F06: the three ways most people want to be told, over the settings that already exist (the rows below stay the
 * detail). A choice only changes notifications: requests stay in their project whatever is chosen.
 */
export type CodevalancheNotificationChoice = "needed" | "final" | "none" | "custom"
type Rules = Pick<CodevalancheNotificationSettings, "approvalRequests" | "agentFinished" | "failures" | "systemNotifications">

export function readCodevalancheNotificationChoice(settings: Rules): CodevalancheNotificationChoice {
  if (!settings.systemNotifications) return "none"
  // Something that needs the owner and is not told is a choice made on the rows.
  if (settings.approvalRequests === "never" || settings.failures === "never") return "custom"
  return settings.agentFinished === "never" ? "needed" : "final"
}

export function codevalancheNotificationChoicePatch(choice: CodevalancheNotificationChoice): Partial<Rules> {
  if (choice === "none") return { systemNotifications: false }
  if (choice === "custom") return {}
  return { systemNotifications: true, approvalRequests: "always", failures: "always", agentFinished: choice === "final" ? "unfocused" : "never" }
}
