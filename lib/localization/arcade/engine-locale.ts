import { ArcadeError } from "../../contracts/arcade/errors.ts"
import { arcadeLanguage, type ArcadeLanguage } from "./language.ts"
import { engineLoaders as loaders } from "./loaders.ts"
// One V1 + V2 module per language. The shell shares this loader with isolated
// export commands. No reader starts I/O or silently adopts a previous locale.
export type EngineBundle={
  base:{lang:ArcadeLanguage;dir:"rtl"|"ltr";arrows:string[]} & Record<
    "collect"|"puzzle"|"avoid"|"score"|"turns"|"won"|"lost"|"reset"|"paused"|"wait"|"blocked"|"invalid"|"damaged"|"stars"|"failed",string>
  extra:Record<"push"|"portal"|"switch"|"level"|"next"|"challenge"|"complete",string>
  plain:string
}
const pending=new Map<ArcadeLanguage,Promise<void>>()
const ready=new Map<ArcadeLanguage,EngineBundle>()
export function loadEngineLocale(locale:string):Promise<void> {
  const language=arcadeLanguage(locale)
  const prior=pending.get(language)
  if(prior)return prior
  const job=loaders[language]().then(({default:bundle})=>{
    if(bundle.base.lang!==language)throw new ArcadeError("copy_mismatch", language)
    ready.set(language,bundle)
  }).catch(error=>{pending.delete(language);throw error})
  pending.set(language,job)
  return job
}
export function engineText(locale:string,board?:readonly string[]) {
  const language=arcadeLanguage(locale)
  const bundle=ready.get(language)
  if(!bundle)throw new ArcadeError("copy_not_loaded", language)
  const {base,extra,plain}=bundle
  return {base:{...base,arrows:base.arrows.slice(),
    collect:board&&!board.some(row=>row.includes("!"))?plain:base.collect},extra}
}
export function words(locale:string,board?:readonly string[]) {
  return engineText(locale,board).base
}
