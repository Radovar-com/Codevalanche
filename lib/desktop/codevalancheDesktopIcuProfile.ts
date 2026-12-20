import packageMetadata from "../../package.json" with { type: "json" }
import { resolveAiUsageLedgerRootPath } from "../ai-usage/ledgerRootPath.ts"
import { getEnvironment } from "../config/environment.ts"
import { resolveCodevalancheKernelHostPath } from "./codevalancheKernelHostPath.ts"
import { registerLiveStateSource } from "./codevalancheDesktopLiveStatePublisher.ts"
import { codevalancheDesktopReleaseHistoryDatePresentation } from "./codevalancheDesktopReleaseHistoryDatePresentation.ts"

/**
 * Astra 131 phase 2: the inputs of the release-history, Profile and AI usage
 * routes that only this process can compute, published as the `icuProfile`
 * live-state key (desktop/src-tauri/src/proxy/http_ingress/kernel_client.rs).
 *
 * The shell calls the same kernel host these routes call and answers the
 * kernel's runtime questions itself only inside a subset pinned against this
 * runtime (tests/fixtures/astra131/icu-vectors.json): the runtime versions say
 * whether the pins hold, and the default collator says whether the collation
 * subset applies. Everything else here is the value the route computes, taken
 * from the same functions, so a native answer starts from the same request.
 *
 * Every value is constant for the life of the process; the publisher re-reads
 * it on each heartbeat and republishes through a fence if it ever changes.
 * Nothing is published while these routes run Node's own domain instead of
 * the kernel host, since the shell then has nothing to answer.
 */
export function readCodevalancheDesktopIcuProfile(): Readonly<Record<string, unknown>> | undefined {
  const env = getEnvironment()
  if (env.CODEVALANCHE_DESKTOP_API_BACKEND === "node") return undefined
  const kernelHostPath = resolveCodevalancheKernelHostPath({ env })
  if (!kernelHostPath) return undefined
  // The release-history route's own expression (app/api/codevalanche-desktop/release-history/route.ts).
  const currentVersion = process.env.CODEVALANCHE_DESKTOP_CURRENT_VERSION
    || process.env.npm_package_version
    || packageMetadata.version
  const collator = new Intl.Collator().resolvedOptions()
  return {
    protocolVersion: 1,
    runtime: {
      node: process.version,
      icu: process.versions.icu ?? null,
      unicode: process.versions.unicode ?? null,
      cldr: process.versions.cldr ?? null,
      tz: process.versions.tz ?? null,
    },
    collator: {
      locale: collator.locale,
      usage: collator.usage,
      sensitivity: collator.sensitivity,
      ignorePunctuation: collator.ignorePunctuation,
      collation: collator.collation,
      numeric: collator.numeric ?? false,
      caseFirst: collator.caseFirst ?? "false",
    },
    kernelHostPath,
    // The first kernel request of `tryReadNativeDesktopReleaseHistory`.
    releaseHistory: {
      cwd: process.cwd().toWellFormed(),
      currentVersion: currentVersion.toWellFormed(),
      currentVersionUnits: Array.from({ length: currentVersion.length }, (_, i) => currentVersion.charCodeAt(i)),
      ...(env.CODEVALANCHE_DESKTOP_USER_DATA_DIR ? { userDataDir: env.CODEVALANCHE_DESKTOP_USER_DATA_DIR.toWellFormed() } : {}),
      datePresentation: codevalancheDesktopReleaseHistoryDatePresentation(),
    },
    usage: { ledgerRootPath: resolveAiUsageLedgerRootPath().toWellFormed() },
  }
}

registerLiveStateSource("icuProfile", readCodevalancheDesktopIcuProfile)
