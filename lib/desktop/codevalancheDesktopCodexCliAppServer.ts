import {
  buildCodevalancheDesktopCodexCliAppServerArgs,
  CODEVALANCHE_DESKTOP_CODEX_MODEL_LIST_MAX_PAGES,
  CODEVALANCHE_DESKTOP_CODEX_PERMISSION_PROFILE_LIST_MAX_PAGES,
  CodevalancheDesktopCodexCliAppServerContractError,
  readCodevalancheDesktopCodexCliAccountState,
  readCodevalancheDesktopCodexModelListPage,
  type CodevalancheDesktopCodexCliAccountState,
  type CodevalancheDesktopCodexModelListEntry,
  type CodevalancheDesktopCodexModelListInventory,
  type CodevalancheDesktopCodexPermissionProfile,
  type CodevalancheDesktopCodexPermissionProfileListInventory,
  buildCodevalancheDesktopCodexCliAppServerInitializeParams,
  readCodevalancheDesktopCodexPermissionProfileListPage,
} from "./codevalancheDesktopCodexCliAppServerContract.ts"
import {
  CodevalancheDesktopCodexCliAppServerSession,
  createCodevalancheDesktopCodexCliAppServerSession,
  type CodevalancheOwnedCliProcessFactory,
  type CodevalancheDesktopCodexCliAppServerSpawn,
  type CodevalancheDesktopCodexCliTerminateAppServerTree,
} from "./codevalancheDesktopCodexCliAppServerProcess.ts"
import type { CodevalancheDesktopCodexCliTrustedRuntime } from "./codevalancheDesktopCodexCliCliPin.ts"
import { isRecord } from "../isRecord.ts"

type CodevalancheDesktopCodexCliAppServerDeps = {
  readonly createOwnedProcess?: CodevalancheOwnedCliProcessFactory
  readonly spawnImpl?: CodevalancheDesktopCodexCliAppServerSpawn
  readonly terminateProcessTree?: CodevalancheDesktopCodexCliTerminateAppServerTree
  /** Bounded metadata-discovery request deadline; injectable for lifecycle tests. */
  readonly wholeSessionTimeoutMs?: number
}

const DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS = 30_000

type AppServerBaseInput = {
  readonly blankCwd: string
  readonly env: Readonly<Record<string, string>>
  readonly executablePath: string
  readonly platform: NodeJS.Platform
  readonly signal?: AbortSignal
  /** Picker-only cache/boundary identity; never forwarded to the CLI protocol. */
  readonly trustedCliSha256?: string
  readonly trustedCliVersion?: string
  readonly trustedRuntime?: CodevalancheDesktopCodexCliTrustedRuntime
  readonly deps?: CodevalancheDesktopCodexCliAppServerDeps
}

export type CodevalancheDesktopCodexCliAppServerPreflight = {
  readonly account: CodevalancheDesktopCodexCliAccountState
  readonly directMcpServerNames: readonly string[]
  readonly modelList?: CodevalancheDesktopCodexModelListInventory
}

/** A zero-turn quota read using the common metadata handshake and teardown. */
export async function readCodevalancheDesktopCodexCliRateLimits(input: AppServerBaseInput): Promise<unknown> {
  if (!input.blankCwd || !input.executablePath) {
    throw new CodevalancheDesktopCodexCliAppServerContractError("invalid_protocol", "Codex CLI quota input is incomplete.")
  }
  const session = await createCodevalancheDesktopCodexCliAppServerSession({
    purpose: "metadata", installApplyPatchShim: false,
    args: buildCodevalancheDesktopCodexCliAppServerArgs(), cwd: input.blankCwd,
    env: input.env, executablePath: input.executablePath, trustedRuntime: input.trustedRuntime, platform: input.platform, signal: input.signal,
    spawnImpl: input.deps?.spawnImpl, createOwnedProcess: input.deps?.createOwnedProcess,
    terminateProcessTree: input.deps?.terminateProcessTree,
    wholeSessionTimeoutMs: modelDiscoveryTimeoutMs(input.deps),
  })
  try {
    const initialized = await session.request("initialize", buildCodevalancheDesktopCodexCliAppServerInitializeParams())
    if (!isRecord(initialized)) throw new CodevalancheDesktopCodexCliAppServerContractError("invalid_protocol", "Codex CLI initialize response was invalid.")
    session.notify("initialized")
    return await session.request("account/rateLimits/read", {})
  } finally {
    await session.dispose()
  }
}

/** Metadata-only native discovery with no Codevalanche-owned CLI configuration. */
export async function discoverCodevalancheDesktopCodexCliAppServerPreflight(
  input: AppServerBaseInput & { readonly includeModelList?: boolean },
): Promise<CodevalancheDesktopCodexCliAppServerPreflight> {
  if (!input.blankCwd || !input.executablePath) {
    throw new CodevalancheDesktopCodexCliAppServerContractError("invalid_protocol", "Codex CLI discovery input is incomplete.")
  }
  const session = await createCodevalancheDesktopCodexCliAppServerSession({
    args: buildCodevalancheDesktopCodexCliAppServerArgs(),
    cwd: input.blankCwd,
    env: input.env,
    executablePath: input.executablePath, trustedRuntime: input.trustedRuntime,
    platform: input.platform,
    signal: input.signal,
    spawnImpl: input.deps?.spawnImpl, createOwnedProcess: input.deps?.createOwnedProcess,
    terminateProcessTree: input.deps?.terminateProcessTree,
    // ONE whole-session deadline, metadata discovery only (backlog item 10).
    // `initialize`, `account/read` and `skills/list` carry no per-request
    // timeout, so without this a CLI that connects and then goes silent left
    // discovery awaiting forever. Agent turns construct their session without
    // this option and stay unbounded on purpose.
    wholeSessionTimeoutMs: modelDiscoveryTimeoutMs(input.deps),
  })
  try {
    const initialized = await session.request("initialize", {
      ...buildCodevalancheDesktopCodexCliAppServerInitializeParams(),
    })
    if (!isRecord(initialized)) throw new CodevalancheDesktopCodexCliAppServerContractError(
      "invalid_protocol",
      "Codex CLI initialize response was invalid.",
    )
    session.notify("initialized")
    const account = readCodevalancheDesktopCodexCliAccountState(await session.request("account/read", {
      refreshToken: false,
    }))
    if (input.includeModelList !== true) return { account, directMcpServerNames: [] }
    return {
      account,
      directMcpServerNames: [],
      modelList: await requestModelInventory(session, modelDiscoveryTimeoutMs(input.deps)),
    }
  } finally {
    await session.dispose()
  }
}

/**
 * Asks the native owner to read its own account WITH refresh enabled, scoped to
 * the CODEX_HOME in `env` (mandate 13.2/13.4, lot D14).
 *
 * This is the one place Codevalanche lets a subscription credential be renewed,
 * and it renews nothing itself: the official app-server owns the OAuth exchange
 * and owns the file it writes back. No prompt is submitted, no model is
 * selected, and no usage is consumed — this is the same metadata-only session
 * the preflight above runs, with the single difference that `refreshToken` is
 * true instead of false.
 */
export async function refreshCodevalancheDesktopCodexCliNativeAccount(
  input: AppServerBaseInput,
): Promise<CodevalancheDesktopCodexCliAccountState> {
  if (!input.blankCwd || !input.executablePath) {
    throw new CodevalancheDesktopCodexCliAppServerContractError(
      "invalid_protocol",
      "Codex CLI account refresh input is incomplete.",
    )
  }
  const session = await createCodevalancheDesktopCodexCliAppServerSession({
    args: buildCodevalancheDesktopCodexCliAppServerArgs(),
    cwd: input.blankCwd,
    env: input.env,
    executablePath: input.executablePath, trustedRuntime: input.trustedRuntime,
    platform: input.platform,
    signal: input.signal,
    spawnImpl: input.deps?.spawnImpl, createOwnedProcess: input.deps?.createOwnedProcess,
    terminateProcessTree: input.deps?.terminateProcessTree,
    // One whole-session deadline, exactly as metadata discovery has: a CLI that
    // connects and then goes silent must not hold a run's admission open.
    wholeSessionTimeoutMs: modelDiscoveryTimeoutMs(input.deps),
  })
  try {
    const initialized = await session.request("initialize", {
      ...buildCodevalancheDesktopCodexCliAppServerInitializeParams(),
    })
    if (!isRecord(initialized)) throw new CodevalancheDesktopCodexCliAppServerContractError(
      "invalid_protocol",
      "Codex CLI initialize response was invalid.",
    )
    session.notify("initialized")
    return readCodevalancheDesktopCodexCliAccountState(await session.request("account/read", {
      refreshToken: true,
    }))
  } finally {
    await session.dispose()
  }
}

/** Reads the cwd-aware permission profiles declared by this exact Codex runtime. */
export async function discoverCodevalancheDesktopCodexCliPermissionProfiles(
  input: AppServerBaseInput & { readonly workspaceRoot: string },
): Promise<CodevalancheDesktopCodexPermissionProfileListInventory> {
  const session = await createCodevalancheDesktopCodexCliAppServerSession({
    args: buildCodevalancheDesktopCodexCliAppServerArgs(),
    cwd: input.workspaceRoot,
    env: input.env,
    executablePath: input.executablePath, trustedRuntime: input.trustedRuntime,
    platform: input.platform,
    signal: input.signal,
    spawnImpl: input.deps?.spawnImpl, createOwnedProcess: input.deps?.createOwnedProcess,
    terminateProcessTree: input.deps?.terminateProcessTree,
    // ONE whole-session deadline, metadata discovery only (backlog item 10).
    // `initialize`, `account/read` and `skills/list` carry no per-request
    // timeout, so without this a CLI that connects and then goes silent left
    // discovery awaiting forever. Agent turns construct their session without
    // this option and stay unbounded on purpose.
    wholeSessionTimeoutMs: modelDiscoveryTimeoutMs(input.deps),
  })
  try {
    await session.request("initialize", buildCodevalancheDesktopCodexCliAppServerInitializeParams())
    session.notify("initialized")
    // Await before entering finally: returning the pending promise would dispose
    // the app-server immediately and reject permissionProfile/list in flight.
    return await requestPermissionProfileInventory(session, input.workspaceRoot, modelDiscoveryTimeoutMs(input.deps))
  } finally {
    await session.dispose()
  }
}

async function requestModelInventory(
  session: Pick<CodevalancheDesktopCodexCliAppServerSession, "request">,
  timeoutMs: number,
): Promise<CodevalancheDesktopCodexModelListInventory> {
  const entries: CodevalancheDesktopCodexModelListEntry[] = []
  const seen = new Set<string>()
  let droppedEntryCount = 0
  let cursor: string | null = null
  for (let page = 0; page < CODEVALANCHE_DESKTOP_CODEX_MODEL_LIST_MAX_PAGES; page += 1) {
    const result = await session.request(
      "model/list",
      cursor ? { includeHidden: false, cursor } : { includeHidden: false },
      timeoutMs,
    )
    const parsed = readCodevalancheDesktopCodexModelListPage(result)
    droppedEntryCount += parsed.droppedEntryCount
    for (const entry of parsed.entries) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      entries.push(entry)
    }
    if (!parsed.nextCursor) return { entries, droppedEntryCount }
    cursor = parsed.nextCursor
  }
  throw new CodevalancheDesktopCodexCliAppServerContractError(
    "invalid_protocol",
    "Codex CLI model discovery exceeded the protocol page limit.",
  )
}

async function requestPermissionProfileInventory(
  session: Pick<CodevalancheDesktopCodexCliAppServerSession, "request">,
  workspaceRoot: string,
  timeoutMs: number,
): Promise<CodevalancheDesktopCodexPermissionProfileListInventory> {
  const entries: CodevalancheDesktopCodexPermissionProfile[] = []
  const seen = new Set<string>()
  let droppedEntryCount = 0
  let cursor: string | null = null
  for (let page = 0; page < CODEVALANCHE_DESKTOP_CODEX_PERMISSION_PROFILE_LIST_MAX_PAGES; page += 1) {
    const result = await session.request("permissionProfile/list", {
      cwd: workspaceRoot,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    }, timeoutMs)
    const parsed = readCodevalancheDesktopCodexPermissionProfileListPage(result)
    droppedEntryCount += parsed.droppedEntryCount
    for (const entry of parsed.entries) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      entries.push(entry)
    }
    if (!parsed.nextCursor) return { entries, droppedEntryCount }
    cursor = parsed.nextCursor
  }
  throw new CodevalancheDesktopCodexCliAppServerContractError(
    "invalid_protocol",
    "Codex CLI permission profile discovery exceeded the protocol page limit.",
  )
}

function modelDiscoveryTimeoutMs(deps?: CodevalancheDesktopCodexCliAppServerDeps): number {
  const timeoutMs = deps?.wholeSessionTimeoutMs ?? DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new CodevalancheDesktopCodexCliAppServerContractError(
      "invalid_protocol",
      "Codex model discovery deadline was invalid.",
    )
  }
  return timeoutMs
}

