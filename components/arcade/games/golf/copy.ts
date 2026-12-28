import { gameCopy } from "../../gameLocale.ts"

const strings = {
  "sunrise": "golf.sunrise",
  "terraces": "golf.terraces",
  "valley": "golf.valley",
  "tower": "golf.tower",
  "pass": "golf.pass",
  "canyon": "golf.canyon",
  "ridge": "golf.ridge",
  "spring": "golf.spring",
  "summit": "golf.summit",
  "reset": "golf.reset",
  "help": "golf.help",
  "levels": "golf.levels",
  "record": "golf.record",
  "tour": "golf.tour",
  "next": "golf.next",
  "star": "golf.star",
  "soft": "golf.soft",
  "aim": "golf.aim",
  "hole": "golf.hole",
  "par": "golf.par",
  "oneShot": "golf.oneShot",
  "shots": "golf.shots",
  "wind": "golf.wind",
  "keys": "golf.keys",
  "finished": "golf.finished",
  "ace": "golf.ace",
  "inCup": "golf.inCup",
  "lost": "golf.lost",
  "points": "golf.points",
  "included": "golf.included",
  "back": "golf.back",
  "choose": "golf.choose",
  "hit": "golf.hit",
  "instructions": "golf.instructions",
} as const

export function golfCopy(locale: string) {
  const l = gameCopy(locale, strings)
  return {
    ...l,
    titles: [l.sunrise, l.terraces, l.valley, l.tower, l.pass, l.canyon, l.ridge, l.spring, l.summit],
    remaining: (n: number) => n === 1 ? l.oneShot : l.shots.replace("#", String(n)),
    total: (score: number) => l.points.replace("#", String(score)),
  }
}
