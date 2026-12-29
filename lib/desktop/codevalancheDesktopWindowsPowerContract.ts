import type { desktopPowerStatus } from "../generated/contracts/desktop-host/index.ts"

type PowerStatus = NonNullable<Extract<ReturnType<typeof desktopPowerStatus>, { ok: true }>["status"]>

/**
 * The three sentences the product is allowed to show for lid-close policy, as
 * keys. Copy lives in the string resources; this is the decision.
 */
const CODEVALANCHE_DESKTOP_LID_POLICY_DISPLAY_KEYS = [
  "power.lid.sleep",
  "power.lid.doNothing",
  "power.lid.unreadable",
] as const

export type CodevalancheDesktopLidPolicyDisplayKey =
  (typeof CODEVALANCHE_DESKTOP_LID_POLICY_DISPLAY_KEYS)[number]

/**
 * Projects a read lid action onto the three sentences.
 *
 * Hibernate and shut-down fold into the "tasks will pause" branch rather than
 * into "could not be read", because that branch is about the CONSEQUENCE and the
 * consequence is identical: the run stops. Reporting a read policy as unreadable
 * would be the actual lie. The exact OS action stays on the frame for anyone who
 * needs it.
 */
export function projectCodevalancheDesktopLidPolicyDisplayKey(
  action: PowerStatus["lidCloseAction"],
): CodevalancheDesktopLidPolicyDisplayKey {
  if (action === "do_nothing") return "power.lid.doNothing"
  if (action === "unreadable") return "power.lid.unreadable"
  return "power.lid.sleep"
}
