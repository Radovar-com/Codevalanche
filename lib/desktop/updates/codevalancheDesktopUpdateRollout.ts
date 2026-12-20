// Wave 6 item 2 (owner, 16 Oct 2026): gradual rollout inside the SIGNED feed.
//
// The signed feed body may carry
//
//     "rollout": {
//       "percent": 10,
//       "schedule": [
//         { "at": "2026-10-17T08:00:00Z", "percent": 50 },
//         { "at": "2026-10-18T08:00:00Z", "percent": 100 }
//       ]
//     }
//
// DEFAULT, and the only thing a feed says unless the owner explicitly asks for
// a gradual rollout: no `rollout` at all = 100 %, immediately, for everyone.
//
// `percent` is the share of installations offered the release now; each
// schedule step replaces it from its `at` onwards (client clock, UTC). The
// installation's place in the line is a stable number in [0, 100) derived from
// a random installation id that never leaves this machine and the release
// version, so raising the percentage only ever ADDS installations, and the next
// release draws a fresh order.
//
// What the rollout never touches:
//   * a client below the signed `minimumVersion` (its update is required);
//   * the harness manifest (models, CLI versions), which is a separate feed;
//   * whether the feed is believed: the signature, halt, channel, signer pins
//     and checksums are decided exactly as before, and a malformed rollout is a
//     malformed signed feed.
//
// Remote kill switch: a verified feed whose `remoteFeatures.gradualRollout`
// is "disabled" makes every client ignore `rollout` (= 100 % for everyone).

import { randomUUID, createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { writeFileAtomicDurableSync } from "../../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"

export const CODEVALANCHE_DESKTOP_UPDATE_ROLLOUT_KILL_SWITCH_FEATURE = "gradualRollout"
export const CODEVALANCHE_DESKTOP_UPDATE_INSTALLATION_ID_FILE = "installation-id.json"

const INSTALLATION_ID_SCHEMA = "codevalanche.desktop-update-installation-id@1"
const BUCKET_DOMAIN = "codevalanche.desktop-update-rollout@1\n"
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const MAX_SCHEDULE_STEPS = 32

export type CodevalancheDesktopUpdateRollout = {
  readonly percent: number
  readonly schedule: readonly { readonly at: string; readonly percent: number }[]
}

function isPercent(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
}

/**
 * Parses the signed `rollout` field. `undefined` means "absent" (100 % for
 * everyone); `null` means present but malformed — the caller refuses the feed.
 */
export function parseCodevalancheDesktopUpdateRollout(value: unknown): CodevalancheDesktopUpdateRollout | null | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) if (key !== "percent" && key !== "schedule") return null
  if (!isPercent(record.percent)) return null
  const rawSchedule = record.schedule ?? []
  if (!Array.isArray(rawSchedule) || rawSchedule.length > MAX_SCHEDULE_STEPS) return null
  const schedule: { at: string; percent: number }[] = []
  let previousMs = Number.NEGATIVE_INFINITY
  for (const step of rawSchedule) {
    if (!step || typeof step !== "object" || Array.isArray(step)) return null
    const entry = step as Record<string, unknown>
    if (Object.keys(entry).some((key) => key !== "at" && key !== "percent")) return null
    if (typeof entry.at !== "string" || !ISO_UTC.test(entry.at) || !isPercent(entry.percent)) return null
    const atMs = Date.parse(entry.at)
    // Strictly increasing: a schedule whose order is ambiguous is a typo, not a plan.
    if (Number.isNaN(atMs) || atMs <= previousMs) return null
    // Date.parse normalizes impossible calendar days and 24:00 into a later
    // date. A signed schedule must name the instant it actually represents.
    if (new Date(atMs).toISOString().slice(0, 19) !== entry.at.slice(0, 19)) return null
    previousMs = atMs
    schedule.push({ at: entry.at, percent: entry.percent })
  }
  return { percent: record.percent, schedule }
}

/** The percentage in force at `nowMs`: the last schedule step already reached, else `percent`. */
export function resolveCodevalancheDesktopUpdateRolloutPercent(
  rollout: CodevalancheDesktopUpdateRollout,
  nowMs: number,
): number {
  let percent = rollout.percent
  for (const step of rollout.schedule) {
    if (Date.parse(step.at) <= nowMs) percent = step.percent
  }
  return percent
}

/** This installation's stable place in [0, 100) for one release version. */
export function codevalancheDesktopUpdateRolloutBucket(installationId: string, version: string): number {
  const digest = createHash("sha256").update(`${BUCKET_DOMAIN}${installationId}\n${version}`, "utf8").digest()
  return (digest.readUInt32BE(0) / 0x1_0000_0000) * 100
}

/**
 * Whether this installation is offered `version` now. Without an installation
 * id (a caller that has none) only a 100 % rollout admits it, so a missing id
 * can never widen a rollout.
 */
export function isCodevalancheDesktopUpdateRolloutEligible(input: {
  readonly rollout: CodevalancheDesktopUpdateRollout
  readonly installationId?: string | null
  readonly version: string
  readonly nowMs: number
}): boolean {
  const percent = resolveCodevalancheDesktopUpdateRolloutPercent(input.rollout, input.nowMs)
  if (percent >= 100) return true
  if (percent <= 0 || !input.installationId) return false
  return codevalancheDesktopUpdateRolloutBucket(input.installationId, input.version) < percent
}

/** True when a verified feed body switches the gradual rollout off remotely. */
export function isCodevalancheDesktopUpdateRolloutRemotelyDisabled(body: Readonly<Record<string, unknown>>): boolean {
  const features = body.remoteFeatures
  return !!features && typeof features === "object" && !Array.isArray(features)
    && (features as Record<string, unknown>)[CODEVALANCHE_DESKTOP_UPDATE_ROLLOUT_KILL_SWITCH_FEATURE] === "disabled"
}

export interface CodevalancheDesktopUpdateInstallationId {
  /** The stable id, created and persisted once; never throws. */
  read(): string
}

/**
 * A random id for this installation, kept beside the rest of the update state
 * (`<user data>/updates/installation-id.json`). It is used only to place this
 * installation in a rollout and is never sent anywhere. If the file cannot be
 * read or written, the id lives for this process only, which at worst moves
 * the installation to another place in the line on the next start.
 */
export function createCodevalancheDesktopUpdateInstallationIdFile(stagingRoot: string): CodevalancheDesktopUpdateInstallationId {
  const filePath = path.join(stagingRoot, CODEVALANCHE_DESKTOP_UPDATE_INSTALLATION_ID_FILE)
  let cached: string | null = null
  return {
    read() {
      if (cached) return cached
      try {
        const record = JSON.parse(readFileSync(/*turbopackIgnore: true*/ filePath, "utf8")) as { schema?: unknown; id?: unknown }
        if (record?.schema === INSTALLATION_ID_SCHEMA && typeof record.id === "string" && UUID.test(record.id)) {
          cached = record.id
          return cached
        }
      } catch { /* Missing or unreadable: a new id is written below. */ }
      const id = randomUUID()
      cached = id
      try {
        writeFileAtomicDurableSync(/*turbopackIgnore: true*/ filePath, `${JSON.stringify({ schema: INSTALLATION_ID_SCHEMA, id })}\n`)
      } catch {
        // Kept for this process; the rollout still works.
        return id
      }
      return id
    },
  }
}
