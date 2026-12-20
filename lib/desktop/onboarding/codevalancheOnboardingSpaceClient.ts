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

import type { CodevalancheOnboardingLocalAiSupplement } from "./codevalancheOnboardingSources.ts"

export function readCodevalancheOnboardingSpacePayload(
  payload: unknown,
): CodevalancheOnboardingLocalAiSupplement {
  const empty: CodevalancheOnboardingLocalAiSupplement = {
    freeDiskBytes: null,
    starterModelLabel: null,
    starterModelSizeBytes: null,
  }
  if (!isRecord(payload) || payload.ok !== true) return empty
  // R3 F5 (lot C · C2): the starter's RAM guidance travels only as a pair; a
  // byte count with no word for it ("recommended"/"minimum") says nothing.
  const memoryBytes = readFiniteNumber(payload.starterModelMemoryBytes)
  const memoryKind = payload.starterModelMemoryKind === "recommended" || payload.starterModelMemoryKind === "minimum"
    ? payload.starterModelMemoryKind
    : null
  return {
    freeDiskBytes: readFiniteNumber(payload.freeDiskBytes),
    starterModelLabel: readString(payload.starterModelLabel),
    starterModelSizeBytes: readFiniteNumber(payload.starterModelSizeBytes),
    ...(memoryBytes !== null && memoryBytes > 0 && memoryKind
      ? { starterModelMemory: { bytes: memoryBytes, kind: memoryKind } }
      : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}
