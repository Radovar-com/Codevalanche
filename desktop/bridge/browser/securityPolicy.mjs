import { homedir } from 'node:os'
import { win32, posix, join, dirname } from 'node:path'
import { isCompanionPlainLocalWorkspaceRoot, buildCompanionRunStartBody, buildCompanionProtocolRunStartBody } from '../policy.mjs'
import { validateCompanionRunId } from '../generated/companionValidators.js'
import { isBrowserWorkspaceOutsidePrivateRoots } from './privateRoots.mjs'

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const known = (value, fields) => record(value) && Object.keys(value).every(key => fields.includes(key))
const bounded = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max
const opaque = (value, max = 160) => bounded(value, max) && /^[A-Za-z0-9_.:-]+$/u.test(value) && !value.includes('..')
const failure = reason => ({ ok: false, reason })
const canonical = (value, platform) => {
  const windows = platform === 'win32' || /^[A-Za-z]:/u.test(value)
  const normalized = windows ? win32.resolve(value).replace(/\\/gu, '/').toLowerCase() : posix.normalize(value)
  return normalized.replace(/\/+$/u, '') || '/'
}
const within = (path, root) => path === root || path.startsWith(root === '/' ? '/' : root + '/')

/** Pure lexical floor before any PC fetch/lstat. It never opens a path. */
export function createBrowserWorkspaceRootGuard(options = {}) {
  const platform = options.platform ?? process.platform
  const homeRoot = options.homeRoot ?? homedir()
  const appDataRoots = options.appDataRoots ?? [
    process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR,
    process.env.APPDATA ? join(process.env.APPDATA, 'Codevalanche') : undefined,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Codevalanche') : undefined,
    options.registryPath ? dirname(options.registryPath) : undefined,
  ].filter(value => typeof value === 'string' && value.length > 0)
  const home = canonical(homeRoot, platform)
  const protectedRoots = appDataRoots.map(value => canonical(value, platform))
  return value => {
    if (!options.deferPrivateRootsToNative && options.userDataRoot !== undefined && !isBrowserWorkspaceOutsidePrivateRoots(value, [options.userDataRoot], { platform })) return false
    if (typeof value !== 'string' || !isCompanionPlainLocalWorkspaceRoot(value)) return false
    if ([...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return false
    if ((platform === 'win32' || /^[A-Za-z]:/u.test(value)) && value.replace(/^[A-Za-z]:/u, '').includes(':')) return false
    const segments = value.replace(/\\/gu, '/').split('/').filter(Boolean)
    if (segments.some(segment => segment !== '.' && segment !== '..' && (segment.endsWith('.') || segment.endsWith(' ')))) return false
    const root = canonical(value, platform)
    if (within(home, root) || !options.deferPrivateRootsToNative && protectedRoots.some(protectedRoot => within(root, protectedRoot) || within(protectedRoot, root))) return false
    const lower = root.split('/').filter(Boolean).map(segment => segment.toLowerCase())
    if (lower.some(segment => segment === '.claude' || segment === '.codex')) return false
    for (let index = 0; index < lower.length; index++) {
      if (options.deferPrivateRootsToNative) continue
      if (lower[index] === 'appdata' && ['roaming', 'local', 'locallow'].includes(lower[index + 1]) && lower[index + 2] === 'codevalanche') return false
      if (lower[index] === '.local' && lower[index + 1] === 'share' && lower[index + 2] === 'codevalanche') return false
      if (lower[index] === 'library' && lower[index + 1] === 'application support' && lower[index + 2] === 'codevalanche') return false
    }
    return true
  }
}

/** Credential floor for browser file selectors, independent of root spelling.
 * UF-UR-10, owner-ratified 15 Oct: ordinary devices.json reaches the existing
 * native workspace authority. Private registry sequences remain protected;
 * no filename grants access past physical root or tenant authorization. */
export function isBrowserCredentialPath(value) {
  if (typeof value !== 'string') return false
  const segments = value.replace(/\\/gu, '/').split('/').filter(Boolean).map(segment => segment.toLowerCase())
  return segments.some((segment, index) => segment === '.credentials.json'
    || (['mobile-bridge', '.creator-bridge'].includes(segment) && segments[index + 1] === 'devices.json')
    || (segment === '.codex' && segments[index + 1] === 'auth.json'))
}

/** The PC's CodevalancheComposerExecutionContextSchema, field for field. */
function browserExecutionContextValid(value, rootAllowed) {
  const sized = (text, max) => typeof text === 'string' && text.length >= 1 && text.length <= max
  if (!known(value, ['additionalFolderPaths', 'environment']) || !Object.hasOwn(value, 'additionalFolderPaths') || !Object.hasOwn(value, 'environment')) return false
  const folders = value.additionalFolderPaths
  if (!Array.isArray(folders) || folders.length > 32 || !folders.every(folder => sized(folder, 4096) && rootAllowed(folder))) return false
  const environment = value.environment
  if (environment === null) return true
  if (!record(environment)) return false
  if (environment.kind === 'existing-worktree') return known(environment, ['kind', 'path']) && sized(environment.path, 4096) && rootAllowed(environment.path)
  if (environment.kind === 'new-worktree') return known(environment, ['kind', 'branch', 'startPoint']) && sized(environment.branch, 256) && sized(environment.startPoint, 256)
  return false
}

/** Validate with the SAME companion start builder, then rebuild descriptive
 * workspace/engine fields. Known durable bindings stay subject to the PC API. */
export function buildBrowserProtocolRunStartBody(raw, rootAllowed) {
  if (!record(raw) || !known(raw.workspace, ['id', 'rootRef', 'conversationId', 'queueClaim', 'queueRequest'])
    || !known(raw.engine, ['selectedModelId', 'source', 'reasoningEffort', 'modelChoice', 'providerId', 'engineKind', 'costPosture', 'privacyPosture'])) return failure('browser_run_start_binding_invalid')
  const workspace = raw.workspace, engine = raw.engine
  if (typeof workspace.rootRef !== 'string' || !workspace.rootRef.startsWith('local:')) return failure('workspace_root_invalid')
  const workspaceRoot = workspace.rootRef.slice(6)
  if (!rootAllowed(workspaceRoot)) return failure('workspace_root_invalid')
  if (workspace.id !== undefined && !opaque(workspace.id, 128)) return failure('workspace_id_invalid')
  // Studio's protocol client always names these three (null when unset).
  // The chosen permission is the person's, as in the agent's CLI: it crosses
  // as its identity and the companion validation re-reads it. So does the
  // chosen native parameter (Fast and its kin), in the exact shape and bounds
  // the PC's run input keeps, and the execution context (extra folders, a
  // worktree) in the PC's own schema (workspaceExecutionContextSchema.ts).
  // Every folder it names meets the same root guard as the workspace root.
  const context = raw.executionContext ?? null
  if (context !== null && !browserExecutionContextValid(context, rootAllowed)) return failure('workspace_execution_context_invalid')
  const parameter = raw.nativeParameter ?? null
  if (parameter !== null && !(known(parameter, ['name', 'value'])
    && typeof parameter.name === 'string' && parameter.name.length > 0 && parameter.name.length <= 128
    && typeof parameter.value === 'string' && parameter.value.length > 0 && parameter.value.length <= 256)) return failure('native_parameter_invalid')
  const permission = raw.nativePermission ?? null
  if (permission !== null && !record(permission)) return failure('native_permission_invalid')
  const parsed = buildCompanionRunStartBody({
    workspaceRoot, prompt: raw.acceptedPrompt, modelId: engine.selectedModelId,
    conversationId: workspace.conversationId, reasoningEffort: engine.reasoningEffort,
    modelChoice: engine.modelChoice, admissionKey: raw.admissionKey, goal: raw.goal,
    ...(permission !== null ? { nativePermission: { contractId: permission.contractId, value: permission.value } } : {}),
  })
  if (!parsed.ok) return parsed
  const body = buildCompanionProtocolRunStartBody(parsed.body)
  if (raw.incidentId !== undefined) {
    if (!validateCompanionRunId(raw.incidentId)) return failure('incident_id_invalid')
    body.incidentId = raw.incidentId
  }
  if (parameter !== null) body.nativeParameter = { name: parameter.name, value: parameter.value }
  if (context !== null) body.executionContext = {
    additionalFolderPaths: [...context.additionalFolderPaths],
    environment: context.environment === null ? null : context.environment.kind === 'existing-worktree'
      ? { kind: 'existing-worktree', path: context.environment.path }
      : { kind: 'new-worktree', branch: context.environment.branch, startPoint: context.environment.startPoint },
  }
  if (workspace.id !== undefined) body.workspace.id = workspace.id
  for (const key of ['id', 'retryOfRunId']) {
    if (raw[key] !== undefined) { if (!opaque(raw[key])) return failure('browser_run_start_identity_invalid'); body[key] = raw[key] }
  }
  if (raw.timestamp !== undefined) { if (!bounded(raw.timestamp, 128)) return failure('browser_run_start_timestamp_invalid'); body.timestamp = raw.timestamp }
  if ((workspace.queueClaim === undefined) !== (workspace.queueRequest === undefined)) return failure('browser_queue_binding_invalid')
  if (workspace.queueClaim !== undefined) {
    if (!known(workspace.queueClaim, ['rowId', 'claimantId', 'claimId', 'snapshotSha256'])
      || !known(workspace.queueRequest, ['queuePayloadVersion', 'nativePermission', 'skills', 'prompt', 'displayPrompt', 'submittedAt', 'modelId', 'modelChoice', 'reasoningEffort', 'nativeParameter', 'executionContext', 'mode', 'attachmentBatchId', 'attachmentIds', 'workspaceRevision'])) return failure('browser_queue_binding_invalid')
    // Bounds are already enforced by the dispatch JSON capture. No queue
    // claim becomes authority here; the unchanged native route re-ratifies it.
    body.workspace.queueClaim = JSON.parse(JSON.stringify(workspace.queueClaim))
    body.workspace.queueRequest = JSON.parse(JSON.stringify(workspace.queueRequest))
  }
  return { ok: true, body }
}
