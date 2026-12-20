// Owner decision 20 Oct 2026 (Maintainer, launch night): the first stable releases
// (1.0.0 and 1.0.1) are published WITHOUT the production-readiness authority,
// because that authority could not yet be satisfied honestly (no Windows
// Authenticode certificate, and two evidence producers that do not exist yet).
//
// This is NOT a pass and must never read as one. It is an explicit, written
// owner waiver, bound to ONE release: the channel, the version, the commit and
// the exact installer bytes. A waiver for anything else is refused, and a
// waiver is only consulted when no readiness index was supplied, so it can
// never mask a readiness report that exists and is blocked.

export const OWNER_READINESS_WAIVER_SCHEMA = "codevalanche.desktop.owner-readiness-waiver@1"
const COMMIT = /^[a-f0-9]{40}$/u
const SHA256 = /^[a-f0-9]{64}$/u

/**
 * @param {any} waiver parsed waiver record
 * @param {{ channel: string, version: string, sourceCommit: string, installerSha256: string }} release
 */
export function assessCodevalancheDesktopOwnerReadinessWaiver(waiver, release) {
  const refuse = (code, detail) => { throw new Error(`${code}: ${detail}`) }
  if (!waiver || typeof waiver !== "object" || Array.isArray(waiver)) refuse("owner_waiver_invalid", "waiver must be a JSON object")
  if (waiver.schema !== OWNER_READINESS_WAIVER_SCHEMA) refuse("owner_waiver_schema_invalid", `schema must be ${OWNER_READINESS_WAIVER_SCHEMA}`)
  if (release.channel === "dev") refuse("owner_waiver_not_applicable", "the dev channel is unqualified by design and takes no waiver")
  if (waiver.channel !== release.channel) refuse("owner_waiver_channel_mismatch", `waiver is for ${waiver.channel}, release is ${release.channel}`)
  if (waiver.version !== release.version) refuse("owner_waiver_version_mismatch", `waiver is for ${waiver.version}, release is ${release.version}`)
  if (!COMMIT.test(String(waiver.sourceCommit ?? "")) || waiver.sourceCommit !== release.sourceCommit) {
    refuse("owner_waiver_commit_mismatch", "waiver does not name the release-bound commit")
  }
  if (!SHA256.test(String(waiver.installerSha256 ?? "")) || waiver.installerSha256 !== release.installerSha256) {
    refuse("owner_waiver_installer_mismatch", "waiver does not name the installer being published")
  }
  for (const field of ["owner", "decidedAt", "reason"]) {
    if (typeof waiver[field] !== "string" || waiver[field].trim() === "") refuse("owner_waiver_incomplete", `${field} is required`)
  }
  if (!Array.isArray(waiver.skipped) || waiver.skipped.length === 0 || waiver.skipped.some((item) => typeof item !== "string" || !item.trim())) {
    refuse("owner_waiver_incomplete", "skipped must list what was not qualified")
  }
  return {
    schema: "codevalanche.desktop.publication-qualification@1",
    channel: release.channel,
    platform: "windows",
    mode: "owner-waived-unqualified",
    productionQualified: false,
    sourceCommit: release.sourceCommit,
    installerSha256: release.installerSha256,
    owner: waiver.owner,
    decidedAt: waiver.decidedAt,
    skipped: [...waiver.skipped],
  }
}
