"use client"

import { useState, type ReactNode } from "react"

import { CodevalancheStudioCompanionGallery } from "@/app/studio/_components/CodevalancheStudioCompanionGallery"
import { CompanionCatchTheBugGame, CompanionMemoryGame, CompanionRockPaperScissorsGame, CompanionTicTacToeGame, COMPANION_GAME_LABEL_KEYS } from "@/app/studio/_components/CodevalancheStudioCompanionGames"
import { CodevalancheStudioCompanionPet } from "@/app/studio/_components/CodevalancheStudioCompanionPet"
import { Card } from "@/components/ui/card"
import { createDefaultCodevalancheDesktopCompanionSettings } from "@/lib/contracts/settings/codevalancheDesktopCompanionSettingsContract.ts"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"

const finishInPlace = () => {}

function CompanionExample({ id, title, component, wide, children }: {
  id: string
  title: string
  component: string
  wide?: boolean
  children: ReactNode
}) {
  return <Card id={id} data-testid={id} data-vitrina-example={component}
    className={`grid min-w-0 content-start gap-3 scroll-mt-[var(--vitrina-anchor-inset,var(--cv-control-lg))] ${wide ? "sm:col-span-2" : ""}`}>
    <h3 className="text-platform-label font-semibold" data-vitrina-example-title>{title}</h3>
    {children}
  </Card>
}

export function CodevalancheVitrinaNativeCompanion() {
  const { t } = useCodevalancheStudioLocalization()
  const [companion, setCompanion] = useState(createDefaultCodevalancheDesktopCompanionSettings)
  const [movementArea, setMovementArea] = useState<HTMLDivElement | null>(null)

  return <div className="grid min-w-0 gap-3 sm:grid-cols-2">
    <CompanionExample id="native-62" title={settingsT("settings.companion.galleryLabel")} component="CodevalancheStudioCompanionGallery" wide>
      <CodevalancheStudioCompanionGallery selectedPetId={companion.petId} customSprite={null} customGeometry={null}
        onSelect={petId => setCompanion(current => ({ ...current, petId }))} />
    </CompanionExample>
    <CompanionExample id="native-63" title={t(COMPANION_GAME_LABEL_KEYS.tictactoe)} component="CompanionTicTacToeGame">
      <CompanionTicTacToeGame paused={false} onFinish={finishInPlace} />
    </CompanionExample>
    <CompanionExample id="native-64" title={t(COMPANION_GAME_LABEL_KEYS.rps)} component="CompanionRockPaperScissorsGame">
      <CompanionRockPaperScissorsGame paused={false} onFinish={finishInPlace} />
    </CompanionExample>
    <CompanionExample id="native-65" title={t(COMPANION_GAME_LABEL_KEYS.memory)} component="CompanionMemoryGame">
      <CompanionMemoryGame paused={false} onFinish={finishInPlace} />
    </CompanionExample>
    <CompanionExample id="native-66" title={t(COMPANION_GAME_LABEL_KEYS.bug)} component="CompanionCatchTheBugGame">
      <CompanionCatchTheBugGame paused={false} onFinish={finishInPlace} />
    </CompanionExample>
    <CompanionExample id="native-67" title={settingsT("settings.companion.title")} component="CodevalancheStudioCompanionPet" wide>
      <div ref={setMovementArea} data-testid="vitrina-companion-movement-area"
        className="relative h-56 rounded-[var(--cv-radius-control)] bg-[var(--cv-surface-raised)] ring-1 ring-inset ring-[var(--cv-border-subtle)]">
        <div className="absolute inset-x-0 bottom-10 border-t border-[var(--cv-border-subtle)]">
          {movementArea && <CodevalancheStudioCompanionPet companion={companion} isRunningAgent={false} status="idle" movementArea={movementArea}
            onPositionChange={position => setCompanion(current => ({ ...current, position }))}
            onPersistScores={scores => setCompanion(current => ({ ...current, scores }))} />}
        </div>
      </div>
    </CompanionExample>
  </div>
}
