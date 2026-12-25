import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_AR: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "وكيل",
  "studio.browserAgent.usingTab": "{agent} · {model} يستخدم علامة التبويب هذه",
  "studio.browserAgent.usingTabWithoutModel": "{agent} يستخدم علامة التبويب هذه",
  "studio.browserAgent.openedBy": "فُتحت بواسطة {agent} · {time}",
  "studio.browserAgent.openedByWithoutTime": "فُتحت بواسطة {agent}",
  "studio.browserAgent.usingPage": "{agent} يستخدم هذه الصفحة",
  "studio.browserAgent.waitingForPermission": "{agent} ينتظر إذنك",
  "studio.browserAgent.usingBrowser": "{agent} يستخدم المتصفح",
  "studio.browserAgent.takeOver": "تولّي التحكم",
  "studio.browserAgent.giveBack": "أعِد التحكم",
  "studio.browserAgent.youHaveTab": "علامة التبويب هذه معك. ينتظر {agent} حتى تعيدها.",
  "studio.browserAgent.waitingTakenOver": "{agent} ينتظر: توليت التحكم في علامة تبويب المتصفح",
  "studio.browserAgent.agentTakenOver": "تولّى الشخص التحكم في علامة التبويب هذه.",
  "studio.browserAgent.agentGivenBack": "أعاد الشخص علامة التبويب. ربما تغيّرت الصفحة؛ انظر إليها من جديد قبل أي إجراء.",
}
