import { ArcadeError } from "../../../lib/contracts/arcade/errors.ts"
import type { GameState, BloomLevel } from "./contract.ts"
import { SIZE } from "./contract.ts"
import { status } from "./engine.ts"

type MapSpec = readonly [
  ro: string,
  en: string,
  moves: number,
  par: number,
  seed: number,
  layout: string,
  collect?: readonly [color: number, count: number],
]

// Read each layout as seven rows. 'o' is a firefly, '#' is ice, '.' is a normal tile.
const campaign: readonly MapSpec[] = [
  // Poiana licuricilor
  ["Prima scânteie", "First Spark", 10, 4, 719, "......./......./..o.o../...o.../..o.o../......./......."],
  ["Aripi mici", "Little Wings", 8, 5, 10514, "......./......./.o...o./..o.o../...o.../......./......."],
  ["Pârâul", "The Brook", 9, 6, 11030, "......./.o...../..o..o./...oo../..o..../.o...../......."],
  ["Picături de rouă", "Dewdrops", 9, 6, 11553, "......./..o.o../......./.o.o.o./......./..o.o../......."],
  ["Ascunzișuri", "Hideaways", 9, 4, 12027, "......./o.....o/......./..ooo../......./o.....o/......."],
  ["Podul de frunze", "Leaf Bridge", 11, 5, 12571, "......./......./..ooo../.o...o./o.....o/..o.o../......."],
  ["Cercul de lumină", "Ring of Light", 10, 5, 13048, "......./..ooo../.o...o./.o...o./.o...o./..ooo../......."],
  ["Fluturele nopții", "Night Butterfly", 11, 5, 13573, "......./oo...oo/.oo.oo./...o.../.oo.oo./.o...o./......."],

  // Lacul de cristal
  ["Primul îngheț", "First Frost", 7, 4, 14085, "......./......./..###../...#.../..###../......./......."],
  ["Țurțuri", "Icicles", 8, 5, 14553, ".#...#./.#...#./.#.#.#./...#.../...#.../......./......."],
  ["Sub gheață", "Under the Ice", 10, 5, 15095, "......./......./.#####./......./..o.o../...o.../......."],
  ["Nuferi", "Water Lilies", 8, 4, 15547, "......./.##..#./.#..##./...o.../.##..#./.#..##./......."],
  ["Pragul de cristal", "Crystal Shelf", 9, 4, 16093, "......./o.....o/......./#######/......./o.....o/......."],
  ["Fulg de nea", "Snowflake", 10, 6, 16551, "...#.../.#.#.#./..###../###o###/..###../.#.#.#./...#..."],
  ["Oglinda lacului", "Mirror Lake", 10, 6, 17062, "o.....o/.o...o./..o.o../......./..#.#../.#...#./#.....#"],
  ["Aurora", "Northern Lights", 11, 6, 17628, ".o...o./.#...#./.#.o.#./.#.#.#./.#.#.#./.#.#.#./o..#..o"],

  // Livada fermecată
  ["Flori de foc", "Fire Blossoms", 8, 5, 18178, "......./......./......./......./......./......./.......", [0, 15]],
  ["Clopoței", "Bluebells", 9, 6, 18564, "......./..o.o../......./...o.../......./..o.o../.......", [2, 18]],
  ["Vița de jad", "Jade Vine", 9, 5, 19117, "......#/.....#./....#../...#.../..#..../.#...../#......", [1, 18]],
  ["Fructe de stea", "Star Fruit", 10, 6, 19582, "...o.../......./o.....o/......./..o.o../......./.o...o.", [3, 20]],
  ["Amurg violet", "Violet Dusk", 10, 6, 20072, "......./......./......./#.#.#.#/.#.#.#./#.#.#.#/.......", [4, 22]],
  ["Fântâna dorințelor", "Wishing Well", 10, 6, 20616, "......./..ooo../.o...o./.o...o./.o...o./..ooo../.......", [2, 22]],
  ["Cireșe gemene", "Twin Cherries", 10, 6, 21094, "...#.../..#.#../.#...#./......./oo...oo/oo...oo/.......", [0, 23]],
  ["Arborele de aur", "Golden Tree", 12, 8, 21632, "...o.../..o.o../.o.#.o./o.#o#.o/..###../...#.../..###..", [3, 26]],

  // Insulele plutitoare
  ["Insule gemene", "Twin Isles", 9, 7, 22138, "......./oo...##/oo...##/......./##...oo/##...oo/......."],
  ["Curenți de aer", "Air Currents", 9, 6, 22613, "...#.../..#..../.#...o./#...o.#/.o...#./....#../...#...", [1, 24]],
  ["Pasarela", "Skywalk", 9, 6, 23194, "...o.../...o.../...o.../###o###/...o.../...o.../...o...", [4, 22]],
  ["Cascada inversă", "Reverse Falls", 9, 7, 23639, "o..#..o/#..#..#/.#.#.#./..###../...#.../...#.../...o...", [2, 26]],
  ["Cuiburi", "Nests", 10, 8, 24151, "......./.o...o./###.###/......./..o.o../.#####./.......", [0, 27]],
  ["Lanțul de nori", "Cloud Chain", 11, 7, 24673, ".#...#./#o#.#o#/.#.#.#./..#o#../.#.#.#./#o#.#o#/.#...#."],
  ["Ochiul furtunii", "Eye of the Storm", 11, 9, 25112, "..###../.#...#./#.ooo.#/#.o.o.#/#.ooo.#/.#...#./..###..", [1, 28]],
  ["Corabia cerului", "Sky Ship", 12, 10, 25674, "...o.../...#o../...##o./...###o/......./o#####o/.ooooo.", [3, 31]],

  // Grădina astrală
  ["Prima cometă", "First Comet", 10, 7, 26118, ".....oo/.....oo/....#../...#.../..#..#./.#..#../#..#...", [4, 26]],
  ["Fazele lunii", "Moon Phases", 11, 7, 26624, ".##.oo./.#...o./#.....o/#.....o/#.....o/.#...o./.##.oo.", [3, 29]],
  ["Magnetism", "Magnetism", 11, 7, 27141, "##...oo/##...oo/......./..ooo../......./oo...##/oo...##", [0, 31]],
  ["Cer de vară", "Summer Sky", 12, 9, 27716, "o..o..o/.#...#./..#.#../...o.../..#.#../.#...#./o..o..o", [2, 33]],
  ["Eclipsa", "Eclipse", 13, 11, 28194, "..###../.#.o.#./#..o..#/#.ooo.#/#..o..#/.#.o.#./..###..", [4, 34]],
  ["Nebuloasa", "The Nebula", 12, 10, 28635, "###.ooo/#.....o/#.###.o/..#o#../o.###.#/o.....#/ooo.###", [1, 33]],
  ["Ultima dorință", "Last Wish", 12, 10, 29139, "o.....o/.#.#.#./..#o#../.oo#oo./..#o#../.#.#.#./o.....o", [0, 35]],
  ["Inima grădinii", "Heart of the Garden", 15, 10, 29646, ".oo.oo./o##o##o/o#####o/.o###o./..o#o../...o.../.......", [3, 40]],
]

// One motif per weekday. The other seven weeks use a different orientation and board.
// Only these 56 individually replayed combinations are offered as daily challenges.
const weekly: readonly MapSpec[] = [
  ["Stropi de lumină", "Light Drops", 10, 7, 30149, "...o.../.#..o../..#..o./...#.../.o..#../..o..#./...o...", [0, 16]],
  ["Arc de gheață", "Frozen Arch", 10, 7, 30666, "......./..###../.#...#./#..o..#/#.....#/..o.o../.......", [2, 16]],
  ["Miere sălbatică", "Wild Honey", 9, 6, 31170, "......./..#.#../.#o#o#./..#o#../.#o#o#./..#.#../.......", [3, 18]],
  ["Printre frunze", "Through the Leaves", 10, 7, 31652, "....##./...#..#/..#.o.#/.#.o.#./.#..#../..##.../o.....o", [1, 17]],
  ["Picnic pe nori", "Cloud Picnic", 10, 7, 32176, "......./...oo../..o..o./.o....o/#######/......./.o...o.", [4, 19]],
  ["Ploaie de stele", "Meteor Shower", 11, 7, 32674, "o..#..o/.o..#../..o..#./#.oo..#/..#..o./...#..o/....#..", [3, 21]],
  ["Soare răsare", "Sunrise", 10, 7, 33164, "...o.../.o...o./......./..###../.#...#./#..o..#/.......", [0, 17]],
]

const extraWeeks = [
  [33653, 34195, 34680, 35194, 35689, 36207, 36679],
  [37201, 37698, 38185, 38699, 39222, 39717, 40205],
  [40693, 41212, 41725, 42224, 42717, 43224, 43751],
  [44249, 44741, 45259, 45724, 46237, 46768, 47232],
  [47776, 48271, 48757, 49281, 49751, 50279, 50760],
  [51295, 51762, 52269, 52800, 53307, 53797, 54272],
  [54781, 55302, 55811, 56313, 56786, 57303, 57813],
]

function project(spec: MapSpec, id: number, seed: number, orientation = 0): BloomLevel {
  const [name, , moves, par, , map, pickup] = spec
  const flies: number[] = []
  const ice: number[] = []
  const cells = map.replaceAll("/", "")
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] === ".") continue
    let x = i % SIZE
    let y = Math.floor(i / SIZE)
    if (orientation >= 4) x = SIZE - 1 - x
    for (let r = 0; r < orientation % 4; r++) [x, y] = [SIZE - 1 - y, x]
    const positions = cells[i] === "o" ? flies : ice
    positions.push(y * SIZE + x)
  }
  const collect = pickup ? { color: (pickup[0] + orientation) % 5, count: pickup[1] } : null
  return { id, name, moves, par, seed, flies, ice, collect }
}

export const levels: BloomLevel[] = campaign.map((spec, i) => project(spec, i + 1, spec[4]))

// Receives a calendar date chosen by the host. A day is the same puzzle in any time zone.
function daySlot(isoDate: string): number {
  const midnight = new Date(isoDate + "T00:00:00Z")
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(isoDate) ||
      !Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== isoDate) {
    throw new ArcadeError("bad_day")
  }
  const daysSinceMonday = midnight.getTime() / 86_400_000 + 3
  const cycle = weekly.length * (1 + extraWeeks.length)
  return ((daysSinceMonday % cycle) + cycle) % cycle
}

export function dailyLevel(isoDate: string): BloomLevel {
  const slot = daySlot(isoDate)
  const day = slot % weekly.length
  const week = Math.floor(slot / weekly.length)
  const spec = weekly[day]!
  return project(spec, 0, week === 0 ? spec[4] : extraWeeks[week - 1]![day]!, week)
}

export function dailyNameEn(isoDate: string): string {
  return weekly[daySlot(isoDate) % weekly.length]![1]
}

/** Free companion activations and invalid swaps never cost a star. */
export function starsFor(level: BloomLevel, state: GameState): number {
  if (status(state) !== "won") return 0
  const spent = level.moves - state.moves
  if (spent <= level.par) return 3
  return spent <= Math.floor((level.par + level.moves) / 2) ? 2 : 1
}
