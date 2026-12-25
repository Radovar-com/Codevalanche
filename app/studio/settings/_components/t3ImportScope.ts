import {
  getCodevalancheLocalizationServerSnapshot,
  getCodevalancheLocalizationSnapshot,
} from "../../../../lib/localization/codevalancheLocalizationRuntime.ts"
import { readCodevalancheText } from "../../../../lib/localization/codevalancheTextLookup.ts"

export function t3ImportScope(sources: string): string {
  const snapshot = typeof window === "undefined"
    ? getCodevalancheLocalizationServerSnapshot()
    : getCodevalancheLocalizationSnapshot()
  return readCodevalancheText(snapshot.presentation.locale, "copy.importScope.t3").replace("{sources}", sources)
}
