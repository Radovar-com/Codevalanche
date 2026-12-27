/**
 * The renderer's half of the free-space probe.
 *
 * Split from `codevalancheOnboardingSpace.ts` because that file opens with
 * `import { statfs } from "node:fs/promises"`, and a client component that
 * imports it drags `node:fs/promises` into the browser bundle - which fails the
 * build rather than degrading. The same split as `codevalancheDesktopSettings.ts` /
 * `codevalancheDesktopSettingsClient.ts` next door, for the same reason.
 *
 * Any payload that is not an explicit success with a finite byte count becomes
 * an UNMEASURED supplement. The surface then says "free space could not be
 * measured" rather than showing a zero, because those two readings call for
 * opposite actions from the user.
 */

import { z } from "zod"
import { readFields } from "../../core/keepExtras.ts"
import { fileReply } from "../../generated/contracts/workspace-routes/file-snapshot-replies.ts"
import type { CodevalancheOnboardingLocalAiSupplement } from "./codevalancheOnboardingSources.ts"

export const onboardingSpace = fileReply.OnboardingSpace
const denied = fileReply.OnboardingRefused
const refused = denied.body.extend({ freeDiskBytes: z.null().optional() })
const fields = onboardingSpace.body.shape
// Earlier reports did not always include the starter or the diagnostic.
const report = onboardingSpace.body.partial({
  starterModelLabel: true, starterModelSizeBytes: true,
  starterModelMemoryBytes: true, starterModelMemoryKind: true, error: true,
})

const raw = z.unknown().optional()
const envelope = readFields(report, {
  freeDiskBytes: raw, starterModelLabel: raw, starterModelSizeBytes: raw,
  starterModelMemoryBytes: raw, starterModelMemoryKind: raw, error: raw,
})

export function readCodevalancheOnboardingSpaceResult(payload: unknown, status: number) {
  const empty: CodevalancheOnboardingLocalAiSupplement = {
    freeDiskBytes: null,
    starterModelLabel: null,
    starterModelSizeBytes: null,
  }
  if ([0, 404, 405, 501].includes(status)) return { kind: "unavailable" as const, supplement: empty }
  if (status !== onboardingSpace.status) {
    const refusal = refused.safeParse(payload).data
    return refusal && (status === denied.status || (status >= 400 && status < 600))
      && refusal.error.trim()
      ? { kind: "refused" as const, supplement: empty }
      : { kind: "invalid" as const, supplement: empty }
  }
  const data = report.safeParse(payload).data
  const header = data ?? envelope.safeParse(payload).data
  if (!header || (header.error != null && header.freeDiskBytes != null)) {
    return { kind: "invalid" as const, supplement: empty }
  }
  // An unreadable optional fact must not erase a valid disk measurement.
  const bytes = data ? data.freeDiskBytes : fields.freeDiskBytes.safeParse(header.freeDiskBytes).data
  const label = (data ? data.starterModelLabel : fields.starterModelLabel.safeParse(header.starterModelLabel).data)?.trim()
  const size = data ? data.starterModelSizeBytes : fields.starterModelSizeBytes.safeParse(header.starterModelSizeBytes).data
  const memory = data ? data.starterModelMemoryBytes : fields.starterModelMemoryBytes.safeParse(header.starterModelMemoryBytes).data
  const kind = data ? data.starterModelMemoryKind : fields.starterModelMemoryKind.safeParse(header.starterModelMemoryKind).data
  const supplement: CodevalancheOnboardingLocalAiSupplement = {
    freeDiskBytes: bytes != null && bytes >= 0 ? bytes : null,
    starterModelLabel: label || null,
    starterModelSizeBytes: size != null && size >= 0 ? size : null,
    ...(memory != null && memory > 0 && (kind === "recommended" || kind === "minimum")
      ? { starterModelMemory: { bytes: memory, kind } } : {}),
  }
  const valid = data !== undefined && !(bytes != null && bytes < 0)
    && !(size != null && size < 0) && !(memory != null && memory < 0)
    && (kind == null || kind === "recommended" || kind === "minimum")
  return { kind: valid ? "ok" as const : "invalid" as const, supplement }
}
