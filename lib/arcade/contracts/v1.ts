export type GameSpec = {
  version: 1
  title: string
  mechanic: "collect" | "puzzle" | "avoid"
  theme: "forest" | "space" | "ocean"
  avatar: "cat" | "fox" | "robot"
  colors: [string, string, string]
  difficulty: 1 | 2 | 3
  board: string[]
  turns: number
}

export const examples: GameSpec[] = [
  {
    version: 1, title: "Luna", mechanic: "collect", theme: "forest", avatar: "cat",
    colors: ["#102d34","#64ebbe","#ffcf61"], difficulty: 1, turns: 22,
    board: ["..*..#.",".##..#.","...!.*.","#..@..#",".*..!..",".#..##.","...*..."],
  },
  {
    version: 1, title: "Orbit", mechanic: "puzzle", theme: "space", avatar: "robot",
    colors: ["#1e163b","#bd9aff","#8cfff3"], difficulty: 2, turns: 12,
    board: ["..*...E",".#..#..","...#...","..*...#","#..#...",".##..!.","@..*..."],
  },
  {
    version: 1, title: "Coral", mechanic: "avoid", theme: "ocean", avatar: "fox",
    colors: ["#132953","#55ccff","#ffdb76"], difficulty: 3, turns: 18,
    board: ["..#...*","...!.#.",".#.....","..#.!..","!...#..","..#..#.","@......"],
  },
]

export const gameSchema = [
  "Return exactly one JSON object. No Markdown, scripts, URLs, external assets or extra keys.",
  "Use these nine fields. " + JSON.stringify(examples[0]),
  "version is 1. title uses 1–52 letters, digits, spaces, apostrophes, hyphens, commas, dots or !.",
  "Choose mechanic collect, puzzle or avoid. Choose theme forest, space or ocean. Choose avatar cat, fox or robot.",
  "colors is exactly three distinct #RRGGBB values for background, accent and objective. Prefer strong contrast.",
  "difficulty is integer 1, 2 or 3. turns is an integer from 3 to 60. Include a solution within that budget, but do not output it.",
  "board is exactly 7 strings of 7 ASCII cells. One @ start, . floor, # wall, * objective, ! hazard (at most 8). No diagonal moves.",
  "collect: take all 1–5 stars in any order, one square per move. No E. Hazards are lethal.",
  "puzzle: slide until an edge or wall. Activate all 1–5 stars and reach the single E. An unlocked E stops the slide. Avoid every !.",
  "avoid: reach exactly one star, no E. Include 1–8 sentries !. Move one cell or wait a turn. At the end of each turn sentries fire to the walls.",
  "Danger on turn 1 and repeating: difficulty 1 horizontal / off / vertical / off, 2 horizontal / vertical, 3 horizontal / vertical / both.",
  "A hazardous landing loses even on the last move. Aim for a new, fair board that fits the player's idea.",
].join("\n")

export const actions = ["L","R","U","D","W"] as const
export type CraftedAction = typeof actions[number]
export type CraftedStatus = "playing" | "won" | "lost"
export type CraftedState = { cell: number; mask: number; moves: string; status: CraftedStatus; score: number }
export type CraftedFault = "size" | "json" | "shape" | "title" | "rules" | "colors" | "board" | "tiles" | "unsolved" | "save"
export class GameError extends Error {
  readonly code: CraftedFault
  constructor(code: CraftedFault) { super(code); this.code = code }
}
export type GraphNode = [cell:number, mask:number, status:CraftedStatus, points:number, edges:number[]]
