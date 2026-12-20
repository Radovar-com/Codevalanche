"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"

import {
  openCodevalancheProviderOfficialAction,
  type CodevalancheProviderOfficialActionFamily,
  type CodevalancheProviderOfficialActionKind,
} from "@/app/studio/settings/_components/codevalancheProviderOfficialActions"
import {
  translateCodevalancheSettings as settingsT,
  createCodevalancheSettingsMessage,
  translateCodevalancheSettingsMessage,
  type CodevalancheSettingsMessage,
} from "@/lib/localization/codevalancheSettingsLocalization"
import { AI_CONNECTION_CONTROL_CLASS, AI_CONNECTION_COPY_CLASS } from "./aiConnectionsPresentation"

export function CodevalancheProviderOfficialAction(input: {
  readonly familyId: CodevalancheProviderOfficialActionFamily
  readonly action?: CodevalancheProviderOfficialActionKind
  readonly label?: string
  readonly className?: string
}) {
  const [error, setError] = useState<CodevalancheSettingsMessage | null>(null)
  const action = input.action ?? "subscribe"
  const label = input.label ?? settingsT(action === "api_key_help" ? "settings.aiConnections.apiKeyHelp" : "settings.aiConnections.openOfficialSite")

  return (
    <div className={input.className ?? "min-w-0 space-y-2"}>
      <Button variant="outline" size="unstyled"
        type="button"
        onClick={() => {
          setError(null)
          void openCodevalancheProviderOfficialAction(input.familyId, action).then((result) => {
            if (!result.ok) setError(createCodevalancheSettingsMessage("settings.aiConnections.officialHelpOpenFailed", { error: result.error ?? "unknown" }))
          })
        }}
        className={AI_CONNECTION_CONTROL_CLASS + " max-w-full px-3 py-2"}
      >
        {label}
      </Button>
      {error ? <p role="alert" className={AI_CONNECTION_COPY_CLASS}>{/_unavailable$/u.test(String(error.values?.error ?? "")) // no official page for this provider, or no desktop bridge here: retrying cannot help
        ? settingsT("settings.providers.officialActionUnavailable")
        : translateCodevalancheSettingsMessage(error)}</p> : null}
    </div>
  )
}
