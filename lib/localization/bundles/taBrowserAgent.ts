import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_TA: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "ஏஜென்ட்",
  "studio.browserAgent.usingTab": "{agent} · {model} இந்தத் தாவலைப் பயன்படுத்துகிறது",
  "studio.browserAgent.usingTabWithoutModel": "{agent} இந்தத் தாவலைப் பயன்படுத்துகிறது",
  "studio.browserAgent.openedBy": "{agent} திறந்தது · {time}",
  "studio.browserAgent.openedByWithoutTime": "{agent} திறந்தது",
  "studio.browserAgent.usingPage": "{agent} இந்தப் பக்கத்தைப் பயன்படுத்துகிறது",
  "studio.browserAgent.waitingForPermission": "{agent} உங்கள் அனுமதிக்காகக் காத்திருக்கிறது",
  "studio.browserAgent.usingBrowser": "{agent} உலாவியைப் பயன்படுத்துகிறது",
  "studio.browserAgent.takeOver": "கட்டுப்பாட்டை ஏற்கவும்",
  "studio.browserAgent.giveBack": "திருப்பிக் கொடுக்கவும்",
  "studio.browserAgent.youHaveTab": "இந்தத் தாவல் உங்களிடம் உள்ளது. நீங்கள் திருப்பிக் கொடுக்கும் வரை {agent} காத்திருக்கும்.",
  "studio.browserAgent.waitingTakenOver": "{agent} காத்திருக்கிறது: உலாவித் தாவலின் கட்டுப்பாட்டை நீங்கள் ஏற்றீர்கள்",
  "studio.browserAgent.agentTakenOver": "பயனர் இந்தத் தாவலின் கட்டுப்பாட்டை ஏற்றுக்கொண்டார்.",
  "studio.browserAgent.agentGivenBack": "பயனர் தாவலைத் திருப்பிக் கொடுத்தார். பக்கம் மாறியிருக்கலாம்; செயல்படும் முன் மீண்டும் பார்.",
}
