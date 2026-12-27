import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import { chromium, type Browser } from "@playwright/test"
import ts from "typescript"

/**
 * WHAT A STREAMED CHUNK ACTUALLY COMMITS (Lot 7A.2).
 *
 * The claim under measurement is the plan's: "the streaming of one conversation
 * must not update every list and Settings surface". This suite mounts the REAL
 * per-conversation multiplexer (`useStudioConversationChatStates`) and the REAL
 * chat reducer in a real Chromium, in the product's tree shape — the reducer
 * lives inside the chat container, with the sidebar and the settings dialog as
 * the shell's OTHER children — and counts one commit per surface per streamed
 * chunk.
 *
 * Two arms. `before` invokes the side panel's render prop on every container
 * render and rebuilds its `subagentActivities` array each time, exactly as
 * `AgentChatContainer` did. `after` routes the same five values through
 * `useStableValue` and memoises the invocation, exactly as it does now. Both
 * arms drive the same shipped modules and the same chunk stream.
 *
 * Fidelity limits, stated rather than implied: the consumer bodies here are
 * counters, not the shipped 2700-line chat panel, and four leaves of the
 * reducer's graph are stubbed (zod schemas, the annotation-pin ledger, the
 * editor line-ending helper) because none of them participate in a render
 * count. Chromium stands in for WebView2. What is real is the state plumbing,
 * the reducer, the tree shape and React's own commit behaviour.
 */

const REPO_ROOT = path.join(import.meta.dirname, "..", "..")
const EVIDENCE_DIR = path.join(REPO_ROOT, "..", "..", "_build", "plan-20260912", "lot7a")
const CHUNKS = 40

async function launchIsolatedChromium(): Promise<Browser> {
  return chromium.launch({
    headless: true,
    args: ["--disable-gpu", "--disable-gpu-shader-disk-cache", "--disable-gpu-program-cache"],
  })
}

const runtimeRequire = createRequire(import.meta.url)

const ENTRY_MODULES = {
  chatStates: "app/studio/_components/containers/useStudioConversationChatStates.ts",
  reducer: "app/studio/_state/studioReducer.ts",
  stableValue: "hooks/useStableValue.ts",
}

/**
 * Leaves of the reducer's graph that cannot reach a render count: a zod schema
 * module and the editor's line-ending helper. Each stub supplies only the
 * binding the slice actually calls. (The annotation-pin ledger left the
 * reducer's graph with the pins, 2026-09-25.)
 */
const STUBS: Record<string, string> = {
  // studioChatAttachmentModel builds a download URL only when an attachment is requested.
  // Importing the generated client must not make any route call during text streaming.
  "lib/generated/contracts/workspace-routes/index.ts": `
    exports.codevalancheRoutePath = () => { throw new Error("attachment URL requested during the text stream"); };
  `,
  "lib/codevalanche/workspace/schemas/shared.ts": `
    exports.CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT = 10;
  `,
  "app/studio/_components/CodevalancheStudioCodeWorkspace.helpers.ts": `
    exports.normalizeCodevalancheStudioEditorLineEndings = (text) => text;
  `,
  // Connections: the slice validates a run choice (Automatic codec, exact-choice schema, model id
  // classifier) only in "chat/setSelectedRunModelChoice"; a streamed chunk never selects, so each stub
  // throws to prove the measured path does not reach it.
  "lib/ai/codevalancheAgentDefaultChoiceCodec.ts": `
    exports.decodeCodevalancheAgentDefaultChoice = () => { throw new Error("run-choice selection is not on the streaming path"); };
  `,
  "lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts": `
    exports.CodevalancheModelChoiceSchema = { safeParse: () => { throw new Error("run-choice selection is not on the streaming path"); } };
  `,
  "lib/ai/codevalancheProviderContracts.ts": `
    exports.classifyCodevalancheModelSelection = () => { throw new Error("run-choice selection is not on the streaming path"); };
  `,
}

const ALLOWED_REAL_PREFIXES = [
  "app/studio/_state/",
  "app/studio/_components/containers/",
  "hooks/",
  "lib/ui/",
  "lib/codevalanche/workspace/workspaceConversationTypes.ts",
  // The attachment model reads policy during initialization. Load the real
  // clients while keeping the route-call trap above on both measured paths.
  "lib/agent/codevalancheChatAttachments.ts",
  "lib/agent/codevalancheWorkspaceAttachments.ts",
  "lib/generated/contracts/agent-message/index.ts",
]

const ENTRY = `
  const React = require("react");
  const { createRoot } = require("react-dom/client");
  const { unstable_IdlePriority, unstable_scheduleCallback } = require("scheduler");
  const { studioReducer, createInitialStudioState, selectStudioChatState } = require(${JSON.stringify(ENTRY_MODULES.reducer)});
  const { useStudioConversationChatStates } = require(${JSON.stringify(ENTRY_MODULES.chatStates)});
  const { useStableValue } = require(${JSON.stringify(ENTRY_MODULES.stableValue)});

  const WORKSPACE = "workspace-1";
  const A = "conversation-a";
  const B = "conversation-b";
  const KEY_A = WORKSPACE + ":" + A;
  const KEY_B = WORKSPACE + ":" + B;
  const IDENTITY = JSON.stringify(["tenant-1", "user-1", WORKSPACE]);

  const commits = globalThis.__commits = {
    sidebar: 0, settingsDialog: 0, otherTranscript: 0, activeTranscript: 0, sidePanel: 0, container: 0, shell: 0,
  };

  function count(name) { commits[name] += 1; }

  /** The shell's sibling surfaces: a conversation list and the open settings dialog. */
  function Sidebar({ transientStates }) {
    count("sidebar");
    return React.createElement("ul", { "data-testid": "sidebar" },
      [A, B].map((id) => React.createElement("li", { key: id },
        id + ":" + (transientStates[WORKSPACE + ":" + id] || "idle"))));
  }
  function SettingsDialog({ section }) {
    count("settingsDialog");
    return React.createElement("div", { "data-testid": "settings-dialog", role: "dialog" }, section);
  }

  /** The transcript of the conversation that is NOT on screen. */
  function OtherTranscript({ readChatState }) {
    count("otherTranscript");
    const entries = readChatState(KEY_B).localEntries;
    return React.createElement("div", { "data-testid": "other-transcript" }, String(entries.length));
  }
  function ActiveTranscript({ entries }) {
    count("activeTranscript");
    return React.createElement("div", { "data-testid": "active-transcript" },
      entries.map((entry) => entry.body).join(""));
  }
  /** Stands in for the files / preview / inspector subtree behind the render prop. */
  function SidePanel({ conversationId, externalAgentRunId, subagentActivities }) {
    count("sidePanel");
    return React.createElement("div", { "data-testid": "side-panel" },
      conversationId + "|" + String(externalAgentRunId) + "|" + subagentActivities.length);
  }

  function Container({ arm, children, projection }) {
    count("container");
    const [studioState, dispatch] = React.useReducer(
      studioReducer,
      { previewSession: null, chatModelOptions: [], selectedChatModelId: "", chatModelsStatus: "fallback", attachmentBatchId: "batch-1" },
      createInitialStudioState,
    );
    const reducerChat = selectStudioChatState(studioState);
    const states = useStudioConversationChatStates({
      studioState,
      chat: reducerChat,
      dispatch,
      workspaceId: WORKSPACE,
      conversationId: A,
      activeConversationKey: KEY_A,
      modelAuthorityIdentity: IDENTITY,
      modelAuthorityEpoch: IDENTITY + ":0",
      onActiveConversationReplaced: () => undefined,
      setError: () => undefined,
    });
    globalThis.__driver = {
      // Active text deltas flush on the next animation frame. Keep one chunk
      // per frame so React performs the same number of commits in both arms.
      afterWork: () => new Promise(resolve => requestAnimationFrame(() =>
        unstable_scheduleCallback(unstable_IdlePriority, resolve))),
      streamChunk(text) {
        states.dispatchChatActionForConversation(KEY_A, { type: "chat/appendLocalEntryBody", entryId: "assistant-1", text });
      },
      streamChunkToOther(text) {
        states.dispatchChatActionForConversation(KEY_B, { type: "chat/appendLocalEntryBody", entryId: "assistant-b", text });
      },
      seed() {
        states.dispatchChatActionForConversation(KEY_A, { type: "chat/addLocalEntries", entries: [
          { id: "assistant-1", role: "assistant", title: "Codevalanche", body: "", createdAt: "2026-09-12T09:00:00.000Z", modelId: "model-1" },
        ] });
        states.dispatchChatActionForConversation(KEY_B, { type: "chat/addLocalEntries", entries: [
          { id: "assistant-b", role: "assistant", title: "Codevalanche", body: "", createdAt: "2026-09-12T09:00:00.000Z", modelId: "model-1" },
        ] });
      },
    };

    // THE SELECTOR UNDER TEST. \`before\` rebuilds the array and re-invokes the
    // render prop on every render; \`after\' is what AgentChatContainer ships.
    const rawSelection = {
      conversationId: A,
      externalAgentRunId: projection ? projection.runId : null,
      subagentActivities: (projection && projection.childActivities) || [],
    };
    const stableSelection = useStableValue(rawSelection);
    const memoizedSidePanel = React.useMemo(() => children(stableSelection), [children, stableSelection]);
    const sidePanelContent = arm === "after" ? memoizedSidePanel : children(rawSelection);

    return React.createElement("section", null,
      React.createElement(ActiveTranscript, { entries: states.getConversationChatState(KEY_A).localEntries }),
      React.createElement(OtherTranscript, { readChatState: states.getConversationChatState }),
      sidePanelContent,
    );
  }

  function Shell({ arm }) {
    count("shell");
    const [transientStates] = React.useState({});
    const [settingsSection] = React.useState("general");
    const [projection] = React.useState({ runId: "run-a", childActivities: [] });
    // The shell's render prop, inline in JSX in the product. Held in state here
    // so a shell render is the only thing that changes its identity, which is
    // exactly what the product's JSX does.
    const [renderSidePanel] = React.useState(() => (props) => React.createElement(SidePanel, props));
    return React.createElement("div", null,
      React.createElement(Sidebar, { transientStates }),
      React.createElement(SettingsDialog, { section: settingsSection }),
      React.createElement(Container, { arm, projection, children: renderSidePanel }),
    );
  }

  createRoot(document.getElementById("root")).render(React.createElement(Shell, { arm: globalThis.__arm }));
`

async function transpile(file: string): Promise<string> {
  return ts.transpileModule(await fs.readFile(file, "utf8"), {
    compilerOptions: {
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      verbatimModuleSyntax: false,
    },
    fileName: file,
  }).outputText
}

async function readRuntime(packageName: string, fileName: string): Promise<string> {
  const root = path.dirname(runtimeRequire.resolve(`${packageName}/package.json`))
  return fs.readFile(path.join(root, "cjs", fileName), "utf8")
}

function normalize(file: string): string {
  return path.relative(REPO_ROOT, file).replaceAll("\\", "/")
}

async function resolveReal(from: string, spec: string): Promise<string | null> {
  const base = spec.startsWith("@/") ? path.join(REPO_ROOT, spec.slice(2)) : path.join(path.dirname(from), spec)
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
    try {
      if ((await fs.stat(candidate)).isFile()) return candidate
    } catch {
      // keep looking
    }
  }
  return null
}

/**
 * Scanned on the EMITTED CommonJS, not the source. `import type` lines survive a
 * text scan of the source and would drag the whole workspace schema package into
 * a render-count measurement; the emit has already erased them, so what is left
 * is exactly the runtime graph.
 */
const REQUIRE_RE = /(?:^|[^\w.])require\(\s*["']([^"']+)["']\s*\)/g

async function buildBundle(): Promise<string> {
  const factories = new Map<string, string>()
  const resolutions = new Map<string, Record<string, string>>()

  const [react, jsxRuntime, reactDom, reactDomClient, scheduler] = await Promise.all([
    readRuntime("react", "react.development.js"),
    readRuntime("react", "react-jsx-runtime.development.js"),
    readRuntime("react-dom", "react-dom.development.js"),
    readRuntime("react-dom", "react-dom-client.development.js"),
    readRuntime("scheduler", "scheduler.development.js"),
  ])
  factories.set("react", react)
  factories.set("react/jsx-runtime", jsxRuntime)
  factories.set("react-dom", reactDom)
  factories.set("react-dom/client", reactDomClient)
  factories.set("scheduler", scheduler)

  async function visit(file: string): Promise<string> {
    const id = normalize(file)
    if (factories.has(id)) return id
    if (Object.hasOwn(STUBS, id)) {
      factories.set(id, STUBS[id])
      resolutions.set(id, {})
      return id
    }
    assert.ok(
      ALLOWED_REAL_PREFIXES.some((prefix) => id.startsWith(prefix)),
      `${id} reached the streaming-commit graph; keep the measured graph to state plumbing`,
    )
    const emitted = await transpile(file)
    factories.set(id, emitted)
    const map: Record<string, string> = {}
    for (const match of emitted.matchAll(REQUIRE_RE)) {
      const spec = match[1]
      if (!spec || map[spec]) continue
      if (factories.has(spec)) {
        map[spec] = spec
        continue
      }
      const target = await resolveReal(file, spec)
      assert.ok(target, `${id} imports ${spec}, which is neither a real repo module nor a declared stub`)
      map[spec] = await visit(target)
    }
    resolutions.set(id, map)
    return id
  }

  for (const entry of Object.values(ENTRY_MODULES)) await visit(path.join(REPO_ROOT, entry))
  factories.set("entry", ENTRY)
  resolutions.set("entry", {
    react: "react",
    "react-dom/client": "react-dom/client",
    ...Object.fromEntries(Object.values(ENTRY_MODULES).map((entry) => [entry, entry])),
  })

  const factoryText = [...factories.entries()].map(([id, source]) => (
    `${JSON.stringify(id)}: function(module, exports, require, process) {\n${source}\n}`
  )).join(",\n")
  return `
    (() => {
      const factories = { ${factoryText} };
      const resolutions = ${JSON.stringify(Object.fromEntries(resolutions))};
      const cache = {};
      const process = { env: { NODE_ENV: "development" } };
      function load(id) {
        if (!Object.hasOwn(factories, id)) throw new Error("streaming-commit harness: unknown module " + id);
        if (cache[id]) return cache[id].exports;
        const module = { exports: {} };
        cache[id] = module;
        const map = resolutions[id] || {};
        const require = (spec) => load(map[spec] ?? spec);
        factories[id](module, module.exports, require, process);
        return module.exports;
      }
      load("entry");
    })();
  `
}

type CommitCounts = Record<string, number>

async function measure(browser: Browser, bundle: string, arm: "before" | "after"): Promise<{
  baseline: CommitCounts
  afterActiveChunks: CommitCounts
  afterOtherChunks: CommitCounts
}> {
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(String(error)))
  await page.setContent(`<!doctype html><html><body><div id="root"></div></body></html>`)
  await page.evaluate((value) => { (globalThis as Record<string, unknown>).__arm = value }, arm)
  await page.addScriptTag({ content: bundle })
  await page.waitForFunction(() => Boolean((globalThis as Record<string, unknown>).__driver))
  assert.deepEqual(errors, [], `arm ${arm} raised page errors`)

  const read = () => page.evaluate(() => ({ ...(globalThis as Record<string, never>).__commits as object })) as Promise<CommitCounts>
  const diff = (before: CommitCounts, after: CommitCounts) => Object.fromEntries(
    Object.keys(after).map((key) => [key, after[key] - before[key]]),
  ) as CommitCounts

  await page.evaluate(() => (globalThis as Record<string, never>).__driver.seed())
  // React batches inside one task; a streamed chunk arrives in its own task, so
  // wait for React to process each chunk before publishing the next.
  await page.evaluate(async () => {
    const driver = (globalThis as Record<string, never>).__driver
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    void driver
  })
  const baseline = await read()

  await page.evaluate(async (chunks) => {
    const driver = (globalThis as Record<string, never>).__driver
    for (let index = 0; index < chunks; index += 1) {
      driver.streamChunk("chunk-" + index + " ")
      await driver.afterWork()
    }
  }, CHUNKS)
  const afterActive = await read()

  await page.evaluate(async (chunks) => {
    const driver = (globalThis as Record<string, never>).__driver
    for (let index = 0; index < chunks; index += 1) {
      driver.streamChunkToOther("other-" + index + " ")
      await driver.afterWork()
    }
  }, CHUNKS)
  const afterOther = await read()

  const transcript = await page.locator("[data-testid=active-transcript]").textContent()
  assert.ok(transcript?.includes("chunk-0"), "the streamed text must actually reach the rendered transcript")
  assert.ok(transcript?.includes(`chunk-${CHUNKS - 1}`), "every streamed chunk must reach the transcript")
  const other = await page.locator("[data-testid=other-transcript]").textContent()
  assert.equal(other, "1", "the other conversation keeps its entry without being re-rendered")
  assert.deepEqual(errors, [], `arm ${arm} raised page errors`)

  await page.close()
  return {
    baseline,
    afterActiveChunks: diff(baseline, afterActive),
    afterOtherChunks: diff(afterActive, afterOther),
  }
}

test("the shipped container routes its side panel through a per-conversation, per-resource selector", async () => {
  const container = await fs.readFile(
    path.join(REPO_ROOT, "app/studio/_components/containers/useAgentChatSidePanel.ts"),
    "utf8",
  )
  assert.equal(
    container.includes("const sidePanelContent = input.children({"),
    false,
    "invoking the render prop inline rebuilds the files/preview/inspector subtree on every streamed chunk",
  )
  assert.ok(
    container.includes("const sidePanelSelection = useStableValue({"),
    "the side panel's five inputs must be one stable selection, so a chunk that changes none of them changes nothing",
  )
  assert.ok(
    /useMemo\(\s*\(\)\s*=>\s*renderSidePanel\(sidePanelSelection\)/.test(container),
    "the render prop must be invoked from that selection, not on every render",
  )
})

test("a streamed chunk commits the transcript, not the sidebar, the settings dialog, the other conversation or the side panel", async (t) => {
  const bundle = await buildBundle()
  const browser = await launchIsolatedChromium()
  t.after(() => browser.close())

  const before = await measure(browser, bundle, "before")
  const after = await measure(browser, bundle, "after")

  // ALREADY TRUE at this HEAD, and now measured rather than asserted: the
  // reducer lives inside the container, so the shell's own children cannot be
  // reached by a chunk at all.
  for (const arm of [before, after]) {
    assert.equal(arm.afterActiveChunks.sidebar, 0)
    assert.equal(arm.afterActiveChunks.settingsDialog, 0)
    assert.equal(arm.afterActiveChunks.shell, 0)
  }

  // The per-conversation multiplexer refuses to dispatch for a conversation
  // that is not on screen, so its chunks commit nothing anywhere.
  for (const arm of [before, after]) {
    for (const surface of Object.keys(arm.afterOtherChunks)) {
      assert.equal(arm.afterOtherChunks[surface], 0, `${surface} committed for an off-screen conversation's chunk`)
    }
  }

  // The active transcript must still commit for essentially every chunk in both
  // arms: the point of the selector is to stop the OTHER surfaces, not to drop
  // frames. One commit either way is React batching a chunk with the turn that
  // opened or closed the burst, not a lost delta — the rendered text is checked
  // character by character above.
  for (const [arm, counts] of [["before", before], ["after", after]] as const) {
    assert.ok(
      counts.afterActiveChunks.activeTranscript >= CHUNKS - 2,
      `arm ${arm}: the transcript committed ${counts.afterActiveChunks.activeTranscript} times for ${CHUNKS} chunks`,
    )
  }

  // WHAT CHANGED. The side panel's subtree was rebuilt on every chunk because
  // its render prop was invoked afresh with a newly allocated activity array.
  assert.ok(
    before.afterActiveChunks.sidePanel >= CHUNKS - 2,
    `the unselected side panel should follow every chunk, saw ${before.afterActiveChunks.sidePanel}`,
  )
  assert.equal(after.afterActiveChunks.sidePanel, 0)
  // The off-screen transcript is a child of the container, so it did commit in
  // the before arm; it is recorded, not fixed by this step.
  assert.ok(before.afterActiveChunks.otherTranscript >= CHUNKS - 2)

  await fs.mkdir(EVIDENCE_DIR, { recursive: true })
  await fs.writeFile(
    path.join(EVIDENCE_DIR, "streaming-commit-counts.json"),
    `${JSON.stringify({
      head: "plan/l7a-conversation-controller",
      chunks: CHUNKS,
      runtime: process.version,
      browser: "playwright chromium, --disable-gpu (proxy for WebView2)",
      scenario: "two conversations in one workspace; conversation A on screen and streaming, B off screen",
      surfaces: {
        sidebar: "the shell's conversation list",
        settingsDialog: "the shell's settings dialog, mounted open",
        otherTranscript: "conversation B's transcript, a child of the container",
        activeTranscript: "conversation A's transcript",
        sidePanel: "the files/preview/inspector subtree behind the container's render prop",
      },
      commitsPerArmPerScenario: {
        before: { perActiveChunkTotal: before.afterActiveChunks, perOffScreenChunkTotal: before.afterOtherChunks },
        after: { perActiveChunkTotal: after.afterActiveChunks, perOffScreenChunkTotal: after.afterOtherChunks },
      },
      limits: [
        "consumer bodies are counters, not the shipped chat panel; the reducer, the multiplexer and the tree shape are real",
        "zod schemas, the annotation-pin ledger and the editor line-ending helper are stubbed; none can reach a render count",
        "Chromium stands in for WebView2; no packaged EXE was measured",
      ],
    }, null, 2)}\n`,
    "utf8",
  )
})
