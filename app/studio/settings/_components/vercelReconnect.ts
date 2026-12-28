import { z } from "zod"
import { vercelSettingsReply } from "../../../../lib/generated/contracts/service-settings-view.ts"
import { readFields } from "../../../../lib/core/keepExtras.ts"
import { codevalancheRoutePath } from "@/lib/generated/contracts/workspace-routes/index.ts"
import { CODEVALANCHE_SETTINGS_ERROR_CODE, CodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"

type VercelReply = z.infer<typeof vercelSettingsReply>
export type VercelLink = NonNullable<VercelReply["link"]>
export type VercelSettingsState = Omit<VercelReply, "ok">
export type VercelReview = {target:string;link?:string;close:(done:boolean)=>void}

export function sameVercelLink(link:VercelLink|null, expected:VercelLink) {
  return link?.scope===expected.scope && link.project===expected.project && link.revision===expected.revision
}

export function matchesVercelRequest(link:VercelLink|null, request:VercelReview) {
  if (!link) return false
  const destination = link.scope + "/" + link.project
  if (request.link && request.link !== "https://vercel.com/" + destination) return false
  // A bare project name cannot disambiguate teams without a matching dashboard link.
  return request.target === destination || request.target === link.scope + " / " + link.project
    || (!!request.link && request.target === link.project)
}

const valid = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/u)
const names = z.array(z.unknown()).transform(rows => rows.filter((name):name is string => typeof name==="string"))
const settings = readFields(vercelSettingsReply, {
  ok:z.literal(true),scopes:names,projects:names,
  link:readFields(vercelSettingsReply.shape.link.unwrap(), {scope:valid,project:valid,revision:z.string().regex(/^[0-9a-f]{64}$/u)}).nullable(),
})

export async function readVercelSettings(
  fetchImpl:(url:string, init?:RequestInit)=>Promise<Response>,
  signal:AbortSignal, workspaceId:string|null, scope?:string,
):Promise<VercelSettingsState> {
  const query=new URLSearchParams()
  if(workspaceId)query.set("workspaceId",workspaceId)
  if(scope)query.set("scope",scope)
  const response=await fetchImpl(`${codevalancheRoutePath("/api/codevalanche-desktop/vercel")}?${query}`,{signal,cache:"no-store"})
  const body:unknown=await response.json()
  const {data} = settings.safeParse(body)
  signal.throwIfAborted()
  if(!response.ok || !data) {
    throw new CodevalancheSettingsError(CODEVALANCHE_SETTINGS_ERROR_CODE.vercelStateRequestFailed,"")
  }
  const {ok:_ok,...state} = data
  return state
}
