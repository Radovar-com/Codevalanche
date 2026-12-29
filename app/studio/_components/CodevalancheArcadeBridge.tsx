"use client"

import { useMemo, useRef, type ComponentProps } from "react"
import Arcade, { type ArcadeAction } from "@/components/arcade/Arcade.tsx"
import type { ArcadePage } from "@/components/arcade/page.tsx"
import { hasComposerSecret } from "@/app/studio/_components/composerSecretText.ts"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useArcadeAgent } from "./CodevalancheArcadeAgent"
import { useArcadeCompanion } from "./CodevalancheArcadeCompanion"
import CodevalancheArcadeLegacy from "./CodevalancheArcadeLegacy"
import { useArcadeStudio } from "./codevalancheArcadeEntry.ts"
import { arcadePlaces } from "./codevalancheArcadePlaces.ts"
import { BoardFrame } from "./CodevalancheStudioBoardFrame"
import { closeCodevalancheStudioHomeBoard, returnToCodevalancheStudioHomeBoard } from "./codevalancheStudioHomeBoardsStore.ts"

const Frame = (props: ComponentProps<ArcadePage["Frame"]>) => <BoardFrame testId="board-arcade" {...props} />
const show = () => returnToCodevalancheStudioHomeBoard("arcade")

export default function CodevalancheArcadeBridge({ profileKey, board, presses, onClose, action }: {
  action?: ArcadeAction
  profileKey: string
  /** Whether Arcade's board is on screen, or null when this window has no boards. */
  board: boolean | null
  presses: number
  onClose: () => void
}) {
  const agent = useArcadeAgent()
  const companion = useArcadeCompanion()
  const studio = useArcadeStudio()
  const { translator } = useCodevalancheStudioLocalization()
  const made = useRef<string>(undefined)
  const places = useMemo(() => studio && arcadePlaces(studio, made), [studio])
  const page = useMemo<ArcadePage | undefined>(() => board === null ? undefined
    : { active: board, presses, show, leave: closeCodevalancheStudioHomeBoard, Frame }, [board, presses])
  // The chat warns before a key leaves the composer. A game idea never needs one: refuse it with the same words.
  const refuseIdea = (idea: string) => hasComposerSecret(idea) ? translator.t("studio.composer.secretWarning") : undefined
  return <Arcade {...agent} refuseIdea={refuseIdea} action={action} key={profileKey} profileKey={profileKey} locale={translator.locale} studio={{translate:translator.t,format:translator.formattingLocale}}
    page={page} places={places} libraryRequest={presses} legacy={CodevalancheArcadeLegacy} companion={companion} onClose={onClose} />
}
