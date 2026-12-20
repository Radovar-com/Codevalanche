import { CODEVALANCHE_HARNESS_IDS } from "../../ai/codevalancheHarnessRegistry.ts"
import { hasCodevalancheNativePermissionSelection } from "../../ai/codevalancheNativePermission.ts"

/** Permission eligibility only; exact model/account binding is checked separately. */
export function hasCodevalancheDesktopAutomationPermission(
  harnessId: string | null | undefined,
  nativePermission: unknown,
): boolean {
  // Legacy missing/unknown bindings stay disabled rather than gaining an exemption.
  return CODEVALANCHE_HARNESS_IDS.some(id => id === harnessId)
    && hasCodevalancheNativePermissionSelection(harnessId, nativePermission)
}
