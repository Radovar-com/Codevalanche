"use client"

import { useRef } from "react"
import { Card } from "@/components/ui/card"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { CodevalancheStudioUiStatePicker } from "../../_components/CodevalancheStudioUiStatePicker"

const recipes = [
  { id: "native-39", title: "studio.componentCopy.resetPosition", initiallyOpen: true, initialPosition: { left: 12, top: 12 } },
  { id: "native-40", title: "studio.componentCopy.closePicker", initiallyOpen: true },
  { id: "native-41", title: "studio.componentCopy.drag", initiallyOpen: false },
  { id: "native-42", title: "studio.componentCopy.realState", initiallyOpen: true },
] as const

function PickerExample({ recipe }: { recipe: typeof recipes[number] }) {
  const { t } = useCodevalancheStudioLocalization()
  const boundary = useRef<HTMLDivElement>(null)
  return <Card id={recipe.id} data-vitrina-example="CodevalancheStudioUiStatePicker" className="grid min-w-0 gap-3 p-4">
    <h3 data-vitrina-example-title className="text-platform-label font-semibold">{t(recipe.title)}</h3>
    <div ref={boundary} className="relative h-56 min-w-0 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)] [--cv-size-ui-state-picker-max-h:10rem] [--cv-size-ui-state-picker-w:min(300px,100%)]">
      <CodevalancheStudioUiStatePicker preview={{
        boundary,
        initiallyOpen: recipe.initiallyOpen,
        initialPosition: "initialPosition" in recipe ? recipe.initialPosition : undefined,
        cases: [{ caseId: "failed", label: t("studio.runPlan.failed"), covers: t("studio.message.alert.warning") }],
      }} />
    </div>
  </Card>
}

export function CodevalancheVitrinaNativeDiagnostics() {
  return <div className="grid min-w-0 gap-3 xl:grid-cols-2">
    {recipes.map(recipe => <PickerExample key={recipe.id} recipe={recipe} />)}
  </div>
}
