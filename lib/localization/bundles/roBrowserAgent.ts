import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_RO: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "Agent",
  "studio.browserAgent.usingTab": "{agent} · {model} folosește această filă",
  "studio.browserAgent.usingTabWithoutModel": "{agent} folosește această filă",
  "studio.browserAgent.openedBy": "Deschisă de {agent} · {time}",
  "studio.browserAgent.openedByWithoutTime": "Deschisă de {agent}",
  "studio.browserAgent.usingPage": "{agent} folosește această pagină",
  "studio.browserAgent.waitingForPermission": "{agent} așteaptă permisiunea ta",
  "studio.browserAgent.usingBrowser": "{agent} folosește browserul",
  "studio.browserAgent.takeOver": "Preia controlul",
  "studio.browserAgent.giveBack": "Dă fila înapoi",
  "studio.browserAgent.youHaveTab": "Ai preluat această filă. {agent} așteaptă până i-o dai înapoi.",
  "studio.browserAgent.waitingTakenOver": "{agent} așteaptă: ai preluat fila din browser",
  "studio.browserAgent.agentTakenOver": "Persoana a preluat această filă.",
  "studio.browserAgent.agentGivenBack": "Persoana a dat fila înapoi. Pagina s-ar putea să se fi schimbat; privește-o din nou înainte să acționezi.",
}
