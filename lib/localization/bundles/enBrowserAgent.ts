import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_EN: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "Agent",
  "studio.browserAgent.usingTab": "{agent} · {model} is using this tab",
  "studio.browserAgent.usingTabWithoutModel": "{agent} is using this tab",
  "studio.browserAgent.openedBy": "Opened by {agent} · {time}",
  "studio.browserAgent.openedByWithoutTime": "Opened by {agent}",
  "studio.browserAgent.usingPage": "{agent} is using this page",
  "studio.browserAgent.waitingForPermission": "{agent} is waiting for your permission",
  "studio.browserAgent.usingBrowser": "{agent} is using the browser",
  "studio.browserAgent.takeOver": "Take over",
  "studio.browserAgent.giveBack": "Give back",
  "studio.browserAgent.youHaveTab": "You have this tab. {agent} waits until you give it back.",
  "studio.browserAgent.waitingTakenOver": "{agent} is waiting: you took over the browser tab",
  "studio.browserAgent.agentTakenOver": "The person has taken over this tab.",
  "studio.browserAgent.agentGivenBack": "The person gave the tab back. The page may have changed; take a fresh look before acting.",
}
