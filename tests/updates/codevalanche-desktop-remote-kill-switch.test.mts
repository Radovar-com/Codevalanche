import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import {
  createCodevalancheDesktopRemoteKillSwitchStore,
  observeCodevalancheDesktopRemoteKillSwitchFeed,
} from "../../lib/desktop/codevalancheDesktopRemoteKillSwitch.ts"
import { fetchCodevalancheDesktopUpdateFeedDocument } from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts"
import { bindCodevalancheComputerUseRuntimeToRemoteKillSwitch } from "../../lib/desktop/codevalancheDesktopRemoteKillSwitch.ts"

/**
 * UPF 1.3: the remote kill switch moves only on a VERIFIED feed statement;
 * unsigned, unreachable, malformed or silent feeds keep the last known state,
 * and nothing ever turns Computer Use on silently.
 */

const verified = (body: Record<string, unknown>) => ({ ok: true as const, body })
const off = (issuedAt: string) => verified({ version: "1.0.0", remoteFeatures: { computerUse: "disabled", issuedAt } })
const on = (issuedAt: string) => verified({ version: "1.0.0", remoteFeatures: { computerUse: "enabled", issuedAt } })

function tempFile() {
  return path.join(mkdtempSync(path.join(tmpdir(), "cv-kill-switch-")), "remote-kill-switch.json")
}

test("only a verified statement switches Computer Use off, and it survives a restart", () => {
  const filePath = tempFile()
  const store = createCodevalancheDesktopRemoteKillSwitchStore({ filePath })
  assert.equal(store.read().computerUseDisabled, false, "no remote statement yet")

  assert.deepEqual(store.observe({ ok: false, code: "update_feed_unsigned" }), { changed: false, outcome: "unverified" })
  assert.equal(store.read().computerUseDisabled, false)

  assert.equal(store.observe(off("2026-10-15T10:00:00Z")).changed, true)
  assert.equal(store.read().computerUseDisabled, true)
  assert.match(readFileSync(filePath, "utf8"), /"computerUseDisabled":true/u)

  const restarted = createCodevalancheDesktopRemoteKillSwitchStore({ filePath })
  assert.equal(restarted.read().computerUseDisabled, true, "offline restart stays off")
  assert.equal(restarted.read().source, "persisted")
})

test("unsigned, silent, malformed and older statements keep the last known state", () => {
  const store = createCodevalancheDesktopRemoteKillSwitchStore({ filePath: tempFile() })
  store.observe(off("2026-10-15T10:00:00Z"))
  assert.equal(store.observe({ ok: false, code: "update_feed_signature_invalid" }).outcome, "unverified")
  assert.equal(store.observe(verified({ version: "1.0.0" })).outcome, "absent", "a feed that says nothing")
  assert.equal(store.observe(verified({ remoteFeatures: { computerUse: "maybe", issuedAt: "2026-10-16T00:00:00Z" } })).outcome, "malformed")
  assert.equal(store.observe(verified({ remoteFeatures: { computerUse: "enabled" } })).outcome, "malformed", "no issuedAt")
  assert.equal(store.observe(on("2026-10-14T10:00:00Z")).outcome, "stale", "a replayed older feed cannot lift it")
  assert.equal(store.observe(on("2026-10-15T10:00:00Z")).outcome, "stale", "same instant: restrictive wins")
  assert.equal(store.read().computerUseDisabled, true)

  assert.equal(store.observe(on("2026-10-15T11:00:00Z")).changed, true, "a newer verified enabled lifts it")
  assert.equal(store.read().computerUseDisabled, false)
})

test("a state file that exists but cannot be read is off; a missing one is not", () => {
  const filePath = tempFile()
  writeFileSync(filePath, "{not json", "utf8")
  const store = createCodevalancheDesktopRemoteKillSwitchStore({ filePath })
  assert.equal(store.read().computerUseDisabled, true)
  assert.equal(store.read().source, "persisted_unreadable")
})

test("the feed read hands its document to the switch through the verifier, and a failing verifier changes nothing", async () => {
  const store = createCodevalancheDesktopRemoteKillSwitchStore({ filePath: null })
  const document = { version: "9.9.9", remoteFeatures: { computerUse: "disabled", issuedAt: "2026-10-15T12:00:00Z" } }
  const feedFetch = async () => new Response(JSON.stringify(document), { status: 200 })

  await fetchCodevalancheDesktopUpdateFeedDocument({ feedUrl: "https://feed.invalid/latest.json", feedFetch, remoteKillSwitch: store })
  assert.equal(store.read().computerUseDisabled, false, "default: nothing verifies, last known state kept")

  await fetchCodevalancheDesktopUpdateFeedDocument({
    feedUrl: "https://feed.invalid/latest.json",
    feedFetch,
    remoteKillSwitch: store,
    verifyRemoteFeatures: () => { throw new Error("verifier crashed") },
  })
  assert.equal(store.read().computerUseDisabled, false, "a verifier that throws is not a verification")

  const returned = await fetchCodevalancheDesktopUpdateFeedDocument({
    feedUrl: "https://feed.invalid/latest.json",
    feedFetch,
    remoteKillSwitch: store,
    verifyRemoteFeatures: (value) => ({ ok: true, body: value as Record<string, unknown> }),
  })
  assert.equal(store.read().computerUseDisabled, true)
  assert.deepEqual(returned, document, "the update path still gets the same document")

  await assert.rejects(fetchCodevalancheDesktopUpdateFeedDocument({
    feedUrl: "https://feed.invalid/latest.json",
    feedFetch: async () => { throw new Error("offline") },
    remoteKillSwitch: store,
    verifyRemoteFeatures: () => on("2026-10-16T00:00:00Z"),
  }))
  assert.equal(store.read().computerUseDisabled, true, "an unreachable feed keeps it off")
})

test("observing never throws into the feed read", () => {
  const store = createCodevalancheDesktopRemoteKillSwitchStore({ filePath: null })
  assert.equal(observeCodevalancheDesktopRemoteKillSwitchFeed({ document: null, store, verify: () => { throw new Error("x") } }).outcome, "unverified")
})

test("switching off ends every Computer Use session at once; switching on starts nothing", async () => {
  const store = createCodevalancheDesktopRemoteKillSwitchStore({ filePath: null })
  const applied: boolean[] = []
  const unbind = bindCodevalancheComputerUseRuntimeToRemoteKillSwitch(
    { applySettingsEnabled: async (enabled: boolean) => { applied.push(enabled); return undefined as never } },
    store,
  )
  store.observe(off("2026-10-15T10:00:00Z"))
  store.observe(on("2026-10-15T11:00:00Z"))
  assert.deepEqual(applied, [false])
  unbind()

  // A runtime built while the switch is already off is withdrawn at once.
  const already = createCodevalancheDesktopRemoteKillSwitchStore({ filePath: null })
  already.observe(off("2026-10-15T10:00:00Z"))
  const appliedLater: boolean[] = []
  bindCodevalancheComputerUseRuntimeToRemoteKillSwitch(
    { applySettingsEnabled: async (enabled: boolean) => { appliedLater.push(enabled); return undefined as never } },
    already,
  )
  assert.deepEqual(appliedLater, [false])
})

test("by default the switch reads the feed through the update feed's own Ed25519 verifier", async () => {
  const { signTestFeed, OTHER_FEED_KEY, TEST_FEED_TRUSTED_KEYS } = await import("../_helpers/codevalancheDesktopUpdateFeedSigningFixture.mts")
  const statement = { version: "9.9.9", channel: "stable", remoteFeatures: { computerUse: "disabled", issuedAt: "2026-10-15T12:00:00Z" } }
  const serve = (document: unknown) => async () => new Response(JSON.stringify(document), { status: 200 })
  const read = (store: ReturnType<typeof createCodevalancheDesktopRemoteKillSwitchStore>, document: unknown) =>
    fetchCodevalancheDesktopUpdateFeedDocument({
      feedUrl: "https://feed.invalid/latest.json",
      feedFetch: serve(document),
      trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
      remoteKillSwitch: store,
    })

  const unsigned = createCodevalancheDesktopRemoteKillSwitchStore({ filePath: null })
  await read(unsigned, statement)
  assert.equal(unsigned.read().computerUseDisabled, false, "unsigned: last known state kept")

  const foreign = createCodevalancheDesktopRemoteKillSwitchStore({ filePath: null })
  await read(foreign, signTestFeed(statement, OTHER_FEED_KEY))
  assert.equal(foreign.read().computerUseDisabled, false, "signed by an untrusted key: kept")

  const tampered = createCodevalancheDesktopRemoteKillSwitchStore({ filePath: null })
  const signedOn = signTestFeed({ ...statement, remoteFeatures: { computerUse: "enabled", issuedAt: "2026-10-15T12:00:00Z" } })
  await read(tampered, { ...signedOn, remoteFeatures: { computerUse: "disabled", issuedAt: "2026-10-15T12:00:00Z" } })
  assert.equal(tampered.read().computerUseDisabled, false, "tampered after signing: kept")

  const trusted = createCodevalancheDesktopRemoteKillSwitchStore({ filePath: null })
  await read(trusted, signTestFeed(statement))
  assert.equal(trusted.read().computerUseDisabled, true, "signed by the trusted key: switched off")
})

test("a remote off that cannot be written to disk still applies and says so (review LOW 6)", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cv-kill-switch-unwritable-"))
  const blocker = path.join(directory, "not-a-directory")
  writeFileSync(blocker, "x")
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", `
    const { createCodevalancheDesktopRemoteKillSwitchStore } = await import('./lib/desktop/codevalancheDesktopRemoteKillSwitch.ts');
    const { flushObservabilityLogs } = await import('./lib/observability/logger.ts');
    const store = createCodevalancheDesktopRemoteKillSwitchStore({ filePath: ${JSON.stringify(path.join(blocker, "remote-kill-switch.json"))} });
    store.observe({ ok: true, body: { remoteFeatures: { computerUse: 'disabled', issuedAt: '2026-10-15T10:00:00Z' } } });
    await flushObservabilityLogs();
    process.stdout.write(JSON.stringify({ disabled: store.read().computerUseDisabled }));
  `], { encoding: "utf8", env: { ...process.env, CODEVALANCHE_LOG_LEVEL: "warn", CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH: "" } })
  assert.equal(child.status, 0, child.stderr)
  const [warning, state] = child.stdout.trim().split("\n").map(line => JSON.parse(line))
  assert.equal(state.disabled, true, "the off applies in memory")
  assert.equal(warning.code, "remote_kill_switch_persist_failed", "the failed write is not silent")
  assert.equal(warning.level, "warn")
  assert.equal(warning.computerUseDisabled, true)
})
