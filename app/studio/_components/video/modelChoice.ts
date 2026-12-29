import { createContext, useContext, useSyncExternalStore } from "react"
import { readCodevalancheDesktopModelsAuthoritySnapshot, subscribeCodevalancheDesktopModelsAuthoritySnapshot } from "../../../../lib/desktop/codevalancheDesktopModelsAuthoritySnapshot.ts"
import { isMixApiChoice } from "./mixAgent.ts"
import { isReviewDraft } from "./reviewSheet.ts"
import type { MixStudioChoice, MixAgentBridge, MixPreview } from "../../../../lib/contracts/mix/agent.ts"

type ProjectTurn = { id:string, question:string, answer:string }
export type MixProjectPort = {
  scope?: string
  register?: (handler:(text:string)=>void)=>()=>void
  add:(text:string)=>void, label:string, chat:string, draftHint:string, latest?:ProjectTurn
}
export const MixProject = createContext<MixProjectPort|null>(null)

// A response is usable only for its own request in the active conversation.
export function completedMixTurn(entries?:readonly {id?:string,kind:string,relatedId?:string|null,body:string,status?:string|null}[]):ProjectTurn|undefined {
  const end=entries?.findLast(e=>e.kind==="agent"||e.kind==="user")
  if(!end?.relatedId||end.kind!=="agent"||end.body.length>32768)return
  const prompt=entries?.findLast(e=>e.kind==="user"&&e.relatedId===end.relatedId)
  if(!prompt)return
  // Native persisted answers without a legacy verdict project as neutral or
  // warning. Only a paired, structured draft may reach the manual review UI.
  if(end.status!=="success" && !(
    (end.status==="neutral"||end.status==="warning") &&
    end.id==="message:desktop-run-assistant:"+end.relatedId &&
    prompt.id==="message:desktop-run-user:"+end.relatedId &&
    isReviewDraft(end.body)
  ))return
  return {id:end.relatedId,question:prompt.body,answer:end.body}
}

export const MixChoice=createContext<MixStudioChoice|null>(null)
export function destination(choice:MixStudioChoice) {
  const provider=choice.driverId==="anthropic" ? "Anthropic" : "Google"
  const entry=readCodevalancheDesktopModelsAuthoritySnapshot()?.presentation?.configuredConnectionInventory?.entries
    .find(row=>row.connectionId===choice.connectionId && row.driverId===choice.driverId)
  // Reuse the label already shown by Settings. No key hints, no account lookup or prompt changes.
  const label=entry?.label?.trim()
  return [provider,choice.modelId,label && label!==provider ? label : null].filter(Boolean).join(" · ")
}
export function useMixChoice(){
  const choice=useContext(MixChoice)
  const host=typeof window==="undefined" ? undefined :
    (window as Window & {codevalancheDesktop?:{windowControls?: Partial<MixAgentBridge>}}).codevalancheDesktop?.windowControls
  const eligible = useSyncExternalStore(subscribeCodevalancheDesktopModelsAuthoritySnapshot,
    () => choice && isMixApiChoice(choice) ? destination(choice) : null, () => null)
  return eligible && host?.mixStudioText && host.mixPostCancel ? choice : null
}
export function confirmedText(preview:MixPreview,choice:MixStudioChoice,prompt:string){
  return preview.provider!=="creator-local" && preview.provider===choice.driverId &&
    preview.connectionId===choice.connectionId && preview.modelId===choice.modelId && preview.prompt===prompt
}
