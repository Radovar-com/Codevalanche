import type { CodevalancheVercelConfirmation, CodevalancheVercelDeployResult, VercelConfirmationView, VercelResultView } from "./codevalancheDesktopVercelViewTypes.ts"
export type { CodevalancheVercelConfirmation, CodevalancheVercelDeployResult, VercelConfirmationView, VercelResultView }
export function readVercelConfirmation(value: unknown): VercelConfirmationView | null {
  if (!value || typeof value !== "object") return null
  const v = value as VercelConfirmationView
  if (!["publish","production"].includes(v.step) || !["preview","production"].includes(v.environment)) return null
  if (![v.project,v.scope,v.source].every(s=>typeof s === "string" && s.length > 0 && s.length <= 160 && !/[\r\n]/u.test(s))) return null
  if (!Array.isArray(v.files) || v.files.length > 20_000 || !v.files.every(f=>typeof f === "string" && f.length <= 1024 && !f.startsWith("/") && !f.split("/").includes(".."))) return null
  return {step:v.step,environment:v.environment,project:v.project,scope:v.scope,source:v.source,files:v.files}
}
export function readVercelResult(value: unknown): VercelResultView | null {
  if (!value || typeof value !== "object") return null
  const v = value as VercelResultView
  if (!["ready","unverified","build_failed","cancelled"].includes(v.status) || !["preview","production"].includes(v.environment) || typeof v.project !== "string" || v.project.length > 100) return null
  const url = typeof v.url === "string" && /^https:\/\/[a-z0-9-]+\.vercel\.app$/u.test(v.url) ? v.url : undefined
  return {status:v.status === "ready" && !(v.verified === true && url) ? "unverified" : v.status,project:v.project,environment:v.environment,verified:v.status === "ready" && v.verified === true && !!url,url,
    ...(typeof v.log === "string" ? {log:v.log.slice(-16_000)} : {}),...(v.mayHavePublished ? {mayHavePublished:true} : {})}
}
// n10 V6: one card per publish, so the card names production itself; an
// older journal row with step "production" reads the same way.
export function vercelApprovalTitleKey(request: VercelConfirmationView): "settings.vercel.production" | "settings.vercel.publishChange" | "settings.vercel.vercelBenefit" {
  return request.step === "production" || request.environment === "production" ? "settings.vercel.production" : request.environment === "preview" ? "settings.vercel.publishChange" : "settings.vercel.vercelBenefit"
}
