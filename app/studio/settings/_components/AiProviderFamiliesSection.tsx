"use client"

import { AiConnectionsSettings } from "./AiConnectionsSettings"
import type { AiConnectionsSettingsProps } from "./aiConnectionsSettingsTypes"
export type { AiProviderFamiliesSectionProviderSave } from "./aiConnectionsSettingsTypes"

/** Existing lazy Settings entry point, now composed from the configured-instance centre. */
export function AiProviderFamiliesSection(input: AiConnectionsSettingsProps) {
  return <AiConnectionsSettings {...input} />
}
