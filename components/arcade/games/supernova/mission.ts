import type { ArcadeStage } from "../../api.ts"
import { restore, type NovaLog } from "./engine.ts"

type Saves = ArcadeStage["saves"]
type NovaSettlement = { flight: string; final: NovaLog }

// Only failed terminal writes survive a React remount, within this renderer.
// The exact V1 snapshot guards against replacing another window's newer game.
const pending = new Map<string, NovaSettlement>()
const failedPort = new WeakMap<Saves, NovaSettlement>()

export function openMission(key: string, saves: Saves) {
  const prior = pending.get(key)
  let raw: string | null
  try { raw = saves.read() }
  catch {
    // A failed host slot may refuse even reads until the game is reopened.
    raw = prior && failedPort.get(saves) === prior ? prior.flight : null
  }
  const recovered = prior && prior.flight === raw ? prior : undefined
  const initial = recovered?.final ?? restore(raw)
  let flight = initial.flying || recovered ? raw : null

  function write(port: Saves, log: NovaLog, terminal = false): boolean {
    const encoded = JSON.stringify(log)
    try { port.write(encoded) }
    catch {
      if (terminal && flight !== null) {
        const settlement = { flight, final: log }
        pending.set(key, settlement)
        failedPort.set(port, settlement)
      }
      return false
    }
    // A successful restart or new launch starts a distinct attempt, even
    // when the player deliberately repeats all angles from a previous round.
    pending.delete(key)
    flight = log.flying ? encoded : null
    return true
  }

  function retry(port: Saves) {
    if (!recovered || pending.get(key) !== recovered) return true
    return write(port, recovered.final, true)
  }
  return { initial, write, retry }
}
