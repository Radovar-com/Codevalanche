// Signs a written update feed (S2-UPDATE). Runs AFTER
// scripts/write-codevalanche-desktop-update-feed.mjs and BEFORE the publisher
// uploads the feed, on the machine that holds the dedicated feed-signing key.
//
//   node --experimental-strip-types scripts/sign-codevalanche-desktop-update-feed.mjs \
//     --feed <feed.json> --key <ed25519-private.pem> [--out <file>] \
//     [--rollout-stage canary|staged|general] [--minimum-version X.Y.Z] [--halt] \
//     [--rollout-percent N [--rollout-schedule <ISO>=<N>,<ISO>=<N>...]] \
//     [--disable-feature <id>[,<id>...]] [--enable-feature <id>[,<id>...]] \
//     [--no-trust-check]
//
// DEFAULT (owner, 16 Oct 2026, wave 6 item 2): a signed feed reaches EVERYONE,
// immediately. The rollout stage is the one the feed was written with
// (scripts/write-codevalanche-desktop-update-feed.mjs writes "general"), never
// a narrower one the signer invents.
//
// Gradual rollout is used ONLY when the owner explicitly asks for it, at the
// pace he names:
//   --rollout-stage canary|staged   cohort stages, widened by re-signing;
//   --rollout-percent N             share (0-100) of installations offered the
//                                   release now, by a stable random id per
//                                   installation;
//   --rollout-schedule ...          later steps, e.g.
//                                   2026-10-17T08:00:00Z=50,2026-10-18T08:00:00Z=100
// Clients below --minimum-version ignore both. The harness manifest (models,
// CLI versions) is a separate feed and is never affected. Re-signing without
// --rollout-percent removes the percentage (= 100 %).
//
// W6-K1: --disable-feature / --enable-feature (repeatable, or comma-separated)
// set the signed per-feature remote kill switch, `remoteFeatures` in the feed
// body, with the signature's issuedAt. Features the feed already names keep
// their value unless a flag changes them; lifting a switch is an explicit
// --enable-feature. Ids must be in CODEVALANCHE_REMOTE_FEATURES
// (lib/desktop/codevalancheRemoteFeatureRegistry.ts): a typo is refused here
// instead of being silently ignored by every client.
//
// --halt sets the signed remote kill switch (updatesHalted: true): every client
// that verifies the feed stops offering, downloading and installing it.
// --minimum-version marks every older client's update as required; it may not
// exceed the version the feed itself offers.
//
// By default the key must be one the app trusts
// (CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS): a feed signed by any
// other key would be refused by every client. --no-trust-check exists for
// rehearsals with throwaway keys only.

import crypto from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import {
  CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS,
  codevalancheDesktopUpdateFeedKeyId,
  signCodevalancheDesktopUpdateFeed,
  verifyCodevalancheDesktopUpdateFeedSignature,
} from "../lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts"
import { assertCodevalancheDesktopUpdateFeedPublicationTrust } from "./release/update-feed-trust-gate.mjs"
import { compareCodevalancheDesktopVersions } from "../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"
import { parseCodevalancheDesktopUpdateRollout } from "../lib/desktop/updates/codevalancheDesktopUpdateRollout.ts"
import {
  CODEVALANCHE_REMOTE_FEATURE_IDS,
  isCodevalancheRemoteFeatureId,
} from "../lib/desktop/codevalancheRemoteFeatureRegistry.ts"

const STAGES = new Set(["canary", "staged", "general"])
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,96})?$/u

export function signCodevalancheDesktopUpdateFeedDocument({
  feed,
  privateKeyPem,
  rolloutStage = defaultRolloutStage(feed),
  rollout,
  minimumVersion,
  halt = false,
  disableFeatures = [],
  enableFeatures = [],
  issuedAt = new Date().toISOString(),
  trustedPublicKeyPems = CODEVALANCHE_DESKTOP_UPDATE_FEED_TRUSTED_PUBLIC_KEYS,
  trustCheck = true,
}) {
  if (!feed || typeof feed !== "object" || Array.isArray(feed)) throw new Error("update_feed_sign_feed_invalid")
  if (!STAGES.has(rolloutStage)) throw new Error(`update_feed_sign_rollout_stage_invalid: ${rolloutStage}`)
  if (minimumVersion !== undefined && !VERSION.test(minimumVersion)) {
    throw new Error(`update_feed_sign_minimum_version_invalid: ${minimumVersion}`)
  }
  // L1: a minimum above the release this feed offers would mark every client
  // "update required" toward a target that still sits below the minimum.
  if (
    minimumVersion !== undefined
    && (typeof feed.version !== "string" || compareCodevalancheDesktopVersions(feed.version, minimumVersion) > 0)
  ) {
    throw new Error(`update_feed_sign_minimum_version_above_release: ${minimumVersion} > ${feed.version}`)
  }
  // M2 (first half): every signature carries the moment it was issued, so a
  // client can keep a high-water mark and refuse an older signed feed replayed
  // after a halt. Re-signing (halt, resume, widen) always issues a newer one.
  if (typeof issuedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(issuedAt) || Number.isNaN(Date.parse(issuedAt))) {
    throw new Error(`update_feed_sign_issued_at_invalid: ${issuedAt}`)
  }
  // Wave 6 item 2: the percentage rollout is validated by the client's own
  // parser, so a feed this script signs can never be refused as malformed.
  if (rollout !== undefined && !parseCodevalancheDesktopUpdateRollout(rollout)) {
    throw new Error(`update_feed_sign_rollout_invalid: ${JSON.stringify(rollout)}`)
  }
  const remoteFeatures = buildRemoteFeatures(feed.remoteFeatures, disableFeatures, enableFeatures, issuedAt)
  const { feedSignature: _previous, updatesHalted: _halted, minimumVersion: _minimum, issuedAt: _issued, rollout: _rollout, ...base } = feed
  const body = {
    ...base,
    ...(remoteFeatures ? { remoteFeatures } : {}),
    rolloutStage,
    ...(rollout !== undefined ? { rollout } : {}),
    issuedAt,
    ...(halt ? { updatesHalted: true } : {}),
    ...(minimumVersion ? { minimumVersion } : {}),
  }
  const privateKey = crypto.createPrivateKey(privateKeyPem)
  if (trustCheck) {
    // B1: an empty or malformed compiled list is named loudly, not reported as
    // a generic verification failure.
    try {
      assertCodevalancheDesktopUpdateFeedPublicationTrust({ trustedPublicKeyPems })
    } catch (error) {
      throw new Error(`update_feed_sign_key_not_trusted: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const signed = signCodevalancheDesktopUpdateFeed(body, privateKey)
  if (trustCheck) {
    const publicPem = crypto.createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString()
    const verified = verifyCodevalancheDesktopUpdateFeedSignature(signed, trustedPublicKeyPems)
    if (!verified.ok) {
      throw new Error(
        `update_feed_sign_key_not_trusted: key ${codevalancheDesktopUpdateFeedKeyId(publicPem)} is not in the`
        + ` compiled feed trust (${verified.code}); clients would refuse this feed`,
      )
    }
  }
  return signed
}

/** The feed's own stage when it names a valid one, else everyone ("general"). */
function defaultRolloutStage(feed) {
  const stage = feed && typeof feed === "object" ? feed.rolloutStage : undefined
  return STAGES.has(stage) ? stage : "general"
}

/** `--rollout-percent 10 --rollout-schedule 2026-10-17T08:00:00Z=50,...` -> the signed field. */
export function parseCodevalancheDesktopUpdateRolloutArguments({ percent, schedule }) {
  if (percent === undefined && schedule === undefined) return undefined
  if (percent === undefined) throw new Error("update_feed_sign_rollout_percent_required")
  const number = (text) => {
    if (!/^\d{1,3}(?:\.\d{1,2})?$/u.test(String(text).trim())) throw new Error(`update_feed_sign_rollout_invalid: ${text}`)
    return Number(text)
  }
  const steps = schedule === undefined ? [] : String(schedule).split(",").map((step) => {
    const separator = step.lastIndexOf("=")
    if (separator <= 0) throw new Error(`update_feed_sign_rollout_invalid: ${step}`)
    return { at: step.slice(0, separator).trim(), percent: number(step.slice(separator + 1)) }
  })
  const rollout = { percent: number(percent), ...(steps.length ? { schedule: steps } : {}) }
  if (!parseCodevalancheDesktopUpdateRollout(rollout)) throw new Error(`update_feed_sign_rollout_invalid: ${JSON.stringify(rollout)}`)
  return rollout
}

/**
 * W6-K1: the signed per-feature switch. Returns the feed's own remoteFeatures
 * untouched when no flag asks for a change, and a merged statement stamped
 * with this signature's issuedAt otherwise.
 */
function buildRemoteFeatures(existing, disableFeatures, enableFeatures, issuedAt) {
  if (!Array.isArray(disableFeatures) || !Array.isArray(enableFeatures)) throw new Error("update_feed_sign_features_invalid")
  // W6-K1 review MINOR 2: the feed's own statement is validated even when no
  // flag changes it, so a hand-edited typo or value is never signed and shipped
  // (clients would silently ignore that entry).
  assertRemoteFeaturesStatement(existing, disableFeatures.length === 0 && enableFeatures.length === 0)
  if (disableFeatures.length === 0 && enableFeatures.length === 0) return existing
  for (const id of [...disableFeatures, ...enableFeatures]) assertKnownFeatureId(id)
  const both = disableFeatures.filter((id) => enableFeatures.includes(id))
  if (both.length > 0) throw new Error(`update_feed_sign_feature_conflict: ${both.join(", ")}`)
  const { issuedAt: _previousIssuedAt, ...kept } = existing ?? {}
  const statement = { ...kept }
  for (const id of enableFeatures) statement[id] = "enabled"
  for (const id of disableFeatures) statement[id] = "disabled"
  return { ...statement, issuedAt }
}

function assertKnownFeatureId(id) {
  if (!isCodevalancheRemoteFeatureId(id)) {
    throw new Error(`update_feed_sign_feature_unknown: ${id} (known: ${CODEVALANCHE_REMOTE_FEATURE_IDS.join(", ")})`)
  }
}

/**
 * The statement already in the feed: an object of known ids set to "disabled"
 * or "enabled". When it is signed as is (no flag), its own issuedAt must be a
 * valid ISO-8601 instant too, since clients refuse a statement without one.
 */
function assertRemoteFeaturesStatement(existing, signedAsIs) {
  if (existing === undefined) return
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
    throw new Error("update_feed_sign_remote_features_invalid")
  }
  let named = 0
  for (const [id, value] of Object.entries(existing)) {
    if (id === "issuedAt") continue
    assertKnownFeatureId(id)
    if (value !== "disabled" && value !== "enabled") {
      throw new Error(`update_feed_sign_remote_feature_value_invalid: ${id}=${JSON.stringify(value)} (expected "disabled" or "enabled")`)
    }
    named++
  }
  if (signedAsIs && named > 0) {
    const issuedAt = existing.issuedAt
    if (typeof issuedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T/u.test(issuedAt) || Number.isNaN(Date.parse(issuedAt))) {
      throw new Error("update_feed_sign_remote_features_issued_at_invalid")
    }
  }
}

function parseArgs(argv) {
  const args = { halt: false, trustCheck: true, disableFeatures: [], enableFeatures: [] }
  const ids = (text) => text.split(",").map((id) => id.trim()).filter(Boolean)
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]
    const value = () => {
      const next = argv[++index]
      if (next === undefined) throw new Error(`missing value for ${flag}`)
      return next
    }
    if (flag === "--feed") args.feed = value()
    else if (flag === "--key") args.key = value()
    else if (flag === "--out") args.out = value()
    else if (flag === "--rollout-stage") args.rolloutStage = value()
    else if (flag === "--minimum-version") args.minimumVersion = value()
    else if (flag === "--rollout-percent") args.rolloutPercent = value()
    else if (flag === "--rollout-schedule") args.rolloutSchedule = value()
    else if (flag === "--halt") args.halt = true
    else if (flag === "--disable-feature") args.disableFeatures.push(...ids(value()))
    else if (flag === "--enable-feature") args.enableFeatures.push(...ids(value()))
    else if (flag === "--no-trust-check") args.trustCheck = false
    else throw new Error(`unknown argument ${flag}`)
  }
  if (!args.feed || !args.key) throw new Error("--feed and --key are required")
  return args
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = parseArgs(process.argv.slice(2))
  const feed = JSON.parse(readFileSync(args.feed, "utf8").replace(/^﻿/u, ""))
  const rollout = parseCodevalancheDesktopUpdateRolloutArguments({ percent: args.rolloutPercent, schedule: args.rolloutSchedule })
  const signed = signCodevalancheDesktopUpdateFeedDocument({
    feed,
    privateKeyPem: readFileSync(args.key, "utf8"),
    ...(args.rolloutStage ? { rolloutStage: args.rolloutStage } : {}),
    ...(rollout ? { rollout } : {}),
    ...(args.minimumVersion ? { minimumVersion: args.minimumVersion } : {}),
    halt: args.halt,
    disableFeatures: args.disableFeatures,
    enableFeatures: args.enableFeatures,
    trustCheck: args.trustCheck,
  })
  const out = args.out || args.feed
  writeFileSync(out, `${JSON.stringify(signed, null, 2)}\n`, "utf8")
  const disabled = Object.entries(signed.remoteFeatures ?? {})
    .filter(([id, value]) => id !== "issuedAt" && value === "disabled").map(([id]) => id)
  console.log(
    `[update-feed-sign] ${out}: key ${signed.feedSignature.keyId}, stage ${signed.rolloutStage}`
    + `${signed.updatesHalted ? ", HALTED" : ""}${signed.minimumVersion ? `, minimum ${signed.minimumVersion}` : ""}`
    + `${disabled.length ? `, remotely disabled: ${disabled.join(", ")}` : ""}`
    + `${signed.rollout ? `, rollout ${signed.rollout.percent}%${signed.rollout.schedule ? ` then ${signed.rollout.schedule.map((step) => `${step.percent}% at ${step.at}`).join(", ")}` : ""}` : ", everyone now"}`,
  )
}
