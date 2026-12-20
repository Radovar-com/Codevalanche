"use client"

import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { vitrinaNativeControlsCopy } from "@/lib/localization/codevalancheVitrinaNativeControlsCopy"
import { CodevalancheVitrinaNativeAppearance } from "./CodevalancheVitrinaNativeAppearance"
import { CodevalancheVitrinaNativeCompanion } from "./CodevalancheVitrinaNativeCompanion"
import { CodevalancheVitrinaNativeDiagnostics } from "./CodevalancheVitrinaNativeDiagnostics"
import {
  CodevalancheVitrinaAttachmentChoice,
  CodevalancheVitrinaCommandPalette,
  CodevalancheVitrinaPromptTimeline,
  CodevalancheVitrinaSlashOption,
} from "./CodevalancheVitrinaNativeNavigation"

export function CodevalancheVitrinaNativeControls() {
  const { translator } = useCodevalancheStudioLocalization()
  const copy = vitrinaNativeControlsCopy(translator.locale)
  return <section id="specialized-controls" aria-labelledby="vitrina-specialized-controls-title" className="grid gap-4">
    <header className="grid gap-1">
      <h2 id="vitrina-specialized-controls-title" className="text-platform-title font-semibold">{copy.title}</h2>
      <p className="text-platform-caption text-[var(--cv-fg-muted)]">{copy.description}</p>
    </header>
    <div className="grid min-w-0 items-start gap-3 xl:grid-cols-2">
      <CodevalancheVitrinaAttachmentChoice />
      <CodevalancheVitrinaPromptTimeline />
      <CodevalancheVitrinaSlashOption />
      <CodevalancheVitrinaCommandPalette />
    </div>
    <CodevalancheVitrinaNativeDiagnostics />
    <CodevalancheVitrinaNativeAppearance />
    <CodevalancheVitrinaNativeCompanion />
  </section>
}
