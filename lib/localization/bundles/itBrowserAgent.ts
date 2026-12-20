import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_IT: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "Agente",
  "studio.browserAgent.usingTab": "{agent} · {model} sta usando questa scheda",
  "studio.browserAgent.usingTabWithoutModel": "{agent} sta usando questa scheda",
  "studio.browserAgent.openedBy": "Aperta da {agent} · {time}",
  "studio.browserAgent.openedByWithoutTime": "Aperta da {agent}",
  "studio.browserAgent.usingPage": "{agent} sta usando questa pagina",
  "studio.browserAgent.waitingForPermission": "{agent} attende il tuo permesso",
  "studio.browserAgent.usingBrowser": "{agent} sta usando il browser",
  "studio.browserAgent.takeOver": "Prendi il controllo",
  "studio.browserAgent.giveBack": "Restituisci",
  "studio.browserAgent.youHaveTab": "Hai questa scheda. {agent} aspetta finché non la restituisci.",
  "studio.browserAgent.waitingTakenOver": "{agent} è in attesa: hai preso la scheda del browser",
  "studio.browserAgent.agentTakenOver": "La persona ha preso il controllo di questa scheda.",
  "studio.browserAgent.agentGivenBack": "La persona ha restituito la scheda. La pagina potrebbe essere cambiata; guardala di nuovo prima di agire.",
}
