import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { GATE_PHASES } from "../canonical-gate-phases.mjs"
import { WINDOWS_AUTHENTICODE_EXCEPTION, acknowledgesWindowsAuthenticodeException, isBoundTauriUpdaterSignature } from "./windows-authenticode-policy.mjs"
import {
  CODEVALANCHE_DESKTOP_TAURI_ARTIFACT_CONSTANTS,
} from "../verify-codevalanche-desktop-tauri-artifact.mjs"
import { verifySupplyChainEvidence } from "../codevalanche-desktop-supply-chain-evidence.mjs"
import {
  verifyCodevalancheUserBrowserInstalledAcceptance,
} from "./user-browser-installed-acceptance-evidence.mjs"

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const INDEX_SCHEMA = "codevalanche.production-readiness-input@1"
const REPORT_SCHEMA = "codevalanche.production-readiness@1"
const SHA256_PATTERN = /^[a-f0-9]{64}$/u
const COMMIT_PATTERN = /^[a-f0-9]{40}$/u
const EVIDENCE_MAX_AGE_MS = 24 * 60 * 60 * 1_000
const CLOCK_SKEW_MS = 5 * 60 * 1_000
const CODEX_MANIFEST_RELATIVE = path.join(
  "resources",
  "runtime",
  "codex-cli",
  "codevalanche-codex-cli-package.json",
)
const REQUIRED_CODEX_FILES = Object.freeze([
  "bin/codex.exe",
  "bin/codex-code-mode-host.exe",
  "codex-package.json",
  "codex-path/rg.exe",
  "codex-resources/codex-command-runner.exe",
  "codex-resources/codex-windows-sandbox-setup.exe",
])

export const PRODUCTION_READINESS_GATE_IDS = Object.freeze([
  "canonical-tests",
  "tauri-only-shell",
  "guest-boot",
  "bundled-codex",
  "user-browser",
  "security",
  "size-performance",
  "windows-install",
  "windows-signing",
  "macos-release",
])

const GATE_TITLES = Object.freeze({
  "canonical-tests": "Canonical tests describe this exact tree",
  "tauri-only-shell": "Final package is Tauri-only",
  "guest-boot": "Fresh installed profile boots as guest",
  "bundled-codex": "Installed package contains a verified Codex closure",
  "user-browser": "UserBrowser production capability is available",
  security: "Security evidence is green",
  "size-performance": "Installer size and installed performance are measured",
  "windows-install": "Windows install, launch, and uninstall rehearsal is green",
  "windows-signing": "Windows signing policy and cryptographic updater evidence",
  "macos-release": "macOS signing, notarization, and installed proof are verified",
})

export async function verifyProductionReadinessInternal(input = {}, supplyChainExtraction) {
  const nowMs = Date.now()
  const generatedAt = new Date(nowMs).toISOString()
  const repoRoot = canonicalDirectory(input.repoRoot || repositoryRoot)
  const indexPath = path.resolve(
    input.indexPath || path.join(repoRoot, "dist-tauri", "codevalanche-production-readiness-input.json"),
  )
  const loadedIndex = readJsonEvidence(indexPath, repoRoot, "input index")
  if (!loadedIndex.ok) return blockedReport(repoRoot, indexPath, loadedIndex.blocker)

  const index = loadedIndex.value
  const indexProblems = validateIndex(index, nowMs)
  if (indexProblems.length > 0) {
    return blockedReport(repoRoot, indexPath, blocker("index_invalid", indexProblems.join("; ")))
  }

  // Repository identity is measured here. A caller-supplied state would let a
  // dirty or different tree impersonate the commit named by the evidence index.
  const repositoryState = captureRepositoryState(repoRoot)
  const receiptSet = loadReceiptSet(
    index.receipts,
    path.dirname(indexPath),
    repoRoot,
    Date.parse(index.generatedAt),
    nowMs,
  )
  const gates = []
  const supplyChainVerification = await verifyReadinessSupplyChain(
    index,
    receiptSet.supplyChain,
    repoRoot,
    supplyChainExtraction,
  )

  const canonicalGate = canonicalTestsGate(index, repositoryState, receiptSet.canonicalGate)
  gates.push(canonicalGate)

  const tauriGate = tauriOnlyGate(index, receiptSet.tauriArtifact, supplyChainVerification, repoRoot)
  gates.push(tauriGate)

  gates.push(guestBootGate(receiptSet.windowsInstall))
  gates.push(bundledCodexGate(supplyChainVerification))

  const capabilityTruth = readCapabilityTruth(repoRoot)
  gates.push(userBrowserCapabilityGate(
    capabilityTruth.userBrowser,
    receiptSet.userBrowserInstalled,
    canonicalGate,
    index,
    repoRoot,
  ))

  gates.push(securityGate(receiptSet.securityAudit, canonicalGate, index, repoRoot))
  gates.push(sizePerformanceGate(
    receiptSet.tauriArtifact,
    receiptSet.performance,
    repoRoot,
    tauriGate,
  ))
  gates.push(windowsInstallGate(receiptSet.windowsInstall, repoRoot))
  gates.push(releaseEvidenceGate(
    "windows-signing",
    "windows",
    index,
    receiptSet.windowsRelease,
    receiptSet.tauriArtifact,
  ))
  gates.push(releaseEvidenceGate("macos-release", "macos", index, receiptSet.macosRelease, null))

  const achievedCount = gates.filter((gate) => gate.status === "achieved").length
  const waivedCount = gates.filter((gate) => gate.status === "waived").length
  const blockedCount = gates.length - achievedCount - waivedCount
  return {
    schema: REPORT_SCHEMA,
    generatedAt,
    sourceCommit: index.sourceCommit,
    repository: {
      root: repoRoot,
      head: repositoryState.head ?? null,
      dirtyEntries: Number.isInteger(repositoryState.dirtyEntries)
        ? repositoryState.dirtyEntries
        : null,
    },
    index: evidenceDescriptor("input-index", indexPath),
    status: blockedCount === 0 ? waivedCount > 0 ? "ready-with-exceptions" : "achieved" : "blocked",
    releaseAllowed: blockedCount === 0,
    summary: { achievedCount, waivedCount, blockedCount, gateCount: gates.length },
    gates,
  }
}

export function renderProductionReadiness(report) {
  const lines = [
    `Production readiness: ${report.status.toUpperCase()}`,
    `Source commit: ${report.sourceCommit || "unknown"}`,
    `Gates: ${report.summary.achievedCount} achieved, ${report.summary.waivedCount || 0} waived, ${report.summary.blockedCount} blocked`,
    "",
  ]
  for (const gate of report.gates) {
    lines.push(`[${gate.status.toUpperCase()}] ${gate.id} — ${gate.title}`)
    for (const item of gate.blockers) lines.push(`  blocker ${item.code}: ${item.message}`)
    for (const evidence of gate.evidence) lines.push(`  evidence ${evidence.kind}: ${evidence.path}`)
  }
  return lines.join("\n")
}

export function canonicalTestsGate(index, repositoryState, receipt) {
  const blockers = [...receipt.blockers]
  const value = receipt.value
  if (!COMMIT_PATTERN.test(String(repositoryState.head || ""))) {
    blockers.push(blocker("repository_head_unavailable", "The repository HEAD could not be captured."))
  } else if (repositoryState.head !== index.sourceCommit) {
    blockers.push(blocker(
      "repository_head_mismatch",
      `The index names ${index.sourceCommit}, but the current tree is ${repositoryState.head}.`,
    ))
  }
  if (repositoryState.dirtyEntries !== 0) {
    blockers.push(blocker(
      "repository_dirty",
      `The working tree has ${repositoryState.dirtyEntries ?? "unknown"} dirty entries.`,
    ))
  }
  if (value) {
    if (value.schema !== "codevalanche.canonical-gate@1") {
      blockers.push(blocker(
        "canonical_receipt_schema_invalid",
        "Canonical test receipt schema is invalid.",
      ))
    }
    if (value.scope !== "all") blockers.push(blocker("canonical_scope_not_all", "Canonical receipt scope is not all."))
    if (value.head !== index.sourceCommit) blockers.push(blocker("canonical_head_mismatch", "Canonical receipt is for another commit."))
    if (value.dirtyEntries !== 0) blockers.push(blocker("canonical_tree_dirty", "Canonical receipt was captured from a dirty tree."))
    if (value.repoState?.valid !== true) blockers.push(blocker("canonical_repo_state_invalid", "Canonical receipt rejected repository drift."))
    if (value.green !== true) blockers.push(blocker("canonical_receipt_red", "Canonical receipt is not green."))
    if ((value.unattributed || []).length > 0) blockers.push(blocker("canonical_unattributed_failures", "Canonical receipt has unattributed failures."))
    const phases = Array.isArray(value.phases) ? value.phases : []
    if (value.sourceQualification != null || phases.some((phase) => phase != null
      && (Object.hasOwn(phase, "sourceScope") || Object.hasOwn(phase, "sourceQualification")))) {
      blockers.push(blocker(
        "canonical_source_only_qualification",
        "Source-only qualification cannot satisfy canonical full-release acceptance.",
      ))
    }
    const ids = phases.map((phase) => phase?.id)
    if (new Set(ids).size !== ids.length) blockers.push(blocker("canonical_duplicate_phase", "Canonical receipt repeats a phase."))
    for (const phase of GATE_PHASES) {
      const observed = phases.find((candidate) => candidate?.id === phase.id)
      if (!observed) {
        blockers.push(blocker("canonical_phase_missing", `Canonical receipt is missing ${phase.id}.`))
        continue
      }
      if (observed.status !== "PASS") {
        blockers.push(blocker("canonical_phase_not_passed", `${phase.id} is ${observed.status || "unknown"}.`))
      }
      if (phase.kind === "tap" && (!Number.isInteger(observed.pass) || observed.pass <= 0)) {
        const honestEmpty = typeof phase.emptyIsHonestWhen === "string"
          && String(observed.summary || "").includes(phase.emptyIsHonestWhen)
        if (!honestEmpty) {
          blockers.push(blocker("canonical_phase_vacuous", `${phase.id} did not prove that any test passed.`))
        }
      }
    }
  }
  return gate("canonical-tests", blockers, receipt.evidence)
}

function tauriOnlyGate(index, receipt, supplyChain, repoRoot) {
  const blockers = [...receipt.blockers, ...supplyChain.blockers]
  const value = receipt.value
  const evidence = [...receipt.evidence, ...supplyChain.evidence]
  if (value) {
    if (value.schema !== "codevalanche.desktop.tauri-artifact-receipt@1") blockers.push(blocker("tauri_receipt_schema_invalid", "Tauri artifact receipt schema is invalid."))
    if (value.ok !== true || value.mode !== "verify") blockers.push(blocker("tauri_artifact_not_verified", "Tauri artifact verifier did not pass in verify mode."))
    if (!Array.isArray(value.errors) || value.errors.length > 0) blockers.push(blocker("tauri_artifact_errors", "Tauri artifact receipt contains errors."))
    if (value.scan?.truncated !== false) blockers.push(blocker("tauri_scan_incomplete", "Tauri artifact scan was truncated or unrecorded."))
    if (value.residue?.count !== 0) blockers.push(blocker("electron_residue_present", "Electron or Chromium residue remains in the artifact."))
    if (value.forbidden?.count !== 0) blockers.push(blocker("forbidden_artifact_paths", "Forbidden repository paths remain in the artifact."))
    if (value.buildInfo?.commit !== index.sourceCommit) blockers.push(blocker("artifact_commit_unbound", "Artifact build info is not bound to the indexed commit."))
    const descriptor = supplyChain.descriptor
    if (!descriptor) {
      blockers.push(blocker("supply_chain_verification_missing", "The installed payload was not reverified from the bound installer."))
    } else {
      if (descriptor.sourceCommit !== index.sourceCommit) {
        blockers.push(blocker("supply_chain_commit_mismatch", "Supply-chain verification is for another source commit."))
      }
      if (descriptor.postBundle?.fileCount !== value.size?.payloadFileCount
        || descriptor.postBundle?.totalBytes !== value.size?.payloadBytes) {
        blockers.push(blocker("tauri_artifact_tree_drift", "Verified post_bundle totals do not match the Tauri artifact receipt."))
      }
      const liveScan = descriptor.inspection?.liveScan
      if (!liveScan) {
        blockers.push(blocker("tauri_artifact_live_scan_missing", "The verified extraction did not produce a readiness scan."))
      } else {
      if (liveScan.unsafe.length > 0) {
        blockers.push(blocker(
          "tauri_artifact_live_scan_unsafe",
          "The unpacked artifact contains a link or unreadable path and cannot be rescanned safely.",
        ))
      }
      if (liveScan.residue.length > 0) {
        blockers.push(blocker(
          "tauri_artifact_live_residue",
          `The unpacked artifact currently contains Electron or Chromium residue (${liveScan.residue.length} paths).`,
        ))
      }
      if (liveScan.fileCount !== descriptor.postBundle.fileCount
        || liveScan.sizeBytes !== descriptor.postBundle.totalBytes) {
        blockers.push(blocker(
          "tauri_artifact_tree_drift",
          "The unpacked artifact file count or byte total no longer matches the Tauri receipt.",
        ))
      }
      }
    }
    const installerResult = verifyInstaller(repoRoot, value.size?.installer)
    blockers.push(...installerResult.blockers)
    evidence.push(...installerResult.evidence)
  }
  return gate("tauri-only-shell", blockers, evidence)
}

function guestBootGate(receipt) {
  const blockers = [...receipt.blockers]
  const value = receipt.value
  if (value) {
    if (value.schema !== "codevalanche.desktop.tauri-install-rehearsal@1" || value.ok !== true) {
      blockers.push(blocker("guest_boot_receipt_not_green", "Windows install rehearsal did not complete successfully."))
    }
    const launch = phase(value, "launch")
    if (!launch?.ok) blockers.push(blocker("guest_launch_missing", "The installed launch phase did not pass."))
    if (launch?.sidecarHealth?.status !== 200) blockers.push(blocker("guest_health_missing", "Fresh-profile health did not return 200."))
    if (!launch?.studioProbes?.some((probe) => probe?.status === 200)) blockers.push(blocker("guest_studio_missing", "Fresh-profile Studio did not return 200."))
    if (launch?.productRoutes?.ok !== true) blockers.push(blocker("guest_product_routes_missing", "Fresh-profile product routes did not pass."))
    if (launch?.secretInjection?.ok !== true) blockers.push(blocker("guest_secret_boundary_unverified", "Fresh-profile secret injection behavior is not verified."))
    if (launch?.userDataResolvedIntoScratch !== true || launch?.userDataMatchesRedirectedAppData !== true) {
      blockers.push(blocker("guest_profile_isolation_unverified", "Fresh-profile user-data isolation is not verified."))
    }
    if (!Array.isArray(launch?.refusals) || launch.refusals.length > 0) {
      blockers.push(blocker("guest_boot_refusals", "The installed guest boot recorded refusals."))
    }
  }
  return gate("guest-boot", blockers, receipt.evidence)
}

function bundledCodexGate(supplyChain) {
  const blockers = [...supplyChain.blockers]
  const evidence = [...supplyChain.evidence]
  const codexBlockers = supplyChain.descriptor?.inspection?.codexBlockers
  if (!Array.isArray(codexBlockers)) {
    blockers.push(blocker("bundled_codex_verification_missing", "Bundled Codex was not checked inside the verified extraction."))
  } else blockers.push(...codexBlockers)
  return gate("bundled-codex", blockers, evidence)
}

function userBrowserCapabilityGate(truth, receipt, canonicalGate, index, repoRoot) {
  const blockers = [...truth.blockers, ...receipt.blockers]
  const evidence = [...truth.evidence, ...receipt.evidence]
  const value = receipt.value
  if (canonicalGate.status !== "achieved") {
    blockers.push(blocker("capability_tests_not_green", "Canonical tests are not green for this source tree."))
  }
  if (truth.available !== true) {
    blockers.push(blocker(
      "user_browser_runtime_unavailable",
      "UserBrowser is absent from production authority registration.",
    ))
  }
  const installed = value
    ? verifyCodevalancheUserBrowserInstalledAcceptance(value, {
        repoRoot,
        expectedSourceCommit: index.sourceCommit,
      })
    : { available: false, errors: [] }
  for (const code of installed.errors) {
    blockers.push(blocker(code, `Installed UserBrowser evidence failed ${code}.`))
  }
  for (const [kind, candidate] of [
    ["user-browser-rehearsal-installer", installed.paths?.artifactPath],
    ["user-browser-build-receipt", installed.paths?.buildReceiptPath],
    ["user-browser-artifact-receipt", installed.paths?.artifactReceiptPath],
  ]) {
    const file = containedRegularFile(repoRoot, candidate)
    if (file) evidence.push(evidenceDescriptor(kind, file))
  }
  const available = truth.available === true && installed.available === true
  return gate("user-browser", blockers, evidence, { available })
}

function securityGate(receipt, canonicalGate, index, repoRoot) {
  const blockers = [...receipt.blockers]
  const value = receipt.value
  if (canonicalGate.status !== "achieved") blockers.push(blocker("security_tests_not_green", "Canonical tests are not green."))
  if (value) {
    if (value.schema !== "codevalanche.desktop.runtime-dependency-audit@1") {
      blockers.push(blocker(
        "security_receipt_schema_invalid",
        "Runtime dependency audit receipt schema is invalid.",
      ))
    }
    if (value.sourceCommit !== index.sourceCommit) {
      blockers.push(blocker(
        "security_commit_mismatch",
        "Runtime dependency audit receipt is for another source commit.",
      ))
    }
    let lockfileSha256 = null
    try {
      lockfileSha256 = sha256File(path.join(repoRoot, "package-lock.json"))
    } catch {
      blockers.push(blocker(
        "security_lockfile_unavailable",
        "package-lock.json could not be hashed for the security gate.",
      ))
    }
    if (lockfileSha256 === null || value.lockfileSha256 !== lockfileSha256) {
      blockers.push(blocker(
        "security_lockfile_mismatch",
        "Runtime dependency audit receipt is not bound to the current package-lock.json.",
      ))
    }
    const vulnerabilities = value.metadata?.vulnerabilities
    if (value.ok !== true || !completeVulnerabilityCounts(vulnerabilities)) {
      blockers.push(blocker("runtime_dependency_audit_invalid", "Runtime dependency audit is missing or malformed."))
    } else if (vulnerabilities.moderate + vulnerabilities.high + vulnerabilities.critical !== 0) {
      blockers.push(blocker("runtime_vulnerabilities_found", "Runtime dependency audit contains blocking vulnerabilities."))
    }
  }
  return gate("security", blockers, receipt.evidence)
}

function sizePerformanceGate(artifactReceipt, performanceReceipt, repoRoot, tauriGate) {
  const blockers = [
    ...artifactReceipt.blockers,
    ...performanceReceipt.blockers,
    ...(tauriGate?.blockers || []),
  ]
  const evidence = [...artifactReceipt.evidence, ...performanceReceipt.evidence]
  const artifact = artifactReceipt.value
  const performance = performanceReceipt.value
  if (!Number.isFinite(artifact?.size?.payloadBytes) || artifact.size.payloadBytes <= 0) {
    blockers.push(blocker("payload_size_unmeasured", "Unpacked payload size is not measured."))
  }
  if (!Number.isFinite(artifact?.size?.installer?.sizeBytes) || artifact.size.installer.sizeBytes <= 0) {
    blockers.push(blocker("installer_size_unmeasured", "Installer size is not measured."))
  }
  if (performance) {
    if (performance.schema !== "codevalanche.desktop.tauri-performance@1" || performance.ok !== true || performance.shapeValid !== true) {
      blockers.push(blocker("performance_receipt_not_green", "Installed performance receipt is not green and shape-valid."))
    }
    const measuredInstaller = containedRegularFile(repoRoot, performance.installer?.path)
    if (!measuredInstaller) {
      blockers.push(blocker(
        "performance_installer_artifact_unavailable",
        "The rehearsal installer named by the performance receipt is missing or outside the repository.",
      ))
    } else {
      evidence.push(evidenceDescriptor("performance-rehearsal-installer", measuredInstaller))
      if (
        !Number.isFinite(performance.installer?.sizeBytes)
        || statSync(measuredInstaller).size !== performance.installer.sizeBytes
      ) {
        blockers.push(blocker(
          "performance_installer_size_mismatch",
          "The measured rehearsal installer size no longer matches the performance receipt.",
        ))
      }
      if (
        typeof performance.installer?.sha512 !== "string"
        || sha512File(measuredInstaller) !== performance.installer.sha512
      ) {
        blockers.push(blocker(
          "performance_installer_hash_mismatch",
          "The measured rehearsal installer SHA-512 no longer matches the performance receipt.",
        ))
      }
    }
    if (
      performance.installer?.payloadProfile !== "full"
      || performance.installer?.installIdentity !== "rehearsal"
    ) {
      blockers.push(blocker(
        "performance_installer_identity_invalid",
        "Installed performance was not measured on a full rehearsal-identity artifact.",
      ))
    }
    for (const mode of ["cold", "warm"]) {
      const measured = performance.runs?.filter((run) => run?.mode === mode && run?.ok === true) || []
      if (measured.length === 0 || !measured.every((run) => Number.isFinite(run?.metrics?.studioMs))) {
        blockers.push(blocker("performance_mode_unmeasured", `${mode} installed startup is not measured.`))
      }
      if (!Number.isFinite(performance.summary?.[mode]?.studioMs?.median)) {
        blockers.push(blocker("performance_summary_missing", `${mode} installed startup summary is missing.`))
      }
    }
    const teardown = performance.teardown
    if (
      teardown?.uninstallOk !== true
      || teardown?.registryHygieneOk !== true
      || teardown?.rootRemoved !== true
      || !Array.isArray(teardown?.strayProcessesUnderRoot)
      || teardown.strayProcessesUnderRoot.length > 0
    ) {
      blockers.push(blocker("performance_teardown_unclean", "Performance measurement did not leave a clean machine state."))
    }
  }
  return gate(
    "size-performance",
    blockers,
    evidence,
    {
      installerSizeBytes: artifact?.size?.installer?.sizeBytes ?? null,
      payloadSizeBytes: artifact?.size?.payloadBytes ?? null,
      coldStudioMedianMs: performance?.summary?.cold?.studioMs?.median ?? null,
      warmStudioMedianMs: performance?.summary?.warm?.studioMs?.median ?? null,
    },
  )
}

function windowsInstallGate(receipt, repoRoot) {
  const blockers = [...receipt.blockers]
  const evidence = [...receipt.evidence]
  const value = receipt.value
  if (value) {
    if (value.schema !== "codevalanche.desktop.tauri-install-rehearsal@1" || value.ok !== true) {
      blockers.push(blocker("windows_install_receipt_not_green", "Windows install rehearsal is not green."))
    }
    for (const phaseId of [
      "preflight",
      "install",
      "installed-layout",
      "launch",
      "uninstall",
      "containment-after-uninstall",
    ]) {
      if (phase(value, phaseId)?.ok !== true) blockers.push(blocker("windows_install_phase_missing", `${phaseId} did not pass.`))
    }
    const preflight = phase(value, "preflight")
    if (preflight?.installIdentity !== "rehearsal" || preflight?.payloadProfile !== "full") {
      blockers.push(blocker("windows_install_identity_invalid", "Windows rehearsal did not use a full rehearsal-identity artifact."))
    }
    const rehearsalInstaller = containedRegularFile(repoRoot, preflight?.installerPath)
    if (!rehearsalInstaller) {
      blockers.push(blocker(
        "windows_installer_artifact_unavailable",
        "The rehearsal installer named by the Windows install receipt is missing or outside the repository.",
      ))
    } else {
      evidence.push(evidenceDescriptor("windows-rehearsal-installer", rehearsalInstaller))
      if (
        !Number.isFinite(preflight?.installerSizeBytes)
        || statSync(rehearsalInstaller).size !== preflight.installerSizeBytes
      ) {
        blockers.push(blocker(
          "windows_installer_size_mismatch",
          "The rehearsal installer bytes no longer match the Windows install receipt.",
        ))
      }
      if (
        !SHA256_PATTERN.test(String(preflight?.installerSha256 || ""))
        || sha256File(rehearsalInstaller) !== preflight.installerSha256
      ) {
        blockers.push(blocker(
          "windows_installer_hash_mismatch",
          "The rehearsal installer SHA-256 no longer matches the Windows install receipt.",
        ))
      }
    }
    const installed = phase(value, "installed-layout")
    if (installed?.mainExePresent !== true || installed?.resourcesPresent !== true) {
      blockers.push(blocker("windows_installed_layout_invalid", "Installed executable or resources are missing."))
    }
    const uninstall = phase(value, "uninstall")
    if (uninstall?.mainExeRemoved !== true || uninstall?.resourcesRemoved !== true) {
      blockers.push(blocker("windows_uninstall_incomplete", "Windows uninstall left product files behind."))
    }
    const containment = phase(value, "containment-after-uninstall")
    if (containment?.realUninstallEntryUnchanged !== true || containment?.realUserDataUnchanged !== true) {
      blockers.push(blocker("windows_install_containment_failed", "Rehearsal changed the real install or user profile."))
    }
  }
  return gate("windows-install", blockers, evidence)
}

function releaseEvidenceGate(id, target, index, receipt, artifactReceipt) {
  const blockers = [...receipt.blockers]
  const evidence = [...receipt.evidence]
  const value = receipt.value
  const installer = artifactReceipt?.value?.size?.installer
  const waived = target === "windows" && acknowledgesWindowsAuthenticodeException(value?.authenticode, value?.humanReleaseException, installer)
  if (value) {
    if (value.format !== "codevalanche-desktop-release-evidence.v1" || value.target !== target) {
      blockers.push(blocker("release_evidence_invalid", `${target} release evidence format or target is invalid.`))
    }
    if (value.manifest?.commit !== index.sourceCommit) blockers.push(blocker("release_manifest_commit_mismatch", `${target} release evidence is for another commit.`))
    if (
      value.manifest?.present !== true
      || value.manifest?.autoUpdateReady !== true
      || typeof value.manifest?.installerFileName !== "string"
      || value.manifest.installerFileName.trim() === ""
    ) {
      blockers.push(blocker(
        `${target}_release_manifest_unverified`,
        `${target} release evidence does not contain a present, auto-update-ready package manifest.`,
      ))
    }
    if (target === "windows") {
      if (artifactReceipt) evidence.push(...artifactReceipt.evidence)
      const verifiedInstaller = artifactReceipt?.value?.size?.installer?.fileName
      if (
        artifactReceipt?.value?.ok !== true
        || typeof verifiedInstaller !== "string"
        || value.manifest?.installerFileName !== verifiedInstaller
      ) {
        blockers.push(blocker(
          "windows_release_installer_mismatch",
          "Windows release evidence does not name the installer verified by the Tauri artifact receipt.",
        ))
      }
    }
    if (target === "windows") {
      if (!isBoundTauriUpdaterSignature(value.updaterSignature, index.sourceCommit, artifactReceipt?.value?.size?.installer)) blockers.push(blocker("windows_updater_signature_unverified", "Tauri Ed25519 updater verification must remain production-key verified and bound to this installer."))
      const validSignedObservation = value.authenticode?.status === "Valid" && value.authenticode.sha256 === installer?.sha256
      if (value.authenticode !== undefined && !waived && !validSignedObservation) blockers.push(blocker("windows_authenticode_exception_invalid", "Authenticode deferral must acknowledge the exact human A2 decision without claiming a certificate."))
    }
    if (value.status !== (waived ? "verified-with-release-exception" : "verified") || value.readyForFinalProduct !== true) {
      blockers.push(blocker(`${target}_final_product_blocked`, `${target} final-product readiness is not verified.`))
    }
    if (
      value.evidence?.installedSmoke !== "matched"
      || value.evidence?.updateInstallSmoke !== "matched"
      || value.evidence?.releaseReadiness !== "ready"
      || value.evidence?.signedPreflight !== (waived ? "waived-authenticode-A2" : "ready")
      || value.evidence?.productStrategy !== "ready"
    ) {
      blockers.push(blocker(`${target}_signed_preflight_blocked`, `${target} signed release evidence is incomplete.`))
    }
    if (!Array.isArray(value.blockers) || value.blockers.length > 0) {
      blockers.push(blocker(`${target}_release_blockers_present`, `${target} release evidence still names blockers.`))
    }
  }
  if (blockers.length > 0 && target !== "windows") {
    blockers.push(blocker(
      "macos_runtime_proof_deferred",
      "macOS execution proof was owner-deferred, but remains a production blocker until signed, notarized, and run on Mac.",
    ))
  }
  const result = gate(id, blockers, evidence, target === "windows" ? {
    authenticodeException: WINDOWS_AUTHENTICODE_EXCEPTION,
    authenticodeOutcome: waived ? WINDOWS_AUTHENTICODE_EXCEPTION.status : "UNVERIFIED_BY_EXCEPTION",
    updaterSignature: isBoundTauriUpdaterSignature(value?.updaterSignature, index.sourceCommit, artifactReceipt?.value?.size?.installer) ? "VERIFIED" : "UNVERIFIED",
  } : undefined)
  return waived && result.status === "achieved" ? { ...result, status: "waived" } : result
}

async function verifyReadinessSupplyChain(index, receipt, repoRoot, extractionDependencies) {
  const blockers = [...receipt.blockers]
  const evidence = [...receipt.evidence]
  if (!receipt.value || receipt.value.schema !== "codevalanche.desktop.tauri-build-receipt@1") {
    blockers.push(blocker("supply_chain_build_receipt_invalid", "The supply-chain build receipt is missing or malformed."))
    return { descriptor: null, blockers, evidence }
  }
  const buildReceiptPath = receipt.evidence[0]?.path
  if (typeof buildReceiptPath !== "string") {
    blockers.push(blocker("supply_chain_build_receipt_unavailable", "The supply-chain build receipt path is unavailable."))
    return { descriptor: null, blockers, evidence }
  }
  const distDir = path.dirname(buildReceiptPath)
  for (const [kind, name] of [
    ["supply-chain-inventory", "codevalanche-desktop-package-inventory.json"],
    ["supply-chain-license-manifest", "codevalanche-desktop-license-manifest.json"],
    ["supply-chain-sbom", "codevalanche-desktop-sbom.cdx.json"],
    ["supply-chain-provenance", "codevalanche-desktop-provenance.intoto.json"],
  ]) {
    const candidate = containedRegularFile(repoRoot, path.join(distDir, name))
    if (candidate) evidence.push(evidenceDescriptor(kind, candidate))
  }
  try {
    const descriptor = await verifySupplyChainEvidence({
      distDir,
      expectedCommit: index.sourceCommit,
      repoRoot,
      buildReceiptPath,
      extractInstaller: true,
      ...(typeof extractionDependencies?.extractPayloadImpl === "function"
        ? { extractPayloadImpl: extractionDependencies.extractPayloadImpl }
        : {}),
      ...(typeof extractionDependencies?.measureTauriCliIdentityImpl === "function"
        ? { measureTauriCliIdentityImpl: extractionDependencies.measureTauriCliIdentityImpl }
        : {}),
      inspectPostBundle: (root) => inspectVerifiedPostBundle(root, repoRoot),
    })
    return { descriptor, blockers, evidence }
  } catch (error) {
    blockers.push(blocker(
      "supply_chain_verification_failed",
      `The bound installer could not reproduce post_bundle: ${error instanceof Error ? error.message : String(error)}`,
    ))
    return { descriptor: null, blockers, evidence }
  }
}

function inspectVerifiedPostBundle(root, repoRoot) {
  const liveScan = scanArtifactResidue(root)
  const codexBlockers = []
  const manifestPath = path.join(root, CODEX_MANIFEST_RELATIVE)
  const manifestFile = containedRegularFile(root, manifestPath)
  if (!manifestFile) {
    codexBlockers.push(blocker("bundled_codex_manifest_unavailable", "Bundled Codex manifest is missing from the verified extraction."))
  } else {
    try {
      const manifest = JSON.parse(readFileSync(manifestFile, "utf8"))
      codexBlockers.push(...validateCodexClosure(path.dirname(manifestFile), manifest, repoRoot, root))
    } catch {
      codexBlockers.push(blocker("bundled_codex_manifest_invalid", "Bundled Codex manifest is not valid JSON."))
    }
  }
  return { liveScan, codexBlockers }
}

function loadReceiptSet(receipts, indexDirectory, repoRoot, indexGeneratedAtMs, nowMs) {
  const result = {}
  for (const key of [
    "canonicalGate",
    "tauriArtifact",
    "supplyChain",
    "windowsInstall",
    "userBrowserInstalled",
    "performance",
    "securityAudit",
    "windowsRelease",
    "macosRelease",
  ]) {
    const configured = receipts?.[key]
    if (typeof configured !== "string" || configured.trim() === "") {
      result[key] = missingReceipt(key)
      continue
    }
    const receiptPath = path.resolve(indexDirectory, configured)
    const read = readJsonEvidence(receiptPath, repoRoot, key)
    if (!read.ok) {
      result[key] = { value: null, blockers: [read.blocker], evidence: [] }
      continue
    }
    const evidence = [evidenceDescriptor(key, receiptPath)]
    if (!isPlainRecord(read.value)) {
      result[key] = {
          value: null,
          blockers: [blocker(
            "evidence_schema_invalid",
            `${key} must be a JSON object produced by its evidence authority.`,
          )],
          evidence,
        }
      continue
    }
    result[key] = {
      value: read.value,
      blockers: validateEvidenceTimestamp(read.value.generatedAt, indexGeneratedAtMs, nowMs),
      evidence,
    }
  }
  return result
}

function readCapabilityTruth(repoRoot) {
  const authoritiesPath = path.join(repoRoot, "desktop", "src-tauri", "src", "commands", "authorities", "mod.rs")
  const userBrowserPath = path.join(
    repoRoot,
    "desktop",
    "src-tauri",
    "src",
    "commands",
    "authorities",
    "user_browser.rs",
  )
  const authoritiesRead = readTextEvidence(authoritiesPath, repoRoot, "authority-registration-source")
  const userBrowserRead = readTextEvidence(userBrowserPath, repoRoot, "user-browser-authority-source")
  const sharedEvidence = []
  const sharedBlockers = []
  if (authoritiesRead.ok) sharedEvidence.push(evidenceDescriptor("authority-registration-source", authoritiesPath))
  else sharedBlockers.push(authoritiesRead.blocker)
  const registrationSource = authoritiesRead.ok
    ? extractRustFunctionBody(stripRustComments(authoritiesRead.value), "register_all")
    : ""
  const userBrowserRegistrationSource = userBrowserRead.ok
    ? extractRustFunctionBody(stripRustComments(userBrowserRead.value), "register")
    : ""
  return {
    userBrowser: {
      available: /config\s*\.\s*user_browser\s*\.\s*register\s*\(\s*authorities\s*\)/u
        .test(registrationSource)
        && /authorities\s*\.\s*register\s*\(\s*HostGroup::UserBrowser\b/u
          .test(userBrowserRegistrationSource),
      blockers: [
        ...sharedBlockers,
        ...(userBrowserRead.ok
          ? []
          : [blocker(
              "user_browser_truth_unreadable",
              "UserBrowser production registration helper is missing.",
            )]),
      ],
      evidence: [
        ...sharedEvidence.filter((entry) => entry.kind === "authority-registration-source"),
        ...(userBrowserRead.ok ? [evidenceDescriptor("user-browser-authority-source", userBrowserPath)] : []),
      ],
    },
  }
}

function validateCodexClosure(codexRoot, manifest, repoRoot, payloadRoot = repoRoot) {
  const blockers = []
  if (manifest?.format !== "codevalanche-codex-cli-package/v2") blockers.push(blocker("codex_manifest_format_invalid", "Bundled Codex manifest format is invalid."))
  if (manifest?.entrypoint !== "bin/codex.exe") blockers.push(blocker("codex_entrypoint_invalid", "Bundled Codex entrypoint is invalid."))
  const packageJson = readJsonEvidence(path.join(repoRoot, "package.json"), repoRoot, "package.json")
  const lockfile = readJsonEvidence(path.join(repoRoot, "package-lock.json"), repoRoot, "package-lock.json")
  if (!packageJson.ok || !lockfile.ok) {
    blockers.push(blocker(
      "codex_version_authority_unavailable",
      "Bundled Codex cannot be compared with package.json and package-lock.json.",
    ))
  } else {
    const declared = packageJson.value?.dependencies?.["@openai/codex"]
      ?? packageJson.value?.devDependencies?.["@openai/codex"]
    const locked = lockfile.value?.packages?.["node_modules/@openai/codex"]?.version
    if (
      typeof declared !== "string"
      || !/^\d+\.\d+\.\d+$/u.test(declared)
      || locked !== declared
      || manifest?.engineVersion !== declared
    ) {
      blockers.push(blocker(
        "codex_version_mismatch",
        "Bundled Codex version does not match the exact package and lockfile pin.",
      ))
    }
  }
  const files = Array.isArray(manifest?.files) ? manifest.files : []
  const byName = new Map(files.map((file) => [file?.file, file]))
  for (const required of REQUIRED_CODEX_FILES) {
    if (!byName.has(required) || !manifest?.requiredFiles?.includes(required)) {
      blockers.push(blocker("codex_required_file_missing", `Bundled Codex is missing ${required}.`))
    }
  }
  let totalBytes = 0
  for (const entry of files) {
    if (!safeRelativePath(entry?.file) || !SHA256_PATTERN.test(String(entry?.sha256 || ""))) {
      blockers.push(blocker("codex_manifest_entry_invalid", "Bundled Codex manifest contains an invalid file entry."))
      continue
    }
    const candidate = containedRegularFile(payloadRoot, path.join(codexRoot, ...entry.file.split("/")))
    if (!candidate) {
      blockers.push(blocker("codex_payload_file_missing", `Bundled Codex file is missing: ${entry.file}.`))
      continue
    }
    const sizeBytes = statSync(candidate).size
    totalBytes += sizeBytes
    if (sizeBytes !== entry.sizeBytes || sha256File(candidate) !== entry.sha256) {
      blockers.push(blocker("codex_payload_hash_mismatch", `Bundled Codex file does not match its manifest: ${entry.file}.`))
    }
  }
  const inventory = inventoryRegularFiles(codexRoot)
    .filter((relative) => relative !== "codevalanche-codex-cli-package.json")
  if (inventory.length !== files.length || inventory.some((relative) => !byName.has(relative))) {
    blockers.push(blocker("codex_payload_inventory_mismatch", "Bundled Codex files do not exactly match the manifest."))
  }
  if (manifest?.fileCount !== files.length || manifest?.totalBytes !== totalBytes) {
    blockers.push(blocker("codex_payload_totals_mismatch", "Bundled Codex totals do not match the installed files."))
  }
  if (manifest?.entrypointSha256 !== byName.get("bin/codex.exe")?.sha256) {
    blockers.push(blocker("codex_entrypoint_hash_mismatch", "Bundled Codex entrypoint hash is not bound to the manifest."))
  }
  return blockers
}

function verifyInstaller(repoRoot, installer) {
  const blockers = []
  const evidence = []
  const installerPath = containedRegularFile(repoRoot, installer?.path)
  if (!installerPath) {
    blockers.push(blocker("installer_artifact_unavailable", "The installer is missing or outside the repository."))
    return { blockers, evidence }
  }
  evidence.push(evidenceDescriptor("windows-installer", installerPath))
  if (!Number.isFinite(installer?.sizeBytes) || statSync(installerPath).size !== installer.sizeBytes) {
    blockers.push(blocker("installer_size_mismatch", "Installer bytes do not match the artifact receipt."))
  }
  if (!SHA256_PATTERN.test(String(installer?.sha256 || "")) || sha256File(installerPath) !== installer.sha256) {
    blockers.push(blocker("installer_hash_mismatch", "Installer SHA-256 does not match the artifact receipt."))
  }
  return { blockers, evidence }
}

function validateIndex(index, nowMs) {
  const problems = []
  if (!index || typeof index !== "object" || Array.isArray(index)) return ["index must be an object"]
  if (!hasExactKeys(index, ["schema", "generatedAt", "sourceCommit", "receipts"])) {
    problems.push("index fields must match the closed production-readiness schema")
  }
  if (index.schema !== INDEX_SCHEMA) problems.push(`schema must be ${INDEX_SCHEMA}`)
  if (!COMMIT_PATTERN.test(String(index.sourceCommit || ""))) problems.push("sourceCommit must be a lowercase 40-character Git commit")
  const indexTimestamp = canonicalTimestamp(index.generatedAt)
  if (indexTimestamp === null) problems.push("generatedAt must be a canonical ISO timestamp")
  else {
    if (indexTimestamp > nowMs + CLOCK_SKEW_MS) problems.push("generatedAt cannot be in the future")
    if (nowMs - indexTimestamp > EVIDENCE_MAX_AGE_MS) problems.push("the evidence index is stale")
  }
  if (!index.receipts || typeof index.receipts !== "object" || Array.isArray(index.receipts)) {
    problems.push("receipts must be an object")
  } else if (!hasExactKeys(index.receipts, [
    "canonicalGate",
    "tauriArtifact",
    "supplyChain",
    "windowsInstall",
    "userBrowserInstalled",
    "performance",
    "securityAudit",
    "windowsRelease",
    "macosRelease",
  ])) {
    problems.push("receipt fields must match the closed production-readiness schema")
  }
  return problems
}

function blockedReport(repoRoot, indexPath, cause) {
  const gates = PRODUCTION_READINESS_GATE_IDS.map((id) => gate(id, [cause], []))
  return {
    schema: REPORT_SCHEMA,
    generatedAt: new Date().toISOString(),
    sourceCommit: null,
    repository: { root: repoRoot, head: null, dirtyEntries: null },
    index: { kind: "input-index", path: indexPath, sha256: null },
    status: "blocked",
    releaseAllowed: false,
    summary: { achievedCount: 0, waivedCount: 0, blockedCount: gates.length, gateCount: gates.length },
    gates,
  }
}

function gate(id, blockers, evidence = [], facts = undefined) {
  const uniqueBlockers = dedupeBlockers(blockers)
  return {
    id,
    title: GATE_TITLES[id],
    status: uniqueBlockers.length === 0 ? "achieved" : "blocked",
    evidence: dedupeEvidence(evidence),
    blockers: uniqueBlockers,
    ...(facts === undefined ? {} : { facts }),
  }
}

function blocker(code, message) {
  return { code, message }
}

function missingReceipt(key) {
  return {
    value: null,
    blockers: [blocker("evidence_missing", `The evidence index does not name ${key}.`)],
    evidence: [],
  }
}

function readJsonEvidence(filePath, repoRoot, label) {
  const text = readTextEvidence(filePath, repoRoot, label)
  if (!text.ok) return text
  try {
    return { ok: true, value: JSON.parse(text.value) }
  } catch {
    return { ok: false, blocker: blocker("evidence_json_invalid", `${label} is not valid JSON.`) }
  }
}

function readTextEvidence(filePath, repoRoot, label) {
  const candidate = containedRegularFile(repoRoot, filePath)
  if (!candidate) {
    return { ok: false, blocker: blocker("evidence_unavailable", `${label} is missing or outside the repository.`) }
  }
  try {
    return { ok: true, value: readFileSync(candidate, "utf8") }
  } catch {
    return { ok: false, blocker: blocker("evidence_unreadable", `${label} could not be read.`) }
  }
}

function evidenceDescriptor(kind, filePath) {
  try {
    return { kind, path: path.resolve(filePath), sha256: sha256File(filePath) }
  } catch {
    return { kind, path: path.resolve(filePath), sha256: null }
  }
}

function captureRepositoryState(repoRoot) {
  const head = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  })
  const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  })
  return {
    head: head.status === 0 ? head.stdout.trim() : null,
    dirtyEntries: status.status === 0
      ? status.stdout.split(/\r?\n/u).filter(Boolean).length
      : null,
  }
}

function canonicalDirectory(directory) {
  const resolved = path.resolve(directory)
  try {
    const real = realpathSync.native(resolved)
    if (!statSync(real).isDirectory()) throw new Error("not_directory")
    return real
  } catch {
    throw new Error(`production_readiness_repo_root_invalid:${resolved}`)
  }
}

function containedRegularFile(root, candidate) {
  if (typeof candidate !== "string" || candidate.trim() === "") return null
  try {
    const resolved = path.resolve(candidate)
    const lexical = containedPath(root, resolved)
    if (!lexical || lstatSync(lexical).isSymbolicLink()) return null
    const real = realpathSync.native(lexical)
    return containedPath(root, real) && statSync(real).isFile() ? real : null
  } catch {
    return null
  }
}

function containedPath(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    ? path.resolve(candidate)
    : null
}

function inventoryRegularFiles(root) {
  const files = []
  const visit = (directory, prefix) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(directory, entry.name)
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) {
        files.push(`SYMLINK:${relative}`)
      } else if (entry.isDirectory()) {
        visit(absolute, relative)
      } else if (entry.isFile()) {
        files.push(relative)
      }
    }
  }
  visit(root, "")
  return files
}

function scanArtifactResidue(root) {
  const residue = []
  const unsafe = []
  let fileCount = 0
  let sizeBytes = 0
  const basenames = CODEVALANCHE_DESKTOP_TAURI_ARTIFACT_CONSTANTS.ELECTRON_RESIDUE_BASENAMES
  const directories = CODEVALANCHE_DESKTOP_TAURI_ARTIFACT_CONSTANTS.ELECTRON_RESIDUE_DIRECTORIES
  const segmentRuns = CODEVALANCHE_DESKTOP_TAURI_ARTIFACT_CONSTANTS.ELECTRON_RESIDUE_SEGMENTS
  const visit = (directory, parentSegments) => {
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      unsafe.push(path.relative(root, directory))
      return
    }
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name)
      const segments = [...parentSegments, entry.name.toLowerCase()]
      const relative = segments.join("/")
      if (entry.isSymbolicLink()) {
        unsafe.push(relative)
        continue
      }
      if (
        basenames.has(entry.name.toLowerCase())
        || (entry.isDirectory() && directories.has(entry.name.toLowerCase()))
        || segmentRuns.some((run) => containsSegmentRun(segments, run))
      ) {
        residue.push(relative)
      }
      if (entry.isDirectory()) visit(absolute, segments)
      else if (entry.isFile()) {
        try {
          fileCount += 1
          sizeBytes += statSync(absolute).size
        } catch {
          unsafe.push(relative)
        }
      }
    }
  }
  visit(root, [])
  return { residue, unsafe, fileCount, sizeBytes }
}

function containsSegmentRun(segments, run) {
  const expected = run.map((segment) => segment.toLowerCase())
  for (let index = 0; index <= segments.length - expected.length; index += 1) {
    if (expected.every((segment, offset) => segments[index + offset] === segment)) return true
  }
  return false
}

function safeRelativePath(value) {
  return typeof value === "string"
    && value.length > 0
    && !path.isAbsolute(value)
    && !value.split(/[\\/]/u).some((segment) => segment === ".." || segment === "")
}

function phase(receipt, phaseId) {
  return Array.isArray(receipt?.steps)
    ? receipt.steps.find((candidate) => candidate?.phase === phaseId)
    : null
}

function completeVulnerabilityCounts(value) {
  const keys = ["info", "low", "moderate", "high", "critical", "total"]
  return value
    && keys.every((key) => Number.isInteger(value[key]) && value[key] >= 0)
    && value.total === value.info + value.low + value.moderate + value.high + value.critical
}

function hasExactKeys(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

function isPlainRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function validateEvidenceTimestamp(value, indexGeneratedAtMs, nowMs) {
  const timestamp = canonicalTimestamp(value)
  if (timestamp === null) {
    return [blocker("evidence_timestamp_invalid", "Evidence generatedAt must be a canonical ISO timestamp.")]
  }
  const blockers = []
  if (timestamp > nowMs + CLOCK_SKEW_MS) {
    blockers.push(blocker("evidence_from_future", "Evidence generatedAt is in the future."))
  }
  if (nowMs - timestamp > EVIDENCE_MAX_AGE_MS) {
    blockers.push(blocker("evidence_stale", "Evidence is older than the 24-hour release window."))
  }
  if (timestamp > indexGeneratedAtMs + CLOCK_SKEW_MS) {
    blockers.push(blocker("evidence_after_index", "Evidence was generated after the index that names it."))
  }
  return blockers
}

function canonicalTimestamp(value) {
  if (typeof value !== "string") return null
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) return null
  return new Date(timestamp).toISOString() === value ? timestamp : null
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex")
}

function sha512File(filePath) {
  return createHash("sha512").update(readFileSync(filePath)).digest("base64")
}

function stripRustComments(source) {
  return String(source || "")
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/\/\/.*$/gmu, "")
}

function extractRustFunctionBody(source, functionName) {
  const match = new RegExp(`\\bpub\\s+fn\\s+${functionName}\\b[^\\{]*\\{`, "u").exec(source)
  if (!match) return ""
  const opening = match.index + match[0].lastIndexOf("{")
  let depth = 0
  let quote = null
  let escaped = false
  for (let index = opening; index < source.length; index += 1) {
    const character = source[index]
    if (quote) {
      if (escaped) escaped = false
      else if (character === "\\") escaped = true
      else if (character === quote) quote = null
      continue
    }
    if (character === "\"" || character === "'") {
      quote = character
      continue
    }
    if (character === "{") depth += 1
    if (character === "}") {
      depth -= 1
      if (depth === 0) return source.slice(opening + 1, index)
    }
  }
  return ""
}

function dedupeBlockers(blockers) {
  const seen = new Set()
  return blockers.filter((entry) => {
    if (!entry || typeof entry.code !== "string") return false
    const key = `${entry.code}\u0000${entry.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function dedupeEvidence(evidence) {
  const seen = new Set()
  return evidence.filter((entry) => {
    if (!entry || typeof entry.path !== "string") return false
    const key = `${entry.kind}\u0000${entry.path}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function parseCli(argv) {
  const options = { json: false, indexPath: null, repoRoot: repositoryRoot }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === "--json") {
      options.json = true
      continue
    }
    if (token === "--index" || token === "--root") {
      const value = argv[index + 1]
      if (!value || value.startsWith("--")) throw new Error(`${token.slice(2)}_argument_missing`)
      if (token === "--index") options.indexPath = value
      else options.repoRoot = value
      index += 1
      continue
    }
    if (token.startsWith("--index=")) {
      options.indexPath = token.slice("--index=".length)
      continue
    }
    if (token.startsWith("--root=")) {
      options.repoRoot = token.slice("--root=".length)
      continue
    }
    throw new Error(`argument_invalid:${token}`)
  }
  return options
}

export async function runProductionReadinessCli(argv) {
  let options
  try {
    options = parseCli(argv)
  } catch (error) {
    process.stderr.write(`[production-readiness] ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
  let report
  try {
    report = await verifyProductionReadinessInternal(options)
  } catch (error) {
    process.stderr.write(`[production-readiness] ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
  process.stdout.write(options.json
    ? `${JSON.stringify(report, null, 2)}\n`
    : `${renderProductionReadiness(report)}\n`)
  return report.releaseAllowed === true && ["achieved", "ready-with-exceptions"].includes(report.status) ? 0 : 1
}
