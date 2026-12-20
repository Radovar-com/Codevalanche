import { buildCompanionModelChoice, buildCompanionRunStartBody } from './policy.mjs'
import { COMPANION_RELAY_RESPONSE_MAX_BYTES } from './relayLimits.mjs'
import { validateCompanionWorkspaceId } from './generated/companionValidators.js'

const refuse = () => { throw Error('web_remote_route_refused') }
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const fields = ['connectionId', 'driverId', 'modelId', 'harnessId', 'harnessConnectionId']
const sameChoice = (left, right) => fields.every(key => left?.[key] === right?.[key])
// Explicit PC-saved modes only. Plan/automatic/custom/inherited modes stay on PC.
// Codex: lib/ai/codevalancheCodexBuiltInApprovalSettings.ts (:read-only = on-request/user).
// Claude: https://code.claude.com/docs/en/permission-modes (default = manual review);
// claudeCliRunHelpers.ts passes --permission-mode and --permission-prompt-tool stdio.
// Gemini: https://geminicli.com/docs/reference/configuration/ (default = prompt);
// geminiCliExternalAgentProvider.ts forwards the exact --approval-mode selection.
const safeModes = new Map([['codex', ':read-only'], ['claude-code', 'default'], ['gemini-cli', 'default']])
const harnessDrivers = { codex: 'codex', 'claude-code': 'anthropic-cli', 'gemini-cli': 'gemini' }
async function read(callUpstream, path) {
  let response
  try { response = await callUpstream(path) } catch (error) {
    if (error?.name === 'AbortError' || error?.message === 'web_remote_not_approved') throw error
    refuse()
  }
  if (response?.status !== 200 || typeof response.text !== 'string' || Buffer.byteLength(response.text) > COMPANION_RELAY_RESPONSE_MAX_BYTES) refuse()
  let value
  try { value = JSON.parse(response.text) } catch { refuse() }
  if (!record(value) || value.ok === false) refuse()
  return value
}
function rows(value) {
  if (!Array.isArray(value) || value.some(row => !record(row))) refuse()
  return value
}
function one(rows) { if (rows.length !== 1) refuse(); return rows[0] }
function connection(connections, driverId, connectionId) {
  const candidates = connections.filter(row => row.driverId === driverId && row.status?.kind === 'runnable')
  const selected = one(candidates)
  if (selected.connectionId !== connectionId || selected.status?.capabilities?.externalAgent !== true) refuse()
  if (connections.filter(row => row.connectionId === connectionId).length !== 1) refuse()
}
/** Resolves only through the caller's existing tenant/workspace/cancellation
 * scope. This module cannot write, choose a default, or mint a conversation. */
export async function resolveWebRemoteRunBinding(body, callUpstream) {
  if (!record(body) || typeof callUpstream !== 'function' || Object.hasOwn(body, 'nativePermission')) refuse()
  const validated = buildCompanionRunStartBody(body)
  if (!validated.ok || !validated.body.conversationId || validated.body.resumeRunId) refuse()
  if (body.conversationId !== validated.body.conversationId || body.workspaceRoot !== validated.body.workspaceRoot || body.modelId !== validated.body.modelId) refuse()
  const catalog = await read(callUpstream, '/api/codevalanche-desktop/agent/companion')
  if (catalog.ok !== true) refuse()
  const conversation = one(rows(catalog.conversations).filter(row => row.id === body.conversationId))
  if (!validateCompanionWorkspaceId(conversation.workspaceId)) refuse()
  const workspaces = rows(catalog.workspaces)
  const workspace = one(workspaces.filter(row => row.id === conversation.workspaceId))
  if (workspace.rootDir !== body.workspaceRoot || workspaces.filter(row => row.rootDir === body.workspaceRoot).length !== 1 || conversation.modelId !== body.modelId) refuse()
  const savedEffort = conversation.reasoningEffort
  if (savedEffort !== undefined && savedEffort !== null && (typeof savedEffort !== 'string' || !savedEffort || savedEffort !== savedEffort.trim())) refuse()
  if (Object.hasOwn(body, 'reasoningEffort') && body.reasoningEffort !== savedEffort) refuse()
  const models = await read(callUpstream, '/api/codevalanche-desktop/models')
  const model = one(rows(models.models).filter(row => row.id === body.modelId))
  if (model.isStaticPlaceholder === true || model.localLaunch === 'not_admitted' || model.selectable === false
    || model.providerStatus !== undefined && model.providerStatus !== 'ready') refuse()
  const parsed = buildCompanionModelChoice(model.modelChoice)
  const choice = parsed.ok ? parsed.modelChoice : null
  if (!choice?.harnessId || !sameChoice(choice, model.modelChoice)) refuse()
  const split = body.modelId.indexOf(':')
  const prefix = body.modelId.slice(0, split)
  // The maintained Claude model-prefix alias is declared in providerIdentity.ts.
  if (split < 1 || body.modelId.slice(split + 1) !== choice.modelId || prefix !== choice.driverId && !(prefix === 'claude' && choice.driverId === 'anthropic-cli')) refuse()
  if (!safeModes.has(choice.harnessId) || safeModes.get(choice.harnessId) !== conversation.permissionMode) refuse()
  if (Object.hasOwn(body, 'modelChoice')) {
    const browserChoice = buildCompanionModelChoice(body.modelChoice)
    if (!browserChoice.ok || !browserChoice.modelChoice || !sameChoice(browserChoice.modelChoice, choice) || !sameChoice(browserChoice.modelChoice, body.modelChoice)) refuse()
  }
  const available = rows(model.harnessAvailability).filter(row => row.executable === true)
  if (one(available).harnessId !== choice.harnessId) refuse()
  const connections = rows(models.connections)
  connection(connections, choice.driverId, choice.connectionId)
  if (choice.harnessConnectionId !== undefined) connection(connections, harnessDrivers[choice.harnessId], choice.harnessConnectionId)
  if (models.providerCatalogs !== undefined) {
    const catalogs = rows(models.providerCatalogs).filter(row => row.providerId === choice.driverId)
    if (catalogs.length > 1 || catalogs.some(row => row.state !== 'fresh')) refuse()
  }
  if (choice.driverId === 'codex' && models.codexModelDiscovery !== undefined && models.codexModelDiscovery?.state !== 'live') refuse()
  // The PC's saved choice and effort replace whatever the browser sent.
  const { modelChoice: _choice, reasoningEffort: _effort, ...allowed } = validated.body
  const rebuilt = buildCompanionRunStartBody({ ...allowed, modelChoice: choice,
    nativePermission: { contractId: choice.harnessId, value: conversation.permissionMode },
    ...(savedEffort == null ? {} : { reasoningEffort: savedEffort }),
  })
  if (!rebuilt.ok || rebuilt.body.reasoningEffort !== (savedEffort ?? undefined)) refuse()
  return rebuilt.body
}
