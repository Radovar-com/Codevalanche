import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"

import {
  buildCodevalancheStudioPendingPromptEntry,
  isCodevalancheStudioPendingPromptRepresented,
  projectCodevalancheStudioConversationReadModel,
  projectCodevalancheStudioConversationTurns,
} from "../app/studio/_components/containers/codevalancheStudioConversationProjection.ts"
import type { CodevalancheWorkspaceConversationEntry } from "../lib/codevalanche/workspace/workspaceSchemas.ts"
import { createInitialStudioState, studioReducer } from "../app/studio/_state/studioReducer.ts"

function serverEntry(input: {
  id: string
  kind: "system" | "user" | "agent" | "artifact"
  body: string
  createdAt: string
  relatedId?: string | null
  status?: "neutral" | "success" | "warning" | "blocked"
  title?: string
}): CodevalancheWorkspaceConversationEntry {
  return {
    id: input.id,
    kind: input.kind,
    title: input.title ?? (input.kind === "user" ? "You" : input.kind === "agent" ? "Assistant" : "System event"),
    body: input.body,
    createdAt: input.createdAt,
    relatedId: input.relatedId ?? null,
    status: input.status ?? (input.kind === "user" ? "neutral" : "success"),
    changedPaths: [],
    changedFiles: [],
    changedFileDiffs: [],
    coordinationFileDiffs: [],
  }
}

function localEntry(input: {
  id: string
  role: "user" | "assistant"
  body: string
  createdAt: string
  runId?: string | null
  status?: "thinking" | "responding" | "running_tool" | "awaiting_approval" | "done" | "error"
}) {
  return {
    id: input.id,
    role: input.role,
    title: input.role === "user" ? "You" : "Assistant",
    body: input.body,
    createdAt: input.createdAt,
    modelId: "openai:test",
    runId: input.runId ?? null,
    status: input.status,
  }
}

test("the current pending prompt precedes genuine live commentary and tool steps even with clock skew", () => {
  const pending = localEntry({ id: "pending-agent-prompt", role: "user", body: "QA BROWSER N30", createdAt: "2026-09-30T00:00:01.000Z", runId: "run-current" })
  for (const status of ["thinking", "responding", "running_tool", "awaiting_approval"] as const) {
    const model = projectCodevalancheStudioConversationReadModel({
      serverEntries: [],
      localEntries: [localEntry({ id: "live-commentary", role: "assistant", body: "Voi folosi doar browserul...", createdAt: "2026-09-30T00:00:00.000Z", runId: "run-current", status })],
      pendingPromptEntry: pending,
    })
    assert.deepEqual(model.turns.map((turn) => [turn.role, turn.body]), [["user", "QA BROWSER N30"], ["assistant", "Voi folosi doar browserul..."]])
    assert.equal(model.turns[1]?.id, "live-commentary", "live row identity must survive the prompt insertion")
  }
})

test("a stale terminal desktop projection cannot attach the pending prompt to an earlier run", () => {
  for (const status of ["finished", "interrupted"] as const) {
    const localEntries = [
      localEntry({ id: "prior-gate", role: "assistant", body: "Earlier approval", createdAt: "2026-09-29T23:00:00.000Z", runId: "run-old", status: "awaiting_approval" }),
      localEntry({ id: "new-commentary", role: "assistant", body: "Current commentary", createdAt: "2026-09-30T00:00:00.000Z", runId: "run-new", status: "responding" }),
    ]
    const pending = buildCodevalancheStudioPendingPromptEntry({
      isRunningAgent: true, pendingPrompt: "New pending text", pendingPromptCreatedAt: "2026-09-30T00:00:01.000Z",
      pendingPromptAttachments: [], desktopAgentProjection: { runId: "run-old", status },
    }, localEntries, "You")
    assert.equal(pending?.runId, "run-new")
    const model = projectCodevalancheStudioConversationReadModel({
      serverEntries: [serverEntry({ id: "old-user", kind: "user", body: "Old prompt", createdAt: "2026-09-29T22:59:00.000Z", relatedId: "run-old" })],
      localEntries, pendingPromptEntry: pending,
    })
    assert.deepEqual(model.turns.map((turn) => turn.body), ["Old prompt", "Earlier approval", "New pending text", "Current commentary"])
    assert.equal(model.turns.filter((turn) => turn.body === "New pending text").length, 1)
  }
})

test("pending prompt reconciliation yields one user and one answer by run identity", () => {
  const pending = localEntry({ id: "pending-agent-prompt", role: "user", body: "QA BROWSER N30", createdAt: "2026-09-30T00:00:01.000Z", runId: "run-current" })
  const live = localEntry({ id: "live-commentary", role: "assistant", body: "Final answer", createdAt: "2026-09-30T00:00:00.000Z", runId: "run-current", status: "done" })
  for (const serverEntries of [
    [],
    [serverEntry({ id: "message:desktop-run-user:run-current", kind: "user", body: "Canonical prompt with supplied context", createdAt: "2026-09-30T00:00:36.000Z", relatedId: "run-current" })],
    [
      serverEntry({ id: "message:desktop-run-user:run-current", kind: "user", body: "Canonical prompt with supplied context", createdAt: "2026-09-30T00:00:36.000Z", relatedId: "run-current" }),
      serverEntry({ id: "message:desktop-run-assistant:run-current", kind: "agent", body: "Final answer", createdAt: "2026-09-30T00:00:36.000Z", relatedId: "run-current" }),
    ],
  ]) {
    const model = projectCodevalancheStudioConversationReadModel({ serverEntries, localEntries: [live], pendingPromptEntry: pending })
    assert.deepEqual(model.turns.map((turn) => turn.role), ["user", "assistant"])
    assert.equal(isCodevalancheStudioPendingPromptRepresented({ turns: model.turns, prompt: pending.body, createdAt: pending.createdAt, runId: pending.runId }), true)
  }
})

test("a conversation switch clears the pending prompt projection without altering prior history", () => {
  const history = [serverEntry({ id: "message:previous", kind: "user", body: "Previous turn", createdAt: "2026-09-29T23:00:00.000Z" })]
  const current = projectCodevalancheStudioConversationReadModel({ serverEntries: history, localEntries: [], pendingPromptEntry: localEntry({
    id: "pending-agent-prompt", role: "user", body: "Current prompt", createdAt: "2026-09-30T00:00:01.000Z", runId: "run-current",
  }) })
  assert.deepEqual(current.turns.map((turn) => turn.body), ["Previous turn", "Current prompt"])
  const switched = projectCodevalancheStudioConversationReadModel({ serverEntries: history, localEntries: [] })
  assert.deepEqual(switched.turns.map((turn) => turn.body), ["Previous turn"])
})

test("server acknowledgement replaces its optimistic outbox entry by stable message id", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [serverEntry({
      id: "message:turn-1",
      kind: "user",
      body: "Repeatable request",
      createdAt: "2026-07-10T10:00:00.000Z",
    })],
    localEntries: [localEntry({
      id: "turn-1",
      role: "user",
      body: "Repeatable request",
      createdAt: "2026-07-10T10:00:00.000Z",
    })],
  })

  assert.equal(turns.length, 1)
  assert.equal(turns[0]?.source, "server")
  assert.equal(turns[0]?.localEntryId, "turn-1")
})

test("server acknowledgement replaces a provider-agnostic assistant by run id without duplicating it", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [serverEntry({
      id: "message:desktop-run-assistant:run-local-reply",
      kind: "agent",
      body: "FINAL_QWEN_REPLY_OK",
      createdAt: "2026-08-13T06:45:43.131Z",
      relatedId: "run-local-reply",
    })],
    localEntries: [localEntry({
      id: "desktop-assistant-draft-local-reply",
      role: "assistant",
      body: "FINAL_QWEN_REPLY_OK",
      createdAt: "2026-08-13T06:45:40.000Z",
      runId: "run-local-reply",
      status: "done",
    })],
  })

  assert.equal(turns.length, 1)
  assert.equal(turns[0]?.source, "server")
  assert.equal(turns[0]?.body, "FINAL_QWEN_REPLY_OK")
})



test("a reconciled current user turn suppresses the trailing pending-prompt duplicate", () => {
  const prompt = "Run this project in the browser on port 4003"
  const submittedAt = "2026-07-23T10:50:00.000Z"
  const model = projectCodevalancheStudioConversationReadModel({
    serverEntries: [
      serverEntry({
        id: "desktop-run-user:run-52",
        kind: "user",
        body: prompt,
        createdAt: "2026-07-23T10:51:26.000Z",
        relatedId: "run-52",
      }),
      serverEntry({
        id: "desktop-run-assistant:run-52",
        kind: "agent",
        body: "The project is running.",
        createdAt: "2026-07-23T10:51:26.000Z",
        relatedId: "run-52",
      }),
    ],
    localEntries: [
      localEntry({
        id: "desktop-protocol-user-draft-52",
        role: "user",
        body: prompt,
        createdAt: submittedAt,
        runId: "run-52",
      }),
    ],
  })

  assert.equal(model.turns[0]?.source, "server")
  assert.equal(model.turns[0]?.localEntry?.createdAt, submittedAt)
  assert.equal(isCodevalancheStudioPendingPromptRepresented({
    turns: model.turns,
    prompt,
    createdAt: submittedAt,
  }), true)
  assert.equal(isCodevalancheStudioPendingPromptRepresented({
    turns: model.turns,
    prompt,
    createdAt: "2026-07-23T10:52:00.000Z",
  }), false)
})

test("two distinct turns with identical text remain distinct", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [
      serverEntry({ id: "message:one", kind: "user", body: "Do it", createdAt: "2026-07-10T10:00:00.000Z" }),
      serverEntry({ id: "message:two", kind: "user", body: "Do it", createdAt: "2026-07-10T10:01:00.000Z" }),
    ],
    localEntries: [],
  })

  assert.deepEqual(turns.map((turn) => turn.id), ["message:one", "message:two"])
})

test("duplicate server copies with one stable message id collapse to the latest canonical turn", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [
      serverEntry({
        id: "message:retry-turn",
        kind: "agent",
        body: "Temporary transport failure.",
        createdAt: "2026-07-10T10:00:00.000Z",
      }),
      serverEntry({
        id: "message:retry-turn",
        kind: "agent",
        body: "Canonical saved response.",
        createdAt: "2026-07-10T10:00:01.000Z",
        relatedId: "run-retry-turn",
      }),
    ],
    localEntries: [],
  })

  assert.equal(turns.length, 1)
  assert.equal(turns[0]?.id, "message:retry-turn")
  assert.equal(turns[0]?.body, "Canonical saved response.")
  assert.equal(turns[0]?.runId, "run-retry-turn")
})

test("duplicate server publications for the same run and role collapse even when storage ids differ", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [
      serverEntry({
        id: "ledger-copy-one",
        kind: "user",
        body: "Run the focused regression",
        createdAt: "2026-08-21T10:00:00.000Z",
        relatedId: "run-one",
      }),
      serverEntry({
        id: "ledger-copy-two",
        kind: "user",
        body: "Run the focused regression",
        createdAt: "2026-08-21T10:00:01.000Z",
        relatedId: "run-one",
      }),
    ],
    localEntries: [],
  })

  assert.equal(turns.length, 1)
  assert.equal(turns[0]?.id, "ledger-copy-two")
})

test("identical prompts from different runs remain separate chronological turns", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [
      serverEntry({
        id: "run-one-user",
        kind: "user",
        body: "Check again",
        createdAt: "2026-08-21T10:00:00.000Z",
        relatedId: "run-one",
      }),
      serverEntry({
        id: "run-two-user",
        kind: "user",
        body: "Check again",
        createdAt: "2026-08-21T10:01:00.000Z",
        relatedId: "run-two",
      }),
    ],
    localEntries: [],
  })

  assert.deepEqual(turns.map((turn) => turn.id), ["run-one-user", "run-two-user"])
})

test("turns sharing the first 200 characters are never content-deduped", () => {
  const prefix = "x".repeat(200)
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [
      localEntry({ id: "one", role: "user", body: `${prefix}-one`, createdAt: "2026-07-10T10:00:00.000Z" }),
      localEntry({ id: "two", role: "user", body: `${prefix}-two`, createdAt: "2026-07-10T10:01:00.000Z" }),
    ],
  })

  assert.deepEqual(turns.map((turn) => turn.body), [`${prefix}-one`, `${prefix}-two`])
})

test("internal model context and tool results never render as chat turns", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [
      serverEntry({
        id: "assistant-prompt:internal-tool",
        kind: "user",
        title: "Prompt",
        body: '<tool_result name="fs_read_file">internal</tool_result>',
        createdAt: "2026-07-10T10:00:00.000Z",
      }),
      serverEntry({
        id: "agent-loop-prompt:internal-memory",
        kind: "user",
        title: "Prompt",
        body: "<codevalanche_typed_memory>internal</codevalanche_typed_memory>\n\nVisible prompt",
        createdAt: "2026-07-10T10:00:01.000Z",
      }),
      serverEntry({
        id: "assistant-prompt:legacy-context",
        kind: "user",
        title: "Prompt",
        body: "Conversation so far:\n\nInternal stitched context.",
        createdAt: "2026-07-10T10:00:01.500Z",
      }),
      serverEntry({
        id: "assistant-prompt:unclosed-memory",
        kind: "user",
        title: "Prompt",
        body: "<codevalanche_typed_memory>\nInternal memory without a close.",
        createdAt: "2026-07-10T10:00:01.600Z",
      }),
      serverEntry({
        id: "agent-loop-prompt:compacted-wrapper",
        kind: "user",
        title: "Prompt",
        body: "<codevalanche_compacted_context>\nInternal summary\n</codevalanche_compacted_context>\nVisible prompt",
        createdAt: "2026-07-10T10:00:01.700Z",
      }),
      serverEntry({
        id: "assistant-prompt:compacted-heading",
        kind: "user",
        title: "Prompt",
        body: "## Context compacted\nInternal summary",
        createdAt: "2026-07-10T10:00:01.800Z",
      }),
      serverEntry({
        id: "message:visible",
        kind: "agent",
        body: "Implemented the requested change.",
        createdAt: "2026-07-10T10:00:02.000Z",
      }),
    ],
    localEntries: [],
  })

  assert.deepEqual(turns.map((turn) => turn.body), ["Implemented the requested change."])
})

test("ordinary user and assistant text resembling retired context markers remains visible", () => {
  const user = "Conversation so far: I have two options."
  const assistant = "The heading ## Context compacted is part of this Markdown explanation."
  const markerExplanation = '<tool_result name="read_file"> is a tag used in the protocol.'
  const memoryExplanation = "<codevalanche_typed_memory> denotes an internal wrapper."
  const fullToolExample = '<tool_result name="read_file">\nexample output\n</tool_result>'
  const fullMemoryExample = "<codevalanche_typed_memory>\nexample memory\n</codevalanche_typed_memory>"
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [
      serverEntry({ id: "message:user-ordinary", kind: "user", body: user, createdAt: "2026-07-10T10:00:00.000Z" }),
      serverEntry({ id: "message:agent-ordinary", kind: "agent", body: assistant, createdAt: "2026-07-10T10:01:00.000Z" }),
      serverEntry({ id: "message:user-tag-explanation", kind: "user", body: markerExplanation, createdAt: "2026-07-10T10:02:00.000Z" }),
      serverEntry({ id: "message:user-memory-explanation", kind: "user", body: memoryExplanation, createdAt: "2026-07-10T10:02:30.000Z" }),
      serverEntry({ id: "message:user-complete-tool-example", kind: "user", body: fullToolExample, createdAt: "2026-07-10T10:02:40.000Z" }),
      serverEntry({ id: "message:assistant-complete-memory-example", kind: "agent", body: fullMemoryExample, createdAt: "2026-07-10T10:02:50.000Z" }),
    ],
    localEntries: [
      localEntry({ id: "local-user", role: "user", body: "Conversation so far: one more point", createdAt: "2026-07-10T10:03:00.000Z" }),
      localEntry({ id: "local-complete-tool-example", role: "user", body: fullToolExample, createdAt: "2026-07-10T10:04:00.000Z" }),
    ],
  })
  assert.deepEqual(turns.map((turn) => turn.body), [
    user, assistant, markerExplanation, memoryExplanation, fullToolExample, fullMemoryExample,
    "Conversation so far: one more point", fullToolExample,
  ])
})

test("response timeline has distinct React identity for each workspace conversation", () => {
  const source = readFileSync(new URL("../app/studio/_components/CodevalancheStudioChatTranscriptView.tsx", import.meta.url), "utf8")
  const compiled = ts.transpileModule(source, { compilerOptions: {
    jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  } }).outputText
  const module = { exports: {} as Record<string, Function> }
  const timeline = () => null
  let dynamicIndex = 0
  const element = (type: unknown, props: Record<string, unknown>, key?: string) => ({ type, props, key: key ?? null })
  new Function("require", "module", "exports", compiled)((name: string) => {
    if (name === "react/jsx-runtime") return { jsx: element, jsxs: element, Fragment: Symbol.for("react.fragment") }
    if (name === "react") return {
      memo: (component: unknown) => component,
      useMemo: (compute: () => unknown) => compute(),
      useEffect: () => {},
      useState: (initial: unknown) => [initial, () => {}],
    }
    if (name === "next/dynamic") return () => ++dynamicIndex === 2 ? timeline : () => null
    if (name.includes("codevalancheStudioLocalization")) return { translateCodevalancheStudio: (key: string) => key }
    if (name.includes("codevalancheStudioChatPanelShared")) return { CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS: "column" }
    return new Proxy({}, { get: () => () => null })
  }, module, module.exports)
  const render = (workspaceId: string, conversationId: string) => {
    const tree = module.exports.CodevalancheStudioChatTranscriptView({
      input: { selectedWorkspace: { id: workspaceId }, conversationId, latestRun: null, pendingPrompt: null,
        chatScrollRef: { current: null }, onScroll() {}, sourceDecisionDiagnostics: [] },
      chatTranscriptSurfaceId: "chat", collapsedConversationTurns: [], conversationEntries: [], deferredTranscriptSize: 0,
      followUpNotice: null, hasVisibleThreadContent: true, isNewConversationDraft: false,
      latestRunAlreadyInConversation: false, pendingPromptAlreadyInConversation: false,
      renderedConversationTurns: [], selectedChatModelDriverId: null, shouldRenderResponseTimeline: true,
      shouldShowActivityLedgerInThread: false, terminalVerdictAlreadyInTranscript: false,
      transcriptWindow: { window: { windowed: false } }, visibleConversationTurns: [], visibleLocalEntries: [],
    })
    const visit = (node: any): any => {
      if (!node || typeof node !== "object") return null
      if (node.type === timeline) return node
      const children = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children]
      for (const child of children) {
        const found = visit(child)
        if (found) return found
      }
      return null
    }
    const timelineElement = visit(tree)
    assert.ok(timelineElement, "the shipping transcript must render its response timeline")
    return timelineElement.key
  }
  const a = render("workspace-a", "thread-a")
  assert.ok(a, "timeline needs an explicit React key")
  assert.notEqual(render("workspace-a", "thread-b"), a, "conversation switch must remount timeline state")
  assert.notEqual(render("workspace-b", "thread-a"), a, "workspace switch must remount timeline state")
})

test("only the explicitly live assistant turn projects a streaming status", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [
      localEntry({ id: "old", role: "assistant", body: "Old answer", createdAt: "2026-07-10T10:00:00.000Z", status: "done" }),
      localEntry({ id: "active", role: "assistant", body: "New", createdAt: "2026-07-10T10:01:00.000Z", status: "running_tool" }),
    ],
  })

  assert.equal(turns[0]?.liveStatus, null)
  assert.equal(turns[1]?.liveStatus, "running_tool")
})

test("responding local assistant entries retain their live status in the conversation projection", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [
      localEntry({
        id: "responding",
        role: "assistant",
        body: "Streaming prose",
        createdAt: "2026-07-10T10:01:00.000Z",
        status: "responding",
      }),
    ],
  })

  assert.equal(turns[0]?.liveStatus, "responding")
})

test("a server blocked verdict survives without bounded run history", () => {
  const entry = serverEntry({
    id: "message:failed",
    kind: "agent",
    body: "The run stopped.",
    createdAt: "2026-07-10T10:00:00.000Z",
    status: "blocked",
  })
  const turns = projectCodevalancheStudioConversationTurns({ serverEntries: [entry], localEntries: [] })

  assert.equal(turns[0]?.terminalVerdict, "blocked")
})

test("a neutral server entry never fabricates a terminal verdict", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [serverEntry({
      id: "message:neutral",
      kind: "agent",
      body: "Checks complete and ready for review.",
      createdAt: "2026-07-10T10:00:00.000Z",
      status: "neutral",
    })],
    localEntries: [],
  })

  assert.equal(turns[0]?.terminalVerdict, null)
})

test("the read model is one ordered sequence across server and optimistic turns", () => {
  const model = projectCodevalancheStudioConversationReadModel({
    serverEntries: [
      serverEntry({ id: "message:server-late", kind: "agent", body: "Later", createdAt: "2026-07-10T10:02:00.000Z" }),
      serverEntry({ id: "message:server-early", kind: "user", body: "Earlier", createdAt: "2026-07-10T10:00:00.000Z" }),
    ],
    localEntries: [
      localEntry({ id: "local-middle", role: "assistant", body: "Middle", createdAt: "2026-07-10T10:01:00.000Z" }),
    ],
  })

  assert.deepEqual(model.turns.map((turn) => turn.id), [
    "message:server-early",
    "local-middle",
    "message:server-late",
  ])
})

test("the read model retains non-chat server events explicitly", () => {
  const event = serverEntry({
    id: "activity:tool-1",
    kind: "system",
    body: "Tool completed",
    createdAt: "2026-07-10T10:00:00.000Z",
  })
  const model = projectCodevalancheStudioConversationReadModel({
    serverEntries: [
      event,
      serverEntry({ id: "message:user-1", kind: "user", body: "Run it", createdAt: "2026-07-10T10:00:00.000Z" }),
    ],
    localEntries: [],
  })

  assert.deepEqual(model.turns.map((turn) => turn.id), ["message:user-1"])
  assert.deepEqual(model.serverEvents.map((entry) => entry.id), ["activity:tool-1"])
  assert.equal(model.items.find((item) => item.kind === "server_event")?.kind, "server_event")
  assert.deepEqual(model.items.map((item) => item.kind), ["server_event", "chat_turn"])
})

test("reload projection preserves duplicate text and stable order", () => {
  const serverEntries = [
    serverEntry({ id: "message:first", kind: "user", body: "Same prompt", createdAt: "2026-07-10T10:00:00.000Z" }),
    serverEntry({ id: "message:first-answer", kind: "agent", body: "Same answer", createdAt: "2026-07-10T10:00:01.000Z" }),
    serverEntry({ id: "message:second", kind: "user", body: "Same prompt", createdAt: "2026-07-10T10:01:00.000Z" }),
    serverEntry({ id: "message:second-answer", kind: "agent", body: "Same answer", createdAt: "2026-07-10T10:01:01.000Z" }),
  ]
  const firstProjection = projectCodevalancheStudioConversationReadModel({ serverEntries, localEntries: [] })
  const reloadedProjection = projectCodevalancheStudioConversationReadModel({
    serverEntries: structuredClone(serverEntries),
    localEntries: [],
  })

  assert.deepEqual(
    reloadedProjection.turns.map((turn) => [turn.id, turn.body]),
    firstProjection.turns.map((turn) => [turn.id, turn.body]),
  )
  assert.equal(reloadedProjection.turns.length, 4)
})

test("legacy server turns without an id remain attached and visible", () => {
  const legacyEntry = serverEntry({
    id: "legacy-placeholder",
    kind: "agent",
    body: "Legacy result",
    createdAt: "2026-03-01T10:00:00.000Z",
  })
  delete (legacyEntry as { id?: string }).id

  const projection = projectCodevalancheStudioConversationReadModel({
    serverEntries: [legacyEntry],
    localEntries: [],
  })

  assert.equal(projection.turns.length, 1)
  assert.equal(projection.turns[0]?.id, "legacy-server-turn:0")
  assert.equal(projection.turns[0]?.serverEntry, legacyEntry)
})

test("the accepted prompt the server records at run start joins the optimistic user entry once it carries the run id", () => {
  // The server writes `desktop-run-user:<runId>` the moment a run is admitted;
  // the optimistic entry was written before any run id existed. The run
  // lifecycle binds the local entry to the run as soon as the id is known —
  // this is the join that used to be missing for the whole duration of a run.
  const serverEntries = [
    serverEntry({
      id: "message:desktop-run-user:run-1",
      kind: "user",
      body: "functionezi",
      createdAt: "2026-09-02T08:00:00.000Z",
      relatedId: "run-1",
    }),
  ]
  const bound = projectCodevalancheStudioConversationTurns({
    serverEntries,
    localEntries: [localEntry({
      id: "desktop-user-draft-1",
      role: "user",
      body: "functionezi",
      createdAt: "2026-09-02T08:00:00.000Z",
      runId: "run-1",
    })],
  })
  assert.equal(bound.filter((turn) => turn.role === "user").length, 1)
  assert.equal(bound[0]?.serverEntryId, "message:desktop-run-user:run-1")
  assert.equal(bound[0]?.localEntryId, "desktop-user-draft-1")

  // SOL-24n 0022: before the binding (admission to receipt) the run's prompt row
  // carries the moment Send was pressed, so the unbound copy joins it too.
  // A copy from another moment has nothing to join on and stays its own turn.
  const unbound = projectCodevalancheStudioConversationTurns({
    serverEntries,
    localEntries: [localEntry({
      id: "desktop-user-draft-1",
      role: "user",
      body: "functionezi",
      createdAt: "2026-09-02T08:00:00.000Z",
      runId: null,
    })],
  })
  assert.equal(unbound.filter((turn) => turn.role === "user").length, 1)
  const otherMoment = projectCodevalancheStudioConversationTurns({
    serverEntries,
    localEntries: [localEntry({
      id: "desktop-user-draft-1",
      role: "user",
      body: "functionezi",
      createdAt: "2026-09-02T08:00:05.000Z",
      runId: null,
    })],
  })
  assert.equal(otherMoment.filter((turn) => turn.role === "user").length, 2)
})
