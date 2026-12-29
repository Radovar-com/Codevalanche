import type { ArcadeTitleId } from "./api.ts"
import { gameCopy } from "./gameLocale.ts"
import { wordsV2, type CraftedGame } from "./workshop/engine.ts"
import { words } from "./workshop/engine-locale.ts"
import type { ArcadePageCopy } from "./workshop/templates.ts"

/** Keys as they are printed on a keyboard, or one gesture by name. */
type Press = { keys: readonly string[] } | { gesture: keyof ArcadePageCopy["gestures"] }
type GameControl = Press & { does: string }
export type GameGuide = { how: string; controls: readonly GameControl[] }

const ARROWS = ["←", "↑", "↓", "→"], SIDES = ["←", "→"], ONE_TO_THREE = ["1", "2", "3"]

/** The games' own instructions, in every language they already speak. */
const lines = {
  bloomfall: { a: "bloomfall.basics", b: "bloomfall.objectives", swap: "bubbles.swap" },
  reef: { a: "reef.instructions", b: "reef.bonus", rotate: "reef.rotate", hint: "reef.clue", undo: "reef.undo" },
  dice: { a: "dice.hold", b: "dice.rules", reroll: "dice.reroll", attack: "dice.attack" },
  supernova: { a: "supernova.goal", b: "supernova.aim", c: "supernova.planets", launch: "supernova.launch", hint: "supernova.clue" },
  merge: { a: "merge.rules", undo: "merge.undo" },
  express: { a: "express.match", b: "express.costs", peak: "express.peak", valley: "express.valley" },
  golf: { a: "golf.aim", b: "golf.instructions", hit: "golf.hit" },
  post: { a: "post.pick", b: "post.costs" },
  memory: { a: "memory.start", b: "memory.gold" },
  poles: { a: "poles.stars", b: "poles.movement", undo: "poles.undo" },
  bubbles: { a: "bubbles.hint", b: "bubbles.rules", swap: "bubbles.swap", shoot: "bubbles.shoot" },
  blocks: { a: "blocks.instructions", b: "blocks.rules", rotate: "blocks.rotate", hint: "blocks.hint" },
} as const satisfies Record<ArcadeTitleId, object>
const join = (...parts: string[]) => parts.join(" ")
/** The buttons in the game show the arrow in front of the word. Here it stands on its own key. */
const bare = (label: string) => label.replace(/^[↑↓]\s*/u, "")

export function libraryGuide(id: ArcadeTitleId, locale: string, { does }: ArcadePageCopy): GameGuide {
  switch (id) {
    case "bloomfall": {
      const l = gameCopy(locale, lines.bloomfall)
      return { how: join(l.a, l.b), controls: [{ gesture: "drag", does: l.swap }, { keys: [...ARROWS, "Enter"], does: does.choose }, { keys: ["Shift", "←"], does: l.swap }] }
    }
    case "reef": {
      const l = gameCopy(locale, lines.reef)
      return { how: join(l.a, l.b), controls: [{ keys: ONE_TO_THREE, does: does.choose }, { keys: [...ARROWS, "Enter"], does: does.place }, { keys: ["R"], does: l.rotate }, { keys: ["H"], does: l.hint }, { keys: ["Z"], does: l.undo }] }
    }
    case "dice": {
      const l = gameCopy(locale, lines.dice)
      return { how: join(l.a, l.b), controls: [{ keys: ["1", "…", "5"], does: does.hold }, { keys: ["R"], does: l.reroll }, { keys: ["A"], does: l.attack }] }
    }
    case "supernova": {
      const l = gameCopy(locale, lines.supernova)
      return { how: join(l.a, l.b, l.c), controls: [{ keys: SIDES, does: does.aim }, { keys: ["Shift", ...SIDES], does: `${does.aim} ±5°` }, { keys: ["Enter"], does: l.launch }, { keys: ["H"], does: l.hint }] }
    }
    case "merge": {
      const l = gameCopy(locale, lines.merge)
      return { how: l.a, controls: [{ keys: ARROWS, does: does.move }, { gesture: "swipe", does: does.move }, { keys: ["Z"], does: l.undo }] }
    }
    case "express": {
      const l = gameCopy(locale, lines.express)
      return { how: join(l.a, l.b), controls: [{ keys: ["↑"], does: bare(l.peak) }, { keys: ["↓"], does: bare(l.valley) }] }
    }
    case "golf": {
      const l = gameCopy(locale, lines.golf)
      return { how: join(l.a, l.b), controls: [{ gesture: "drag", does: does.aim }, { keys: SIDES, does: does.aim }, { keys: ["↑", "↓"], does: does.power }, { keys: ["Enter"], does: l.hit }] }
    }
    case "post": {
      const l = gameCopy(locale, lines.post)
      return { how: join(l.a, l.b), controls: [{ keys: ONE_TO_THREE, does: does.choose }, { keys: ["←", "↑", "→"], does: does.choose }] }
    }
    case "memory": {
      const l = gameCopy(locale, lines.memory)
      return { how: join(l.a, l.b), controls: [{ gesture: "click", does: does.choose }, { keys: [...ARROWS, "Enter"], does: does.choose }] }
    }
    case "poles": {
      const l = gameCopy(locale, lines.poles)
      return { how: join(l.a, l.b), controls: [{ keys: ARROWS, does: does.move }, { keys: ["Backspace"], does: l.undo }] }
    }
    case "bubbles": {
      const l = gameCopy(locale, lines.bubbles)
      return { how: join(l.a, l.b), controls: [{ gesture: "click", does: l.shoot }, { keys: SIDES, does: does.aim }, { keys: ["X"], does: l.swap }, { keys: ["Enter"], does: l.shoot }] }
    }
    case "blocks": {
      const l = gameCopy(locale, lines.blocks)
      return { how: join(l.a, l.b), controls: [{ gesture: "drag", does: does.place }, { keys: ONE_TO_THREE, does: does.choose }, { keys: [...ARROWS, "Enter"], does: does.place }, { keys: ["R"], does: l.rotate }, { keys: ["H"], does: l.hint }] }
    }
  }
}

const steps = ({ does }: ArcadePageCopy): GameControl[] => [{ keys: ARROWS, does: does.move }, { gesture: "swipe", does: does.move }]
/** The three games of a day, each by its own rule. */
export const dailyGuide = (games: readonly CraftedGame[], locale: string, copy: ArcadePageCopy): GameGuide => ({
  how: [...new Set(games.map(game => madeGuide(game, locale, copy).how))].join(" "), controls: steps(copy),
})

/** The same words the board shows while it is played. A campaign says each of its rules once. */
export function madeGuide(game: CraftedGame, locale: string, copy: ArcadePageCopy): GameGuide {
  if (game.version === 1) {
    const text = words(locale, game.board)
    return { how: text[game.mechanic], controls: [...steps(copy), ...game.mechanic === "avoid" ? [{ keys: ["Space"], does: text.wait }] : []] }
  }
  const text = wordsV2(locale)
  return { how: [...new Set(game.levels.map(level => text[level.mechanic]))].join(" "), controls: steps(copy) }
}
