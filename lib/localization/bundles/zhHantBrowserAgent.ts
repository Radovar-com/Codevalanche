import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_ZHHANT: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "代理程式",
  "studio.browserAgent.usingTab": "{agent} · {model} 正在使用此分頁",
  "studio.browserAgent.usingTabWithoutModel": "{agent} 正在使用此分頁",
  "studio.browserAgent.openedBy": "由 {agent} 開啟 · {time}",
  "studio.browserAgent.openedByWithoutTime": "由 {agent} 開啟",
  "studio.browserAgent.usingPage": "{agent} 正在使用此頁面",
  "studio.browserAgent.waitingForPermission": "{agent} 正在等候你的許可",
  "studio.browserAgent.usingBrowser": "{agent} 正在使用瀏覽器",
  "studio.browserAgent.takeOver": "接管",
  "studio.browserAgent.giveBack": "交還",
  "studio.browserAgent.youHaveTab": "此分頁由你控制。{agent} 會等到你交還。",
  "studio.browserAgent.waitingTakenOver": "{agent} 正在等待：你接管了瀏覽器分頁",
  "studio.browserAgent.agentTakenOver": "使用者已接管此分頁。",
  "studio.browserAgent.agentGivenBack": "使用者已交還分頁。頁面可能已變更；操作前請重新查看。",
}
