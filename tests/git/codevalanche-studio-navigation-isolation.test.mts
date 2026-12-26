import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"
import { readCodevalancheStudioShellSource } from "../helpers/readCodevalancheStudioShellSource.mts"
import ts from "typescript"

test("pending navigation keeps the old chat inert and its composer read-only until the target settles", async () => {
  const file = "app/studio/_components/CodevalancheStudioShell.tsx"
  const source = readCodevalancheStudioShellSource()
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let readOnlyExpression = "null"
  let inertExpression = "false"
  function expression(attributes: ts.JsxAttributes, name: string, fallback: string) {
    const attribute = attributes.properties.find((node) => ts.isJsxAttribute(node) && node.name.getText(tree) === name)
    if (!attribute || !ts.isJsxAttribute(attribute) || !attribute.initializer || !ts.isJsxExpression(attribute.initializer)) return fallback
    return attribute.initializer.expression?.getText(tree) ?? fallback
  }
  function visit(node: ts.Node) {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(tree) === "AgentChatContainer") {
      readOnlyExpression = expression(node.openingElement.attributes, "readOnlyReason", "null")
      // The nearest wrapping element that declares inert, or the profile wrapper, which turns `covered` into inert.
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (!ts.isJsxElement(parent)) continue
        const wrapper = parent.openingElement.tagName.getText(tree) === "CodevalancheStudioProfileChat" ? "covered" : "inert"
        const inert = expression(parent.openingElement.attributes, wrapper, "")
        if (inert) { inertExpression = inert; break }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  // The wrapper reads `chatCovered`, which the shell derives from the same navigation and board flags.
  const covered = /const chatCovered = [^\n]+/u.exec(source)?.[0] ?? ""
  // 544b5c136 (new bar): an open Projects/Conversations board also covers the chat, so the wrapper is
  // inert while it is shown; these cases are about navigation, with no board over the chat.
  const evaluate = new Function("isOpeningWorkspace", "isOpeningConversation", "selectedConversationArchived", "studioT", "CODEVALANCHE_ARCHIVED_CONVERSATION_READ_ONLY_NOTICE_KEY", "boardCoversChat",
    ts.transpileModule(`${covered}\nreturn {readOnly:(${readOnlyExpression}),inert:(${inertExpression})}`, {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText)
  for (const [workspace, conversation] of [[true,false], [false,true]]) {
    const view = evaluate(workspace, conversation, false, (key: string) => key, "archived", false)
    assert.equal(view.inert, true)
    assert.ok(view.readOnly, "the old textbox must refuse typing underneath the target conversation's loading header")
  }
  const settled = evaluate(false, false, false, (key: string) => key, "archived", false)
  assert.equal(Boolean(settled.inert), false)
  assert.equal(settled.readOnly, null)
  assert.equal(evaluate(false,false,true,(key:string)=>key,"archived",false).readOnly,"archived")
})

test("switching conversation inside one project does not re-read an identical file tree", async () => {
  const {
    buildStudioWorkspaceFilesRequest,
    shouldFetchStudioWorkspaceFiles,
  } = await import("../../app/studio/_components/containers/studioWorkspaceFilesRequest.ts")

  const payload = (conversationId: string, workspaceId = "cws_a", path?: string) => ({
    workspace: { id: workspaceId },
    selectedConversationId: conversationId,
    selectedPathRequested: Boolean(path),
    filesRequestUrl: `/api/codevalanche/workspaces/${workspaceId}/studio-files${path ? `?path=${path}` : ""}`,
  }) as never

  // A→B in the same project: same workspace, same path, same tree revision.
  const first = buildStudioWorkspaceFilesRequest(payload("cwc_1"), 0)!
  const second = buildStudioWorkspaceFilesRequest(payload("cwc_2"), 0)!
  assert.equal(first.identity, second.identity, "the conversation is not part of a file-tree read")
  assert.equal(
    shouldFetchStudioWorkspaceFiles({ request: second, resolvedIdentity: first.identity, inFlightIdentity: null }),
    false,
    "a settled identical tree must not be read again",
  )

  // A different project, a different requested file and an explicit tree
  // revision each make the read a different question.
  for (const other of [
    buildStudioWorkspaceFilesRequest(payload("cwc_1", "cws_b"), 0)!,
    buildStudioWorkspaceFilesRequest(payload("cwc_1", "cws_a", "README.md"), 0)!,
    buildStudioWorkspaceFilesRequest(payload("cwc_1"), 1)!,
  ]) {
    assert.notEqual(other.identity, first.identity)
    assert.equal(
      shouldFetchStudioWorkspaceFiles({ request: other, resolvedIdentity: first.identity, inFlightIdentity: null }),
      true,
    )
  }

  // The same question already in flight is not asked twice.
  assert.equal(
    shouldFetchStudioWorkspaceFiles({ request: first, resolvedIdentity: null, inFlightIdentity: first.identity }),
    false,
  )
  assert.equal(
    shouldFetchStudioWorkspaceFiles({ request: first, resolvedIdentity: null, inFlightIdentity: null }),
    true,
  )
  assert.equal(buildStudioWorkspaceFilesRequest(null, 0), null)
})

test("the URL decides which conversation is on screen, so Back and Forward move the transcript", async () => {
  const file = "app/studio/_components/useStudioConversationResourceOwner.ts"
  const source = await fs.readFile(file, "utf8")
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const shell = tree.statements.find((statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "useStudioConversationResourceOwner",
  )
  assert.ok(shell?.body)
  const effect = shell.body.statements.find(statement =>
    ts.isExpressionStatement(statement)
    && statement.expression.getText(tree).startsWith("useEffect(")
    && statement.expression.getText(tree).includes("routeConversationId === serverSelected.selectedConversationId"),
  )
  assert.ok(effect, "the shell must reconcile the shown conversation with the URL")

  const js = ts.transpileModule((effect as ts.ExpressionStatement).getText(tree), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText
  const run = (input: {
    routeConversationId: string | null
    serverConversationId: string
    switchTo: string | null
    held?: boolean
    pending?: boolean
    newTask?: boolean
  }) => {
    const calls: string[] = []
    const store = { entries: new Map(input.held ? [["key", {}]] : []) }
    const state = { switch: undefined as unknown, pending: undefined as unknown, navigation: undefined as unknown }
    const requestTicket = { current: 0 }
    let aborted = 0
    const summaries = [
      { id: "cwc_1", archived: false, updatedAt: "t1" },
      { id: "cwc_2", archived: false, updatedAt: "t2" },
      { id: "cwc_archived", archived: true, updatedAt: "t3" },
    ]
    const revisions = new Map(summaries.map(row => [row.id, "rev"]))
    new Function(
      "useEffect", "serverSelected", "routeConversationId", "clientConversationSwitch",
      "pendingConversationSlice", "pendingConversationNavigation",
      "conversationSubject", "requestConversationSlice", "conversationStoreRef",
      "conversationRequestTicketRef", "conversationRequestAbortRef",
      "setClientConversationSwitch", "setPendingConversationSlice", "setPendingConversationNavigation",
      "buildCodevalancheStudioConversationRevision", "buildStudioConversationResourceKey",
      "isDraftWorkspaceConversationId", "conversationRevisions", "resolveTargetConversationMeta",
      "invalidatedConversationsRef", "showsRequestedNewTask", js,
    )(
      (fn: () => void) => fn(),
      {
        workspace: { id: "cws_a" },
        selectedConversationId: input.serverConversationId,
        conversationSummaries: summaries,
      },
      input.routeConversationId,
      // The shell keys every switch it opens; a switch to the shown conversation carries that key.
      input.switchTo ? { conversationId: input.switchTo, key: "key" } : null,
      input.pending ? { conversationId: input.switchTo, slice: {} } : null,
      input.pending ? { workspaceId: "cws_a", conversationId: input.switchTo, title: "Pending" } : null,
      { tenantId: "acct", userId: "user" },
      (request: { conversationId: string }) => calls.push(`fetch:${request.conversationId}`),
      { current: store },
      requestTicket,
      { current: { abort: () => { aborted += 1 } } },
      (value: unknown) => { state.switch = value },
      (value: unknown) => { state.pending = value },
      (value: unknown) => { state.navigation = value },
      () => "rev",
      () => "key",
      (id: string) => id === "draft",
      revisions,
      // Mirrors resolveTargetConversationMeta for a project with no live or clicked metadata.
      (workspaceId: string, conversationId: string) => {
        const serverSummary = workspaceId === "cws_a" ? summaries.find(row => row.id === conversationId) ?? null : null
        const revision = revisions.get(conversationId) ?? "absent"
        return { serverSummary, serverRevision: revision, revision, archived: Boolean(serverSummary?.archived), deleted: false, invalidated: false }
      },
      { current: new Set<string>() },
      input.newTask === true,
    )
    return { calls, state, requestTicket, aborted }
  }

  // Back to bare /studio drops the former client selection and pending title;
  // the server's bare-route payload is then the selected conversation.
  const bare = run({ routeConversationId: null, serverConversationId: "cwc_1", switchTo: "cwc_2", pending: true })
  assert.deepEqual(bare.calls, [])
  assert.equal(bare.state.switch, null)
  assert.equal(bare.state.pending, null)
  assert.equal(bare.state.navigation, null)
  assert.equal(bare.requestTicket.current, 1)
  assert.equal(bare.aborted, 1)

  // Back to the conversation the server payload already carries: the switch is
  // dropped rather than re-fetched.
  const back = run({ routeConversationId: "cwc_1", serverConversationId: "cwc_1", switchTo: "cwc_2" })
  assert.deepEqual(back.calls, [])
  assert.equal(back.state.switch, null)
  assert.equal(back.state.pending, null)

  // Forward to a conversation the payload does not carry: a switch is opened
  // and the conversation is read once.
  const forward = run({ routeConversationId: "cwc_2", serverConversationId: "cwc_1", switchTo: null })
  assert.deepEqual(forward.calls, ["fetch:cwc_2"])
  assert.deepEqual(forward.state.switch, {
    workspaceId: "cws_a", fromConversationId: "cwc_1", conversationId: "cwc_2", key: "key",
  })

  // Already held: the switch opens with no read at all.
  assert.deepEqual(run({ routeConversationId: "cwc_2", serverConversationId: "cwc_1", switchTo: null, held: true }).calls, [])

  // "+" shows New task before the URL names it: the URL it still has opens nothing.
  const requested = run({ routeConversationId: "cwc_2", serverConversationId: "cwc_1", switchTo: null, newTask: true })
  assert.deepEqual(requested.calls, [])
  assert.equal(requested.state.switch, undefined)

  // Nothing to do when the URL already names what is shown.
  assert.deepEqual(run({ routeConversationId: "cwc_2", serverConversationId: "cwc_1", switchTo: "cwc_2" }).calls, [])

  // An archived thread, a draft and a conversation this project does not list
  // keep the server navigation.
  for (const id of ["cwc_archived", "draft", "cwc_elsewhere"]) {
    const kept = run({ routeConversationId: id, serverConversationId: "cwc_1", switchTo: null })
    assert.deepEqual(kept.calls, [], `${id} must keep the server navigation`)
    assert.equal(kept.state.switch, undefined)
  }
})
