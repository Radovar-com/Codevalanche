import { codevalancheRoutePath } from "@/lib/generated/contracts/workspace-routes/index.ts"
import { CODEVALANCHE_SETTINGS_ERROR_CODE, CodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"

export type VercelLink = {project:string;scope:string;revision:string}
export type VercelSettingsState = {
  installed:boolean; encryptionAvailable:boolean; authenticated:boolean
  scopes:string[]; projects:string[]; link:VercelLink|null
}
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

const valid = (name:unknown) => typeof name==="string" && /^[a-z0-9][a-z0-9._-]{0,99}$/u.test(name)
export async function readVercelSettings(
  fetchImpl:(url:string, init?:RequestInit)=>Promise<Response>,
  signal:AbortSignal, workspaceId:string|null, scope?:string,
):Promise<VercelSettingsState> {
  const query=new URLSearchParams()
  if(workspaceId)query.set("workspaceId",workspaceId)
  if(scope)query.set("scope",scope)
  const response=await fetchImpl(`${codevalancheRoutePath("/api/codevalanche-desktop/vercel")}?${query}`,{signal,cache:"no-store"})
  const {ok,authenticated,installed,encryptionAvailable,scopes,projects,link}=await response.json()
  signal.throwIfAborted()
  if(!response.ok || ok!==true || typeof authenticated!=="boolean" || typeof installed!=="boolean"
    || typeof encryptionAvailable!=="boolean" || !Array.isArray(scopes) || !Array.isArray(projects)
    || (link!==null && (!valid(link?.scope) || !valid(link.project)
      || typeof link.revision!=="string" || !/^[0-9a-f]{64}$/u.test(link.revision)))) {
    throw new CodevalancheSettingsError(CODEVALANCHE_SETTINGS_ERROR_CODE.vercelStateRequestFailed,"")
  }
  return {authenticated,installed,encryptionAvailable,scopes,projects,link:link ? {scope:link.scope,project:link.project,revision:link.revision} : null}
}
