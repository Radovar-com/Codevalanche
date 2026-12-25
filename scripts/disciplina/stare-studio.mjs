import { globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const direct = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
const subagentOwner = 'app/studio/_components/codevalancheSubagentTranscriptStore.ts'
const runStepsDisplay = 'app/studio/_components/CodevalancheAgentRunSteps.tsx'
const engineStateOwner = 'app/studio/_components/codevalancheStudioEngineState.ts'
const projectAttentionRead = 'app/studio/_components/codevalancheStudioProjectsAttentionStore.ts'
const projectPanelRead = 'app/studio/_components/codevalancheStudioProjectsViewRead.ts'
const projectStoreOwners = new Set([engineStateOwner, projectAttentionRead, projectPanelRead])
const displayReadAdapters = new Set([projectAttentionRead, projectPanelRead, 'app/studio/_components/codevalancheStudioSidebarCardData.ts'])
const runningWorkOwner = 'app/studio/_components/useCodevalancheRunningWork.ts'
const sidebarLiveRuns = 'app/studio/_components/useCodevalancheStudioSidebarLiveRuns.ts'
const browserWorker = 'app/studio/_components/useCodevalancheEmbeddedBrowserRunLive.ts'
const attentionDiscoveryOwner = 'app/studio/_components/useCodevalancheStudioProjectsAttention.ts'
const directAdmissionActions = 'app/studio/_components/containers/agentChatDesktopProtocolDraftActions.ts'
const directAdmissionOwner = 'chitanța încercării startedServerRunId/admittedRunId și registrul activeStudioRunRegistry'
const agentChatContainer = 'app/studio/_components/containers/AgentChatContainer.tsx'
const submitEntryActions = 'app/studio/_components/containers/agentChatSubmitEntryActions.ts'
const queueSettlement = 'app/studio/_components/containers/agentChatQueueSettlement.ts'
const runObservation = 'app/studio/_components/containers/useAgentChatRunObservation.ts'
const conversationProjection = 'app/studio/_components/containers/studioConversationProjectionState.ts'
const desktopRunActions = 'app/studio/_components/containers/useCodevalancheDesktopAgentRunActions.ts'
const composerBootMilestones = 'app/studio/_components/useCodevalancheStudioComposerBootMilestones.ts'
const queuedPromptsOwner = 'getConversationChatState și actualizați coada prin dispatchChatActionForConversation'
const liveRunReadOwner = 'agentChatRunActivity, activeStudioRunRegistry și proiecția nativă la citirea rulării'
const goalControlOwner = 'readWorkingRun, getConversationChatState și readDesktopAgentProjection pentru conversația țintă'
const watchedRunOwner = 'readAgentChatWatchedRunEvidence și jurnalul nativ al rulării urmărite'
const submitHoldOwner = 'readRunHeldAfterAnswer pentru ID-ul rulării țintă'
const sidebar = 'app/studio/_components/useCodevalancheStudioProjectSidebarAgents.ts'
const sidebarHoverCard = 'app/studio/_components/CodevalancheConversationHoverCard.tsx'
const projectViewType = /\b(?:ProjectsOverviewView|ProjectsLibraryView|ProjectsAttentionView|ProjectsAttentionClientSnapshot|StudioProjectsAttentionState|DecisionsCountOverview)\b/u
const sidebarBranchesViewType = /\b(?:StudioWorkspaceBranchesView|StudioWorkspaceBranchLabels|BranchesAnswer|BranchCacheEntry)\b/u
const displayReadType = /\b(?:ProjectsAttentionClientSnapshot|StudioProjectsAttentionState|StudioProjectsPanelSnapshot|ViewSnapshot|StudioWorkspaceBranchesView|StudioWorkspaceBranchLabels|BranchesAnswer)\b/u
const publisher = 'publishCodevalancheStudioDecisionsOverview'
const stopMirror = /\b(?:markCodevalancheStudioConversationStoppedByOwner|withCodevalancheStudioOwnerStop|stoppedAtMsByConversation)\b/u
const subagentSummaryType = /\bCodevalancheAgentSubagentSummary\b/u
const subagentReader = 'fetchCodevalancheAgentSubagentSummaries'
const engineRunViewType = /\b(?:StudioEngineRun|StudioEngineSubagents|CodevalancheAgentRunStepFold|CodevalancheAgentRunStepsSnapshot|CodevalancheAgentSubagentTranscriptFold|CodevalancheAgentSubagentTranscript)\b/u
const runningWorkViewType = /\b(?:CodevalancheRunningWorkSnapshotState|CodevalancheRunningWorkState)\b/u
const approvalMirror = /\b(?:onConversationAwaitingApprovalChange|handleConversationAwaitingApprovalChange)\b/u
const approvalStatus = /["']awaiting_approval["']/u
const transientPublisher = 'setConversationTransientStates'
const visibleRunStates = 'visibleConversationTransientStates'
const sidebarRunStates = /\bsidebarConversationTransientStates\b/u
const steerReceiptOwner = 'lib/agent/codevalancheChatLiveState.ts'
const steerReceiptMirror = 'mergeAgentChatComposerSteerReceiptsByConversation'
const runStepsOwner = 'lib/agent/codevalancheAgentStudioClient.ts'
const runStepsMirror = /\b(?:liveRunByConversation|useCodevalancheAgentRunStepsLiveRun|readCodevalancheAgentRunStepsLiveRun)\b/u
const browserLivenessMirror = /\b(?:getLiveWorkspaces|useCodevalancheStudioBrowserAgentLiveWorkspaces|setRunIdentities)\b/u
const attentionDiscovery = /\b(?:attentionDiscovery|ProjectsAttentionDiscovery)\b/u
const directAdmissionMirror = /\bdirectRunServerRunIdsRef\b/u
const directAdmissionRunId = /^(?:runId|serverRunId|startedServerRunId|admittedRunId)$/u
const queuedPromptsMirror = 'queuedPromptsRef'
const recoveredClaimMirror = 'restoredClaimRunIdsRef'
const contextOccupancyMirror = 'retainedOccupancyRef'
const liveRunReadMirror = 'liveRunReadRef'
const goalControlMirror = 'goalControlReaders'
const watchedRunWriter = 'setWatchedRunEvidence'
const watchedRunType = 'AgentChatWatchedRunEvidence'
const goalControlFields = ['runActive', 'desktopAgentProjection', 'desktopRunId', 'isRunningAgent']
const sidebarRunKeyBuilders = new Set(['buildCodevalancheStudioSidebarLiveRunKey', 'buildCodevalancheStudioSidebarAttentionKey'])
const stateCalls = new Set(['useState', 'useRef', 'useReducer', 'createStore'])
const runRouteLiteral = /^\/api\/codevalanche-desktop\/agent\/(?:running|runs|live\/stream)(?:$|[/?])/u
const periodicTimerNames = new Set(['setInterval', 'startCompletionScheduledBrowserPoll', 'startVisibleCompletionScheduledBrowserPoll'])
const oneShotTimerNames = new Set(['setTimeout', 'scheduleCancellableBrowserTimeout'])
const timedRunReads = new Set([
  'fetchCodevalancheRunningWork', 'refreshCodevalancheRunningWork', 'observeCodevalancheAgentRunningWorkStream',
  'fetchCodevalancheAgentRunSteps', 'loadCodevalancheAgentRunSteps',
  'fetchCodevalancheAgentSubagentTranscript', 'loadCodevalancheSubagentTranscript',
  'fetchCodevalancheAgentSubagentSummaries', 'loadCodevalancheSubagentSummaries',
])

function referencedName(expression) {
  if (ts.isIdentifier(expression)) return expression.text
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression)) {
    return expression.argumentExpression.text
  }
}

function nativeEnabled(expression) {
  return ts.isIdentifier(expression) && expression.text === 'runningWorkStreamEnabled'
}

function returnsInBranch(statement) {
  return ts.isReturnStatement(statement)
    || (ts.isBlock(statement) && statement.statements.length > 0 && ts.isReturnStatement(statement.statements.at(-1)))
}

function isExistingWebFallback(node, file, tree) {
  if (file !== subagentOwner && file !== runStepsDisplay) return false
  const nativeFlag = tree.statements.some(statement => ts.isImportDeclaration(statement)
    && ts.isStringLiteral(statement.moduleSpecifier)
    && /\/useCodevalancheRunningWork(?:\.ts)?$/u.test(statement.moduleSpecifier.text)
    && statement.importClause?.namedBindings && ts.isNamedImports(statement.importClause.namedBindings)
    && statement.importClause.namedBindings.elements.some(element => element.name.text === 'runningWorkStreamEnabled' && !element.propertyName))
  if (!nativeFlag) return false
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isIfStatement(parent) && nativeEnabled(parent.expression) && parent.elseStatement === child) return true
    if (!ts.isBlock(parent)) continue
    for (const previous of parent.statements) {
      if (previous === child) break
      if (ts.isIfStatement(previous) && nativeEnabled(previous.expression) && returnsInBranch(previous.thenStatement)) return true
    }
  }
  return false
}

export function periodicRunReads(tree, file) {
  const matches = []
  const bindings = new Map()
  const aliases = new Map()
  function collect(node) {
    if (ts.isImportSpecifier(node) && node.propertyName && !node.isTypeOnly) aliases.set(node.name.text, node.propertyName.text)
    if (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) {
      const name = node.name && referencedName(node.name)
      const callback = ts.isFunctionDeclaration(node) ? node.body : node.initializer
      if (name && callback) bindings.set(name, bindings.has(name) ? null : callback)
    }
    ts.forEachChild(node, collect)
  }
  collect(tree)
  const nameOf = expression => {
    const name = referencedName(expression)
    return aliases.get(name) ?? name
  }
  function readsRun(node, visited = new Set()) {
    if (visited.has(node)) return false
    visited.add(node)
    if (ts.isStringLiteralLike(node) && runRouteLiteral.test(node.text)) return true
    if (ts.isIdentifier(node) || ts.isCallExpression(node)) {
      const expression = ts.isCallExpression(node) ? node.expression : node
      const name = nameOf(expression)
      if (timedRunReads.has(name)) return true
      const referenced = bindings.get(referencedName(expression))
      if (referenced && readsRun(referenced, visited)) return true
    }
    return ts.forEachChild(node, child => readsRun(child, visited))
  }
  function recursiveCallbackOwner(timer, callback) {
    for (let parent = timer.parent; parent; parent = parent.parent) {
      if (!ts.isFunctionLike(parent)) continue
      const variable = ts.isVariableDeclaration(parent.parent) ? parent.parent.name : undefined
      const name = (parent.name || variable) && referencedName(parent.name || variable)
      if (!name) continue
      const repeats = node => (ts.isCallExpression(node) && referencedName(node.expression) === name)
        || ts.forEachChild(node, repeats)
      if (referencedName(callback) === name || repeats(callback)) return parent
    }
  }
  function report(node) {
    if (isExistingWebFallback(node, file, tree)) return
    const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1
    matches.push(`${file}:${line} interoghează periodic rularea. Urmăriți cursorul contorului nativ.`)
  }
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const timer = nameOf(node.expression)
      const callback = node.arguments[0]
      if (callback && periodicTimerNames.has(timer) && readsRun(callback)) report(node)
      if (callback && oneShotTimerNames.has(timer)) {
        const owner = recursiveCallbackOwner(node, callback)
        if (owner && readsRun(owner)) report(node)
      }
    }
    if (((ts.isWhileStatement(node) || ts.isDoStatement(node)) && node.expression.kind === ts.SyntaxKind.TrueKeyword)
        || (ts.isForStatement(node) && (!node.condition || node.condition.kind === ts.SyntaxKind.TrueKeyword))) {
      if (readsRun(node.statement)) report(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return matches
}

function copiesVisibleQueue(node) {
  if (!node) return false
  if (ts.isPropertyAccessExpression(node)) {
    return ts.isIdentifier(node.expression) && node.expression.text === 'chat' && node.name.text === 'queuedPrompts'
  }
  return ts.isArrayLiteralExpression(node) && node.elements.some(element =>
    ts.isSpreadElement(element) && copiesVisibleQueue(element.expression))
}

function readsLiveRunProperty(node, object, property) {
  const value = ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    ? node.left
    : node
  return ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.expression)
    && value.expression.text === object && value.name.text === property
}

function copiesLiveRunRead(node) {
  if (!node || !ts.isObjectLiteralExpression(node)) return false
  const values = node.properties.filter(ts.isPropertyAssignment).map(property => property.initializer)
  return values.some(value => readsLiveRunProperty(value, 'agentChatRunActivity', 'isRunning'))
    && values.some(value => readsLiveRunProperty(value, 'desktopAgentProjection', 'runId'))
}

function copiesGoalControlReads(node) {
  if (!node || !ts.isObjectLiteralExpression(node)) return false
  const fields = new Set(node.properties
    .filter(property => ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))
    .map(property => property.name)
    .filter(name => ts.isIdentifier(name) || ts.isStringLiteral(name))
    .map(name => name.text))
  return goalControlFields.every(field => fields.has(field))
}

function copiesSubmitHold(node) {
  if (!ts.isPropertyAssignment(node) || !(ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
      || node.name.text !== 'agentChatRunActivity' || !ts.isObjectLiteralExpression(node.initializer)) return false
  const factory = node.parent.parent
  return ts.isCallExpression(factory) && ts.isIdentifier(factory.expression)
    && factory.expression.text === 'createAgentChatSubmitEntryActions'
    && node.initializer.properties.some(property =>
      (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))
      && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === 'heldAfterAnswer')
}

function usesType(node, typeName) {
  if (ts.isTypeReferenceNode(node)) {
    const name = ts.isQualifiedName(node.typeName) ? node.typeName.right : node.typeName
    if (name.text === typeName) return true
  }
  return ts.forEachChild(node, child => usesType(child, typeName))
}

function isDisplayedValue(type, pattern) {
  if (!type || !pattern) return false
  if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) return type.types.some(member => isDisplayedValue(member, pattern))
  if (ts.isParenthesizedTypeNode(type)) return isDisplayedValue(type.type, pattern)
  if (!ts.isTypeReferenceNode(type)) return false
  const name = ts.isQualifiedName(type.typeName) ? type.typeName.right : type.typeName
  return pattern.test(name.text)
}

function enclosingFunctionDeclaration(node) {
  let owner = node.parent
  while (owner && !ts.isFunctionDeclaration(owner)) owner = owner.parent
  return owner
}

function mirrorsConversationProjection(node) {
  const owner = enclosingFunctionDeclaration(node)
  if (owner?.name?.text !== 'useStudioConversationOwnedRecord') return false
  const recordType = owner.typeParameters?.[0]?.name.text
  return recordType && node.typeArguments?.some(type => usesType(type, recordType))
}

function mirrorsRunningWorkSnapshot(node) {
  if (enclosingFunctionDeclaration(node)?.name?.text !== 'useCodevalancheRunningWork') return false
  if (node.typeArguments?.some(type =>
    usesType(type, 'CodevalancheRunningWorkSnapshotState') || usesType(type, 'CodevalancheRunningWorkState'))) return true

  const [initializer] = node.arguments
  if (!initializer) return false
  const value = ts.isArrowFunction(initializer) ? initializer.body : initializer
  const reader = ts.isCallExpression(value) ? value.expression : value
  return ts.isIdentifier(reader) && reader.text === 'readCurrentRunningWorkSnapshot'
}

function declaresReactStateSetter(declaration, name) {
  const { initializer } = declaration
  if (!ts.isArrayBindingPattern(declaration.name) || !initializer || !ts.isCallExpression(initializer)) return false
  const setter = declaration.name.elements[1]
  if (!setter || !ts.isBindingElement(setter) || !ts.isIdentifier(setter.name) || setter.name.text !== name) return false
  const hook = ts.isPropertyAccessExpression(initializer.expression) ? initializer.expression.name : initializer.expression
  return ts.isIdentifier(hook) && hook.text === 'useState'
}

function mirrorsSidebarRunKey(node) {
  if (!ts.isIdentifier(node.expression)) return false
  const [value] = node.arguments
  if (!value || !ts.isCallExpression(value) || !ts.isIdentifier(value.expression)
      || !sidebarRunKeyBuilders.has(value.expression.text)) return false
  const owner = enclosingFunctionDeclaration(node)
  if (owner?.name?.text !== 'useCodevalancheStudioSidebarLiveRuns') return false
  const setterName = node.expression.text
  return owner.body?.statements.some(statement => ts.isVariableStatement(statement)
    && statement.declarationList.declarations.some(declaration => declaresReactStateSetter(declaration, setterName)))
}

function usesConversationAuthorityForHistory(node) {
  const [record, key] = node.arguments
  if (!record || !ts.isIdentifier(record) || !key || !ts.isIdentifier(key) || key.text !== 'authorityKey') return false
  if (record.text === 'histories') return true

  let updater = node.parent
  while (updater && !ts.isFunctionLike(updater)) updater = updater.parent
  const setter = updater?.parent
  if (!setter || !ts.isCallExpression(setter) || !ts.isIdentifier(setter.expression)
      || setter.expression.text !== 'setHistories' || setter.arguments[0] !== updater) return false
  const currentHistory = updater.parameters[0]?.name
  return currentHistory && ts.isIdentifier(currentHistory) && record.text === currentHistory.text
}

export function studioStateViolations(file, source) {
  const violations = []
  const checkProjects = !projectStoreOwners.has(file) && (projectViewType.test(source) || source.includes(publisher) || stopMirror.test(source) || file === sidebar)
  const checkSubagents = file !== subagentOwner && file !== engineStateOwner && (subagentSummaryType.test(source) || source.includes(subagentReader))
  const checkEngineStore = file !== engineStateOwner && engineRunViewType.test(source)
  const checkRunningWorkOwner = file !== engineStateOwner && runningWorkViewType.test(source)
  const checkSidebarBranches = file !== engineStateOwner && (sidebarBranchesViewType.test(source) || file === sidebarHoverCard)
  const checkDisplayRead = displayReadAdapters.has(file)
  const checkApprovals = approvalMirror.test(source) || (source.includes(transientPublisher) && approvalStatus.test(source))
  const checkRunning = source.includes(visibleRunStates) && sidebarRunStates.test(source)
  const checkSteer = source.includes('setComposerSteerStatusesByConversation') && source.includes(steerReceiptMirror)
  const checkRunSteps = runStepsMirror.test(source)
  const checkBrowser = file !== runningWorkOwner && (browserLivenessMirror.test(source) || file === browserWorker)
  const checkAttention = file !== attentionDiscoveryOwner && attentionDiscovery.test(source)
  const checkDirectAdmission = directAdmissionMirror.test(source) || file === directAdmissionActions
  const checkQueueMirror = source.includes(queuedPromptsMirror)
  const checkChatContainer = file === agentChatContainer || [
    'app/studio/_components/containers/useAgentChatSessionState.ts',
    'app/studio/_components/containers/useAgentChatModelAccess.ts',
    'app/studio/_components/containers/useAgentChatDraftAttachments.ts',
    'app/studio/_components/containers/useAgentChatComposerQueue.ts',
    'app/studio/_components/containers/useAgentChatRunStream.ts',
    'app/studio/_components/containers/useAgentChatTranscript.ts',
    'app/studio/_components/containers/useAgentChatDelivery.ts',
  ].includes(file)
  const checkSubmitHoldReader = file === submitEntryActions && source.includes('heldAfterAnswer')
  const checkRecoveredClaimMirror = (checkChatContainer || file === queueSettlement) && source.includes(recoveredClaimMirror)
  const checkWatchedRunWriter = source.includes(watchedRunWriter)
  const checkWatchedRunState = checkChatContainer || file === runObservation
  const checkConversationProjection = file === conversationProjection
  const checkRunningWorkSnapshot = file === runningWorkOwner
  const checkSidebarRunKeys = file === sidebarLiveRuns
  const checkDesktopRunHistory = file === desktopRunActions
  const checkContextOccupancyMirror = file === composerBootMilestones && source.includes(contextOccupancyMirror)
  const checkRunRoutes = source.includes('/api/codevalanche-desktop/agent/')
  const checkRunPolling = [...timedRunReads].some(reader => source.includes(reader))
  if (!checkProjects && !checkSubagents && !checkEngineStore && !checkApprovals && !checkRunning && !checkSteer && !checkRunSteps && !checkBrowser
      && !checkAttention && !checkDirectAdmission && !checkQueueMirror && !checkRecoveredClaimMirror
      && !checkWatchedRunWriter && !checkWatchedRunState && !checkConversationProjection && !checkRunningWorkSnapshot
      && !checkRunningWorkOwner && !checkSidebarBranches && !checkDisplayRead && !checkSubmitHoldReader && !checkSidebarRunKeys && !checkDesktopRunHistory && !checkContextOccupancyMirror && !checkRunRoutes && !checkRunPolling) return violations
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  if (checkRunPolling) violations.push(...periodicRunReads(tree, file))
  const ownedDisplayType = checkDisplayRead ? displayReadType : checkRunningWorkOwner ? runningWorkViewType : null
  const typedDisplayValues = new Set(ownedDisplayType ? tree.statements.filter(ts.isVariableStatement)
    .flatMap(statement => [...statement.declarationList.declarations])
    .filter(node => isDisplayedValue(node.type, ownedDisplayType))
    .map(node => node.name.getText(tree)) : [])
  const report = (node, owner) => {
    const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1
    violations.push(`${file}:${line} copiază starea motorului. Citiți din ${owner}.`)
  }
  const reportStore = (node, types) => {
    const text = types?.map(type => type?.getText(tree) ?? '').join(' ') ?? ''
    if (checkProjects && projectViewType.test(text)) report(node, engineStateOwner)
    if (checkSidebarBranches && sidebarBranchesViewType.test(text)) report(node, engineStateOwner)
    if (checkSubagents && subagentSummaryType.test(text)) report(node, subagentOwner)
    if (checkAttention && attentionDiscovery.test(text)) report(node, attentionDiscoveryOwner)
  }
  function visit(node) {
    if (checkRunRoutes && (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) && runRouteLiteral.test(node.text)) {
      const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1
      violations.push(`${file}:${line} scrie manual adresa rulării. Folosiți contractul generat.`)
    }
    if (ts.isIdentifier(node)) {
      if (checkProjects && (node.text === publisher || stopMirror.test(node.text))) report(node, engineStateOwner)
      if (file === sidebarHoverCard && (node.text === 'readCodevalancheWorkspaceBranch' || node.text === 'readWorkspaceBranch')) report(node, engineStateOwner)
      if (checkSubagents && node.text === subagentReader) report(node, subagentOwner)
      if (checkApprovals && approvalMirror.test(node.text)) report(node, runningWorkOwner)
      if (checkBrowser && (browserLivenessMirror.test(node.text) || (file === browserWorker && node.text === 'setListed'))) report(node, runningWorkOwner)
      if (checkSteer && node.text === steerReceiptMirror) report(node, steerReceiptOwner)
      if (checkRunSteps && runStepsMirror.test(node.text)) report(node, runStepsOwner)
      if (checkDirectAdmission && directAdmissionMirror.test(node.text)) report(node, directAdmissionOwner)
      if (checkChatContainer && node.text === liveRunReadMirror) report(node, liveRunReadOwner)
      if (checkChatContainer && node.text === goalControlMirror) report(node, goalControlOwner)
      if (checkChatContainer && node.text === 'runActiveRef') report(node, 'readWorkingRun pentru conversația curentă')
      if (checkChatContainer && node.text === 'nativePermissionReportedRunIdRef') {
        report(node, 'readDesktopAgentProjection pentru conversația curentă')
      }
      if (checkWatchedRunWriter && node.text === watchedRunWriter) report(node, watchedRunOwner)
      if (checkContextOccupancyMirror && node.text === contextOccupancyMirror) {
        report(node, 'occupancyRecord pentru măsurarea pe conversație')
      }
      if (checkRecoveredClaimMirror && node.text === recoveredClaimMirror) {
        report(node, 'queueClaimLedgerRef pentru revendicarea rulării recuperate')
      }
    }
    if (checkSubmitHoldReader && ts.isPropertyAccessExpression(node) && readsLiveRunProperty(node, 'agentChatRunActivity', 'heldAfterAnswer')) {
      report(node, submitHoldOwner)
    }
    if (checkChatContainer && copiesSubmitHold(node)) report(node, submitHoldOwner)
    if (checkQueueMirror && (ts.isIdentifier(node) || ts.isStringLiteral(node)) && node.text === queuedPromptsMirror) {
      report(node, queuedPromptsOwner)
    }
    if (checkChatContainer && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isPropertyAccessExpression(node.left) && node.left.name.text === 'current') {
      if (copiesVisibleQueue(node.right)) report(node, queuedPromptsOwner)
      if (copiesLiveRunRead(node.right)) report(node, liveRunReadOwner)
      if (copiesGoalControlReads(node.right)) report(node, goalControlOwner)
    }
    if (checkAttention && ts.isPropertyAssignment(node) && /^(?:attentionDiscovery|["']attentionDiscovery["'])$/u.test(node.name.getText(tree))) {
      report(node, attentionDiscoveryOwner)
    }
    if (file === sidebar && ts.isPropertyAssignment(node) && node.name.getText(tree) === 'state'
        && ts.isStringLiteral(node.initializer) && node.initializer.text === 'stopped') report(node, engineStateOwner)
    if (checkRunning && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === visibleRunStates
        && node.initializer && sidebarRunStates.test(node.initializer.getText(tree))) report(node, runningWorkOwner)
    if (ts.isVariableDeclaration(node)) {
      const topLevel = ts.isVariableStatement(node.parent.parent) && ts.isSourceFile(node.parent.parent.parent)
      if (topLevel) {
        const types = [node.type, ...(node.initializer?.typeArguments ?? [])]
        reportStore(node, types)
        if (checkEngineStore && node.initializer && ts.isNewExpression(node.initializer)
            && ts.isIdentifier(node.initializer.expression) && node.initializer.expression.text === 'Map'
            && types.some(type => type && engineRunViewType.test(type.getText(tree)))) report(node, engineStateOwner)
      }
      if ((checkDisplayRead || (topLevel && checkRunningWorkOwner)) && !(node.parent.flags & ts.NodeFlags.Const)
          && (isDisplayedValue(node.type, ownedDisplayType)
            || (node.initializer && ts.isIdentifier(node.initializer) && typedDisplayValues.has(node.initializer.text)))) report(node, engineStateOwner)
    }
    if (ts.isCallExpression(node)) {
      if (checkSidebarRunKeys && mirrorsSidebarRunKey(node)) {
        report(node, 'proiecția RunningWork prin useSyncExternalStore pentru sesiunea curentă')
      }
      const call = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression
      if (ts.isIdentifier(call)) {
        if (stateCalls.has(call.text)) {
          reportStore(node, node.typeArguments)
          if (checkEngineStore && node.typeArguments?.some(type => engineRunViewType.test(type.getText(tree)))) report(node, engineStateOwner)
        }
        if (checkDesktopRunHistory
            && (call.text === 'selectStudioConversationOwnedValue' || call.text === 'updateStudioConversationOwnedValue')
            && usesConversationAuthorityForHistory(node)) {
          report(node, 'istoricul nativ sub historyAuthorityKey pentru workspace și identitatea modelului')
        }
        if (checkWatchedRunState && call.text === 'useState' && node.typeArguments?.some(type => usesType(type, watchedRunType))) {
          report(node, watchedRunOwner)
        }
        if (checkConversationProjection && call.text === 'useState' && mirrorsConversationProjection(node)) {
          report(node, 'registrul conversației prin useSyncExternalStore și cheia curentă')
        }
        if (checkRunningWorkSnapshot && call.text === 'useState' && mirrorsRunningWorkSnapshot(node)) {
          report(node, 'readCurrentRunningWorkSnapshot prin useSyncExternalStore pentru sesiunea curentă')
        }
        if (checkChatContainer && call.text === 'useRef') {
          if (copiesVisibleQueue(node.arguments[0])) report(node, queuedPromptsOwner)
          if (copiesLiveRunRead(node.arguments[0])) report(node, liveRunReadOwner)
          if (copiesGoalControlReads(node.arguments[0])) report(node, goalControlOwner)
        }
        if (file === directAdmissionActions && call.text === 'set' && ts.isPropertyAccessExpression(node.expression)
            && /(?:^|\.)conversationKey$/u.test(node.arguments[0]?.getText(tree) ?? '')
            && directAdmissionRunId.test(node.arguments[1]?.getText(tree) ?? '')) report(node, directAdmissionOwner)
        if (checkApprovals && call.text === transientPublisher && node.arguments.some(arg => approvalStatus.test(arg.getText(tree)))) {
          report(node, runningWorkOwner)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return violations
}

if (direct) {
  const violations = []
  for (const filename of globSync(['app/studio/**/*.ts', 'app/studio/**/*.tsx'], { cwd: repo })) {
    const file = filename.split(path.sep).join('/')
    for (const violation of studioStateViolations(file, readFileSync(path.join(repo, filename), 'utf8'))) {
      violations.push(violation)
    }
  }
  for (const violation of new Set(violations)) console.error(`OPRIT: ${violation}`)
  if (violations.length) process.exitCode = 1
  else console.log('Deciziile, agenții opriți, subagenții, aprobările, atenția Coordonatorului, confirmările mesajelor și identitatea rulării active folosesc vederile comune ale motorului.')
}
