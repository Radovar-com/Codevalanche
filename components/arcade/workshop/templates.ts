import { examples, type GameSpec } from "../../../lib/arcade/contracts/v1.ts"
import { exampleV2, type CraftedCampaign, type CraftedGame } from "../../../lib/arcade/contracts/v2.ts"
import type { ArcadeShell } from "../../../lib/localization/arcade/shell/en.ts"
import { turnBoard } from "./boardTurn.ts"
import { parseAnyGame } from "./engine.ts"

/** The six games a person can start from. The first three are one board, the others are campaigns. */
export const templateIds = ["stars", "slide", "beams", "crate", "portal", "door"] as const
export type ArcadeGamePattern = typeof templateIds[number]
export type ArcadePageCopy = ArcadeShell["page"]
export type ArcadeBrief = Pick<GameSpec, "title" | "theme" | "avatar" | "difficulty"> & {
  template: ArcadeGamePattern
  own: boolean
  idea: string
  /** Which of the turned boards the preview shows. */
  variant: number
}

export const worlds = ["forest", "space", "ocean"] as const satisfies readonly GameSpec["theme"][]
export const heroes = ["cat", "fox", "robot"] as const satisfies readonly GameSpec["avatar"][]
const looks = {
  stars: ["forest", "cat"], slide: ["space", "robot"], beams: ["ocean", "fox"],
  crate: ["forest", "robot"], portal: ["space", "fox"], door: ["ocean", "cat"],
} as const satisfies Record<ArcadeGamePattern, readonly [GameSpec["theme"], GameSpec["avatar"]]>

export const isCampaign = (id: ArcadeGamePattern) => templateIds.indexOf(id) > 2
/** What the person may still add in their own words, so that the whole request stays inside the limit. */
export const extraLimit = 240
export const ownLimit = 400
const requestLimit = 600

export function startBrief(template: ArcadeGamePattern, own = false): ArcadeBrief {
  const [theme, avatar] = looks[template]
  return { template, own, title: "", theme, avatar, difficulty: 1, idea: "", variant: 0 }
}

// Kept while the window is open, never on disk: leaving Arcade for another page must not lose what was typed.
let unsent: { owner: string; brief: ArcadeBrief } | undefined
const written = (brief: ArcadeBrief | undefined) => brief && (brief.idea.trim() || brief.title.trim()) ? brief : undefined
export const readUnsentBrief = (owner: string) => unsent?.owner === owner ? unsent.brief : undefined
/** What the person wrote for a game not sent yet. Nothing written keeps nothing. */
export function keepUnsentBrief(owner: string, brief: ArcadeBrief | undefined) {
  const kept = written(brief)
  if (kept) unsent = { owner, brief: kept }
  else if (unsent?.owner === owner) unsent = undefined
  return kept
}

function valid(spec: CraftedGame) {
  try { return parseAnyGame(JSON.stringify(spec)) } catch { return null }
}
function turned(board: readonly string[], variant: number) {
  let rows = [...board]
  for (let i = 0; i < variant % 4; i++) rows = turnBoard(rows, "rotate")
  return variant % 8 > 3 ? turnBoard(rows, "flip") : rows
}

/** A real board for these choices. The game's own rules check that it can be won. */
export function previewGame(brief: ArcadeBrief): CraftedGame {
  const { template, theme, avatar, difficulty, variant } = brief
  const colors = examples[worlds.indexOf(theme)].colors
  const at = templateIds.indexOf(template)
  const spare = difficulty === 1 ? 6 : difficulty === 2 ? 2 : 0
  if (!isCampaign(template)) {
    const base = examples[at]
    const look = { title: base.title, theme, avatar, colors, difficulty }
    for (const extra of [spare, 12, 24]) for (let k = 0; k < 8; k++) {
      const game = valid({ ...base, ...look, turns: base.turns + extra, board: turned(base.board, variant + k) })
      if (game) return game
    }
    return { ...base, theme, avatar, colors }
  }
  const base = exampleV2.levels[at - 3]
  const levels = [0, 1, 6].map((n, i) => ({ ...base, board: turned(base.board, variant + n), turns: base.turns + spare + 2 - i }))
  const campaign: CraftedCampaign = { version: 2, title: exampleV2.title, theme, avatar, colors, difficulty, levels }
  return valid(campaign) ?? { ...exampleV2, theme, avatar, colors }
}

export const briefTitle = (brief: ArcadeBrief, copy: ArcadePageCopy) =>
  brief.title.trim() || (brief.own ? copy.myGame : copy.templates[brief.template][0])

/** The one message sent to the agent, in the person's language. The rules of the game format are added after it. */
export function briefText(brief: ArcadeBrief, copy: ArcadePageCopy): string {
  const [name, text] = copy.templates[brief.template]
  const idea = brief.idea.trim()
  return [
    brief.own ? idea : `${name}. ${text}`,
    `${copy.name}: ${briefTitle(brief, copy)}.`,
    `${copy.world}: ${copy.worlds[brief.theme]}.`,
    `${copy.hero}: ${copy.heroes[brief.avatar]}.`,
    `${copy.difficulty}: ${copy.levels[brief.difficulty - 1]}.`,
    brief.own ? "" : idea,
  ].filter(Boolean).join(" ").slice(0, requestLimit)
}

const plain = (value: string, locale: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase(locale)
/** Words long enough to mean something, cut to the part that inflection usually leaves alone. */
const stems = (value: string, locale: string) => plain(value, locale).split(/[^\p{L}\p{N}]+/u)
  .filter(word => word.length > 3 || /[^\p{ASCII}]/u.test(word) && word.length > 1).map(word => word.slice(0, 5))

/**
 * What the person's own words already say, read with the names on screen in
 * their language. No word list for any one language.
 */
export function readIdea(idea: string, copy: ArcadePageCopy, locale: string): Partial<ArcadeBrief> {
  const said = new Set(stems(idea, locale))
  const short = new Set(plain(idea, locale).split(/[^\p{L}\p{N}]+/u))
  const names = (value: string) => stems(value, locale).some(stem => said.has(stem)) || short.has(plain(value, locale))
  const theme = worlds.find(world => names(copy.worlds[world]))
  const avatar = heroes.find(hero => names(copy.heroes[hero]))
  let template: ArcadeGamePattern = "stars", most = 0
  for (const id of templateIds) {
    const [name, text] = copy.templates[id]
    const score = stems(name, locale).filter(stem => said.has(stem)).length * 3
      + new Set(stems(text, locale).filter(stem => said.has(stem))).size
    if (score > most) { most = score; template = id }
  }
  return { template, ...(theme ? { theme } : {}), ...(avatar ? { avatar } : {}) }
}
