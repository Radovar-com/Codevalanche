/**
 * THE CHAT CONTAINER'S SOURCE, READ THROUGH ITS SYNTAX TREE (R2 Phase 0, lot E · E1).
 *
 * About two dozen tests pin `AgentChatContainer.tsx` by its text. Many of them
 * cut a function out with `indexOf(itsName)` … `indexOf(theNextFunction)`. When
 * the next function moves, `indexOf` returns -1 and the slice silently becomes
 * "" or "the rest of the file": a negative check then passes on nothing, and a
 * positive one on text that is no longer the function it names. The container
 * is being split into modules (R2), so every slice here is found by NAME in the
 * syntax tree, and it fails loudly unless exactly one match exists.
 *
 * `AGENT_CHAT_CONTAINER_FAMILY` is the container plus every module an R2 step
 * moved out of it. A check that says "the container must not …" reads all of
 * them, so moving code into a module cannot hide it. Only negative checks read
 * the family: a positive check that could pass in any file would be weaker.
 */
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"

// Loaded like the chat-attachments suite loads it, so a worktree that shares
// its node_modules through CODEVALANCHE_SHARED_NODE_MODULES keeps working.
const sharedNodeModules = process.env.CODEVALANCHE_SHARED_NODE_MODULES || path.resolve("node_modules")
const ts = createRequire(path.join(sharedNodeModules, "package.json"))("typescript") as typeof import("typescript")

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..")

export const AGENT_CHAT_CONTAINER_FILE = "app/studio/_components/containers/AgentChatContainer.tsx"

/** Files that together own the current chat render. */
export const AGENT_CHAT_CONTAINER_OWNERS: readonly string[] = [
  AGENT_CHAT_CONTAINER_FILE,
  "app/studio/_components/containers/useAgentChatSessionState.ts",
  "app/studio/_components/containers/useAgentChatModelAccess.ts",
  "app/studio/_components/containers/useAgentChatDraftAttachments.ts",
  "app/studio/_components/containers/useAgentChatComposerQueue.ts",
  "app/studio/_components/containers/useAgentChatRunStream.ts",
  "app/studio/_components/containers/useAgentChatTranscript.ts",
  "app/studio/_components/containers/useAgentChatDelivery.ts",
]

/** The container and the modules the R2 steps moved out of it, one entry per step. */
export const AGENT_CHAT_CONTAINER_FAMILY: readonly string[] = [
  ...AGENT_CHAT_CONTAINER_OWNERS,
  // Lot E — E1 (R2 S1a): the queue claim a run holds, and its settlement.
  "app/studio/_components/containers/agentChatQueueSettlement.ts",
  // Chat split A (3 Dec): the model catalog, the voice model report and the send ledgers.
  "app/studio/_components/containers/useAgentChatModelCatalog.ts",
  "app/studio/_components/containers/useAgentChatVoiceModelReport.ts",
  "app/studio/_components/containers/useAgentChatSendLedgers.ts",
  // S4: review ownership and submitted-draft cleanup moved out of the container.
  "app/studio/_components/containers/useAgentChatAiReview.ts",
  "app/studio/_components/containers/agentChatSubmittedDraftLifecycleOwner.ts",
  "app/studio/_components/containers/agentChatLocalEntriesOwner.ts",
  "app/studio/_components/containers/useAgentChatPullRequestFixEvents.ts",
  "app/studio/_components/containers/useAgentChatRunObservation.ts",
  // Chat split B (3 Dec): run recovery, goal control wiring, background work.
  "app/studio/_components/containers/useAgentChatRunRecovery.ts",
  "app/studio/_components/containers/agentChatGoalControlWiring.ts",
  "app/studio/_components/containers/useAgentChatBackgroundWork.ts",
  "app/studio/_components/containers/useAgentChatNativePermissionState.ts",
  "app/studio/_components/containers/useAgentChatDraftContinuity.ts",
  "app/studio/_components/containers/agentChatModelSelectionActions.ts",
  "app/studio/_components/containers/agentChatPreviewAnnotationActions.ts",
  "app/studio/_components/containers/agentChatConversationActions.ts",
  "app/studio/_components/containers/agentChatFollowUpQueueActions.ts",
  "app/studio/_components/containers/agentChatSubmitAdmissionActions.ts",
  "app/studio/_components/containers/agentChatDesktopProtocolDraftActions.ts",
  "app/studio/_components/containers/agentChatStopRunActions.ts",
  "app/studio/_components/containers/agentChatSubmitEntryActions.ts",
  "app/studio/_components/containers/agentChatDesktopRunControlActions.ts",
  "app/studio/_components/containers/useAgentChatDictationOwner.ts",
  "app/studio/_components/containers/useAgentChatSidePanel.ts",
  "app/studio/_components/containers/useAgentChatHandoffControl.tsx",
]

/** Every file of the family with its text, read from the repository root. */
export function readAgentChatContainerFamilySources(): Array<{ file: string; source: string }> {
  return AGENT_CHAT_CONTAINER_FAMILY.map((file) => ({ file, source: readFileSync(path.join(REPO_ROOT, file), "utf8") }))
}

type Tree = import("typescript").SourceFile
type Node = import("typescript").Node

function collect(source: string, matches: (node: Node, tree: Tree) => boolean): { tree: Tree; nodes: Node[] } {
  const tree = ts.createSourceFile("source.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const nodes: Node[] = []
  const visit = (node: Node): void => {
    if (matches(node, tree)) nodes.push(node)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return { tree, nodes }
}

function exactlyOne(nodes: readonly Node[], what: string): Node {
  if (nodes.length !== 1) {
    throw new Error(`${what} must be found exactly once in the source; found ${nodes.length}`)
  }
  return nodes[0]!
}

/** Keeps only the matches that do not contain another match. */
function innermost(nodes: readonly Node[]): Node[] {
  return nodes.filter((node) => !nodes.some((other) => other !== node && other.pos >= node.pos && other.end <= node.end))
}

/**
 * The one function named `name`, at any depth: `function name(`,
 * `async function name(`, or `const name = (…) => …` / `= function …`.
 */
export function sliceSourceFunction(source: string, name: string): string {
  const { tree, nodes } = collect(source, (node) => {
    if (ts.isFunctionDeclaration(node)) return node.name?.text === name
    if (!ts.isVariableStatement(node)) return false
    return node.declarationList.declarations.some((declaration) =>
      ts.isIdentifier(declaration.name) && declaration.name.text === name
      && declaration.initializer !== undefined
      && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer)))
  })
  return exactlyOne(nodes, `the function ${name}`).getText(tree)
}

/** The one `useEffect(…)` or `useLayoutEffect(…)` statement whose text contains `contains`. */
export function sliceSourceEffect(source: string, contains: string): string {
  const { tree, nodes } = collect(source, (node, tree) =>
    ts.isExpressionStatement(node)
    && ts.isCallExpression(node.expression)
    && /^use(?:Layout)?Effect$/u.test(node.expression.expression.getText(tree))
    && node.getText(tree).includes(contains))
  return exactlyOne(innermost(nodes), `the effect containing ${JSON.stringify(contains)}`).getText(tree)
}

function findStatement(source: string, contains: string): { tree: Tree; statement: Node } {
  const { tree, nodes } = collect(source, (node, tree) => ts.isVariableStatement(node) && node.getText(tree).includes(contains))
  return { tree, statement: exactlyOne(innermost(nodes), `the statement containing ${JSON.stringify(contains)}`) }
}

/** The innermost variable statement whose text contains `contains`. */
export function sliceSourceStatement(source: string, contains: string): string {
  const { tree, statement } = findStatement(source, contains)
  return statement.getText(tree)
}

/** That statement and every statement after it in the block that holds it. */
export function sliceSourceStatementsFrom(source: string, contains: string): string {
  const { tree, statement } = findStatement(source, contains)
  const block = statement.parent
  if (!ts.isBlock(block) && !ts.isSourceFile(block)) {
    throw new Error(`the statement containing ${JSON.stringify(contains)} is not directly inside a block`)
  }
  const statements = block.statements
  const last = statements[statements.length - 1]!
  return tree.text.slice(statement.getStart(tree), last.end)
}
