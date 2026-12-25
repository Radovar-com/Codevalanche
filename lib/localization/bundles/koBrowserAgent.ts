import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_KO: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "에이전트",
  "studio.browserAgent.usingTab": "{agent} · {model}: 이 탭 사용 중",
  "studio.browserAgent.usingTabWithoutModel": "{agent}: 이 탭 사용 중",
  "studio.browserAgent.openedBy": "연 에이전트: {agent} · {time}",
  "studio.browserAgent.openedByWithoutTime": "연 에이전트: {agent}",
  "studio.browserAgent.usingPage": "{agent}: 이 페이지 사용 중",
  "studio.browserAgent.waitingForPermission": "{agent}: 권한 승인 대기 중",
  "studio.browserAgent.usingBrowser": "{agent}: 브라우저 사용 중",
  "studio.browserAgent.takeOver": "직접 조작",
  "studio.browserAgent.giveBack": "돌려주기",
  "studio.browserAgent.youHaveTab": "이 탭은 지금 사용자가 조작 중입니다. {agent}은(는) 돌려받을 때까지 기다립니다.",
  "studio.browserAgent.waitingTakenOver": "{agent} 대기 중: 브라우저 탭을 직접 조작하고 있습니다",
  "studio.browserAgent.agentTakenOver": "사용자가 이 탭을 직접 조작하고 있습니다.",
  "studio.browserAgent.agentGivenBack": "사용자가 탭을 돌려주었습니다. 페이지가 바뀌었을 수 있으니 작업하기 전에 다시 확인하세요.",
}
