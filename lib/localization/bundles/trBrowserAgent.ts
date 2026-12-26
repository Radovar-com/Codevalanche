import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_TR: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "Ajan",
  "studio.browserAgent.usingTab": "{agent} · {model} bu sekmeyi kullanıyor",
  "studio.browserAgent.usingTabWithoutModel": "{agent} bu sekmeyi kullanıyor",
  "studio.browserAgent.openedBy": "Açan: {agent} · {time}",
  "studio.browserAgent.openedByWithoutTime": "Açan: {agent}",
  "studio.browserAgent.usingPage": "{agent} bu sayfayı kullanıyor",
  "studio.browserAgent.waitingForPermission": "{agent} izninizi bekliyor",
  "studio.browserAgent.usingBrowser": "{agent} tarayıcıyı kullanıyor",
  "studio.browserAgent.takeOver": "Devral",
  "studio.browserAgent.giveBack": "Geri ver",
  "studio.browserAgent.youHaveTab": "Bu sekme sizde. {agent}, siz geri verene kadar bekliyor.",
  "studio.browserAgent.waitingTakenOver": "{agent} bekliyor: tarayıcı sekmesini devraldınız",
  "studio.browserAgent.agentTakenOver": "Kullanıcı bu sekmeyi devraldı.",
  "studio.browserAgent.agentGivenBack": "Kullanıcı sekmeyi geri verdi. Sayfa değişmiş olabilir; işlem yapmadan önce yeniden bak.",
}
