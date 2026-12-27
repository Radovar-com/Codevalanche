// This ledger is checked only after native export, generation, mutations and
// the named consumers. A renderer entry alone cannot prove use by a screen.
import { createRequire } from "node:module"
import { posix } from "node:path"
import { key } from "./operation-inventory-http.mjs"
import { messageConsumerCases } from "./agent-message-consumer-cases.mjs"

const agent = "lib/agent/codevalanche"
const view = "app/studio/_components/"
const chat = view + "containers/"
const protocol = agent + "AgentProtocolClient.ts"
const stream = agent + "AgentProtocolStreamClient.ts"
const studio = agent + "AgentStudioClient.ts"
const queue = agent + "PromptQueueClient.generated.ts"
const running = view + "useCodevalancheRunningWork.ts"
const watch = chat + "agentChatWatchedRunWiring.ts"
const permission = chat + "agentChatLiveNativePermission.ts"
const timeline = view + "CodevalancheResponseTimeline.tsx"
const diff = view + "codevalancheStudioRunDiffInspection.ts"

// First check the route access in the named function, then the actual call on
// the consuming side. The simulated transport tests check the bridge between
// them. Keep isolated adapters, indirect routes and host commands separate.
const routes = {
  "runs.start": [studio, "startCodevalancheAgentStudioExternalRun",
    chat + "agentChatDesktopProtocolDraftActions.ts", "runAgentChatDesktopProtocolLifecycle", "Studio adopts the current receipt"],
  "admissions.receipt": [protocol, "lookupCodevalancheAgentSendReceipt",
    studio, "lookupCodevalancheAgentSendReceipt", "Studio only adopts the independently recovered run after timeout"],
  "runs.list": [protocol, "getCodevalancheAgentRunHistory",
    chat + "useCodevalancheDesktopAgentRunActions.ts", "fetchCodevalancheAgentStudioRunHistory", "runs.list refreshes only"],
  "runs.read": [diff, "readCodevalancheStudioRunDiffInspection", diff, "runState", "runs.read shows only"],
  "runs.running": [running, "readRunningWorkOnce", running, "runningAnswer", "runs.running rejects partial"],
  "runs.events": [protocol, "getCodevalancheAgentRunEventsPage", watch, "restoreCodevalancheAgentStudioRunSince",
    "the watched run attaches once from the head"],
  "runs.observe": [stream, "observeCodevalancheAgentRunStream", watch, "observeCodevalancheAgentRunStream", "Studio watches one run"],
  "runs.execute": [protocol, "runCodevalancheAgentNextActions", chat + "useAgentChatRunObservation.ts",
    "restoreCodevalancheAgentStudioRun", "runs.execute refuses a different workspace"],
  "runs.recoveryState": [timeline, "CodevalancheResponseTimeline", timeline, "getRecoveryState", "runs.recoveryState reaches the timeline"],
  "runs.recover": [protocol, "requestCodevalancheAgentRunRecovery", chat + "agentChatInterruptedRunChoice.ts",
    "requestCodevalancheAgentRunRecovery", "runs.recover reads the run again without a second POST on conflicting handoff"],
  "runs.queuedSteer": [agent + "RunQueuedSteer.ts", "sendQueuedSteer", chat + "agentChatQueueAuthorityClient.ts",
    "sendQueuedSteer", "runs.queuedSteer cannot claim delivery with mismatched runId"],
  "runs.permissionMode": [permission, "sendAgentChatLiveNativePermission", permission,
    "readPermissionReceipt", "permission picker preserves the choice"],
  "runs.steer": [agent + "SteerClientReceipt.ts", "createSteerClientHttpReceiptPort", chat + "agentChatSteerUiRuntime.ts",
    "createSteerClientHttpReceiptPort", "steer screen publishes only a verified delivery"],
  "workspaces.close": [agent + "WorkspaceClose.ts", "requestWorkspaceClose", view + "codevalancheStudioProjectTabClose.ts",
    "requestWorkspaceClose", "workspace tab closes once"],
  "promptQueue.read": [queue, "readPromptQueue", chat + "agentChatQueueRequest.ts", "readPromptQueue", "queue screen preserves the last rows"],
  "promptQueue.intent": [queue, "postPromptQueueIntent", chat + "agentChatQueueAuthorityClient.ts", "postPromptQueueIntent",
    "queue screen only acknowledges an ambiguous enqueue"],
  "live.stream": [stream, "observeCodevalancheAgentRunningWorkStream", running, "observeCodevalancheAgentRunningWorkStream",
    "the live stream reattaches", "codevalancheAgentLiveRunningWorkRequests"],
  "runs.events.detail": [protocol, "getCodevalancheAgentRunEventDetail", agent + "AgentStudioRunPagedRead.ts",
    "getCodevalancheAgentRunEventDetail", "the watched gap applies one event split inside a UTF-8 scalar with an escaped journal", "eventDetailPath"],
}
const limited = {
  "chatAttachments.read": [agent + "WorkspaceAttachments.ts", "readWorkspacePaste", view + "codevalancheStudioComposerPasteModel.ts",
    "readWorkspacePaste", "pasted attachment reads use the generated GET"],
  "runs.input": [protocol, "requestCodevalancheAgentTool", protocol, "requestCodevalancheAgentExternalRun",
    "runs.input accepts a native receipt"],
  "runs.execute.stream": [stream, "runCodevalancheAgentNextActionsStreamed", stream, "fetchImpl",
    "execution hands valid progress to the Studio event handler"],
}
const outside = ["chatAttachments.upload", "runs.request", "promptQueue.tick"]

function sourceIndex(read) {
  const ts = createRequire(import.meta.url)("typescript")
  const cache = new Map()
  function source(file) {
    if (!cache.has(file)) {
      const tree = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true)
      if (tree.parseDiagnostics.length) throw Error("Invalid consumer source " + file)
      cache.set(file, tree)
    }
    return cache.get(file)
  }
  function find(node, match) {
    if (ts.isTypeNode(node)) return
    if (match(node)) return node
    return ts.forEachChild(node, child => find(child, match))
  }
  function line(tree, node) {
    if (!node) throw Error("Missing consumer in " + tree.fileName)
    return { file: tree.fileName, line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1 }
  }
  return (id, [file, name, client, call, label, binding]) => {
    const tree = source(file)
    const owner = find(tree, node => ts.isFunctionDeclaration(node) && node.name?.text === name)
    if (!owner?.body) throw Error("Missing function for " + id)
    const imported = binding ?? "agentMessageRoutes"
    const expectedFile = id === "live.stream" ? "lib/generated/contracts/workspace-routes/index.ts"
      : id === "runs.events.detail" ? agent + "EventDetail.ts" : "lib/generated/contracts/agent-message/index.ts"
    const importedFile = path => path.startsWith("@/") ? path.slice(2) : posix.join(posix.dirname(file), path)
    const hasImport = tree.statements.some(statement => ts.isImportDeclaration(statement) &&
      importedFile(statement.moduleSpecifier.text) === expectedFile && !statement.importClause?.isTypeOnly &&
      statement.importClause?.namedBindings?.elements?.some(row => !row.isTypeOnly && row.name.text === imported &&
        (!row.propertyName || row.propertyName.text === imported)))
    if (!hasImport) throw Error("Missing client route import " + id)
    const route = find(owner.body, node => id === "runs.events.detail"
      ? ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === binding
      : binding ? ts.isPropertyAccessExpression(node) && node.expression.text === binding && node.name.text === "GET"
      : ts.isElementAccessExpression(node) && node.expression.text === imported && ts.isStringLiteral(node.argumentExpression) &&
        node.argumentExpression.text === id)
    const consumer = source(client)
    const applied = find(consumer, node => ts.isCallExpression(node) &&
      (ts.isIdentifier(node.expression) ? node.expression.text : node.expression.name?.text) === call)
    const names = messageConsumerCases.filter(name => name.startsWith(label))
    if (names.length !== 1) throw Error("Missing or ambiguous test for " + id)
    return { route: line(tree, route), consumer: line(consumer, applied), test: names[0] }
  }
}

export function linkMessageConsumers(inventory, operations, read) {
  const entries = [...inventory.operations, ...inventory.outside]
  const ids = [...Object.keys(routes), ...Object.keys(limited), ...outside]
  const inspect = sourceIndex(read)
  if (new Set(ids).size !== ids.length || Object.keys(operations).length !== ids.length) {
    throw Error("Update the consumer ledger for each native message")
  }
  const seen = new Set()
  const result = { screen: {}, limited: {}, outside: [] }
  for (const id of ids) {
    const op = operations[id]
    if (!op) throw Error("Missing native projection " + id)
    if (!op.policy?.errors?.length || !Object.keys(op.policy.limits ?? {}).length ||
        !Object.keys(op.policy.deadlines ?? {}).length) throw Error("Incomplete policy " + id)
    const pair = key(op.method, op.path)
    const matches = entries.filter(row => row.id === pair)
    if (matches.length !== 1 || seen.has(pair) || (matches[0].message?.name ?? matches[0].screen?.name) !== id) {
      throw Error("Missing or conflicting native operation " + id)
    }
    seen.add(pair)
    if (outside.includes(id)) result.outside.push(id)
    else {
      const group = Object.hasOwn(routes, id) ? "screen" : "limited"
      result[group][id] = { pair, ...inspect(id, routes[id] ?? limited[id]) }
    }
  }
  return result
}
