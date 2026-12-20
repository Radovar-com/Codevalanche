import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_ZHHANS: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "智能体",
  "studio.browserAgent.usingTab": "{agent} · {model} 正在使用此标签页",
  "studio.browserAgent.usingTabWithoutModel": "{agent} 正在使用此标签页",
  "studio.browserAgent.openedBy": "由 {agent} 打开 · {time}",
  "studio.browserAgent.openedByWithoutTime": "由 {agent} 打开",
  "studio.browserAgent.usingPage": "{agent} 正在使用此页面",
  "studio.browserAgent.waitingForPermission": "{agent} 正在等待你的许可",
  "studio.browserAgent.usingBrowser": "{agent} 正在使用浏览器",
  "studio.browserAgent.takeOver": "接管",
  "studio.browserAgent.giveBack": "交还",
  "studio.browserAgent.youHaveTab": "此标签页由你控制。{agent} 会等到你交还。",
  "studio.browserAgent.waitingTakenOver": "{agent} 正在等待：你接管了浏览器标签页",
  "studio.browserAgent.agentTakenOver": "用户已接管此标签页。",
  "studio.browserAgent.agentGivenBack": "用户已交还标签页。页面可能已变化；操作前请重新查看。",
}
