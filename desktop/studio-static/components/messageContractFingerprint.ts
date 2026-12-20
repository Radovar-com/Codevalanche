import contract from '../../../lib/generated/contracts/agent-message/manifest.json' with { type: 'json' }

export const contractFingerprintHeader = 'x-codevalanche-message-contract-fingerprint'
export const contractFingerprint = contract.wireSha256

export function compatibleMessageContractFingerprint(value: string | null): boolean {
  return value === contractFingerprint
    || (value === null && contract.revision === 1 && contractFingerprint === contract.legacyRevision1WireSha256)
}
