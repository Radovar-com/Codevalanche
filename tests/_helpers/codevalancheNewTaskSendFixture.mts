import { after, type TestContext } from "node:test"
import { chromium, type Browser, type Page } from "@playwright/test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "./codevalancheChromiumComponentBundle.mts"
import { CODEVALANCHE_STUDIO_PANES_DYNAMIC_STUB } from "./codevalancheStudioPanesFixture.mts"

/**
 * WHERE A MESSAGE GOES WHEN "+" IS PRESSED WHILE AGENTS WORK.
 *
 * Everything between "+" and the run request is the product's: the sidebar's
 * "+", the client bootstrap, the Shell, the conversation owner, the chat with
 * its composer and its admission. The test is the engine and the router. As in
 * the app, the page has six connections, a working conversation holds one of
 * them for its answer, and a route change is committed only after its read.
 */

type Ask = { url: string; method: string; body: any; answered: boolean }
type Probe = {
  asks: Ask[]
  runs: { conversationId: string; prompt: string; key: string; body: any
    /** One more event of this run, as the engine streams it. */
    write: (kind: string, payload: unknown) => void
    /** The engine confirms these files: the event, and from then on the run's row in its list. */
    confirm: (files: { id: string; batchId: string }[]) => void
    finish: () => void }[]
  created: string[]
  slots: number
  hold: Record<string, boolean>
  release: (kind: string, options?: { fail?: boolean; last?: boolean; first?: boolean }) => number
  held: (kind: string) => number
  pushes: string[]
  toasts: string[]
  /** Resolves once the page has nothing left to do that a test could still see. */
  settled: () => Promise<void>
}
declare global { interface Window { probe: Probe; __ready?: boolean } }

const entry = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { CodevalancheStudioClientBootstrap } from "@/app/studio/_components/boot/CodevalancheStudioClientBootstrap";
  import { StudioReadFailure } from "@/app/studio/_components/boot/codevalancheStudioReadRecovery";
  import { TooltipProvider } from "@/components/ui/tooltip";
  import { windowRunState as replay } from "@/tests/_helpers/windowRunStates";
  import { writeStoredAppModelPreference } from "@/app/studio/_components/containers/studioComposerDraftStorage";
  import { bindStudioFeedbackToastListener } from "@/app/_components/studioFeedbackToast";

  window.codevalancheDesktop = { enabled: true, source: "local-sidecar", platform: "windows" };
  const date = "2026-12-23T00:00:00.000Z";
  const model = { connectionId: "codex-fixture", driverId: "codex", modelId: "gpt-6.1-terra", harnessId: "codex" };
  const models = [["gpt-6.1-terra", "GPT 6.1 Terra"], ["gpt-6.1-luna", "GPT 6.1 Luna"]].map(([modelId, label], at) => ({ id: "codex:" + modelId, label, provider: "codex", providerId: "codex", providerStatus: "ready", isDefault: at === 0,
    modelChoice: { ...model, modelId }, harnessAvailability: [{ harnessId: "codex", executable: true, ready: true }] }));
  models.push({ id: "claude:opus", label: "Opus of another agent", provider: "claude", providerId: "claude", providerStatus: "ready", isDefault: false,
    modelChoice: { connectionId: "claude-fixture", driverId: "claude", modelId: "opus", harnessId: "claude-code" }, harnessAvailability: [{ harnessId: "claude-code", executable: true, ready: true }] });
  const workspace = id => ({ id, tenantId: "tenant", ownerId: "user", name: id, slug: id, rootDir: "C:/fixture/" + id, templateId: "general_code_project", createdAt: date, updatedAt: date });
  const workspaces = [workspace("project-a"), workspace("project-b"), ...(window.__emptyProject || window.__firstStart ? [workspace("project-c")] : []), ...(window.__noTasksHome ? [] : [{ ...workspace("tasks"), reservedRole: "tasks_home" }])];
  const rows = { "project-a": [["old", "Old conversation"], ["other", "Other conversation"]], "project-b": [["b-old", "B conversation"]], "project-c": window.__firstStart ? [["first", "New conversation"]] : [], tasks: [["task-old", "Old task"]] };
  const summary = (workspaceId, [id, title]) => ({ id, workspaceId, title, titleSource: window.__noTasksHome && id.startsWith("made-") && !probe.runs.some(run => run.conversationId === id) ? "default" : "user", pinned: false, archived: false, readAt: date, lastActivityId: null, lastActivityOrder: null, createdAt: date, updatedAt: date });
  const report = (workspaceId, id) => ({ workspaceId, workspaceName: workspaceId, templateId: "general_code_project", readinessStatus: "ready", promptPresets: [], generatedAt: date, goals: [],
    ...(id === "first" && window.__firstStart.own ? { modelPreference: { modelChoice: models.find(row => row.id === window.__firstStart.own).modelChoice, reasoningEffort: null } } : {}),
    entries: id === "draft-new" || id === "first" ? [] : [{ id: id + "-user", kind: "user", title: "Owner", body: "First words of " + id, relatedId: "run-" + id + "-0", status: "success", changedPaths: [], changedFiles: [], changedFileDiffs: [], createdAt: date },
      { id: id + "-answer", kind: "agent", title: "Assistant", body: "Earlier answer in " + id, relatedId: "run-" + id + "-0", status: "success", changedPaths: [], changedFiles: [], changedFileDiffs: [], createdAt: date }], entryTotal: id === "draft-new" || id === "first" ? 0 : 2 });

  // The page's own short timers. Longer ones are clocks and refreshes, not the consequence of a key or an answer.
  const short = new Map(), later = window.setTimeout.bind(window), never = window.clearTimeout.bind(window);
  let ended = () => {}, ran = new Set();
  const done = id => { if (short.delete(id)) ended(); };
  window.setTimeout = (run, ms = 0, ...rest) => {
    const id = later((...given) => { ran.add(String(run)); try { return typeof run === "function" ? run(...given) : undefined; } finally { done(id); } }, ms, ...rest);
    if (!(ms > 1000)) short.set(id, { ms, run: String(run) });
    return id;
  };
  window.clearTimeout = id => { never(id); done(id); };

  const gates = {};
  const probe = window.probe = { asks: [], runs: [], created: [], slots: 0, hold: {}, pushes: [], toasts: [],
    held: kind => (gates[kind] ?? []).length,
    release(kind, options = {}) { const waiting = gates[kind] ?? []; const taken = options.first ? waiting.splice(0, 1) : options.last ? waiting.splice(-1) : waiting.splice(0); for (const go of taken) go(options.fail === true); return taken.length; } };
  // What a test can see. Unanswered reads count only while nothing holds them.
  // The same read asked again is a clock's refresh: with a run live and the page's one-second clock on, one falls in every turn.
  const asked = () => probe.asks.filter(ask => (ask.method ?? "GET") !== "GET").length + new Set(probe.asks.map(ask => ask.url)).size;
  const seen = () => JSON.stringify([asked(), probe.runs.length, probe.created.length, location.search,
    document.querySelector("[data-codevalanche-chat-conversation]")?.dataset.codevalancheChatConversation,
    [...document.querySelectorAll("textarea")].map(box => [box.value, box.disabled, Boolean(box.closest("[inert]"))])]);
  const moving = () => probe.asks.filter(ask => !ask.answered).length - waiting.length - Object.values(gates).reduce((sum, held) => sum + held.length, 0);
  const idle = () => new Promise(go => requestAnimationFrame(() => requestAnimationFrame(() => requestIdleCallback(() => go()))));
  probe.settled = async () => {
    // One turn: every short timer already set has run, every answer on its way has arrived and has been drawn.
    // It is over when a whole turn changed nothing, and the only timers left are clocks: they have already
    // run since the question was asked, and set themselves again. A bare sleep always counts.
    const from = performance.now(), clock = timer => ran.has(timer.run) && !timer.run.includes("[native code]");
    ran = new Set();
    for (;;) {
      if (performance.now() - from > 45000) throw new Error("the page never settles: timers of " + [...short.values()].map(timer => timer.ms + " ms " + timer.run.slice(0, 80)) + ", " + moving() + " answers on their way, " + seen());
      const before = seen(), pending = [...short.keys()];
      while (pending.some(id => short.has(id))) await new Promise(go => { ended = go; });
      await idle();
      while (moving() > 0) await idle();
      await idle();
      if (seen() === before && [...short.values()].every(clock)) return;
    }
  };
  bindStudioFeedbackToastListener(toast => { probe.toasts.push(toast.message); });
  // Holds a read of this kind until the test lets it go; resolves to true when it must fail.
  const gate = kind => probe.hold[kind] ? new Promise(done => (gates[kind] ??= []).push(done)) : Promise.resolve(false);

  // The browser's six connections: the seventh request waits until one is free.
  const waiting = [];
  const take = signal => new Promise((resolve, reject) => {
    const start = () => { probe.slots++; let given = false; resolve(() => { if (given) return; given = true; probe.slots--; waiting.shift()?.(); }); };
    if (probe.slots < 6) { start(); return; }
    waiting.push(start);
    signal?.addEventListener("abort", () => { const at = waiting.indexOf(start); if (at >= 0) { waiting.splice(at, 1); reject(new DOMException("Aborted", "AbortError")); } });
  });

  const json = (body, status = 200) => Response.json(body, { status });
  const stream = (free, signal, start) => {
    signal?.addEventListener("abort", free);
    return new Response(new ReadableStream({ start, cancel: free }), { headers: { "content-type": "text/event-stream" } });
  };
  function runStream(run, body, free, signal) {
    const runId = "run-" + probe.runs.length;
    const conversationId = body.workspace.conversationId;
    const record = (seq, kind, payload) => ({ v: 1, runId, seq, ts: new Date().toISOString(), kind, payloadV: 1, payload });
    const tool = { toolCallId: "external", capabilityId: "external_agent.run", providerId: "external-agent" };
    const started = record(1, "run.started", { actor: { id: "user", kind: "local_user" }, workspace: body.workspace, engine: body.engine, permissionSnapshot: [], runtimeContractVersion: 1,
      nativeRunBinding: { generation: "d3dd392b-c78d-4c01-b5ff-d72908b87209", operationId: "op-" + runId, journalLogId: "log-" + runId, runId, tenantId: "tenant", userId: "user", workspaceId: body.workspace.id,
        conversationId, origin: "studio", admissionRequestId: body.admissionKey, requestSha256: "a".repeat(64) } });
    const live = [started, record(2, "tool.requested", { ...tool, cancelPolicy: "boundary_only", input: { prompt: body.acceptedPrompt } }), record(3, "tool.started", tool)];
    const receipt = { ok: true, runId, requestId: "send-" + runId, incidentId: body.incidentId, state: replay([started]), stateSeq: 1, decisionVersion: 1,
      receipt: { received: true, runId, admissionKey: body.admissionKey, workspaceId: body.workspace.id, conversationId } };
    const nl = String.fromCharCode(10), frame = (kind, data) => "event: " + kind + nl + "data: " + JSON.stringify(data) + nl + nl;
    return stream(free, signal, controller => {
      const put = text => controller.enqueue(new TextEncoder().encode(text));
      put(frame("send_receipt", receipt) + live.map(item => frame("agent_event", item)).join(""));
      run.write = (kind, payload) => { live.push(record(live.length + 1, kind, payload)); put(frame("agent_event", live.at(-1))); };
      run.confirm = files => {
        run.confirmed = files; run.listed = true;
        run.write("evidence.added", { ...tool, kind: "artifact", content: JSON.stringify({ format: "codevalanche.native_attachments.delivered.v1", count: files.length, totalBytes: 5, files: files.map(file => ({ fileName: file.id, mimeType: "text/plain", sizeBytes: 5, kind: "document" })) }) });
      };
      run.finish = () => {
        run.write("tool.completed", { ...tool, output: { text: "Done" } });
        run.write("run.finished", { reason: "completed" });
        run.ended = run.listed = true;
        put(frame("final_response", { ok: true, requestId: "send-" + runId, runId, headSeq: live.length, state: replay(live), nativeTerminalOutcome: "succeeded", finalText: "Done" }));
        controller.close();
      };
      run.row = () => ({ runId, workspaceId: body.workspace.id, workspaceRoot: body.workspace.rootRef?.replace(/^local:/, "") ?? null, workspaceRootRef: body.workspace.rootRef ?? null, conversationId, status: run.ended ? "finished" : "running", nativeRunStatus: run.ended ? "finished" : "running",
        summary: "", eventCount: live.length, lastSeq: live.length, lastTs: live.at(-1).ts, ...(run.confirmed ? { confirmedAttachments: run.confirmed } : {}) });
    });
  }

  // As the browser's: a request given up rejects at once with the reason, while the engine goes on with what it was sent.
  window.fetch = (input, init = {}) => {
    const signal = init.signal, answer = serve(input, init);
    if (!signal) return answer;
    const givenUp = new Promise((_, reject) => { if (signal.aborted) reject(signal.reason); else signal.addEventListener("abort", () => reject(signal.reason), { once: true }); });
    answer.catch(() => {}); givenUp.catch(() => {});
    return Promise.race([givenUp, answer]);
  };
  const serve = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href), method = (init.method ?? "GET").toUpperCase();
    let body = null; try { body = JSON.parse(init.body) } catch {}
    const ask = { url: url.pathname + url.search, method, body, answered: false };
    probe.asks.push(ask);
    const free = await take(init.signal).catch(error => { ask.answered = true; throw error; }); // Cancelled before it had a connection.
    let keeps = false;
    try {
      const path = url.pathname;
      if (path === "/api/codevalanche-desktop/agent/runs" && method === "POST") {
        if (await gate("run")) return json({ ok: false, error: "refused" }, 503);
        // Another run holds this conversation: the engine's own answer.
        if (probe.busy) return json({ requestId: body.id, ok: false, error: "codevalanche_desktop_conversation_queue_claim_active", reason: "conversation_run_already_running", holdingRunId: probe.busy }, 409);
        const run = { conversationId: body.workspace.conversationId, prompt: body.acceptedPrompt, key: body.admissionKey, body, watched: true };
        probe.runs.push(run);
        keeps = true;
        return runStream(run, body, () => { run.watched = false; free(); }, init.signal);
      }
      if (path.endsWith("/cancel") && await gate("cancel")) return json({ ok: false, error: "refused" }, 503);
      if (path.endsWith("/stream")) { keeps = true; return stream(free, init.signal, () => {}); }
      if (path === "/api/codevalanche/workspaces" && method === "POST") {
        if (await gate("space")) return json({ ok: false, error: "refused" }, 503);
        const made = { ...workspace("space-" + (workspaces.length + 1)), reservedRole: body.reservedRole };
        workspaces.push(made); rows[made.id] = [];
        return json({ ok: true, workspace: made });
      }
      const create = path.match(/^\\/api\\/codevalanche\\/workspaces\\/([^/]+)\\/conversations$/);
      if (create && method === "POST") {
        if (await gate("create")) return json({ ok: false, error: "refused" }, 503);
        const known = probe.created.find(row => row.key === body.idempotencyKey);
        const row = known ?? { key: body.idempotencyKey, id: "made-" + (probe.created.length + 1), workspaceId: create[1] };
        if (!known) { probe.created.push(row); rows[create[1]].unshift([row.id, "Made " + row.id]); }
        return json({ ok: true, conversation: { ...summary(create[1], [row.id, "Made " + row.id]), permissionMode: body.permissionMode } });
      }
      if (path.endsWith("/chat-attachments") && method === "POST" && await gate("upload")) return json({ ok: false, error: "refused" }, 503);
      if (path.endsWith("/chat-attachments") && method === "POST") return json({ ok: true, attachment: { id: "file-" + (probe.asks.indexOf(ask) + 1), batchId: body.batchId, fileName: body.fileName, mimeType: body.mimeType, sizeBytes: atob(body.contentBase64).length, kind: "document" } });
      if (path === "/api/codevalanche-desktop/models" && await gate("models")) return json({ ok: false, error: "refused" }, 503);
      if (path === "/api/codevalanche-desktop/models") return json({ ok: true, models, defaultModelId: models[0].id, connections: [], configuredConnectionInventory: { entries: [] } });
      if (path === "/api/codevalanche-desktop/permissions") {
        await gate("permissions");
        const profile = (id, native) => ({ id, label: id, description: id, allowed: true, native });
        return json({ ok: true, harnessId: url.searchParams.get("harnessId"), providerSupported: true,
          profiles: [profile(":read-only", { permissions: ":read-only" }), profile(":danger-full-access", { permissions: ":danger-full-access" })] });
      }
      if (window.__firstStart && path === "/api/codevalanche/auth/session") return json({ ok: true, session: { tenantId: "tenant", userId: "user" } });
      if (path === "/studio-boot") {
        const search = new URLSearchParams(url.search), id = search.get("conversationId");
        if (await gate(id === "draft-new" ? "draft" : "conversation")) return json({}, 500);
        return json({});
      }
      if (path === "/studio-route") { await gate("route"); return json({}); }
      if (path.endsWith("/conversation")) {
        const [, , , , workspaceId] = path.split("/"), id = url.searchParams.get("conversationId");
        await gate("conversation");
        return json({ ok: true, revision: "", slice: { selectedConversationId: id, selectedConversationArchived: false, conversationReport: report(workspaceId, id), agentLoopHistory: [], startProvenance: null } });
      }
      if (path === "/api/codevalanche-desktop/agent/runs") {
        const runs = probe.runs.flatMap(run => run.listed ? [run.row()] : []);
        await gate("history"); // What the engine read stays as it was when asked.
        return json({ ok: true, runs });
      }
      if (path.endsWith("/prompt-queue")) return json({ ok: true, snapshot: { workspaceId: path.split("/")[4], conversationId: body?.conversationId ?? url.searchParams.get("conversationId"), queueGeneration: "pqg_f1", sequence: 0, rows: [], claims: [], steering: [], dispatchPaused: false } });
      if (path.endsWith("/harness-turn")) return json({ ok: true, kept: false, running: false, runId: null });
      if (path.endsWith("/studio-ui-state") && method === "GET") await gate("saved");
      if (window.__firstStart && path === "/api/codevalanche/studio-ui-state") return json({ ok: true, studioUiState: { schemaVersion: 1, tenantId: "tenant", userId: "user", updatedAt: date, rendererPreferences: {},
        lastModelPreference: window.__firstStart.last ? { modelId: window.__firstStart.last, reasoningEffort: null } : null } });
      if (window.__firstStart?.draft && path.endsWith("/studio-ui-state") && method === "GET") return json({ ok: true, draftRevision: null, composerDrafts: { first: { body: "", mode: "chat", references: [],
        attachments: [], attachmentBatchId: "batch", reasoningEffort: null, updatedAt: date, modelId: window.__firstStart.draft } } });
      // A project with no saved draft: the engine still names the empty list and its revision.
      if (path.startsWith("/api/codevalanche/workspaces/") && path.endsWith("/studio-ui-state") && method === "GET") return json({ ok: true, composerDrafts: {}, draftRevision: null });
      if (path.endsWith("/studio-ui-state")) return json({ ok: true, state: { version: 1, lastModelPreference: { modelId: models[0].id, reasoningEffort: null }, workspaces: {}, composerDrafts: {} } });
      if (create) return json({ ok: true, conversations: rows[create[1]].map(row => summary(create[1], row)), total: rows[create[1]].length, archivedCount: 0 });
      return json({ ok: true, goals: [], activeGoal: null, entries: [], runs: [], presets: [], plan: [], requests: [], conversations: [], workspaces: [], state: null });
    } finally { ask.answered = true; if (!keeps) free(); }
  };

  window.__boot = async ({ searchParams, signal }) => {
    const answer = await window.fetch("/studio-boot?" + searchParams, { signal });
    if (!answer.ok) throw new StudioReadFailure(answer.status, "boot refused");
    // An address that names no conversation opens the project's first one, or New task when it has none.
    const id = searchParams.get("workspaceId"), conversationId = searchParams.get("conversationId") ?? rows[id][0]?.[0] ?? "draft-new";
    return { kind: "ready", props: { composerDraftStorageSubject: { tenantId: "tenant", userId: "user" }, workspaces, missingIdentity: null, initialTab: "preview", initialTabRequested: false, projectContext: null,
      selected: { workspace: workspace(id), tree: [], treeTruncated: false, selectedPath: null, selectedPathRequested: false, selectedFileContent: null, selectedFileUnsupported: null, previewSession: null,
        conversationReport: report(id, conversationId), conversationSummaries: rows[id].map(row => summary(id, row)), selectedConversationId: conversationId, selectedConversationArchived: false,
        agentLoopHistory: [], latestReviewCompare: null, latestWorkspaceSnapshotId: null, latestReviewRunId: null, workspaceDurability: null, intakeReport: null, projectHasConversations: true,
        startProvenance: null, activityLedgerReport: null, activityLedgerEnabled: true, studioModelPreference: null, previewInspectorEnabled: true } } };
  };

  if (!window.__firstStart) writeStoredAppModelPreference({ modelId: models[0].id, reasoningEffort: null });
  for (const kind of window.__firstStart?.hold ?? []) probe.hold[kind] = true;
  const home = window.__firstStart ? "/studio?workspaceId=project-c&conversationId=first" : "/studio?workspaceId=project-a&conversationId=old";
  history.replaceState({}, "", home);
  createRoot(document.getElementById("root")).render(<TooltipProvider><CodevalancheStudioClientBootstrap /></TooltipProvider>);
  window.__ready = true;
`

const navigation = `
  const React = require("react"); const { AppRouterContext } = require("next/dist/shared/lib/app-router-context.shared-runtime");
  const listeners = new Set(); let search = null, move = 0;
  const publish = next => { search = next; for (const listener of listeners) listener(); };
  // As Next's: a push reads the page it goes to, then moves the address and the params in one transition; a newer push replaces it.
  const push = async (href, replace) => {
    const mine = ++move; if (!replace) window.probe.pushes.push(href);
    await window.fetch("/studio-route?" + href.split("?")[1]);
    if (mine !== move) return;
    native.call(history, history.state, "", href); React.startTransition(() => publish(new URL(href, location.href).search));
  };
  const native = history.pushState;
  history.pushState = function (state, title, href) { native.call(history, state, title, href); const next = location.search; move++; setTimeout(() => React.startTransition(() => publish(next)), 0); };
  addEventListener("popstate", () => React.startTransition(() => publish(location.search)));
  const router = { push: href => void push(href), replace: href => void push(href, true), refresh() {}, back() { history.back() }, forward() { history.forward() }, prefetch() {} };
  exports.useSearchParams = () => { const [value, set] = React.useState(() => search ?? location.search);
    React.useEffect(() => { const listener = () => set(search); listeners.add(listener); listener(); return () => listeners.delete(listener); }, []);
    return React.useMemo(() => new URLSearchParams(value ?? location.search), [value]); };
  exports.useRouter = () => React.useContext(AppRouterContext) || router; exports.usePathname = () => "/studio"; exports.notFound = () => null;
`

const ui = "app/studio/_components/"
const nothing = (...names: string[]) => names.map(name => `exports.${name}=()=>null;`).join("")

let bundle: Promise<string> | undefined
let browser: Browser | undefined
after(async () => { await browser?.close() })

export function buildFixture() {
  return bundle ??= buildCodevalancheChromiumBundle({
    entry,
    stubsBySpec: {
      "next/navigation": navigation,
      "next/dynamic": CODEVALANCHE_STUDIO_PANES_DYNAMIC_STUB,
      "next/link": "const React=require('react');module.exports=React.forwardRef(({prefetch,scroll,replace,...p},ref)=>React.createElement('a',{...p,ref}));",
      "next/image": "const React=require('react');module.exports=p=>React.createElement('img',{alt:p.alt});",
      "lucide-react": CODEVALANCHE_ICON_STUB,
      qrcode: "module.exports={};",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/codevalanche/session/useCodevalancheSession": `const state={session:{tenantId:"tenant",userId:"user"},authorized:true,status:"authenticated",sessionGeneration:1,isLoading:false,error:null,errorKind:null};exports.useCodevalancheSession=()=>state;exports.useCodevalancheSessionSelector=select=>select(state);`,
      [ui + "boot/loadCodevalancheStudioBootstrap"]: "exports.loadCodevalancheStudioBootstrap=input=>window.__boot(input);",
      // Surfaces beside the conversation: not on the way from "+" to the run.
      ...Object.fromEntries([
        "CodevalancheStudioCommandPalette", "CodevalancheStudioArtifactsPane", "CodevalancheStudioGitChangesPanel", "CodevalancheStudioBrowserPanel",
        "CodevalancheStudioAndroidDevicePanel", "CodevalancheStudioIosDevicePane", "CodevalancheStudioPtyTerminalSurface", "CodevalancheStudioSettingsDialog",
        "CodevalancheStudioProjectWorkerPanel", "CodevalancheStudioSideChatPanel", "CodevalancheStudioCompanionMount", "CodevalancheSubscriptionRings", "CodevalancheStudioRunningWorkNotice",
      ].map(name => [ui + name, nothing(name)])),
    },
  })
}

/** `noTasksHome`: "New" in Tasks has to create a task before it can show one. `emptyProject`: project-c, with no conversation yet.
 * `firstStart`: the window opens on project-c's only conversation, with no message in it; `last` is the app's last model, `own` the conversation's, `draft` its saved draft's. */
export async function mount(t: TestContext, options: { noTasksHome?: boolean; emptyProject?: boolean; firstStart?: { last: string | null; own?: string; draft?: string; hold: string[] } } = {}) {
  const script = (options.noTasksHome ? "window.__noTasksHome = true;\n" : "") + (options.emptyProject ? "window.__emptyProject = true;\n" : "") + (options.firstStart ? `window.__firstStart = ${JSON.stringify(options.firstStart)};\n` : "") + await buildFixture()
  browser ??= await chromium.launch({ headless: true })
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  t.after(() => context.close())
  const page = await context.newPage()
  await page.route("**/codevalanche-mark-*.svg", route => route.fulfill({ contentType: "image/svg+xml", path: "public/codevalanche-mark.svg" }))
  return openCodevalancheChromiumBundle(t, script, { page, origin: "http://127.0.0.1:45117" })
}
