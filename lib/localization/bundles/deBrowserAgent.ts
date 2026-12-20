import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_DE: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "Agent",
  "studio.browserAgent.usingTab": "{agent} · {model} verwendet diesen Tab",
  "studio.browserAgent.usingTabWithoutModel": "{agent} verwendet diesen Tab",
  "studio.browserAgent.openedBy": "Geöffnet von {agent} · {time}",
  "studio.browserAgent.openedByWithoutTime": "Geöffnet von {agent}",
  "studio.browserAgent.usingPage": "{agent} verwendet diese Seite",
  "studio.browserAgent.waitingForPermission": "{agent} wartet auf deine Erlaubnis",
  "studio.browserAgent.usingBrowser": "{agent} verwendet den Browser",
  "studio.browserAgent.takeOver": "Übernehmen",
  "studio.browserAgent.giveBack": "Zurückgeben",
  "studio.browserAgent.youHaveTab": "Du hast diesen Tab. {agent} wartet, bis du ihn zurückgibst.",
  "studio.browserAgent.waitingTakenOver": "{agent} wartet: Du hast den Browser-Tab übernommen",
  "studio.browserAgent.agentTakenOver": "Die Person hat diesen Tab übernommen.",
  "studio.browserAgent.agentGivenBack": "Die Person hat den Tab zurückgegeben. Die Seite kann sich geändert haben; sieh sie dir erneut an, bevor du handelst.",
}
