import type { ConnectedServiceId } from "@/lib/desktop/connected-services/serviceActionContracts.ts"
import type { CodevalancheStudioHarnessSlashCommand } from "./codevalancheStudioSlashCommands.ts"
const names: Record<ConnectedServiceId, string> = {supabase:"Supabase",notion:"Notion",vercel:"Vercel",cloudflare:"Cloudflare"}
export function connectedServiceCommands(available: readonly ConnectedServiceId[], describe: (service: string) => string): CodevalancheStudioHarnessSlashCommand[] {
  return [...new Set(available)].map(id=>({id,label:`/${id}`,title:names[id],description:describe(names[id]),kind:"insert",source:"app",connectedService:id,insertText:`${names[id]}: `}))
}
