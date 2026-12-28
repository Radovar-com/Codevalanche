/** Frozen reader: no product code reads these receipts. Change it only with the wire itself. */
import { createHash } from 'node:crypto';

const SHA256 = /^[0-9a-f]{64}$/u;
const POSITIVE_DECIMAL = /^[1-9][0-9]*$/u;
const MAXIMUM_WINDOWS_PROCESS_ID = 0xffff_ffff;
const MAXIMUM_NATIVE_TARGET_EXIT_CODE = 2147482647;
// native_rust is the only shipped supervisor; the retired native_cpp arm may
// not validate (post-Rust-migration narrowing, 2026-08-18).
const SUPERVISOR_IMPLEMENTATIONS: ReadonlySet<unknown> = new Set(['native_rust']);
const PROVIDER_AUTH_TERMINAL_FAILURES: ReadonlySet<string> = new Set([
  'provider_auth_status_secret_material_detected',
  'provider_auth_status_descendant_observed',
  'provider_auth_status_timeout',
  'provider_auth_status_not_authenticated',
]);

export const CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_PREPARED_KEYS = Object.freeze([
  'abiJobBasic',
  'abiJobExtended',
  'abiProcessInformation',
  'abiStartupInfo',
  'abiStartupInfoEx',
  'appContainerSidSha256',
  'authRoute',
  'bootstrapAuthenticationPolicySha256',
  'bootstrapLauncherExecutableSha256',
  'bootstrapLauncherIdentitySha256',
  'bootstrapLauncherInvocationSha256',
  'bootstrapPipeClientAccessMask',
  'bootstrapPipeDaclAceCount',
  'bootstrapPipeDaclProtected',
  'bootstrapPipeDaclSha256',
  'bootstrapPipeFileCreatePipeInstance',
  'bootstrapPipeFirstInstance',
  'bootstrapPipeLogonSidSha256',
  'bootstrapPipeLowIntegrityNoWriteUp',
  'bootstrapPipeNameSha256',
  'bootstrapPipeProviderSidSha256',
  'bootstrapPipeRejectRemoteClients',
  'bootstrapPipeSingleInstance',
  'bootstrapToolCreateInstanceDenied',
  'bootstrapToolDataOpenDenied',
  'containment',
  'controlClientBindingSha256',
  'controlClientCreationFileTime',
  'controlClientPid',
  'controlPipeNameSha256',
  'credentialEpochSha256',
  'daclAppliedSha256',
  'daclBeforeSha256',
  'environmentEntryCount',
  'environmentNamesSha256',
  'filesystemContainment',
  'grantManifestSha256',
  'helperSha256',
  'implementation',
  'internetClientCapabilityPresent',
  'loopbackExemption',
  'networkPolicy',
  'nonceSha256',
  'osBuild',
  'parentCreationFileTime',
  'parentPid',
  'phase',
  'pidInJob',
  'privateNetworkCapabilityPresent',
  'processInJob',
  'processContainment',
  'protocol',
  'providerRuntimeRootIdentitySha256',
  'providerRuntimeRootRequestedPathSha256',
  'providerAuthStatusConfigured',
  'providerAuthStatusExecutableSha256',
  'providerAuthStatusExecutableIdentitySha256',
  'providerAuthStatusClaudeConfigDirRequestedPathSha256',
  'providerAuthStatusInvocationSha256',
  'providerEnvironmentNamesSha256',
  'providerEnvironmentPolicySha256',
  'providerOAuthSecretPresent',
  'providerStateRootIdentitySha256',
  'providerStateRootRequestedPathSha256',
  'resumeChallengeSha256',
  'sandboxRootIdentitySha256',
  'sandboxRootRequestedPathSha256',
  'savedCredentialGrantPresent',
  'sourceSha256',
  'state',
  'targetPid',
  'targetStdin',
  'tokenAppContainer',
  'toolAppContainerSidSha256',
  'toolExecutableSha256',
  'toolEnvironmentEntryCount',
  'toolEnvironmentNamesSha256',
  'toolEnvironmentPolicySha256',
  'toolInternetClientCapabilityPresent',
  'toolInvocationSha256',
  'toolPidInJob',
  'toolPrivateNetworkCapabilityPresent',
  'toolProcessInJob',
  'toolTargetPid',
  'toolTokenAppContainer',
]);

export const CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_CLEANUP_KEYS = Object.freeze([
  'bootstrapAuthenticatedClientCount',
  'bootstrapAuthenticationCompleted',
  'bootstrapRejectedClientBytesForwarded',
  'bootstrapRejectedClientCount',
  'bootstrapRejectedClientToolResumeCount',
  'bootstrapRelayCompleted',
  'bootstrapToolResumeCount',
  'daclBeforeAfterEqual',
  'daclRestored',
  'implementation',
  'jobClosed',
  'phase',
  'preparedFrameSha256',
  'protocol',
  'providerLauncherOauthCleared',
  'providerProfileDeleted',
  'providerStateRootDeleted',
  'residualSidAceCount',
  'rollbackManifestSha256',
  'state',
  'targetExitCode',
  'targetExited',
  'terminalFailure',
  'toolProfileDeleted',
]);

const JOB_ONLY_NULL_KEYS = Object.freeze([
  'appContainerSidSha256',
  'authRoute',
  'bootstrapAuthenticationPolicySha256',
  'bootstrapLauncherExecutableSha256',
  'bootstrapLauncherIdentitySha256',
  'bootstrapLauncherInvocationSha256',
  'bootstrapPipeClientAccessMask',
  'bootstrapPipeDaclAceCount',
  'bootstrapPipeDaclProtected',
  'bootstrapPipeDaclSha256',
  'bootstrapPipeFileCreatePipeInstance',
  'bootstrapPipeFirstInstance',
  'bootstrapPipeLogonSidSha256',
  'bootstrapPipeLowIntegrityNoWriteUp',
  'bootstrapPipeNameSha256',
  'bootstrapPipeProviderSidSha256',
  'bootstrapPipeRejectRemoteClients',
  'bootstrapPipeSingleInstance',
  'bootstrapToolCreateInstanceDenied',
  'bootstrapToolDataOpenDenied',
  'credentialEpochSha256',
  'daclAppliedSha256',
  'daclBeforeSha256',
  'grantManifestSha256',
  'internetClientCapabilityPresent',
  'privateNetworkCapabilityPresent',
  'providerRuntimeRootIdentitySha256',
  'providerRuntimeRootRequestedPathSha256',
  'providerAuthStatusConfigured',
  'providerAuthStatusExecutableSha256',
  'providerAuthStatusExecutableIdentitySha256',
  'providerAuthStatusClaudeConfigDirRequestedPathSha256',
  'providerAuthStatusInvocationSha256',
  'providerEnvironmentNamesSha256',
  'providerEnvironmentPolicySha256',
  'providerOAuthSecretPresent',
  'providerStateRootIdentitySha256',
  'providerStateRootRequestedPathSha256',
  'sandboxRootIdentitySha256',
  'sandboxRootRequestedPathSha256',
  'savedCredentialGrantPresent',
  'tokenAppContainer',
  'toolAppContainerSidSha256',
  'toolExecutableSha256',
  'toolEnvironmentEntryCount',
  'toolEnvironmentNamesSha256',
  'toolEnvironmentPolicySha256',
  'toolInternetClientCapabilityPresent',
  'toolInvocationSha256',
  'toolPidInJob',
  'toolPrivateNetworkCapabilityPresent',
  'toolProcessInJob',
  'toolTargetPid',
  'toolTokenAppContainer',
]);

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== 'string')) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.values(descriptors).some((descriptor) => !Object.hasOwn(descriptor, 'value'))) return null;
  return value as Record<string, unknown>;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && SHA256.test(value);
}

function isProcessId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAXIMUM_WINDOWS_PROCESS_ID;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositive(value: unknown): value is number {
  return isCount(value) && value > 0;
}

function isPositiveDecimal(value: unknown): value is string {
  return typeof value === 'string' && POSITIVE_DECIMAL.test(value);
}

function everyCount<Key extends string>(
  value: Record<string, unknown>, keys: readonly Key[],
): value is Record<string, unknown> & Record<Key, number> {
  return keys.every((key) => isCount(value[key]));
}

function hashesAreValid(value: Record<string, unknown>, keys: readonly string[]) {
  return keys.every((key) => isHash(value[key]));
}

function nullsAreValid(value: Record<string, unknown>, keys: readonly string[]) {
  return keys.every((key) => value[key] === null);
}

export function readCodevalancheDesktopProcessSupervisorPreparedReceipt(value: unknown) {
  const receipt = record(value);
  if (!receipt || !hasExactKeys(receipt, CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_PREPARED_KEYS)) return null;
  if (receipt.protocol !== 3 || !SUPERVISOR_IMPLEMENTATIONS.has(receipt.implementation)
      || receipt.phase !== 'prepared' || receipt.state !== 'prepared') return null;
  if (receipt.processContainment !== 'job_object_kill_on_close'
      || receipt.processInJob !== true || receipt.pidInJob !== true || receipt.loopbackExemption !== false) return null;
  if (!isProcessId(receipt.parentPid) || !isProcessId(receipt.controlClientPid)
      || !isProcessId(receipt.targetPid) || !isPositive(receipt.osBuild)) return null;
  if (!isPositiveDecimal(receipt.parentCreationFileTime)
      || !isPositiveDecimal(receipt.controlClientCreationFileTime)) return null;
  if (!isCount(receipt.environmentEntryCount)) return null;
  if (receipt.abiJobBasic !== 64 || receipt.abiJobExtended !== 144
      || receipt.abiProcessInformation !== 24 || receipt.abiStartupInfo !== 104
      || receipt.abiStartupInfoEx !== 112) return null;
  if (!hashesAreValid(receipt, [
    'controlClientBindingSha256', 'controlPipeNameSha256', 'environmentNamesSha256',
    'helperSha256', 'nonceSha256', 'resumeChallengeSha256', 'sourceSha256',
  ])) return null;
  const controlBinding = createHash('sha256').update(
    `codevalanche.control-client@1\npid=${receipt.controlClientPid}\ncreationFileTime=${receipt.controlClientCreationFileTime}`,
  ).digest('hex');
  if (receipt.controlClientBindingSha256 !== controlBinding) return null;
  if ((receipt.targetStdin !== 'null' && receipt.targetStdin !== 'pipe')
      || (receipt.containment !== 'job' && receipt.containment !== 'appcontainer')) return null;

  if (receipt.containment === 'job') {
    if (receipt.filesystemContainment !== 'host' || receipt.networkPolicy !== 'inherited') return null;
    if (!nullsAreValid(receipt, JOB_ONLY_NULL_KEYS)) return null;
    return Object.freeze({ ...receipt });
  }

  if (receipt.filesystemContainment !== 'appcontainer_acl' || receipt.targetStdin !== 'pipe'
      || receipt.tokenAppContainer !== true
      || (receipt.networkPolicy !== 'none' && receipt.networkPolicy !== 'internet_client_only')
      || receipt.internetClientCapabilityPresent !== (receipt.networkPolicy === 'internet_client_only')
      || receipt.privateNetworkCapabilityPresent !== false || receipt.savedCredentialGrantPresent !== false) return null;
  if (!hashesAreValid(receipt, [
    'appContainerSidSha256', 'bootstrapAuthenticationPolicySha256',
    'bootstrapLauncherExecutableSha256', 'bootstrapLauncherIdentitySha256',
    'bootstrapLauncherInvocationSha256', 'bootstrapPipeDaclSha256',
    'bootstrapPipeLogonSidSha256', 'bootstrapPipeNameSha256',
    'bootstrapPipeProviderSidSha256', 'daclAppliedSha256', 'daclBeforeSha256',
    'grantManifestSha256', 'providerRuntimeRootIdentitySha256',
    'providerRuntimeRootRequestedPathSha256', 'providerStateRootIdentitySha256',
    'providerStateRootRequestedPathSha256', 'sandboxRootIdentitySha256',
    'sandboxRootRequestedPathSha256', 'toolAppContainerSidSha256',
    'toolEnvironmentNamesSha256', 'toolEnvironmentPolicySha256',
    'toolExecutableSha256', 'toolInvocationSha256',
  ])) return null;
  if (receipt.appContainerSidSha256 === receipt.toolAppContainerSidSha256
      || receipt.bootstrapPipeProviderSidSha256 !== receipt.appContainerSidSha256
      || receipt.bootstrapPipeClientAccessMask !== 3 || receipt.bootstrapPipeDaclAceCount !== 2
      || receipt.bootstrapPipeDaclProtected !== true || receipt.bootstrapPipeFileCreatePipeInstance !== false
      || receipt.bootstrapPipeFirstInstance !== true || receipt.bootstrapPipeLowIntegrityNoWriteUp !== true
      || receipt.bootstrapPipeRejectRemoteClients !== true || receipt.bootstrapPipeSingleInstance !== true
      || receipt.bootstrapToolCreateInstanceDenied !== true || receipt.bootstrapToolDataOpenDenied !== true
      || receipt.toolEnvironmentEntryCount !== 8 || !isProcessId(receipt.toolTargetPid)
      || receipt.toolTargetPid === receipt.targetPid || receipt.toolInternetClientCapabilityPresent !== false
      || receipt.toolPidInJob !== true || receipt.toolPrivateNetworkCapabilityPresent !== false
      || receipt.toolProcessInJob !== true || receipt.toolTokenAppContainer !== true) return null;

  if (typeof receipt.providerOAuthSecretPresent !== 'boolean') return null;
  if (receipt.providerOAuthSecretPresent) {
    if (receipt.authRoute !== 'subscription_setup_token@1'
        || !hashesAreValid(receipt, [
          'credentialEpochSha256', 'providerEnvironmentNamesSha256', 'providerEnvironmentPolicySha256',
        ])) return null;
  } else if (!nullsAreValid(receipt, [
    'authRoute', 'credentialEpochSha256', 'providerEnvironmentNamesSha256', 'providerEnvironmentPolicySha256',
  ])) return null;

  if (typeof receipt.providerAuthStatusConfigured !== 'boolean') return null;
  const providerAuthHashes = [
    'providerAuthStatusExecutableSha256', 'providerAuthStatusExecutableIdentitySha256',
    'providerAuthStatusClaudeConfigDirRequestedPathSha256', 'providerAuthStatusInvocationSha256',
  ];
  if (receipt.providerAuthStatusConfigured) {
    if (!receipt.providerOAuthSecretPresent || !hashesAreValid(receipt, providerAuthHashes)) return null;
  } else if (!nullsAreValid(receipt, providerAuthHashes)) return null;

  return Object.freeze({ ...receipt });
}

export function readCodevalancheDesktopProcessSupervisorCleanupReceipt(value: unknown) {
  const receipt = record(value);
  if (!receipt || !hasExactKeys(receipt, CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_CLEANUP_KEYS)) return null;
  if (receipt.protocol !== 3 || !SUPERVISOR_IMPLEMENTATIONS.has(receipt.implementation)
      || receipt.phase !== 'cleanup' || receipt.state !== 'cleaned'
      || receipt.jobClosed !== true || receipt.targetExited !== true
      || !isHash(receipt.preparedFrameSha256)
      || !isCount(receipt.targetExitCode)
      || receipt.targetExitCode > MAXIMUM_NATIVE_TARGET_EXIT_CODE) return null;
  if (receipt.terminalFailure !== null
      && (typeof receipt.terminalFailure !== 'string'
        || !PROVIDER_AUTH_TERMINAL_FAILURES.has(receipt.terminalFailure))) return null;

  const countKeys = [
    'bootstrapAuthenticatedClientCount', 'bootstrapRejectedClientBytesForwarded',
    'bootstrapRejectedClientCount', 'bootstrapRejectedClientToolResumeCount', 'bootstrapToolResumeCount',
  ] as const;
  if (!everyCount(receipt, countKeys)) return null;
  if (typeof receipt.bootstrapAuthenticationCompleted !== 'boolean'
      || typeof receipt.bootstrapRelayCompleted !== 'boolean'
      || receipt.bootstrapAuthenticatedClientCount > 1 || receipt.bootstrapRejectedClientCount > 4
      || receipt.bootstrapToolResumeCount > 1 || receipt.bootstrapRejectedClientBytesForwarded !== 0
      || receipt.bootstrapRejectedClientToolResumeCount !== 0
      || receipt.bootstrapAuthenticationCompleted !== (receipt.bootstrapAuthenticatedClientCount === 1)
      || (receipt.bootstrapRelayCompleted && !receipt.bootstrapAuthenticationCompleted)
      || (receipt.bootstrapToolResumeCount === 1 && !receipt.bootstrapAuthenticationCompleted)
      || (receipt.bootstrapRelayCompleted && receipt.bootstrapToolResumeCount !== 1)) return null;

  const rollbackKeys = [
    'daclBeforeAfterEqual', 'daclRestored', 'providerLauncherOauthCleared',
    'providerProfileDeleted', 'providerStateRootDeleted', 'residualSidAceCount',
    'rollbackManifestSha256', 'toolProfileDeleted',
  ];
  if (rollbackKeys.every((key) => receipt[key] === null)) {
    if (receipt.terminalFailure !== null || receipt.bootstrapAuthenticatedClientCount !== 0
        || receipt.bootstrapAuthenticationCompleted !== false || receipt.bootstrapRejectedClientCount !== 0
        || receipt.bootstrapRelayCompleted !== false || receipt.bootstrapToolResumeCount !== 0) return null;
    return Object.freeze({ ...receipt });
  }

  if (receipt.daclBeforeAfterEqual !== true || receipt.daclRestored !== true
      || typeof receipt.providerLauncherOauthCleared !== 'boolean'
      || receipt.providerProfileDeleted !== true || receipt.providerStateRootDeleted !== true
      || receipt.residualSidAceCount !== 0 || !isHash(receipt.rollbackManifestSha256)
      || receipt.toolProfileDeleted !== true) return null;
  if (receipt.terminalFailure === null
      && (receipt.bootstrapRelayCompleted || receipt.bootstrapToolResumeCount === 1)
      && receipt.providerLauncherOauthCleared !== true) return null;
  if (receipt.terminalFailure !== null && (
    receipt.targetExitCode !== 0 || receipt.bootstrapAuthenticatedClientCount !== 0
    || receipt.bootstrapAuthenticationCompleted !== false || receipt.bootstrapRejectedClientCount !== 0
    || receipt.bootstrapRelayCompleted !== false || receipt.bootstrapToolResumeCount !== 0
    || receipt.providerLauncherOauthCleared !== false
  )) return null;
  return Object.freeze({ ...receipt });
}
