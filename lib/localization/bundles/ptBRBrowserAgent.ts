import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_PTBR: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "Agente",
  "studio.browserAgent.usingTab": "{agent} · {model} está usando esta aba",
  "studio.browserAgent.usingTabWithoutModel": "{agent} está usando esta aba",
  "studio.browserAgent.openedBy": "Aberta por {agent} · {time}",
  "studio.browserAgent.openedByWithoutTime": "Aberta por {agent}",
  "studio.browserAgent.usingPage": "{agent} está usando esta página",
  "studio.browserAgent.waitingForPermission": "{agent} está aguardando sua permissão",
  "studio.browserAgent.usingBrowser": "{agent} está usando o navegador",
  "studio.browserAgent.takeOver": "Assumir",
  "studio.browserAgent.giveBack": "Devolver",
  "studio.browserAgent.youHaveTab": "Você está com esta aba. {agent} espera até você devolvê-la.",
  "studio.browserAgent.waitingTakenOver": "{agent} está esperando: você assumiu a aba do navegador",
  "studio.browserAgent.agentTakenOver": "A pessoa assumiu esta aba.",
  "studio.browserAgent.agentGivenBack": "A pessoa devolveu a aba. A página pode ter mudado; olhe de novo antes de agir.",
}
