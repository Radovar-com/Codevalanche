// The first five clearings have 12 cards, then 16, then 20.
export const limits = [13, 12, 11, 10, 9, 16, 15, 14, 13, 12, 20, 19, 18, 17, 15]
export const pairs = (level: number) => 6 + 2 * Math.floor(level / 5)
export const guide = -1
export const gold = 0

type MemoryRound = {
  level: number
  deck: number[]
  history: number[]
  matched: number[]
  open: number[]
  guided: boolean
  tries: number
  streak: number
  score: number
}
export type MemoryProgress = { round: MemoryRound; best: number[] }
function shuffle(list: number[], random: () => number) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const value = list[i]
    list[i] = list[j]
    list[j] = value
  }
  return list
}
function deal(level: number, deck: number[]): MemoryRound {
  return { level, deck, history: [], matched: [], open: [], guided: false, tries: limits[level], streak: 0, score: 0 }
}
export function start(level = 0, random = Math.random) {
  const symbols = shuffle(Array.from({ length: 9 }, (_, i) => i + 1), random).slice(0, pairs(level) - 1)
  symbols.push(gold)
  return deal(level, shuffle([...symbols, ...symbols], random))
}
export const won = (r: MemoryRound) => r.matched.length === r.deck.length
export const done = (r: MemoryRound) => !r.tries || won(r)
const twin = (r: MemoryRound) => r.deck.findIndex((v, i) => v === r.deck[r.open[0]] && i !== r.open[0])

// A miss stays visible until the player's next selection, including across pauses.
// The guide is a single free match. Only a natural match can build a streak.
function play(r: MemoryRound, input: number): MemoryRound {
  if (done(r)) return r
  const history = [...r.history, input]
  const help = input === guide
  if (help && (r.guided || r.open.length !== 1)) return r
  const i = help ? twin(r) : input
  if (!Number.isInteger(i) || i < 0 || i >= r.deck.length || r.matched.includes(i)) return r
  if (r.open.length !== 1) return { ...r, history, open: [i] }
  const first = r.open[0]
  if (first === i) return r
  if (r.deck[first] !== r.deck[i]) return { ...r, history, open: [first, i], tries: r.tries - 1, streak: 0 }
  const streak = help ? 0 : r.streak + 1
  const matched = [...r.matched, first, i]
  const tries = r.tries - (help ? 0 : 1) + (r.deck[i] === gold ? 2 : 0)
  const bonus = matched.length === r.deck.length ? tries * 25 + (r.level + 1) * 50 : 0
  return {
    ...r, matched, history, tries, streak, open: [], guided: r.guided || help,
    score: r.score + (help ? 50 : 100 + (streak - 1) * 20) + bonus
  }
}
export function advance(p: MemoryProgress, input: number): MemoryProgress {
  const round = play(p.round, input)
  if (round === p.round) return p
  const best = p.best.slice()
  if (won(round)) best[round.level] = Math.max(best[round.level] ?? 0, round.score)
  return { round, best }
}
function validDeck(deck: unknown, level: number): deck is number[] {
  return Array.isArray(deck) && deck.length === 2 * pairs(level) && deck.includes(gold) &&
    deck.every(v => Number.isInteger(v) && v >= 0 && v <= 9 && deck.filter(x => x === v).length === 2)
}
export function restore(raw: string | null, random = Math.random): MemoryProgress {
  const best: number[] = []
  const opening = () => ({ round: start(Math.min(best.length, limits.length - 1), random), best })
  try {
    const data = JSON.parse(raw ?? "null")
    if (Array.isArray(data?.best)) {
      for (const n of data.best.slice(0, limits.length)) {
        const count = pairs(best.length)
        const max = count * 100 + count * (count - 1) * 10 + (limits[best.length] - count + 2) * 25 + (best.length + 1) * 50
        if (!Number.isInteger(n) || n < count * 100 - 50 + (best.length + 1) * 50 || n > max || n % 5) break
        best.push(n)
      }
    }
    const { level, deck, history } = data?.round ?? {}
    if (Number.isInteger(level) && level >= 0 && level <= best.length && level < limits.length &&
        validDeck(deck, level) && Array.isArray(history) && history.length <= 2 * (limits[level] + 3)) {
      let round = deal(level, deck)
      for (const input of history) {
        const next = play(round, input)
        if (next === round) return { round: start(level, random), best }
        round = next
      }
      if (!won(round) || best[level] >= round.score) return { round, best }
    }
    return opening()
  } catch {
    // Corrupt storage keeps the records that were already checked.
    return opening()
  }
}
