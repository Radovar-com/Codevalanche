/** Copy inventory for real agent activity in the in-app browser. */
export const CODEVALANCHE_STUDIO_BROWSER_AGENT_LOCALE_KEYS = [
  "studio.browserAgent.agent",
  "studio.browserAgent.usingTab",
  "studio.browserAgent.usingTabWithoutModel",
  "studio.browserAgent.openedBy",
  "studio.browserAgent.openedByWithoutTime",
  "studio.browserAgent.usingPage",
  "studio.browserAgent.waitingForPermission",
  "studio.browserAgent.usingBrowser",
  // Tab 6, badge 8 (23 Oct): Take over / Give back in the bottom band, and the words the agent and the coordinator get.
  "studio.browserAgent.takeOver",
  "studio.browserAgent.giveBack",
  "studio.browserAgent.youHaveTab",
  "studio.browserAgent.waitingTakenOver",
  "studio.browserAgent.agentTakenOver",
  "studio.browserAgent.agentGivenBack",
] as const

export type CodevalancheStudioBrowserAgentLocaleKey = (typeof CODEVALANCHE_STUDIO_BROWSER_AGENT_LOCALE_KEYS)[number]

export const CODEVALANCHE_STUDIO_BROWSER_AGENT_PLACEHOLDERS = {
  "studio.browserAgent.usingTab": ["agent", "model"],
  "studio.browserAgent.usingTabWithoutModel": ["agent"],
  "studio.browserAgent.openedBy": ["agent", "time"],
  "studio.browserAgent.openedByWithoutTime": ["agent"],
  "studio.browserAgent.usingPage": ["agent"],
  "studio.browserAgent.waitingForPermission": ["agent"],
  "studio.browserAgent.usingBrowser": ["agent"],
  "studio.browserAgent.youHaveTab": ["agent"],
  "studio.browserAgent.waitingTakenOver": ["agent"],
} as const
