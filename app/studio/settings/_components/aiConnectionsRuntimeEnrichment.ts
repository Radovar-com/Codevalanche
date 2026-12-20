import { verifyCodevalancheDesktopCliUpdateRouteDerivation, type CodevalancheDesktopCliQualification } from "../../../../lib/desktop/codevalancheDesktopCliQualification.ts"
import type { CodevalancheDesktopRuntimeInventory, CodevalancheDesktopRuntimeInventoryCli } from "../../../../lib/desktop/codevalancheDesktopRuntimeInventory.ts"

const updateFields = ["update", "qualifiedTarget", "installableNewer", "recommendation", "updateRunnable"] as const
type Row = CodevalancheDesktopCliQualification & Partial<Pick<CodevalancheDesktopRuntimeInventoryCli, typeof updateFields[number]>>
const routeValue = (value: unknown) => JSON.stringify(value, (_key, item: unknown) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : item)

/** Qualification owns current core fields; inventory owns update evidence for the exact same route only. */
export function mergeAiConnectionsRuntimeClis(qualification: readonly CodevalancheDesktopCliQualification[] | null | undefined,
  inventory: CodevalancheDesktopRuntimeInventory | null | undefined): readonly Row[] {
  const enriched = inventory?.providers.flatMap(provider => provider.cli ? [provider.cli] : []) ?? []
  return (qualification ?? enriched).map(raw => {
    const core: Row = { ...raw }
    for (const key of updateFields) Reflect.deleteProperty(core, key)
    const current = enriched.find(row => row.cliId === raw.cliId && row.executablePath === raw.executablePath
      && row.detectedVersion === raw.detectedVersion && row.signInExecutablePath === raw.signInExecutablePath
      && verifyCodevalancheDesktopCliUpdateRouteDerivation(raw.updateRoute) && verifyCodevalancheDesktopCliUpdateRouteDerivation(row.updateRoute)
      && routeValue(row.updateRoute) === routeValue(raw.updateRoute))
    if (current) for (const key of updateFields) if (Object.hasOwn(current, key)) Object.assign(core, { [key]: current[key] })
    return core
  })
}
