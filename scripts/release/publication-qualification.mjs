// CVX-029 / SCL-15: public (non-dev) promotion must CONSUME the existing
// production-readiness authority at the publication boundary, not rely on an
// optional separate command. This module is the pure decision; the publisher
// runs the authority in-process and passes the report here BEFORE any `gh`
// mutation.
//
// Decisions encoded here, and nothing more:
//   * dev keeps its deliberately unqualified route. It is reported as
//     `dev-unqualified` and can never be labelled production-qualified.
//   * every other channel needs a report of the canonical schema whose
//     sourceCommit AND measured repository HEAD equal the release-bound commit,
//     with a clean tree, and whose `tauri-only-shell` gate verified the EXACT
//     installer bytes being published (SHA-256 evidence).
//   * Windows and macOS are separate scopes: a Windows publication requires
//     every gate except `macos-release` to be achieved/waived. macOS is never
//     reported as qualified by this verdict and its open state is carried in
//     the result instead of silently blocking or certifying Windows.
//   * a waived gate (only the explicit A2 Authenticode exception today) is
//     surfaced as `ready-with-exceptions`, never as a plain PASS.

export const PUBLICATION_QUALIFICATION_SCHEMA = "codevalanche.desktop.publication-qualification@1"
const REPORT_SCHEMA = "codevalanche.production-readiness@1"
const COMMIT = /^[a-f0-9]{40}$/u
const SHA256 = /^[a-f0-9]{64}$/u
const PLATFORM_EXCLUDED_GATES = Object.freeze({ windows: Object.freeze(["macos-release"]) })

export class PublicationQualificationRefusal extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`)
    this.code = code
  }
}
const refuse = (code, detail) => { throw new PublicationQualificationRefusal(code, detail) }

/**
 * @param {{ channel: string, platform?: string, sourceCommit: string, installerSha256: string, report?: any }} input
 */
export function assessCodevalancheDesktopPublicationQualification(input) {
  const channel = String(input?.channel ?? "")
  const platform = input?.platform ?? "windows"
  if (channel === "") refuse("publication_channel_missing", "channel is required")
  if (channel === "dev") {
    return { schema: PUBLICATION_QUALIFICATION_SCHEMA, channel, platform, mode: "dev-unqualified", productionQualified: false }
  }
  const excluded = PLATFORM_EXCLUDED_GATES[platform]
  if (!excluded) refuse("publication_platform_unsupported", `no publication scope is defined for platform ${JSON.stringify(platform)}`)
  const sourceCommit = String(input.sourceCommit ?? "")
  if (!COMMIT.test(sourceCommit)) refuse("publication_commit_invalid", "release-bound commit must be a full lowercase commit id")
  const installerSha256 = String(input.installerSha256 ?? "")
  if (!SHA256.test(installerSha256)) refuse("publication_installer_digest_invalid", "installer SHA-256 must be 64 lowercase hex")

  const report = input.report
  if (!report || typeof report !== "object") refuse("publication_readiness_missing", `channel ${channel} requires a production-readiness report`)
  if (report.schema !== REPORT_SCHEMA) refuse("publication_readiness_schema_invalid", `report schema must be ${REPORT_SCHEMA}`)
  if (report.sourceCommit !== sourceCommit) refuse("publication_readiness_commit_mismatch", `report qualifies ${report.sourceCommit}, release is bound to ${sourceCommit}`)
  if (report.repository?.head !== sourceCommit) refuse("publication_readiness_head_mismatch", "the measured repository HEAD is not the release-bound commit")
  if (report.repository?.dirtyEntries !== 0) refuse("publication_readiness_tree_dirty", "the measured repository tree is not clean")
  const gates = Array.isArray(report.gates) ? report.gates : refuse("publication_readiness_gates_missing", "report has no gates")
  const ids = new Set(gates.map((gate) => gate?.id))
  if (ids.size !== gates.length) refuse("publication_readiness_gates_duplicate", "report repeats a gate id")

  const inScope = gates.filter((gate) => !excluded.includes(gate.id))
  const blocked = inScope.filter((gate) => gate.status !== "achieved" && gate.status !== "waived").map((gate) => gate.id)
  if (blocked.length > 0) refuse("publication_readiness_blocked", `${platform} gates not achieved: ${blocked.join(", ")}`)
  for (const required of ["canonical-tests", "tauri-only-shell", `${platform}-install`, `${platform}-signing`]) {
    if (!ids.has(required)) refuse("publication_readiness_gate_absent", `required gate ${required} is absent`)
  }
  const shell = gates.find((gate) => gate.id === "tauri-only-shell")
  const installerEvidence = (Array.isArray(shell.evidence) ? shell.evidence : []).filter((item) => item?.kind === "windows-installer")
  if (installerEvidence.length !== 1 || installerEvidence[0].sha256 !== installerSha256) {
    refuse("publication_readiness_installer_mismatch", "the readiness authority did not verify the installer being published")
  }
  const waived = inScope.filter((gate) => gate.status === "waived").map((gate) => gate.id)
  const outOfScope = gates.filter((gate) => excluded.includes(gate.id)).map((gate) => ({ id: gate.id, status: gate.status, qualifiedByThisVerdict: false }))
  return {
    schema: PUBLICATION_QUALIFICATION_SCHEMA,
    channel,
    platform,
    mode: waived.length > 0 ? "ready-with-exceptions" : "qualified",
    productionQualified: true,
    sourceCommit,
    installerSha256,
    waivedGates: waived,
    outOfScopeGates: outOfScope,
    reportGeneratedAt: report.generatedAt ?? null,
  }
}
