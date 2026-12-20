import type { CodevalancheLocaleMessage } from "../codevalancheLocaleBundleContract.ts"
import type { CodevalancheStudioBrowserAgentLocaleKey } from "../codevalancheStudioBrowserAgentLocaleKeys.ts"

export const CODEVALANCHE_BROWSER_AGENT_MESSAGES_ID: Readonly<Record<CodevalancheStudioBrowserAgentLocaleKey, CodevalancheLocaleMessage>> = {
  "studio.browserAgent.agent": "Agen",
  "studio.browserAgent.usingTab": "{agent} · {model} sedang menggunakan tab ini",
  "studio.browserAgent.usingTabWithoutModel": "{agent} sedang menggunakan tab ini",
  "studio.browserAgent.openedBy": "Dibuka oleh {agent} · {time}",
  "studio.browserAgent.openedByWithoutTime": "Dibuka oleh {agent}",
  "studio.browserAgent.usingPage": "{agent} sedang menggunakan halaman ini",
  "studio.browserAgent.waitingForPermission": "{agent} menunggu izin Anda",
  "studio.browserAgent.usingBrowser": "{agent} sedang menggunakan browser",
  "studio.browserAgent.takeOver": "Ambil alih",
  "studio.browserAgent.giveBack": "Kembalikan",
  "studio.browserAgent.youHaveTab": "Tab ini sedang Anda pegang. {agent} menunggu sampai Anda mengembalikannya.",
  "studio.browserAgent.waitingTakenOver": "{agent} menunggu: Anda mengambil alih tab browser",
  "studio.browserAgent.agentTakenOver": "Orang tersebut telah mengambil alih tab ini.",
  "studio.browserAgent.agentGivenBack": "Orang tersebut mengembalikan tab. Halaman mungkin telah berubah; lihat lagi sebelum bertindak.",
}
