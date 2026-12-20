import { deriveCodevalancheProviderInstance } from "../ai/codevalancheProviderConnectionDerivation.ts"
import type { CodevalancheProviderDriverId } from "../ai/providerIdentity.ts"
import type { CodevalancheAgentDefaultChoice } from "../ai/codevalancheProviderContracts.ts"
import { isCodevalancheConnectionInstanceId } from "../ai/codevalancheConnectionIdentity.ts"
import { captureCodevalancheDesktopNativeDefaultRun, captureCodevalancheDesktopConfiguredNativeRunSource } from "./codevalancheDesktopNativeDefaultAuthority.ts"
import { CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID } from "../ai/codevalancheHarnessDefaultModel.ts"
import { isCodevalancheDesktopCodexHistorySeparated, resolveCodevalancheDesktopCodexHome as resolveNativeCodexHome, selectCodevalancheDesktopCodexContinuationHome } from "./codevalancheDesktopCodexHome.ts"
import { deriveCodevalancheDesktopCodexThreadHomeId } from "./chat/codevalancheDesktopCodexThreadStore.ts"
import { resolveCodevalancheDesktopCodexProfileHomeForConnection } from "./codevalancheDesktopCodexAccountProfiles.ts"
import { refreshCodevalancheDesktopCodexCliNativeAccount } from "./codevalancheDesktopCodexCliAppServer.ts"
import {
  refreshCodevalancheDesktopCodexCliSubscriptionAuth,
  type CodevalancheDesktopCodexCliNativeRefresh,
} from "./codevalancheDesktopCodexCliSubscriptionRefresh.ts"
import { readCodevalancheDesktopCodexCliRunCredentialFingerprint } from "./codevalancheDesktopCodexCliRunRefusal.ts"
import {
  CodevalancheDesktopCodexRuntimeIdentityError,
  deriveCodevalancheDesktopCodexRuntimeIdentity,
} from "./codevalancheDesktopCodexRuntimeIdentity.ts"
import type {
  CodevalancheOwnedCliProcessFactory,
  CodevalancheDesktopCodexCliAppServerSpawn,
  CodevalancheDesktopCodexCliTerminateAppServerTree,
} from "./codevalancheDesktopCodexCliAppServerProcess.ts"

type CodexRuntimeIdentity = Pick<ReturnType<typeof deriveCodevalancheDesktopCodexRuntimeIdentity>, "identity">

/** Captured only after executable and execution workspace resolution; no legacy account lookup here. */
export function captureCodexCliRunNativeSource(input: {
  choice: CodevalancheAgentDefaultChoice | null; connectionId: string; credentialRoute: string
  env: Readonly<Record<string, string | undefined>>; workspaceRoot: string; command: string
  expectedSourceReference?: string
}) {
  try {
    const nativeDefaultLease = input.choice ? captureCodevalancheDesktopNativeDefaultRun({ choice: input.choice, driverId: "codex", harnessId: "codex", env: input.env, workspaceRoot: input.workspaceRoot, command: input.command }) : null
    const nativeSourceLease = nativeDefaultLease ?? (input.credentialRoute === "subscription" && isCodevalancheConnectionInstanceId(input.connectionId)
      ? captureCodevalancheDesktopConfiguredNativeRunSource({ connectionId: input.connectionId, driverId: "codex", harnessId: "codex", env: input.env, expectedSourceReference: input.expectedSourceReference }) : null)
    return { nativeDefaultLease, nativeSourceLease }
  } catch { return null }
}

export type CodexCliSubscriptionRunIdentityResult =
  | {
    readonly ok: true
    readonly runEnv: Record<string, string>
    readonly runtimeIdentity: CodexRuntimeIdentity
    readonly signInScope: { readonly codexHome: string; readonly credentialFingerprint: string | null }
  }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

/** Bind a subscription run to the exact native account before its app-server starts. */
export async function prepareCodexCliSubscriptionRunIdentity(input: {
  readonly env: Record<string, string>
  readonly connectionId: string
  readonly expectedDriverId: CodevalancheProviderDriverId
  readonly model?: string
  /** The private issuer already chose this exact home; never legacy-resolve it again. */
  readonly nativeDefault?: { readonly legacyConnectionId: string | null; readonly assertCurrent: () => void }
  readonly nativeSource?: { readonly legacyConnectionId: string; readonly assertCurrent: () => void }
  readonly platform: NodeJS.Platform
  readonly workspaceRoot: string
  readonly executablePath: string
  /**
   * Separate history: the opaque home digests the thread store recorded for
   * this conversation, so one whose native thread lives only in the shared
   * home keeps continuing there. Never applies to a selected additional
   * account, which always keeps its own profile home.
   */
  readonly readContinuationHomeIds?: () => Promise<ReadonlySet<string>>
  /** Internal: the continuation home chosen from readContinuationHomeIds. */
  readonly continuationHome?: string | null
  readonly refreshNativeSubscriptionAuth?: CodevalancheDesktopCodexCliNativeRefresh
  readonly createOwnedProcess?: CodevalancheOwnedCliProcessFactory
  readonly spawnImpl?: CodevalancheDesktopCodexCliAppServerSpawn
  readonly terminateProcessTree?: CodevalancheDesktopCodexCliTerminateAppServerTree
}): Promise<CodexCliSubscriptionRunIdentityResult> {
  if (input.readContinuationHomeIds && input.continuationHome === undefined) {
    const { readContinuationHomeIds, ...rest } = input
    const continuationHome = selectCodevalancheDesktopCodexContinuationHome({
      env: input.env,
      storedHomeIds: await readContinuationHomeIds().catch(() => new Set<string>()),
      homeId: deriveCodevalancheDesktopCodexThreadHomeId,
    })
    const continued = await prepareCodexCliSubscriptionRunIdentity({ ...rest, continuationHome })
    // The shared home may now be signed out or signed in to another account:
    // then the conversation continues in the own home on a fresh native thread.
    return continued.ok || !continuationHome ? continued : prepareCodexCliSubscriptionRunIdentity({ ...rest, continuationHome: null })
  }
  // A selected additional account substitutes its home before both identity
  // derivation and native spawn. A default account leaves the environment alone.
  const capturedSource = input.nativeSource ?? input.nativeDefault
  const profileBinding = capturedSource ? null : resolveCodevalancheDesktopCodexProfileHomeForConnection(input.connectionId, {
    ...input.env, CODEX_HOME: resolveNativeCodexHome(input.env),
  })
  // The default account runs in the default home. With separate history that
  // is Codevalanche's own home, named explicitly so the child CLI never falls
  // back to the shared ~/.codex on its own.
  const runEnv = profileBinding
    ? { ...input.env, CODEX_HOME: profileBinding.home }
    : input.continuationHome
      ? { ...input.env, CODEX_HOME: input.continuationHome }
      : isCodevalancheDesktopCodexHistorySeparated(input.env) && !input.env.CODEX_HOME?.trim()
        ? { ...input.env, CODEX_HOME: resolveNativeCodexHome(input.env) }
        : input.env
  const nativeCodexHome = resolveNativeCodexHome(runEnv)
  const deriveRuntimeIdentity = () => {
    capturedSource?.assertCurrent()
    if (!input.model && !input.nativeDefault) throw new Error("codex_cli_exact_binding_required")
    return deriveCodevalancheDesktopCodexRuntimeIdentity({
      codexHome: nativeCodexHome,
      modelId: input.model ?? CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID,
      platform: input.platform,
    })
  }
  let runtimeIdentity: CodexRuntimeIdentity
  try {
    runtimeIdentity = deriveRuntimeIdentity()
  } catch (error) {
    // An expired access token is not proof the native account is finished.
    // Only that refusal asks its exact native owner to renew it; every other
    // malformed or absent credential still refuses without contacting it.
    const reconnectRequired = error instanceof CodevalancheDesktopCodexRuntimeIdentityError
      && error.code === "reconnect_required"
    const renewal = reconnectRequired
      ? await refreshCodevalancheDesktopCodexCliSubscriptionAuth({
        codexHome: nativeCodexHome,
        platform: input.platform,
        refreshNativeAccount: input.refreshNativeSubscriptionAuth
          ?? (async ({ codexHome }) => {
            const account = await refreshCodevalancheDesktopCodexCliNativeAccount({
              blankCwd: input.workspaceRoot,
              env: { ...runEnv, CODEX_HOME: codexHome },
              executablePath: input.executablePath,
              platform: input.platform,
              deps: {
                createOwnedProcess: input.createOwnedProcess,
                ...(input.spawnImpl ? { spawnImpl: input.spawnImpl } : {}),
                ...(input.terminateProcessTree ? { terminateProcessTree: input.terminateProcessTree } : {}),
              },
            })
            return {
              authenticated: account.authenticated,
              accountId: null,
              code: account.authenticated ? null : "codex_cli_native_signed_out",
            }
          }),
      })
      : null
    if (!renewal?.ok) {
      return {
        ok: false,
        error: {
          code: renewal?.code ?? "codex_cli_account_unavailable",
          message: renewal?.message
            ?? "The exact native Codex account for this run is unavailable. Codevalanche did not select another profile or authentication route.",
        },
      }
    }
    try {
      // The renewed file is re-read through the same containment, permission,
      // and identity checks as a credential that was current from the start.
      runtimeIdentity = deriveRuntimeIdentity()
    } catch {
      return {
        ok: false,
        error: {
          code: "codex_cli_account_unavailable",
          message: "The exact native Codex account for this run is unavailable. Codevalanche did not select another profile or authentication route.",
        },
      }
    }
  }
  const nativeConnectionId = deriveCodevalancheProviderInstance({
    driverId: input.expectedDriverId,
    binding: {
      kind: "account",
      accountRef: input.expectedDriverId === "codex"
        ? runtimeIdentity.identity.account.accountRef
        : null,
    },
  }).providerInstanceId
  if ((capturedSource ? capturedSource.legacyConnectionId : input.connectionId) !== nativeConnectionId) {
    return {
      ok: false,
      error: {
        code: "codex_cli_exact_account_required",
        message: "The selected Codex account does not match the native CLI account. Codevalanche did not switch profiles or use another credential.",
      },
    }
  }
  return {
    ok: true,
    runEnv,
    runtimeIdentity,
    // Read after a renewal, so a later refusal is attributed to the credential
    // the child actually used and never to an earlier copy of that file.
    signInScope: {
      codexHome: nativeCodexHome,
      credentialFingerprint: readCodevalancheDesktopCodexCliRunCredentialFingerprint(nativeCodexHome),
    },
  }
}
