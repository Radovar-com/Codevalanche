import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_FR: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "Agent",
  "studio.browserAgent.usingTab": "{agent} · {model} utilise cet onglet",
  "studio.browserAgent.usingTabWithoutModel": "{agent} utilise cet onglet",
  "studio.browserAgent.openedBy": "Ouvert par {agent} · {time}",
  "studio.browserAgent.openedByWithoutTime": "Ouvert par {agent}",
  "studio.browserAgent.usingPage": "{agent} utilise cette page",
  "studio.browserAgent.waitingForPermission": "{agent} attend votre autorisation",
  "studio.browserAgent.usingBrowser": "{agent} utilise le navigateur",
  "studio.browserAgent.takeOver": "Prendre la main",
  "studio.browserAgent.giveBack": "Rendre la main",
  "studio.browserAgent.youHaveTab": "Vous avez cet onglet. {agent} attend que vous le rendiez.",
  "studio.browserAgent.waitingTakenOver": "{agent} attend : vous avez pris l’onglet du navigateur",
  "studio.browserAgent.agentTakenOver": "La personne a pris la main sur cet onglet.",
  "studio.browserAgent.agentGivenBack": "La personne a rendu l’onglet. La page a peut-être changé ; regardez-la de nouveau avant d’agir.",
}
