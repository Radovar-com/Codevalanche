import type { ArcadeGamePattern } from "../../../components/arcade/workshop/templates.ts"
import type { MixPlatform } from "../../../lib/desktop/video/model.ts"
import type { CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocaleKeys.ts"
import { CODEVALANCHE_STUDIO_PROJECT_KIND_TOOLS, CODEVALANCHE_STUDIO_PROJECT_TOOLS, type CodevalancheStudioProjectPurpose, type CodevalancheStudioProjectTool } from "./codevalancheStudioProjectKind.ts"

/** Formats keep the names their own apps use, in every language. */
export const NEW_PROJECT_FORMATS = {
  tiktok: { name: "TikTok", ratio: "9:16" },
  reels: { name: "Reels", ratio: "9:16" },
  shorts: { name: "Shorts", ratio: "9:16" },
  youtube: { name: "YouTube", ratio: "16:9" },
} as const satisfies Record<MixPlatform, { name: string; ratio: string }>

type NewProjectPage = "website" | "webApp" | "script" | "plan" | "report" | "guide"
export type NewProjectIdea = NewProjectPage | MixPlatform | ArcadeGamePattern

/** The places to start from. None is needed: a name is enough. */
export const NEW_PROJECT_IDEAS: Readonly<Record<CodevalancheStudioProjectPurpose, readonly NewProjectIdea[]>> = {
  code: ["website", "webApp", "script"],
  video: ["tiktok", "reels", "shorts", "youtube"],
  game: ["stars", "slide", "beams", "crate", "portal", "door"],
  document: ["plan", "report", "guide"],
  empty: [],
}

/** What is already chosen when the window opens from a place that knows it. */
export type NewProjectChoice = { kind: CodevalancheStudioProjectPurpose; idea: NewProjectIdea | null }
export const isNewProjectFormat = (idea: NewProjectIdea | null): idea is MixPlatform => !!idea && idea in NEW_PROJECT_FORMATS
export const isNewProjectTemplate = (idea: NewProjectIdea | null): idea is ArcadeGamePattern =>
  !!idea && NEW_PROJECT_IDEAS.game.includes(idea)
export const isNewProjectPage = (idea: NewProjectIdea | null): idea is NewProjectPage =>
  !!idea && !isNewProjectFormat(idea) && !isNewProjectTemplate(idea)

export function newProjectTools(kind: CodevalancheStudioProjectPurpose, added: readonly CodevalancheStudioProjectTool[]) {
  return kind === "empty" ? CODEVALANCHE_STUDIO_PROJECT_TOOLS.filter(tool => tool === "files" || added.includes(tool)) : CODEVALANCHE_STUDIO_PROJECT_KIND_TOOLS[kind]
}

type Guess = { kind: CodevalancheStudioProjectPurpose; idea: NewProjectIdea | null }
const guess = (kind: CodevalancheStudioProjectPurpose, idea: NewProjectIdea | null = null): Guess => ({ kind, idea })
/** Words of computer talk that many languages borrow. The window's own words, in its language, are added to them. */
const SAID: readonly [string, Guess][] = [
  ["tiktok tiktoks", guess("video", "tiktok")], ["reel reels", guess("video", "reels")], ["short shorts", guess("video", "shorts")], ["youtube vlog vlogs", guess("video", "youtube")],
  ["video videos clip clips trailer trailers teaser teasers movie movies film films montage", guess("video")],
  ["game games arcade", guess("game")], ["puzzle maze", guess("game", "slide")],
  ["plan plans planning roadmap", guess("document", "plan")], ["report reports analysis", guess("document", "report")], ["guide guides manual handbook", guess("document", "guide")],
  ["notes doc docs document documents letter essay article", guess("document")],
  ["website websites site sites shop store blog portfolio landing", guess("code", "website")], ["app apps dashboard tracker", guess("code", "webApp")], ["script scripts bot bots cli", guess("code", "script")],
]
const folded = (word: string) => word.normalize("NFKC").toLocaleLowerCase()

/**
 * What the name already says, read here and now, without an agent. The last
 * word that says something wins: a "game plan" is a plan.
 */
export function readNewProjectName(name: string, t: (key: CodevalancheStudioLocaleKey) => string): (Guess & { word: string }) | null {
  const known = new Map(SAID.flatMap(([words, value]) => words.split(" ").map(word => [word, value] as const)))
  for (const kind of ["code", "video", "game", "document"] as const) {
    known.set(folded(t(`studio.newProject.kind.${kind}`)), guess(kind))
    for (const idea of NEW_PROJECT_IDEAS[kind]) if (isNewProjectPage(idea)) known.set(folded(t(`studio.newProject.idea.${idea}`)), guess(kind, idea))
  }
  let found: (Guess & { word: string }) | null = null
  for (const word of name.split(/[^\p{L}\p{M}\p{N}]+/u)) {
    const said = word && known.get(folded(word))
    if (said) found = { ...said, word }
  }
  return found
}
