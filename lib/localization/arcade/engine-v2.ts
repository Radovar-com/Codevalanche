import { engineText } from "./engine-locale.ts"

export function wordsV2(locale:string,board?:readonly string[]) {
  const {base,extra}=engineText(locale,board)
  return {...base,...extra}
}
