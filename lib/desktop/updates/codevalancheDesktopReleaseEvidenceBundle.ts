import type { CodevalancheDesktopInstalledSmokeEvidence } from "../codevalancheDesktopInstalledSmokeEvidence.ts"
import type { CodevalancheDesktopProductStrategyReadiness } from "../codevalancheDesktopProductStrategyReadiness.ts"
import type { CodevalancheDesktopReleaseReadiness } from "./codevalancheDesktopReleaseReadiness.ts"
import type { CodevalancheDesktopSignedReleasePreflight } from "./codevalancheDesktopSignedReleasePreflight.ts"
import type { CodevalancheDesktopUpdateInstallEvidence } from "./codevalancheDesktopUpdateInstallEvidence.ts"
import type { CodevalancheDesktopReleaseManifest } from "./codevalancheDesktopUpdateStatus.ts"

import { maskProviderTokenShapes, providerTokenPatterns } from "../../codevalanche/redaction/secretShapes.ts"

const RELEASE_PROVIDER_TOKENS = providerTokenPatterns("release")

export type CodevalancheDesktopReleaseEvidenceBundle = {
  format: "codevalanche-desktop-release-evidence.v1"
  generatedAt: string
  target: "windows" | "macos"
  channel: string
  status: "verified" | "partial" | "planned" | "blocked"
  readyForInternalDailyUse: boolean
  readyForFinalProduct: boolean
  manifest: {
    present: boolean
    appName: string | null
    version: string | null
    commit: string | null
    channel: string | null
    autoUpdateReady: boolean
    releasesUrl: string | null
    installerFileName: string | null
  }
  evidence: {
    installedSmoke: "matched" | "missing" | "mismatched"
    updateInstallSmoke: "matched" | "missing" | "mismatched"
    releaseReadiness: "ready" | "not_ready"
    signedPreflight: "ready" | "blocked" | "missing"
    productStrategy: "ready" | "not_ready"
  }
  blockers: string[]
}

export type CodevalancheDesktopReleaseEvidenceBundleInput = {
  generatedAt?: string
  target?: "windows" | "macos"
  productStrategy: CodevalancheDesktopProductStrategyReadiness
  releaseReadiness: CodevalancheDesktopReleaseReadiness
  signedPreflight?: CodevalancheDesktopSignedReleasePreflight | null
  releaseManifest?: CodevalancheDesktopReleaseManifest | null
  installedSmokeEvidence?: CodevalancheDesktopInstalledSmokeEvidence | null
  installedSmokeMatches?: boolean
  updateInstallEvidence?: CodevalancheDesktopUpdateInstallEvidence | null
  updateInstallMatches?: boolean
}

export type CodevalancheDesktopReleaseEvidenceBundleValidationMode =
  | "informational"
  | "internal"
  | "final"

export type CodevalancheDesktopReleaseEvidenceBundleValidation = {
  ok: boolean
  mode: CodevalancheDesktopReleaseEvidenceBundleValidationMode
  errors: string[]
  warnings: string[]
}

export function buildCodevalancheDesktopReleaseEvidenceBundle(
  input: CodevalancheDesktopReleaseEvidenceBundleInput,
): CodevalancheDesktopReleaseEvidenceBundle {
  const manifest = input.releaseManifest || null
  const signedPreflight = input.signedPreflight || null
  const blockers = Array.from(new Set([
    ...input.productStrategy.nextActions,
    ...input.releaseReadiness.nextActions,
    ...(signedPreflight?.nextActions || []),
  ])).slice(0, 12).map(redactReleaseEvidenceText)

  return {
    format: "codevalanche-desktop-release-evidence.v1",
    generatedAt: input.generatedAt || new Date(0).toISOString(),
    target: input.target || input.releaseReadiness.target,
    channel: redactReleaseEvidenceText(input.releaseReadiness.channel),
    status: input.productStrategy.status,
    readyForInternalDailyUse: input.productStrategy.readyForInternalDailyUse,
    readyForFinalProduct: input.productStrategy.readyForFinalProduct,
    manifest: {
      present: Boolean(manifest),
      appName: manifest?.appName ? redactReleaseEvidenceText(manifest.appName) : null,
      version: manifest?.version ? redactReleaseEvidenceText(manifest.version) : null,
      commit: manifest?.commit ? redactReleaseEvidenceText(manifest.commit) : null,
      channel: manifest?.channel ? redactReleaseEvidenceText(manifest.channel) : null,
      autoUpdateReady: manifest?.autoUpdateReady === true,
      releasesUrl: manifest?.releasesUrl ? redactReleaseEvidenceText(manifest.releasesUrl) : null,
      installerFileName: manifest?.installer.fileName ? redactReleaseEvidenceText(manifest.installer.fileName) : null,
    },
    evidence: {
      installedSmoke: classifyEvidence(input.installedSmokeEvidence, input.installedSmokeMatches),
      updateInstallSmoke: classifyEvidence(input.updateInstallEvidence, input.updateInstallMatches),
      releaseReadiness: input.releaseReadiness.readyForAutoUpdate ? "ready" : "not_ready",
      signedPreflight: signedPreflight
        ? signedPreflight.readyForSignedRelease ? "ready" : "blocked"
        : "missing",
      productStrategy: input.productStrategy.readyForFinalProduct ? "ready" : "not_ready",
    },
    blockers,
  }
}

export function validateCodevalancheDesktopReleaseEvidenceBundle(
  bundle: CodevalancheDesktopReleaseEvidenceBundle,
  mode: CodevalancheDesktopReleaseEvidenceBundleValidationMode = "informational",
): CodevalancheDesktopReleaseEvidenceBundleValidation {
  const errors: string[] = []
  const warnings: string[] = []
  const secretSafety = assertCodevalancheDesktopReleaseEvidenceBundleSecretSafe(bundle)

  if (bundle.format !== "codevalanche-desktop-release-evidence.v1") {
    errors.push("format must be codevalanche-desktop-release-evidence.v1")
  }
  if (bundle.target !== "windows" && bundle.target !== "macos") {
    errors.push("target must be windows or macos")
  }
  if (!bundle.channel.trim()) {
    errors.push("channel is required")
  }
  if (Number.isNaN(Date.parse(bundle.generatedAt))) {
    errors.push("generatedAt must be an ISO timestamp")
  }
  if (!secretSafety.ok) {
    errors.push(...secretSafety.errors.map((error) => `unsafe bundle: ${error}`))
  }
  if (!bundle.manifest.present) {
    warnings.push("release manifest is missing")
  }
  if (bundle.evidence.installedSmoke !== "matched") {
    warnings.push("installed smoke evidence is not matched")
  }
  if (bundle.evidence.updateInstallSmoke !== "matched") {
    warnings.push("update-install smoke evidence is not matched")
  }

  if (mode === "internal") {
    if (!bundle.readyForInternalDailyUse) {
      errors.push("internal daily use readiness is false")
    }
    if (!bundle.manifest.present) {
      errors.push("internal release evidence requires a manifest")
    }
    if (bundle.evidence.installedSmoke !== "matched") {
      errors.push("internal release evidence requires matched installed smoke")
    }
  }

  if (mode === "final") {
    if (!bundle.readyForFinalProduct) {
      errors.push("final product readiness is false")
    }
    if (bundle.status !== "verified") {
      errors.push("final product evidence must have verified status")
    }
    if (!bundle.manifest.present) {
      errors.push("final product evidence requires a manifest")
    }
    if (!bundle.manifest.autoUpdateReady) {
      errors.push("final product evidence requires autoUpdateReady manifest")
    }
    if (bundle.evidence.installedSmoke !== "matched") {
      errors.push("final product evidence requires matched installed smoke")
    }
    if (bundle.evidence.updateInstallSmoke !== "matched") {
      errors.push("final product evidence requires matched update-install smoke")
    }
    if (bundle.evidence.releaseReadiness !== "ready") {
      errors.push("final product evidence requires release readiness")
    }
    if (bundle.evidence.signedPreflight !== "ready") {
      errors.push("final product evidence requires signed release preflight")
    }
    if (bundle.evidence.productStrategy !== "ready") {
      errors.push("final product evidence requires product strategy readiness")
    }
    if (bundle.blockers.length > 0) {
      errors.push("final product evidence must have no blockers")
    }
  }

  return {
    ok: errors.length === 0,
    mode,
    errors,
    warnings,
  }
}

export function assertCodevalancheDesktopReleaseEvidenceBundleSecretSafe(
  bundle: CodevalancheDesktopReleaseEvidenceBundle,
): { ok: boolean; errors: string[] } {
  const json = JSON.stringify(bundle)
  const errors: string[] = []
  if (/sk-[A-Za-z0-9_-]{6,}|ghp_[A-Za-z0-9_]{6,}|AIza[0-9A-Za-z_-]{10,}/.test(json)) {
    errors.push("raw_token_detected")
  }
  if (/(API_KEY|TOKEN|SECRET|PASSWORD)\s*[:=]\s*(?!\[REDACTED\])[^"',}\s]+/i.test(json)) {
    errors.push("raw_assignment_detected")
  }
  return { ok: errors.length === 0, errors }
}

export function summarizeCodevalancheDesktopReleaseEvidenceBundle(
  bundle: CodevalancheDesktopReleaseEvidenceBundle,
): string[] {
  return [
    `Target: ${bundle.target}`,
    `Channel: ${bundle.channel}`,
    `Internal daily use: ${bundle.readyForInternalDailyUse ? "ready" : "not ready"}`,
    `Final product: ${bundle.readyForFinalProduct ? "ready" : "not ready"}`,
    `Status: ${bundle.status}`,
    `Installed smoke: ${bundle.evidence.installedSmoke}`,
    `Update-install smoke: ${bundle.evidence.updateInstallSmoke}`,
    ...bundle.blockers.slice(0, 5).map((blocker) => `Next: ${blocker}`),
  ]
}

function classifyEvidence(
  evidence: unknown,
  matches: boolean | undefined,
): "matched" | "missing" | "mismatched" {
  if (!evidence) return "missing"
  return matches === true ? "matched" : "mismatched"
}

function redactReleaseEvidenceText(value: string): string {
  return maskProviderTokenShapes(String(value || ""), RELEASE_PROVIDER_TOKENS, "[REDACTED]")
    .replace(/\b(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*[:=]\s*[^"',}\s]+/gi, "[REDACTED]")
}
