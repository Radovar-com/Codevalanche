import type { GameSpec, CraftedStatus } from "./v1.ts"

export type LevelV2 = { mechanic:"push"|"portal"|"switch"; board:string[]; turns:number }
export type CraftedCampaign = Pick<GameSpec,"title"|"theme"|"avatar"|"colors"|"difficulty"> & {
  version:2
  levels:LevelV2[]
}
export type CraftedGame = GameSpec | CraftedCampaign

export type RunV2 = {
  level:number; cell:number; box:number; open:boolean; moves:string
  status:CraftedStatus; score:number; best:string[]; completed:number; total:number
}

export const exampleV2: CraftedCampaign = {
  version:2, title:"Nova", theme:"space", avatar:"fox",
  colors:["#18183A","#76DAC9","#FFCB68"], difficulty:2,
  levels:[
    {mechanic:"push",turns:12,board:[".......","..#..*.","..#....","...B...",".!.....","..@..#.","......."]},
    {mechanic:"portal",turns:15,board:["...#..*",".#.#.#.","..P#...","!..#P#.","...#...",".#.#.!.","@..#..."]},
    {mechanic:"switch",turns:23,board:["...#..*",".S.#.#.","...#.!.",".#.D...","...#.#.","!.##...","..@#..."]},
  ],
}

export const gameSchemaV2 = [
  "Return exactly one JSON object. No Markdown, scripts, URLs, external assets or extra keys.",
  "Seven top-level fields. This is a solved example of the format: "+JSON.stringify(exampleV2),
  "version is 2. title uses 1–52 letters, digits, spaces, apostrophes, hyphens, commas, dots or !.",
  "theme is forest, space or ocean. avatar is cat, fox or robot. difficulty is an integer 1, 2 or 3.",
  "colors is exactly three distinct #RRGGBB strings for background, accent and objective. Prefer strong contrast.",
  "levels is an array of 3 to 5 distinct playable levels. Use only mechanic, turns, board in each.",
  "Prefer one push, one portal and one switch, in that order. Design new paths and gradually increase difficulty.",
  "Each board is exactly 7 strings of 7 ASCII cells. Include exactly one @ start and one * goal. Use . floor, # solid wall and optionally up to 8 ! lethal spikes.",
  "Moves go one square up/down/left/right. turns is an integer from 3 to 60. Each solution needs at least 3 moves. Leave at least 3 spare turns.",
  "push: exactly one B crate and no P S D. Push it from behind onto * to win. No pulling or pushing into # ! or off board. Leave room behind each required push.",
  "portal: exactly two P portals and no B S D. Enter either portal to arrive instantly at the other. Reach * to win. A solid wall must separate @ from * with a P on each side.",
  "switch: exactly one S switch, one D door and no B P. Step on S to open D permanently, walk through D to reach *. Separate @ from * by an unbroken wall except the D, with S accessible from @.",
  "Check every row length, symbol count and winning route before replying. No repeated boards. Never include a solution, score or executable content.",
].join("\n")
