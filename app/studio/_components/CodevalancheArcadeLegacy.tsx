"use client"

import { ARCADE_NAME } from "@/lib/localization/arcade/names.ts"
import { useCallback, useState } from "react"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { COMPANION_GAME_IDS, readCompanionScore, recordCompanionRound, type CompanionGameId } from "@/lib/companion/companionScores"
import { getCodevalancheSessionSnapshot } from "@/lib/codevalanche/session/codevalancheSessionStore.ts"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { COMPANION_GAME_COMPONENTS, COMPANION_GAME_LABEL_KEYS, type CompanionGameFinish } from "./CodevalancheStudioCompanionGames"
import { useCodevalancheStudioCompanionPreference } from "./useCodevalancheStudioCompanionPreference"

// Mounted under the profile-keyed bridge. The five existing games keep their
// native per-pet record and never report attempts to Arcade's score store.
export default function CodevalancheArcadeLegacy({ paused, onWin }: { paused: boolean; onWin?: () => void }) {
  const { t } = useCodevalancheStudioLocalization()
  const [generation] = useState(() => getCodevalancheSessionSnapshot().sessionGeneration)
  const current = useCallback(() => {
    const view = getCodevalancheSessionSnapshot()
    return view.authorized && !view.isLoading && generation === view.sessionGeneration
  }, [generation])
  const { companion, ready, persistScores } = useCodevalancheStudioCompanionPreference(current)
  const [gameId, setGameId] = useState<CompanionGameId>("tictactoe")
  const { scores, petId } = companion
  const finish = useCallback((result: CompanionGameFinish) => {
    if (!current()) return
    persistScores(recordCompanionRound({ scores, petId, gameId, outcome: result.outcome, score: result.score }))
    if (result.outcome === "win") onWin?.()
  }, [current, scores, petId, gameId, persistScores, onWin])
  if (!ready) return <div role="status" aria-busy="true" />
  const Game = COMPANION_GAME_COMPONENTS[gameId]
  const record = readCompanionScore(scores, petId, gameId)
  return <div data-testid="arcade-legacy" inert={paused}
    className="flex min-w-0 flex-col items-center gap-2 p-2 text-[var(--ui-text-primary)]">
    <Select value={gameId} onValueChange={value => setGameId(value as CompanionGameId)}>
      <SelectTrigger className="w-full" aria-label={t("studio.companion.aria.play", { name: ARCADE_NAME })}><SelectValue /></SelectTrigger>
      <SelectContent>
        {COMPANION_GAME_IDS.map(id => <SelectItem key={id} value={id}>{t(COMPANION_GAME_LABEL_KEYS[id])}</SelectItem>)}
      </SelectContent>
    </Select>
    <Game key={JSON.stringify([petId,gameId])} paused={paused} onFinish={finish} />
    <p className="text-center text-platform-caption text-[var(--ui-text-secondary)]">
      {t("studio.companion.best", { value: record.best })} · {t("studio.companion.streak", { value: record.bestStreak })}
    </p>
  </div>
}
