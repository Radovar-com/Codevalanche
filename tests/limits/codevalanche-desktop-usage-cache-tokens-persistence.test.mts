import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import {
  readCodevalancheDesktopUsageSnapshot,
  writeCodevalancheDesktopProviderUsage,
} from "../../lib/desktop/codevalancheDesktopUsageStore.ts"

/**
 * BENCHMARK C, the persistence half.
 *
 * The card renders from a snapshot READ BACK OFF DISK, not from the record the
 * collector wrote. So carrying the cache counts through the type and the
 * formatter is only two thirds of the job: if the merge or the parse drops them,
 * the card is honest for exactly one render and wrong after the next reload —
 * the failure mode that looks like a UI bug and is not one.
 */

function withStore<T>(run: (env: Record<string, string>) => T): T {
  const dir = mkdtempSync(path.join(tmpdir(), "codevalanche-usage-cache-"))
  try {
    return run({ CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(dir, "usage.json") })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("cache read and cache creation survive a write and a read back", () => {
  withStore((env) => {
    writeCodevalancheDesktopProviderUsage("anthropic-cli", {
      lastTurnInputTokens: 500,
      lastTurnOutputTokens: 120,
      lastTurnCacheReadInputTokens: 200_000,
      lastTurnCacheCreationInputTokens: 4_096,
    }, env)

    const row = readCodevalancheDesktopUsageSnapshot(env)["anthropic-cli"]
    assert.equal(row?.lastTurnCacheReadInputTokens, 200_000)
    assert.equal(row?.lastTurnCacheCreationInputTokens, 4_096)
    assert.equal(row?.lastTurnInputTokens, 500, "the existing counts must be unaffected")
  })
})

test("they are actually on disk, not just in the returned object", () => {
  withStore((env) => {
    writeCodevalancheDesktopProviderUsage("anthropic-cli", {
      lastTurnCacheReadInputTokens: 77,
      lastTurnCacheCreationInputTokens: 88,
    }, env)
    const raw = JSON.parse(readFileSync(env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH!, "utf8")) as Record<string, unknown>
    const serialized = JSON.stringify(raw)
    assert.match(serialized, /"lastTurnCacheReadInputTokens":77/)
    assert.match(serialized, /"lastTurnCacheCreationInputTokens":88/)
  })
})

test("a later turn that reports no cache keeps the previous reading", () => {
  // The merge carries a previous value forward when a patch omits the field —
  // the same rule the rate-limit fields already follow. A turn that simply did
  // not mention cache must not erase what the last one measured.
  withStore((env) => {
    writeCodevalancheDesktopProviderUsage("anthropic-cli", {
      lastTurnCacheReadInputTokens: 1_000,
      lastTurnCacheCreationInputTokens: 2_000,
    }, env)
    writeCodevalancheDesktopProviderUsage("anthropic-cli", { lastTurnInputTokens: 5 }, env)

    const row = readCodevalancheDesktopUsageSnapshot(env)["anthropic-cli"]
    assert.equal(row?.lastTurnCacheReadInputTokens, 1_000)
    assert.equal(row?.lastTurnCacheCreationInputTokens, 2_000)
  })
})

test("another account on the same provider cannot inherit the previous account's cache reading", () => {
  withStore((env) => {
    writeCodevalancheDesktopProviderUsage("anthropic-cli", {
      credentialFingerprint: "account-a",
      lastTurnInputTokens: 500,
      lastTurnCacheReadInputTokens: 1_000,
      lastTurnCacheCreationInputTokens: 2_000,
    }, env)
    writeCodevalancheDesktopProviderUsage("anthropic-cli", {
      credentialFingerprint: "account-b",
      lastTurnInputTokens: 5,
    }, env)
    const row = readCodevalancheDesktopUsageSnapshot(env)["anthropic-cli"]
    assert.equal(row?.credentialFingerprint, "account-b")
    assert.equal(row?.lastTurnInputTokens, 5)
    assert.equal(row?.lastTurnCacheReadInputTokens, null)
    assert.equal(row?.lastTurnCacheCreationInputTokens, null)
  })
})

test("the same exact credential keeps its measured cache when a later write omits it", () => {
  withStore((env) => {
    writeCodevalancheDesktopProviderUsage("anthropic-cli", {
      credentialFingerprint: "account-a",
      lastTurnCacheReadInputTokens: 1_000,
      lastTurnCacheCreationInputTokens: 2_000,
    }, env)
    writeCodevalancheDesktopProviderUsage("anthropic-cli", {
      credentialFingerprint: "account-a",
      lastTurnInputTokens: 5,
    }, env)
    const row = readCodevalancheDesktopUsageSnapshot(env)["anthropic-cli"]
    assert.equal(row?.credentialFingerprint, "account-a")
    assert.equal(row?.lastTurnCacheReadInputTokens, 1_000)
    assert.equal(row?.lastTurnCacheCreationInputTokens, 2_000)
  })
})

test("a row written before these fields existed reads back as null, never 0", () => {
  // Forward compatibility with every usage.json already on disk. Parsing a
  // missing field as 0 would tell the user their cache went unused, which is a
  // claim the file never made.
  withStore((env) => {
    writeCodevalancheDesktopProviderUsage("anthropic-cli", { lastTurnInputTokens: 10 }, env)
    const row = readCodevalancheDesktopUsageSnapshot(env)["anthropic-cli"]
    assert.equal(row?.lastTurnCacheReadInputTokens, null)
    assert.equal(row?.lastTurnCacheCreationInputTokens, null)
  })
})

test("a non-numeric value on disk is refused rather than coerced", () => {
  withStore((env) => {
    writeCodevalancheDesktopProviderUsage("anthropic-cli", {
      lastTurnCacheReadInputTokens: "200000" as unknown as number,
    }, env)
    const row = readCodevalancheDesktopUsageSnapshot(env)["anthropic-cli"]
    assert.equal(row?.lastTurnCacheReadInputTokens, null, "a string count is not a count")
  })
})
