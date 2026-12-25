import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_JA: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "エージェント",
  "studio.browserAgent.usingTab": "{agent} · {model} がこのタブを使用中",
  "studio.browserAgent.usingTabWithoutModel": "{agent} がこのタブを使用中",
  "studio.browserAgent.openedBy": "{agent} が開きました · {time}",
  "studio.browserAgent.openedByWithoutTime": "{agent} が開きました",
  "studio.browserAgent.usingPage": "{agent} がこのページを使用中",
  "studio.browserAgent.waitingForPermission": "{agent} が許可を待っています",
  "studio.browserAgent.usingBrowser": "{agent} がブラウザーを使用中",
  "studio.browserAgent.takeOver": "操作を引き継ぐ",
  "studio.browserAgent.giveBack": "操作を戻す",
  "studio.browserAgent.youHaveTab": "このタブはあなたが操作中です。{agent} は戻されるまで待機します。",
  "studio.browserAgent.waitingTakenOver": "{agent} は待機中: あなたがブラウザーのタブを操作中です",
  "studio.browserAgent.agentTakenOver": "ユーザーがこのタブの操作を引き継ぎました。",
  "studio.browserAgent.agentGivenBack": "ユーザーがタブを戻しました。ページが変わっている可能性があります。操作する前にもう一度確認してください。",
}
