import { arcadeShell } from "../i18n.ts"
import { words } from "../workshop/engine-locale.ts"
import type { DailySnapshot } from "./model.ts"

function formatDaily(bundle: ReturnType<typeof arcadeShell>) {
  const { lang, dir, score, won } = words(bundle.locale)
  return { ...bundle.daily, score, won, lang, dir, number: new Intl.NumberFormat(lang).format }
}

const daily = new WeakMap<ReturnType<typeof arcadeShell>, ReturnType<typeof formatDaily>>()
export function dailyText(locale: string) {
  const bundle = arcadeShell(locale)
  let text = daily.get(bundle)
  if (!text) {
    text = formatDaily(bundle)
    daily.set(bundle, text)
  }
  return text
}

export function dailyTitle(locale:string) { return dailyText(locale).title }

export function shareText(state:DailySnapshot,locale:string) {
  if (state.count!==3) return ""
  const t=dailyText(locale)
  return [
    "Codevalanche Arcade · "+t.title+" · "+state.day+" UTC",
    ...state.games.map((game,i)=>"★ "+game.title+" · "+t.rounds[i]+" · "+t.number(state.scores[i])),
    t.score+" "+t.number(state.total)+"  ·  "+t.streak+" "+t.number(state.streak),
  ].join("\n")
}
