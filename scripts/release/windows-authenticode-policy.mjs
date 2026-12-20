/** Exact human exception; it is neither a certificate nor a signing PASS. */
export const WINDOWS_AUTHENTICODE_EXCEPTION = Object.freeze({
  id: "windows-authenticode-A2-20261015",
  criterion: "A2",
  originalBlocking: true,
  status: "DEFERRED_WITH_EXPLICIT_HUMAN_RELEASE_EXCEPTION",
  decisionFile: "DECIZIE-RELEASE-FARA-CERTIFICAT-20261015.md",
  decisionSha256: "ccadca4839ff1ed2d22ccc9dc2e8dc56a9fe020137ee36f809cdadff13a4b62b",
  scope: "Windows installer Authenticode certificate only",
  deadline: null,
  resultIsPass: false,
  updaterSignatureWaived: false,
  paidCertificatePurchaseAuthorized: false,
})

export function acknowledgesWindowsAuthenticodeException(value, humanReleaseException, installer) {
  const canonical = value?.status === "deferred"
    && value.decisionId === WINDOWS_AUTHENTICODE_EXCEPTION.id
    && typeof value.decisionSha256 === "string"
    && value.decisionSha256.toLowerCase() === WINDOWS_AUTHENTICODE_EXCEPTION.decisionSha256
    && value.installerSigned === false
    && value.certificateVerified === false
  // Sol15 2e35584d3 classifies this input but explicitly leaves authenticity
  // with the canonical gate. Do not turn its classification boolean into proof.
  const operations = value?.status === "NotSigned"
    && value.sha256 === installer?.sha256
    && /^[a-f0-9]{64}$/u.test(String(value.sha256 || ""))
    && humanReleaseException?.criterion === "A2"
    && humanReleaseException.authority === "Maintainer"
    && humanReleaseException.decisionId === "DECIZIE-RELEASE-FARA-CERTIFICAT-20261015"
    && humanReleaseException.status === WINDOWS_AUTHENTICODE_EXCEPTION.status
    && typeof humanReleaseException.decisionSha256 === "string"
    && humanReleaseException.decisionSha256.toLowerCase() === WINDOWS_AUTHENTICODE_EXCEPTION.decisionSha256
  return humanReleaseException == null ? canonical : operations
}

/** Consumes the updater verifier's receipt; does not implement or bypass crypto. */
export function isBoundTauriUpdaterSignature(proof, sourceCommit, installer) {
  return proof?.mechanism === "tauri-ed25519"
    && proof.status === "verified"
    && proof.waived !== true
    && proof.keyRole === "production"
    && proof.sourceCommit === sourceCommit
    && proof.installerFileName === installer?.fileName
    && /^[a-f0-9]{64}$/u.test(String(installer?.sha256 || ""))
    && proof.installerSha256 === installer.sha256
    && /^[a-f0-9]{64}$/u.test(String(proof.publicKeySha256 || ""))
    && /^[a-f0-9]{64}$/u.test(String(proof.signatureSha256 || ""))
}
