import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_HI: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "एजेंट",
  "studio.browserAgent.usingTab": "{agent} · {model} इस टैब का उपयोग कर रहा है",
  "studio.browserAgent.usingTabWithoutModel": "{agent} इस टैब का उपयोग कर रहा है",
  "studio.browserAgent.openedBy": "इसे {agent} ने खोला · {time}",
  "studio.browserAgent.openedByWithoutTime": "इसे {agent} ने खोला",
  "studio.browserAgent.usingPage": "{agent} इस पेज का उपयोग कर रहा है",
  "studio.browserAgent.waitingForPermission": "{agent} आपकी अनुमति का इंतज़ार कर रहा है",
  "studio.browserAgent.usingBrowser": "{agent} ब्राउज़र का उपयोग कर रहा है",
  "studio.browserAgent.takeOver": "नियंत्रण लें",
  "studio.browserAgent.giveBack": "वापस दें",
  "studio.browserAgent.youHaveTab": "यह टैब आपके पास है। {agent} तब तक इंतज़ार करेगा जब तक आप इसे वापस नहीं देते।",
  "studio.browserAgent.waitingTakenOver": "{agent} इंतज़ार कर रहा है: आपने ब्राउज़र टैब ले लिया है",
  "studio.browserAgent.agentTakenOver": "व्यक्ति ने यह टैब अपने नियंत्रण में ले लिया है।",
  "studio.browserAgent.agentGivenBack": "व्यक्ति ने टैब वापस दे दिया। पेज बदल चुका हो सकता है; कुछ करने से पहले उसे फिर से देखें।",
}
