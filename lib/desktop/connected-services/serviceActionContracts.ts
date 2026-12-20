import { z } from "zod"
export const ServiceId = z.enum(["supabase", "notion", "vercel", "cloudflare"])
export type ConnectedServiceId = z.infer<typeof ServiceId>
const link = z.string().max(2048).refine(value => {
  try {
    const url = new URL(value)
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && ["supabase.com", "www.notion.so", "notion.so", "notion.com", "vercel.com", "dash.cloudflare.com"].includes(url.hostname)
  } catch { return false }
})
export const ServiceAction = z.object({
  id: z.string().min(1).max(128), service: ServiceId,
  operation: z.enum(["read", "change", "publish"]),
  outcome: z.enum(["running", "success", "denied", "failed", "reconnect"]),
  target: z.string().min(1).max(200), at: z.string().datetime(),
  link: link.optional(),
})
export type ConnectedServiceAction = z.infer<typeof ServiceAction>
export type ServiceConversationScope = { tenantId: string; userId: string; workspaceId: string; conversationId: string }
