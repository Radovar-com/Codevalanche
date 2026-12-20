import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheDesktopCliUnavailableUpdateRoute,
  isCodevalancheDesktopCliUpdateRouteShape,
} from "../../lib/desktop/codevalancheDesktopCliQualification.ts"
import {
  CODEVALANCHE_HARNESS_REGISTRY,
  fetchCodevalancheHarnessLatestVersion,
  readCodevalancheHarnessVersionDocument,
  resolveCodevalancheHarnessForCliId,
} from "../../lib/ai/codevalancheHarnessRegistry.ts"
import {
  compareCodevalancheDesktopCliVersions,
  readCodevalancheDesktopCliUpdateReport,
  resolveCodevalancheDesktopCliUpdateAvailability,
} from "../../lib/desktop/codevalancheDesktopCliUpdateAvailability.ts"

/* ---------------------------------------------------------------- the law */

// Observation and mutation are deliberately separate: Codevalanche may report an
// upstream version without claiming it can replace the binary it runs.
test("every release channel declares observation separately from Codevalanche update capability", () => {
  for (const descriptor of CODEVALANCHE_HARNESS_REGISTRY) {
    if (!descriptor.update.sourceUrl) continue
    assert.ok(
      descriptor.update.sourceUrl.startsWith("https://") && descriptor.update.artifactName,
      `${descriptor.id} update source must be https and name its artifact`,
    )
  }
})

test("Codex has an authoritative observation channel while ZCode honestly has none", () => {
  assert.equal(resolveCodevalancheHarnessForCliId("codex")?.update.artifactName, "@openai/codex")
  assert.equal(resolveCodevalancheHarnessForCliId("claude")?.update.artifactName, "@anthropic-ai/claude-code")
  // ZCode is a registered harness with a CLI id (Projects stage 2), but it
  // updates itself: no published version source, so nothing to observe or nag.
  const zcode = resolveCodevalancheHarnessForCliId("zcode")
  assert.equal(zcode?.update.strategy, "self-managed")
  assert.equal(zcode?.update.sourceUrl, null)
  assert.equal(zcode?.update.notifyUser, false)
})

/* ------------------------------------------------------- version ordering */

test("version ordering: newer, older, equal, padded and prerelease", () => {
  assert.ok((compareCodevalancheDesktopCliVersions("2.1.225", "2.1.227") ?? 0) < 0)
  assert.ok((compareCodevalancheDesktopCliVersions("2.1.227", "2.1.225") ?? 0) > 0)
  assert.equal(compareCodevalancheDesktopCliVersions("2.1.227", "2.1.227"), 0)
  // Double-digit segments order numerically, not lexically: the classic bug
  // where 2.1.9 is reported as newer than 2.1.10.
  assert.ok((compareCodevalancheDesktopCliVersions("2.1.9", "2.1.10") ?? 0) < 0)
  // Missing segments are zeros, as every package manager reads them.
  assert.equal(compareCodevalancheDesktopCliVersions("2.1", "2.1.0"), 0)
  assert.ok((compareCodevalancheDesktopCliVersions("2.1", "2.1.1") ?? 0) < 0)
  // A release outranks its own prerelease; build metadata is not precedence.
  assert.ok((compareCodevalancheDesktopCliVersions("2.1.0-beta.3", "2.1.0") ?? 0) < 0)
  assert.equal(compareCodevalancheDesktopCliVersions("2.1.0+abc", "2.1.0"), 0)
  assert.equal(compareCodevalancheDesktopCliVersions("v2.1.0", "2.1.0"), 0)
})

test("version ordering refuses rather than guesses on unorderable input", () => {
  assert.equal(compareCodevalancheDesktopCliVersions("2026.08.11-nightly-sha", "next"), null)
  assert.equal(compareCodevalancheDesktopCliVersions("", "2.1.0"), null)
  assert.equal(compareCodevalancheDesktopCliVersions("2.1.0", "not-a-version"), null)
})

/* ------------------------------------------------------------ the verdict */

const BASE = {
  cliId: "claude" as CodevalancheDesktopCliId,
  installed: true,
  installedVersion: "2.1.225",
  channel: "@anthropic-ai/claude-code",
  latestVersion: "2.1.227",
}

test("a genuinely newer published version is the only thing that reports update_available", () => {
  assert.deepEqual(resolveCodevalancheDesktopCliUpdateAvailability(BASE), {
    kind: "update_available",
    installedVersion: "2.1.225",
    latestVersion: "2.1.227",
    channel: "@anthropic-ai/claude-code",
  })
})

// FAIL-QUIET. Each of these used to be the tempting place to show a nag; every
// one of them is a state where Codevalanche does not know the user is behind.
test("silence, not a nag, for every state that is not evidence of being behind", () => {
  const quiet = (overrides: Partial<typeof BASE>, reason: string) => {
    const result = resolveCodevalancheDesktopCliUpdateAvailability({ ...BASE, ...overrides })
    assert.equal(result.kind, "unknown")
    assert.equal(result.kind === "unknown" ? result.reason : null, reason)
  }
  quiet({ channel: null }, "no_release_channel")
  quiet({ installed: false }, "not_installed")
  quiet({ installedVersion: null }, "installed_version_unreadable")
  quiet({ installedVersion: "   " }, "installed_version_unreadable")
  quiet({ latestVersion: null }, "channel_unavailable")
  quiet({ installedVersion: "nightly", latestVersion: "2.1.227" }, "versions_not_comparable")
})

test("a user ahead of the channel is up_to_date, never told to move backwards", () => {
  const result = resolveCodevalancheDesktopCliUpdateAvailability({
    ...BASE,
    installedVersion: "2.2.0",
    latestVersion: "2.1.227",
  })
  assert.equal(result.kind, "up_to_date")
})

/* --------------------------------------------------------- the wire layer */

test("the registry reader takes a version only from a well-formed document", () => {
  assert.equal(readCodevalancheHarnessVersionDocument('{"version":"2.1.227"}'), "2.1.227")
  assert.equal(readCodevalancheHarnessVersionDocument('{"version":"  2.1.227  "}'), "2.1.227")
  assert.equal(readCodevalancheHarnessVersionDocument("not json"), null)
  assert.equal(readCodevalancheHarnessVersionDocument('{"version":""}'), null)
  assert.equal(readCodevalancheHarnessVersionDocument('{"version":42}'), null)
  assert.equal(readCodevalancheHarnessVersionDocument('{"version":"latest"}'), null)
  assert.equal(readCodevalancheHarnessVersionDocument("{}"), null)
})

test("an unreachable, refusing or hostile channel yields null instead of throwing", async () => {
  const sourceUrl = "https://registry.invalid/x"
  assert.equal(
    await fetchCodevalancheHarnessLatestVersion({
      sourceUrl,
      fetchImpl: async () => { throw new Error("ENOTFOUND") },
    }),
    null,
  )
  assert.equal(
    await fetchCodevalancheHarnessLatestVersion({
      sourceUrl,
      fetchImpl: async () => ({ ok: false, status: 503, text: async () => "" }),
    }),
    null,
  )
  assert.equal(
    await fetchCodevalancheHarnessLatestVersion({
      sourceUrl,
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "x".repeat(300_000) }),
    }),
    null,
  )
})

test("the update report parser normalizes legacy @1 rows without routes to @2 unavailable evidence", () => {
  const report = readCodevalancheDesktopCliUpdateReport({
    schema: "codevalanche.desktop.cli-updates@1",
    platform: "win32",
    checkedAt: new Date(0).toISOString(),
    clis: [{
      cliId: "claude",
      label: "Claude Code CLI",
      updateRunnable: true,
      availability: {
        kind: "update_available",
        installedVersion: "2.1.225",
        latestVersion: "2.1.227",
        channel: "@anthropic-ai/claude-code",
      },
    }],
  })

  assert.equal(report?.schema, "codevalanche.desktop.cli-updates@2")
  assert.equal(report?.clis[0]?.updateRunnable, false)
  assert.equal(report?.clis[0]?.updateRoute.kind, "unavailable")
  assert.equal(
    report?.clis[0]?.updateRoute.kind === "unavailable" ? report.clis[0].updateRoute.reason : null,
    "legacy_unverified",
  )
})

test("the update report parser rejects corrupted @2 route identity and fingerprint derivations", () => {
  const route = buildCodevalancheDesktopCliUnavailableUpdateRoute({
    cliId: "claude",
    executablePath: "C:\\Users\\owner\\.local\\bin\\claude.exe",
    detectedVersion: "2.1.225",
    reason: "unmanaged_install",
    detail: "fixture",
  })
  for (const updateRoute of [
    { ...route, routeId: `${route.routeId}-forged` },
    { ...route, fingerprint: `${route.fingerprint}-forged` },
  ]) {
    const report = readCodevalancheDesktopCliUpdateReport({
      schema: "codevalanche.desktop.cli-updates@2",
      platform: "win32",
      checkedAt: new Date(0).toISOString(),
      clis: [{
        cliId: "claude",
        label: "Claude Code CLI",
        updateRunnable: true,
        updateRoute,
        availability: {
          kind: "update_available",
          installedVersion: "2.1.225",
          latestVersion: "2.1.227",
          channel: "@anthropic-ai/claude-code",
        },
      }],
    })
    assert.equal(report, null)
  }
})

test("the route parser rejects every retired npm mutation route and ownership variant", () => {
  for (const [cliId, kind, packageName, binName] of [
    ["claude", "claude_npm_global", "@anthropic-ai/claude-code", "claude"],
    ["gemini", "gemini_npm_global", "@google/gemini-cli", "gemini"],
    ["kimi", "kimi_npm_global", "@moonshot-ai/kimi-cli", "kimi"],
  ]) {
    for (const ownership of ["package_bin", "global_bin_shim", "platform_package_program"]) {
      const route = {
        schema: "codevalanche.desktop.cli-update-route@2", kind, cliId,
        routeId: `codevalanche.cli-update-route/${kind}/fixture`, fingerprint: "fnv1a32:0",
        selectedExecutable: { path: `C:/npm/${binName}.cmd`, version: "1.0.0" },
        evidence: {
          kind: "npm_global_package", packageName, packageVersion: "1.0.0",
          prefixPath: "C:/npm", canonicalPrefixPath: "C:/npm",
          packageRootPath: `C:/npm/node_modules/${packageName}`,
          canonicalPackageRootPath: `C:/npm/node_modules/${packageName}`,
          packageJsonPath: `C:/npm/node_modules/${packageName}/package.json`, binName,
          binTargetPath: `C:/npm/node_modules/${packageName}/cli.js`,
          canonicalBinTargetPath: `C:/npm/node_modules/${packageName}/cli.js`,
          canonicalExecutablePath: `C:/npm/${binName}.cmd`, ownership,
        },
      }
      assert.equal(isCodevalancheDesktopCliUpdateRouteShape(route), false, `${kind}: ${ownership}`)
    }
  }
})

test("a Codex release route is closed to Codex, one regular file and its own evidence", async () => {
  const {
    CODEVALANCHE_DESKTOP_CLI_UPDATE_ROUTE_SCHEMA,
    deriveCodevalancheDesktopCliUpdateRouteFingerprint,
    deriveCodevalancheDesktopCliUpdateRouteId,
    verifyCodevalancheDesktopCliUpdateRouteDerivation,
  } = await import("../../lib/desktop/codevalancheDesktopCliQualification.ts")
  const seal = (cliId: string, evidence: Record<string, unknown>) => {
    const body = {
      schema: CODEVALANCHE_DESKTOP_CLI_UPDATE_ROUTE_SCHEMA,
      kind: "codex_release_update",
      cliId,
      selectedExecutable: { path: "C:\\tools\\codex.exe", version: "0.160.0" },
      evidence,
    }
    const withId = { ...body, routeId: deriveCodevalancheDesktopCliUpdateRouteId(body as never) }
    return { ...withId, fingerprint: deriveCodevalancheDesktopCliUpdateRouteFingerprint(withId) }
  }
  const evidence = {
    kind: "codex_release_install",
    canonicalExecutablePath: "C:\\tools\\codex.exe",
    filesystemEntry: "regular_file",
    symbolicLink: false,
  }
  assert.equal(verifyCodevalancheDesktopCliUpdateRouteDerivation(seal("codex", evidence)), true)
  assert.equal(seal("codex", evidence).kind, "codex_release_update")
  assert.equal(verifyCodevalancheDesktopCliUpdateRouteDerivation(seal("claude", evidence)), false)
  assert.equal(verifyCodevalancheDesktopCliUpdateRouteDerivation(seal("codex", { ...evidence, symbolicLink: true })), false)
  assert.equal(verifyCodevalancheDesktopCliUpdateRouteDerivation(seal("codex", { ...evidence, filesystemEntry: "directory" })), false)
  assert.equal(verifyCodevalancheDesktopCliUpdateRouteDerivation(seal("codex", { ...evidence, extra: 1 })), false)
})
