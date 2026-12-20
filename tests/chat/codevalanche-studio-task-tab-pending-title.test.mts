import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"
import {
  CODEVALANCHE_STUDIO_PROJECT_TABS_EMPTY,
  openCodevalancheStudioProjectTab,
  type CodevalancheStudioProjectTabsState,
} from "../../app/studio/_components/codevalancheStudioProjectTabsModel.ts"
import {
  DRAFT_WORKSPACE_CONVERSATION_ID,
  isDraftWorkspaceConversationId,
} from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"

function component(file: string, name: string) {
  const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
  const owner = tree.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === name)
  assert.ok(owner?.body, name)
  return { tree, statements: owner.body.statements }
}

function compile(source: string) {
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
}

function shellTabProps() {
  const shellFile = "app/studio/_components/CodevalancheStudioShell.tsx"
  const shell = component(shellFile, "CodevalancheStudioShell")
  const chromeCall = shell.statements.find(node => node.getText(shell.tree).includes("= buildCodevalancheStudioShellChrome({"))
  assert.ok(chromeCall)
  assert.match(chromeCall.getText(shell.tree), /selectedConversationId, taskTabConversationTitle,/)

  const { tree, statements } = component(
    "app/studio/_components/CodevalancheStudioShellChrome.tsx", "buildCodevalancheStudioShellChrome",
  )
  const declarations = statements.flatMap(statement =>
    ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
  const tabBar = declarations.find(node => node.name.getText(tree) === "projectTabBar")?.initializer
  assert.ok(tabBar && ts.isJsxSelfClosingElement(tabBar))
  assert.equal(tabBar.tagName.getText(tree), "CodevalancheStudioProjectTabBar")
  const attributes = tabBar.attributes.properties
  function binding(name: string) {
    const attribute = attributes.find(node =>
      ts.isJsxAttribute(node) && node.name.getText(tree) === name)
    assert.ok(attribute && ts.isJsxAttribute(attribute)
      && attribute.initializer && ts.isJsxExpression(attribute.initializer) && attribute.initializer.expression, name)
    return attribute.initializer.expression.getText(tree)
  }
  const projection = component(
    "app/studio/_components/codevalancheStudioShellPresentation.ts", "projectCodevalancheStudioShellConversation",
  )
  const names = new Set(["isDraftConversation", "selectedConversation", "selectedConversationTitle", "taskTabConversationTitle"])
  const source = projection.statements.flatMap(statement =>
    ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
    .filter(node => names.has(node.name.getText(projection.tree)))
    .map(node => `const ${node.getText(projection.tree)}`).join("\n")
  return new Function("activePendingConversationNavigation", "conversationSummaries",
    "selectedConversationId", "effectiveSelectedConversationId", "isDraftWorkspaceConversationId",
    "displayCodevalancheStudioConversationTitle", "studioT",
    compile(`${source}
      return {id: ${binding("selectedConversationId")}, title: ${binding("selectedConversationTitle")}, header: selectedConversationTitle}`))
}

function commitTaskTab(input: {
  workspaceId: string
  props: { id: string; title: string }
  state: CodevalancheStudioProjectTabsState
}) {
  const { tree, statements } = component("app/studio/_components/CodevalancheStudioProjectTabBar.tsx", "ProjectTabBar")
  const effect = statements.find(node => ts.isExpressionStatement(node)
    && node.getText(tree).includes("openCodevalancheStudioProjectTab(current")
    && node.getText(tree).includes('kind: "task"'))
  assert.ok(effect, "use the tab bar's real commit effect")
  let state = input.state
  const dependencies = {
    useLayoutEffect: (run: () => void) => run(),
    initialSelection: { current: false },
    initialBoard: { current: null },
    homeBoards: { board: null },
    selectedProject: null,
    selectedTaskWorkspace: { id: input.workspaceId },
    selectedTaskTab: input.props.id,
    selectedWorkspaceId: input.workspaceId,
    selectedConversationId: input.props.id,
    selectedConversationTitle: input.props.title,
    DRAFT_WORKSPACE_CONVERSATION_ID,
    openCodevalancheStudioProjectTab,
    updateCodevalancheStudioProjectTabs: (update: (current: CodevalancheStudioProjectTabsState) => CodevalancheStudioProjectTabsState) => {
      state = update(state)
    },
  }
  new Function(...Object.keys(dependencies), compile(effect.getText(tree)))(...Object.values(dependencies))
  return state
}

test("a pending task title reaches the chat header without renaming the still-selected task tab", () => {
  const projectTabProps = shellTabProps()
  const workspaceId = "legacy-tasks-home"
  const first = { id: "task-a", title: "First task" }
  const next = { id: "task-b", title: "Second task" }
  const present = (settled: string, pending: typeof next | null) => projectTabProps(
    pending && { ...pending, workspaceId, conversationId: pending.id },
    [first, next], settled, pending?.id ?? settled,
    isDraftWorkspaceConversationId, (title: string) => title, (key: string) => key,
  )

  const opened = commitTaskTab({ workspaceId, props: present(first.id, null), state: CODEVALANCHE_STUDIO_PROJECT_TABS_EMPTY })
  const pending = present(first.id, next)
  assert.equal(pending.header, next.title, "the chat header still announces the incoming task")
  const waiting = commitTaskTab({ workspaceId, props: pending, state: opened })
  assert.equal(waiting, opened, "the tab bar must leave the still-selected task's label alone")

  const landed = commitTaskTab({ workspaceId, props: present(next.id, null), state: waiting })
  assert.deepEqual(landed.tabs.map(tab => [tab.conversationId, tab.name]), [
    [first.id, first.title], [next.id, next.title],
  ])
})
