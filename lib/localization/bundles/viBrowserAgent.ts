import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_VI: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "Tác nhân",
  "studio.browserAgent.usingTab": "{agent} · {model} đang dùng tab này",
  "studio.browserAgent.usingTabWithoutModel": "{agent} đang dùng tab này",
  "studio.browserAgent.openedBy": "Được mở bởi {agent} · {time}",
  "studio.browserAgent.openedByWithoutTime": "Được mở bởi {agent}",
  "studio.browserAgent.usingPage": "{agent} đang dùng trang này",
  "studio.browserAgent.waitingForPermission": "{agent} đang chờ bạn cho phép",
  "studio.browserAgent.usingBrowser": "{agent} đang dùng trình duyệt",
  "studio.browserAgent.takeOver": "Tiếp quản",
  "studio.browserAgent.giveBack": "Trả lại",
  "studio.browserAgent.youHaveTab": "Bạn đang giữ tab này. {agent} chờ đến khi bạn trả lại.",
  "studio.browserAgent.waitingTakenOver": "{agent} đang chờ: bạn đã tiếp quản tab trình duyệt",
  "studio.browserAgent.agentTakenOver": "Người dùng đã tiếp quản tab này.",
  "studio.browserAgent.agentGivenBack": "Người dùng đã trả lại tab. Trang có thể đã thay đổi; hãy xem lại trước khi thao tác.",
}
