import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_RU: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "Агент",
  "studio.browserAgent.usingTab": "{agent} · {model} использует эту вкладку",
  "studio.browserAgent.usingTabWithoutModel": "{agent} использует эту вкладку",
  "studio.browserAgent.openedBy": "Открыл: {agent} · {time}",
  "studio.browserAgent.openedByWithoutTime": "Открыл: {agent}",
  "studio.browserAgent.usingPage": "{agent} использует эту страницу",
  "studio.browserAgent.waitingForPermission": "{agent} ждёт вашего разрешения",
  "studio.browserAgent.usingBrowser": "{agent} использует браузер",
  "studio.browserAgent.takeOver": "Взять управление",
  "studio.browserAgent.giveBack": "Вернуть",
  "studio.browserAgent.youHaveTab": "Эта вкладка у вас. {agent} ждёт, пока вы её вернёте.",
  "studio.browserAgent.waitingTakenOver": "{agent} ждёт: вы взяли управление вкладкой браузера",
  "studio.browserAgent.agentTakenOver": "Человек взял управление этой вкладкой.",
  "studio.browserAgent.agentGivenBack": "Человек вернул вкладку. Страница могла измениться; посмотрите на неё заново, прежде чем действовать.",
}
