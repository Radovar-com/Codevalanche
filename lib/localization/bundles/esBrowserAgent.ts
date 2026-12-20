import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_ES: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "Agente",
  "studio.browserAgent.usingTab": "{agent} · {model} está usando esta pestaña",
  "studio.browserAgent.usingTabWithoutModel": "{agent} está usando esta pestaña",
  "studio.browserAgent.openedBy": "Abierta por {agent} · {time}",
  "studio.browserAgent.openedByWithoutTime": "Abierta por {agent}",
  "studio.browserAgent.usingPage": "{agent} está usando esta página",
  "studio.browserAgent.waitingForPermission": "{agent} espera tu permiso",
  "studio.browserAgent.usingBrowser": "{agent} está usando el navegador",
  "studio.browserAgent.takeOver": "Tomar el control",
  "studio.browserAgent.giveBack": "Devolver",
  "studio.browserAgent.youHaveTab": "Tienes esta pestaña. {agent} espera hasta que la devuelvas.",
  "studio.browserAgent.waitingTakenOver": "{agent} está esperando: tomaste la pestaña del navegador",
  "studio.browserAgent.agentTakenOver": "La persona ha tomado el control de esta pestaña.",
  "studio.browserAgent.agentGivenBack": "La persona devolvió la pestaña. La página puede haber cambiado; vuelve a mirarla antes de actuar.",
}
