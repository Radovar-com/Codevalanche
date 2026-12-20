const COMMIT = /^[0-9a-f]{40}$/u
export const CODEVALANCHE_DESKTOP_RELEASE_CHANNELS = Object.freeze([
  "dev",
  "alpha",
  "beta",
  "latest",
  "stable",
])

export function normalizeCodevalancheDesktopReleaseChannel(value) {
  const channel = String(value || "").trim().toLowerCase()
  if (!CODEVALANCHE_DESKTOP_RELEASE_CHANNELS.includes(channel)) {
    throw new Error("release_channel_invalid")
  }
  return channel
}

// APP-03: a build that names no channel is a PUBLIC build: stable, which reads
// the stable feed. The dev channel (and its feed) is reached only by naming it
// explicitly at build time — CODEVALANCHE_DESKTOP_RELEASE_CHANNEL=dev, which the
// owner's local build (scripts/build-codevalanche-consolidated-local.ps1) sets.
// Nothing at runtime can switch it: the channel is stamped into build-info and
// a release shell seals the product's environment (release_seal.rs).
export const CODEVALANCHE_DESKTOP_DEFAULT_BUILD_CHANNEL = "stable"

/** The build's channel: the explicit CODEVALANCHE_DESKTOP_RELEASE_CHANNEL, else stable. */
export function resolveCodevalancheDesktopBuildChannel(env = process.env) {
  return normalizeCodevalancheDesktopReleaseChannel(
    env.CODEVALANCHE_DESKTOP_RELEASE_CHANNEL || CODEVALANCHE_DESKTOP_DEFAULT_BUILD_CHANNEL,
  )
}

export function assertCanonicalCodevalancheDesktopReleaseChannel(value) {
  if (typeof value !== "string" || value !== normalizeCodevalancheDesktopReleaseChannel(value)) {
    throw new Error("release_channel_invalid")
  }
  return value
}

export function resolveCodevalancheDesktopTauriReleaseBindingState({
  rehearsal,
  allowDirtyLocalBuild,
  crossCompile = false,
}) {
  return { releaseBindable: !crossCompile && rehearsal !== true && allowDirtyLocalBuild !== true }
}

function isTauriBuildReceipt(receipt) {
  return receipt?.schema === "codevalanche.desktop.tauri-build-receipt@1" && receipt.shell === "tauri"
}

export function assertCodevalancheDesktopTauriBuildReceiptInstaller({ receipt, commit, installer }) {
  if (!isTauriBuildReceipt(receipt) || typeof receipt.version !== "string" || !receipt.version.trim()) {
    throw new Error("build_receipt_invalid")
  }
  if (typeof commit !== "string" || !COMMIT.test(commit) || receipt.commit !== commit) {
    throw new Error("build_commit_mismatch")
  }
  assertMatchingInstaller(receipt.installer, installer, "build")
}

export function assertCodevalancheDesktopTauriReleaseBinding({ manifest, receipt }) {
  if (
    !isTauriBuildReceipt(receipt)
    || receipt.rehearsal !== false
    || receipt.releaseBindable !== true
  ) throw new Error("release_receipt_not_bindable")

  if (!COMMIT.test(String(manifest?.commit || ""))) {
    throw new Error("release_manifest_commit_invalid")
  }
  if (!COMMIT.test(String(receipt.commit || ""))) {
    throw new Error("release_receipt_commit_invalid")
  }
  if (receipt.commit !== manifest.commit) throw new Error("release_commit_mismatch")
  if (receipt.version !== manifest.version) throw new Error("release_version_mismatch")
  if ((receipt.buildLabel ?? null) !== (manifest.buildLabel ?? null)) {
    throw new Error("release_build_label_mismatch")
  }
  assertCanonicalCodevalancheDesktopReleaseChannel(manifest.channel)
  assertCanonicalCodevalancheDesktopReleaseChannel(receipt.channel)
  if (receipt.channel !== manifest.channel) throw new Error("release_channel_mismatch")

  const arch = manifest.arch ?? "x64"
  if (!["x64", "arm64"].includes(arch) || arch !== (receipt.arch ?? "x64")
    || (arch === "arm64") !== Boolean(manifest.installer?.fileName?.toLowerCase().endsWith("-arm64.exe"))) {
    throw new Error("release_installer_arch_mismatch")
  }
  const manifestInstaller = manifest.installer
  assertMatchingInstaller(receipt.installer, manifestInstaller, "release")

  return {
    commit: receipt.commit,
    version: receipt.version,
    buildLabel: receipt.buildLabel ?? null,
    channel: receipt.channel,
    installer: manifestInstaller,
  }
}

function assertMatchingInstaller(receiptInstaller, measuredInstaller, scope) {
  if (!measuredInstaller || !receiptInstaller) throw new Error(scope + "_installer_binding_missing")
  if (receiptInstaller.fileName !== measuredInstaller.fileName) throw new Error(scope + "_installer_file_name_mismatch")
  if (receiptInstaller.sizeBytes !== measuredInstaller.sizeBytes) throw new Error(scope + "_installer_size_mismatch")
  if (receiptInstaller.sha512 !== measuredInstaller.sha512) throw new Error(scope + "_installer_sha512_mismatch")
}
