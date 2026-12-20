// W6-K1: the signed remote kill switch, generalized per feature. Throwaway keys only.

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  CODEVALANCHE_REMOTE_FEATURES,
  __resetCodevalancheDesktopRemoteKillSwitchForTests,
  bindCodevalancheComputerUseRuntimeToRemoteKillSwitch,
  createCodevalancheDesktopRemoteKillSwitchStore,
  getCodevalancheDesktopRemoteKillSwitch,
  isCodevalancheFeatureRemotelyDisabled,
  listCodevalancheRemotelyDisabledFeatures,
  subscribeCodevalancheFeatureRemoteState,
} from "../../lib/desktop/codevalancheDesktopRemoteKillSwitch.ts"
import { fetchCodevalancheDesktopUpdateFeedDocument } from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts"
import { verifyCodevalancheDesktopUpdateFeedSignature } from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts"
import { signCodevalancheDesktopUpdateFeedDocument } from "../../scripts/sign-codevalanche-desktop-update-feed.mjs"
import { OTHER_FEED_KEY, TEST_FEED_KEY, TEST_FEED_TRUSTED_KEYS, signTestFeed } from "../_helpers/codevalancheDesktopUpdateFeedSigningFixture.mts"

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))
const PRIVATE_PEM = TEST_FEED_KEY.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const verified = (remoteFeatures: Record<string, unknown>) => ({ ok: true as const, body: { version: "1.0.0", remoteFeatures } })

function tempEnv(): NodeJS.ProcessEnv {
  return { CODEVALANCHE_DESKTOP_USER_DATA_DIR: mkdtempSync(path.join(tmpdir(), "cv-remote-features-")) }
}

async function readFeed(document: unknown, store: ReturnType<typeof createCodevalancheDesktopRemoteKillSwitchStore>) {
  await fetchCodevalancheDesktopUpdateFeedDocument({
    feedUrl: "https://feed.invalid/latest.json",
    feedFetch: async () => new Response(JSON.stringify(document), { status: 200 }),
    trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
    remoteKillSwitch: store,
  })
}

test("the registry pre-registers every wave-6 feature with a one-line purpose", () => {
  for (const id of [
    "computerUse", "promptPrefixCache", "progressiveSkills", "toolOutputSpill", "stageTimers", "localResponseCap",
    "instructionFileCap", "wakeTool", "processMonitor", "trayIcon", "globalQuickAsk", "deepLinks", "gradualRollout", "installOnClose",
    "autoRollback",
  ]) {
    const purpose = (CODEVALANCHE_REMOTE_FEATURES as Record<string, string>)[id]
    assert.equal(typeof purpose, "string", id)
    assert.ok(purpose.length > 10 && !purpose.includes("\n"), id)
  }
})

test("a signed feed disables a feature by id; unsigned and foreign-signed feeds are refused", async () => {
  __resetCodevalancheDesktopRemoteKillSwitchForTests()
  const env = tempEnv()
  const store = getCodevalancheDesktopRemoteKillSwitch(env)
  const statement = { version: "9.9.9", remoteFeatures: { promptPrefixCache: "disabled", trayIcon: "disabled", issuedAt: "2026-10-16T09:00:00Z" } }

  await readFeed(statement, store)
  assert.equal(isCodevalancheFeatureRemotelyDisabled("promptPrefixCache", env), false, "unsigned: refused")
  await readFeed(signTestFeed(statement, OTHER_FEED_KEY), store)
  assert.equal(isCodevalancheFeatureRemotelyDisabled("promptPrefixCache", env), false, "untrusted key: refused")

  await readFeed(signTestFeed(statement), store)
  assert.equal(isCodevalancheFeatureRemotelyDisabled("promptPrefixCache", env), true)
  assert.equal(isCodevalancheFeatureRemotelyDisabled("trayIcon", env), true)
  assert.equal(isCodevalancheFeatureRemotelyDisabled("computerUse", env), false, "a feature not named stays on")
  assert.deepEqual(listCodevalancheRemotelyDisabledFeatures(env), ["promptPrefixCache", "trayIcon"])

  // Survives a restart (a fresh process reads the file).
  __resetCodevalancheDesktopRemoteKillSwitchForTests()
  assert.equal(isCodevalancheFeatureRemotelyDisabled("trayIcon", env), true, "offline restart keeps it off")
  __resetCodevalancheDesktopRemoteKillSwitchForTests()
})

test("the legacy computerUse wire field and a pre-W6 state file still work", () => {
  const filePath = path.join(tempEnv().CODEVALANCHE_DESKTOP_USER_DATA_DIR!, "remote-kill-switch.json")
  writeFileSync(filePath, `${JSON.stringify({ schema: "codevalanche.remote-kill-switch@1", computerUseDisabled: true, issuedAtMs: Date.parse("2026-10-15T10:00:00Z") })}\n`)
  const store = createCodevalancheDesktopRemoteKillSwitchStore({ filePath })
  assert.equal(store.read().computerUseDisabled, true, "a 0.2.9426 file is read as before")
  assert.equal(store.read().features.computerUse?.disabled, true)
  assert.equal(store.observe(verified({ computerUse: "enabled", issuedAt: "2026-10-15T09:00:00Z" })).outcome, "stale")

  assert.equal(store.observe(verified({ computerUse: "enabled", issuedAt: "2026-10-15T11:00:00Z" })).changed, true)
  assert.equal(store.read().computerUseDisabled, false)

  // What we write stays readable by the installed 0.2.9426 loader (same schema,
  // top-level computerUseDisabled + issuedAtMs).
  store.observe(verified({ computerUse: "disabled", wakeTool: "disabled", issuedAt: "2026-10-15T12:00:00Z" }))
  const written = JSON.parse(readFileSync(filePath, "utf8"))
  assert.equal(written.schema, "codevalanche.remote-kill-switch@1")
  assert.equal(written.computerUseDisabled, true)
  assert.equal(written.issuedAtMs, Date.parse("2026-10-15T12:00:00Z"))
  assert.equal(written.features.wakeTool.disabled, true)
})

test("unknown ids are ignored; a bad value on a known id drops only that entry", () => {
  const store = createCodevalancheDesktopRemoteKillSwitchStore({ filePath: null })
  assert.equal(store.observe(verified({ someFutureFeature: "disabled", issuedAt: "2026-10-16T00:00:00Z" })).outcome, "absent")
  assert.equal(store.observe(verified({ someFutureFeature: "whatever", deepLinks: "disabled", issuedAt: "2026-10-16T00:00:00Z" })).outcome, "applied")
  assert.equal(isCodevalancheFeatureRemotelyDisabled("deepLinks", {}), false, "the process store is separate")
  assert.equal(store.read().features.deepLinks?.disabled, true)
  assert.equal(Object.hasOwn(store.read().features, "someFutureFeature"), false)
  assert.equal(isCodevalancheFeatureRemotelyDisabled("someFutureFeature"), false)

  // W6-K1 review MINOR 2: a value a newer build may add (or a typo) on one id
  // never cancels a "disabled" for another id in the same signed statement.
  assert.equal(store.observe(verified({ computerUse: "disabled", stageTimers: "off", issuedAt: "2026-10-16T01:00:00Z" })).outcome, "applied")
  assert.equal(store.read().computerUseDisabled, true)
  assert.equal(store.read().features.stageTimers, undefined, "only the bad entry is dropped")
  assert.equal(store.observe(verified({ wakeTool: "maybe", issuedAt: "2026-10-16T02:00:00Z" })).outcome, "malformed", "nothing usable left")
  assert.equal(store.read().features.wakeTool, undefined)
})

test("a damaged entry in the state file is skipped, as the desktop shell's reader does", () => {
  // W6-K1 review MINOR 3: one damaged entry neither turns Computer Use off nor hides the others.
  const filePath = path.join(tempEnv().CODEVALANCHE_DESKTOP_USER_DATA_DIR!, "remote-kill-switch.json")
  writeFileSync(filePath, `${JSON.stringify({
    schema: "codevalanche.remote-kill-switch@1", computerUseDisabled: false, issuedAtMs: null,
    features: { trayIcon: { disabled: "yes", issuedAtMs: 1 }, deepLinks: { disabled: true, issuedAtMs: 1.5 }, computerUse: 7, wakeTool: { disabled: true, issuedAtMs: 1 } },
  })}\n`)
  const state = createCodevalancheDesktopRemoteKillSwitchStore({ filePath }).read()
  assert.equal(state.source, "persisted")
  assert.equal(state.computerUseDisabled, false)
  assert.equal(state.features.trayIcon, undefined)
  assert.equal(state.features.deepLinks, undefined)
  assert.equal(state.features.wakeTool?.disabled, true)
})

test("the signer validates the feed's own statement even with no flag", () => {
  const sign = (remoteFeatures: unknown) => signCodevalancheDesktopUpdateFeedDocument({
    feed: { version: "0.2.9500", channel: "dev", remoteFeatures },
    privateKeyPem: PRIVATE_PEM, trustedPublicKeyPems: TEST_FEED_TRUSTED_KEYS, issuedAt: "2026-10-16T09:00:00.000Z",
  })
  assert.throws(() => sign({ computerUse: "disabled", stageTimers: "off", issuedAt: "2026-10-16T08:00:00Z" }), /update_feed_sign_remote_feature_value_invalid/u)
  assert.throws(() => sign({ stageTimerz: "disabled", issuedAt: "2026-10-16T08:00:00Z" }), /update_feed_sign_feature_unknown/u)
  assert.throws(() => sign({ wakeTool: "disabled" }), /update_feed_sign_remote_features_issued_at_invalid/u)
  assert.throws(() => sign(["computerUse"]), /update_feed_sign_remote_features_invalid/u)
  assert.doesNotThrow(() => sign({ computerUse: "enabled", issuedAt: "2026-10-16T08:00:00Z" }))
  assert.doesNotThrow(() => sign(undefined))
})

test("each feature keeps its own replay mark, and a statement that omits a feature leaves it alone", () => {
  const store = createCodevalancheDesktopRemoteKillSwitchStore({ filePath: null })
  store.observe(verified({ toolOutputSpill: "disabled", issuedAt: "2026-10-16T10:00:00Z" }))
  store.observe(verified({ processMonitor: "disabled", issuedAt: "2026-10-16T11:00:00Z" }))
  assert.equal(store.read().features.toolOutputSpill?.disabled, true, "not named: kept off")
  assert.equal(store.observe(verified({ processMonitor: "enabled", issuedAt: "2026-10-16T10:30:00Z" })).outcome, "stale")
  assert.equal(store.observe(verified({ toolOutputSpill: "enabled", issuedAt: "2026-10-16T10:30:00Z" })).changed, true)
  assert.equal(store.read().features.toolOutputSpill?.disabled, false)
  assert.equal(store.read().features.processMonitor?.disabled, true)
})

test("subscribers hear only their own feature flip; Computer Use sessions stop only on its own off", () => {
  const store = createCodevalancheDesktopRemoteKillSwitchStore({ filePath: null })
  const heard: boolean[] = []
  const unsubscribe = subscribeCodevalancheFeatureRemoteState("globalQuickAsk", (disabled) => heard.push(disabled), store)
  const stops: boolean[] = []
  bindCodevalancheComputerUseRuntimeToRemoteKillSwitch({ applySettingsEnabled: async (enabled: boolean) => { stops.push(enabled) } }, store)

  store.observe(verified({ computerUse: "disabled", issuedAt: "2026-10-16T10:00:00Z" }))
  store.observe(verified({ globalQuickAsk: "disabled", issuedAt: "2026-10-16T11:00:00Z" }))
  store.observe(verified({ globalQuickAsk: "disabled", issuedAt: "2026-10-16T12:00:00Z" }))
  store.observe(verified({ globalQuickAsk: "enabled", issuedAt: "2026-10-16T13:00:00Z" }))
  unsubscribe()
  store.observe(verified({ globalQuickAsk: "disabled", issuedAt: "2026-10-16T14:00:00Z" }))
  assert.deepEqual(heard, [true, false])
  assert.deepEqual(stops, [false], "another feature's flip does not stop Computer Use again")
  assert.doesNotThrow(() => subscribeCodevalancheFeatureRemoteState("notAFeature", () => assert.fail("never"), store)())
})

test("the publisher signs disabled features into the feed; clients verify them; typos are refused", () => {
  const feed = { version: "0.2.9500", channel: "dev", remoteFeatures: { computerUse: "disabled", issuedAt: "2026-10-01T00:00:00Z" } }
  const signed = signCodevalancheDesktopUpdateFeedDocument({
    feed,
    privateKeyPem: PRIVATE_PEM,
    trustedPublicKeyPems: TEST_FEED_TRUSTED_KEYS,
    disableFeatures: ["promptPrefixCache"],
    enableFeatures: ["deepLinks"],
    issuedAt: "2026-10-16T09:00:00.000Z",
  }) as Record<string, unknown>
  assert.deepEqual(signed.remoteFeatures, {
    computerUse: "disabled", deepLinks: "enabled", promptPrefixCache: "disabled", issuedAt: "2026-10-16T09:00:00.000Z",
  })
  const result = verifyCodevalancheDesktopUpdateFeedSignature(signed, TEST_FEED_TRUSTED_KEYS)
  assert.equal(result.ok, true)
  const store = createCodevalancheDesktopRemoteKillSwitchStore({ filePath: null })
  store.observe(result as { ok: true; body: Record<string, unknown> })
  assert.equal(store.read().features.promptPrefixCache?.disabled, true)
  assert.equal(store.read().computerUseDisabled, true)

  const untouched = signCodevalancheDesktopUpdateFeedDocument({
    feed, privateKeyPem: PRIVATE_PEM, trustedPublicKeyPems: TEST_FEED_TRUSTED_KEYS, issuedAt: "2026-10-16T09:00:00.000Z",
  }) as Record<string, unknown>
  assert.deepEqual(untouched.remoteFeatures, feed.remoteFeatures, "no flag: the feed's own statement is kept as is")

  assert.throws(() => signCodevalancheDesktopUpdateFeedDocument({
    feed, privateKeyPem: PRIVATE_PEM, trustedPublicKeyPems: TEST_FEED_TRUSTED_KEYS, disableFeatures: ["promptPrefixCahce"],
  }), /update_feed_sign_feature_unknown/u)
  assert.throws(() => signCodevalancheDesktopUpdateFeedDocument({
    feed, privateKeyPem: PRIVATE_PEM, trustedPublicKeyPems: TEST_FEED_TRUSTED_KEYS, disableFeatures: ["wakeTool"], enableFeatures: ["wakeTool"],
  }), /update_feed_sign_feature_conflict/u)
})

test("W6 integration: the signer can switch off install-on-close and keeps the everyone-now default stage", () => {
  const feed = { version: "0.2.9500", channel: "dev" }
  const signed = signCodevalancheDesktopUpdateFeedDocument({
    feed, privateKeyPem: PRIVATE_PEM, trustedPublicKeyPems: TEST_FEED_TRUSTED_KEYS,
    disableFeatures: ["installOnClose", "gradualRollout"], issuedAt: "2026-10-16T09:00:00.000Z",
  }) as Record<string, unknown>
  assert.deepEqual(signed.remoteFeatures, { gradualRollout: "disabled", installOnClose: "disabled", issuedAt: "2026-10-16T09:00:00.000Z" })
  assert.equal(signed.rolloutStage, "general", "wave 6 item 2: no stage flag = everyone, immediately")
  assert.equal(verifyCodevalancheDesktopUpdateFeedSignature(signed, TEST_FEED_TRUSTED_KEYS).ok, true)
})

test("the signer CLI takes --disable-feature (repeatable, comma-separated)", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cv-remote-features-cli-"))
  const feedPath = path.join(directory, "feed.json")
  const keyPath = path.join(directory, "key.pem")
  writeFileSync(feedPath, JSON.stringify({ version: "0.2.9500", channel: "dev" }))
  writeFileSync(keyPath, PRIVATE_PEM)
  const run = spawnSync(process.execPath, [
    "--experimental-strip-types", "scripts/sign-codevalanche-desktop-update-feed.mjs",
    "--feed", feedPath, "--key", keyPath, "--no-trust-check",
    "--disable-feature", "trayIcon,deepLinks", "--disable-feature", "autoRollback",
  ], { cwd: repoRoot, encoding: "utf8" })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /remotely disabled: autoRollback, deepLinks, trayIcon|remotely disabled: trayIcon, deepLinks, autoRollback/u)
  const signed = JSON.parse(readFileSync(feedPath, "utf8"))
  assert.equal(signed.remoteFeatures.trayIcon, "disabled")
  assert.equal(signed.remoteFeatures.deepLinks, "disabled")
  assert.equal(signed.remoteFeatures.autoRollback, "disabled")
  assert.equal(signed.remoteFeatures.issuedAt, signed.issuedAt)
})
