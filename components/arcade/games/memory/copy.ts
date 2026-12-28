import { gameCopy } from "../../gameLocale.ts"

const strings = {
  "title": "memory.title",
  "firefly": "memory.firefly",
  "ladybird": "memory.ladybird",
  "butterfly": "memory.butterfly",
  "flower": "memory.flower",
  "acorn": "memory.acorn",
  "mushroom": "memory.mushroom",
  "snail": "memory.snail",
  "frog": "memory.frog",
  "bee": "memory.bee",
  "dew": "memory.dew",
  "again": "memory.again",
  "level": "memory.level",
  "restart": "memory.restart",
  "help": "memory.help",
  "hidden": "memory.hidden",
  "matched": "memory.matched",
  "pairs": "memory.pairs",
  "point": "memory.point",
  "oneTry": "memory.oneTry",
  "tries": "memory.tries",
  "forest": "memory.forest",
  "clearing": "memory.clearing",
  "lost": "memory.lost",
  "miss": "memory.miss",
  "gold": "memory.gold",
  "twin": "memory.twin",
  "bonus": "memory.bonus",
  "start": "memory.start",
  "streak": "memory.streak",
  "found": "memory.found",
  "keep": "memory.keep",
  "next": "memory.next",
  "best": "memory.best",
  "used": "memory.used",
  "pick": "memory.pick",
} as const

export function memoryCopy(locale: string) {
  const l = gameCopy(locale, strings)
  return {
    ...l,
    symbols: [l.firefly, l.ladybird, l.butterfly, l.flower, l.acorn, l.mushroom, l.snail, l.frog, l.bee, l.dew],
    points: (score: number) => l.point.replace("#", String(score)),
    remaining: (n: number) => n === 1 ? l.oneTry : l.tries.replace("#", String(n)),
  }
}
