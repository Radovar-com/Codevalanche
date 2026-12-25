// P31 / P32: the data half of the update-and-rollback probe
// (codevalanche-update-rollback-windows-scenario.mjs, scenario F).
//
// The answers the probe expects are a LIST kept outside the profile it checks, and the previous build
// itself reads every object back by its id, through its own routes. A search for the text anywhere in
// the profile's files is not a check: the text may sit in the answers, in another conversation, in a
// removed draft, and numbers, states and empty values cannot be searched for at all.
//
// The list, one record per object, keyed by id:
//   projects       { "<project>": { name, modelId, reasoningEffort } }
//   conversations  { "<project>/<conversation>": { title, pinned, archived, modelId } }
//   messages       { "<project>/<conversation>": [{ id, role, body }] }          in reading order
//   drafts         { "<project>/<conversation>": { body, modelId, reasoningEffort, mode, references } }
//   settings       { ...the whole settings object }
// Missing, extra and changed all turn the check red. An answer that is an error is never "the same".

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import net from "node:net"
import operations from "../desktop/bridge/browser/operations.json" with { type: "json" }
import path from "node:path"
import { isDeepStrictEqual } from "node:util"

const EXPECTED_KINDS = ["projects", "conversations", "messages", "drafts", "settings"]
const RECEIPT = "profil-sintetic.json"
const TEST_PROFILE = path.join("creator-desktop-test", "live")
// Use the same read routes as Studio. Never guess a path when the contract changes.
function readRoute(id) {
  const operation = operations.operations.find(item => item.operationId === id)
  if (operation?.method !== "GET" || !/^\/api\//.test(operation.path)) throw new Error("Missing read route for " + id)
  return operation.path
}
const WORKSPACES = readRoute("projects.list")
const SETTINGS = readRoute("settings.read")
/** Exclude only the revision and the edit timestamp, which can change while a draft sits on screen. */
const DRAFT_FIELDS = ["body", "modelId", "reasoningEffort", "mode", "references"]
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const nullableText = (value) => value === null || typeof value === "string"

/** Always set up a new guest profile before the first window can open. */
export function prepareGuestProfile(folder) {
  mkdirSync(folder, { recursive: true })
  const providers = [{ providerId: "creator-local", enabled: true }]
  writeFileSync(path.join(folder, "settings.json"), JSON.stringify({
    schemaVersion: "1.0.0", providers, defaultModelId: null, companion: { enabled: false },
  }), { flag: "wx" })
}

export function checkGuestSettings(settings) {
  if (settings?.companion?.enabled !== false || !Array.isArray(settings.providers)
    || !settings.providers.some((p) => p?.providerId === "creator-local" && p.enabled === true)) {
    throw new Error("the guest profile did not preserve the local provider and disabled companion")
  }
}

/** Why a list cannot be used, or null. An empty list proves nothing, so it is refused. */
export function expectedListProblem(expected) {
  if (!isRecord(expected)) return "no expected list"
  if (EXPECTED_KINDS.some((kind) => !isRecord(expected[kind]))) return "a malformed expected list"
  if (!Object.keys(expected.settings).length) return "an expected list without settings"
  if (!["projects", "conversations", "drafts"].every((kind) => Object.keys(expected[kind] ?? {}).length)) return "an expected list without a project, a conversation and a draft"
  for (const [id, project] of Object.entries(expected.projects)) {
    if (!id || !isRecord(project) || typeof project.name !== "string" || !nullableText(project.modelId)
      || !nullableText(project.reasoningEffort)) return "an invalid project"
  }
  for (const [id, row] of Object.entries(expected.conversations)) {
    const [project, conversation, ...extra] = id.split("/")
    if (!Object.hasOwn(expected.projects, project) || !conversation || extra.length || !isRecord(row)
      || typeof row.title !== "string" || typeof row.pinned !== "boolean" || typeof row.archived !== "boolean"
      || !nullableText(row.modelId) || !Array.isArray(expected.messages[id])) return "a conversation without its project, state or messages"
  }
  for (const [id, messages] of Object.entries(expected.messages)) {
    if (!Object.hasOwn(expected.conversations, id) || messages.some((message) => !isRecord(message) || !message.id
      || !message.role || typeof message.body !== "string")
      || new Set(messages.map((message) => message.id)).size !== messages.length) return "an invalid message list"
  }
  for (const [id, draft] of Object.entries(expected.drafts)) {
    if (!Object.hasOwn(expected.conversations, id) || !isRecord(draft) || typeof draft.body !== "string"
      || !nullableText(draft.modelId) || !nullableText(draft.reasoningEffort)
      || typeof draft.mode !== "string" || !Array.isArray(draft.references)) return "an incomplete or misplaced draft"
  }
  return null
}

/** Resolve aliases and parent components before accepting an external answer file. */
export function assertExternalAnswers(profile, answers) {
  const outside = (from, to) => {
    const relative = path.relative(from, to)
    return path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)
  }
  if (!outside(profile, answers) || !outside(realpathSync(profile), realpathSync(answers))) {
    throw new Error("--expected must be outside the profile it describes")
  }
}

/** Every difference between the list and what the build read, named by kind, id and field. */
function profileDifferences(expected, actual) {
  const differences = []
  const compare = (want, got, at) => {
    if (isRecord(want) && isRecord(got)) {
      for (const key of new Set([...Object.keys(want), ...Object.keys(got)])) {
        if (!Object.hasOwn(got, key)) differences.push(`${at}/${key}: missing`)
        else if (!Object.hasOwn(want, key)) differences.push(`${at}/${key}: not expected`)
        else compare(want[key], got[key], `${at}/${key}`)
      }
    } else if (!isDeepStrictEqual(want, got)) {
      differences.push(`${at}: expected ${JSON.stringify(want)?.slice(0, 120)}, read ${JSON.stringify(got)?.slice(0, 120)}`)
    }
  }
  for (const kind of EXPECTED_KINDS) {
    if (expected[kind] === undefined) continue
    if (actual?.[kind] === undefined) differences.push(`${kind}: not read`)
    else compare(expected[kind], actual[kind], kind)
  }
  return differences
}

/**
 * The verdict on the profile. "unverified" (no usable list, or the build could not be read) is not a
 * pass: the caller fails the scenario on everything except "kept".
 */
export function profileVerdict({ expected, actual, readError }) {
  const unusable = expectedListProblem(expected)
  if (unusable) return { state: "unverified", problems: [`profile unverified: ${unusable}; pass --seed, --profile-generator or --profile with --expected`] }
  if (readError || !actual) return { state: "unverified", problems: [`profile unverified: the previous version could not read it (${readError ?? "nothing read"})`] }
  const differences = profileDifferences(expected, actual)
  return { state: differences.length ? "changed" : "kept", problems: differences.map((line) => `profile ${line}`) }
}

/** The list from the synthetic profile's receipt: its `seen` values, each at the id it belongs to. */
function expectedFromReceipt({ workspaceId, conversationId, seen }) {
  if (!workspaceId || !conversationId || seen?.projectListed !== true || seen?.taskListed !== true || !seen.taskModel) {
    throw new Error("the generator did not list the project and conversation with its model")
  }
  const conversation = `${workspaceId}/${conversationId}`
  return {
    projects: { [workspaceId]: { name: seen.projectName, modelId: seen.projectModel, reasoningEffort: seen.projectEffort } },
    conversations: { [conversation]: { title: seen.taskTitle, pinned: false, archived: false, modelId: seen.taskModel } },
    messages: { [conversation]: [] },
    drafts: { [conversation]: { body: seen.draftBody, modelId: seen.draftModel, reasoningEffort: null, mode: "chat", references: [] } },
  }
}

/** Moves the generator's receipt out of the profile, so no answer is left where the probe looks. */
export function takeReceipt(userData, destination) {
  const relative = path.relative(realpathSync(userData), realpathSync(path.dirname(destination)))
  if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep)) throw new Error("receipt must leave the profile")
  renameSync(path.join(userData, RECEIPT), destination)
  return expectedFromReceipt(JSON.parse(readFileSync(destination, "utf8")))
}

/**
 * Projects the app makes for itself (its Tasks project) are not in the list the probe wrote; the first
 * reading adds them, and only them, so that they too must come back unchanged.
 */
export function withAppOwnProjects(expected, firstReading) {
  const own = (firstReading.appOwnProjects ?? []).filter((id) => !Object.hasOwn(expected.projects, id))
  const of = (records) => Object.fromEntries(Object.entries(records ?? {}).filter(([id]) => own.includes(id.split("/")[0])))
  const list = { ...expected }
  for (const kind of ["projects", "conversations", "messages", "drafts"]) if (expected[kind]) list[kind] = { ...expected[kind], ...of(firstReading[kind]) }
  return list
}

/** Freeze only what was written and independently confirmed before the failed starts. */
export function checkedBaseline(expected, first) {
  const list = withAppOwnProjects(expected, first)
  const initial = profileVerdict({ expected: list, actual: first })
  if (initial.state !== "kept") throw new Error(`the previous version did not read back what was written: ${initial.problems.slice(0, 5).join("; ")}`)
  return list
}

// ----- P32: finished work stays finished -------------------------------------------------------------

const RUN_ENDED = new Set(["run.finished", "run.failed", "run.cancelled"])
const RUN_WORKS = new Set(["run.started", "tool.requested", "tool.started", "tool.provider_entered"])

function runEvents(text) {
  return String(text).split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line)).filter((event) => event.runId && event.kind)
}

/** The runs that had ended before, and what started again (or newly) without anybody asking. */
export function restartedWork(before, after) {
  const known = new Set(), ended = new Set(), seen = new Map(), restarted = new Set()
  const key = (event) => `${event.runId}#${event.seq}`
  for (const event of runEvents(before)) {
    known.add(event.runId)
    seen.set(key(event), true)
    if (RUN_ENDED.has(event.kind)) ended.add(event.runId)
  }
  for (const event of runEvents(after)) {
    if (seen.has(key(event)) || !RUN_WORKS.has(event.kind)) continue
    if (ended.has(event.runId) || !known.has(event.runId)) restarted.add(event.runId)
  }
  return { ended: [...ended], restarted: [...restarted] }
}

/** The agent journal of a profile, as text; empty when no agent ever worked in it. */
export function readRunJournal(userData) {
  return ["agent-events-v2", "agent-events"].map((leaf) => path.join(userData, leaf, "events.jsonl"))
    .filter((file) => existsSync(file)).map((file) => readFileSync(file, "utf8")).join("\n")
}

// ----- the build reads its own profile ---------------------------------------------------------------

/** A profile between the app's normal layout and its test mode's, where the projects folder is named differently. */
export function copyProfile(from, to, { fromTestMode = false, seedDataOnly = false } = {}) {
  const [source, target] = fromTestMode ? ["projects", ".creator-workspaces"] : [".creator-workspaces", "projects"]
  if (seedDataOnly) {
    // The seed writes only workspaces and settings. Each app must create its own journal
    // at its canonical path. A fresh destination also prevents a previous read from answering.
    mkdirSync(path.dirname(to), { recursive: true })
    mkdirSync(to)
    for (const [input, output] of [[source, target], ["settings.json", "settings.json"]]) {
      cpSync(path.join(from, input), path.join(to, output), { recursive: true, force: false, errorOnExist: true })
    }
    return
  }
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from)) {
    if (/^(webview2|logs?|control|crash|Crashpad|playlist-actions-.*|profil-sintetic\.json)$/iu.test(entry)) continue
    cpSync(path.join(from, entry), path.join(to, entry === source ? target : entry), { recursive: true })
  }
}

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, resolve) })
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** Opens a build in its own test mode on `appData` and hands `work` a function that calls its routes. */
async function withBuild({ exe, env, appData, start, stop }, work) {
  const port = await freePort()
  const runId = `update-rollback-${port}`
  const app = await start(exe, { ...env, APPDATA: appData }, `--test-mode --test-run-id=${runId} --test-cdp-port=${port}`)
  let socket
  try {
    let page, lastSeen = "no window answered"
    for (const end = Date.now() + 120_000; Date.now() < end && !page && !app.exited(); await sleep(500)) {
      const pages = await fetch(`http://127.0.0.1:${port}/json`).then((response) => response.json(), () => [])
      if (pages.length) lastSeen = pages.map((entry) => `${entry.type} ${entry.url}`).join(", ").slice(0, 300)
      page = pages.find((entry) => entry.type === "page" && entry.url.includes("/studio"))
    }
    if (!page) throw new Error(`the build showed no Studio window in 120 s (${app.exited() ? "it left by itself" : "it still ran"}; ${lastSeen})`)
    const control = path.join(appData, "creator-desktop-test", "control", "session.json")
    const identity = JSON.parse(readFileSync(control, "utf8"))
    if (identity.pid !== app.pid || identity.cdpPort !== port || identity.runId !== runId || identity.profile !== "creator-desktop-test") {
      throw new Error("the build did not confirm the requested test profile, process and port")
    }
    socket = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error("the window did not answer")) })
    const waiting = new Map()
    socket.onmessage = (message) => { const data = JSON.parse(message.data); waiting.get(data.id)?.(data); waiting.delete(data.id) }
    let last = 0
    const evaluate = (expression) => new Promise((resolve, reject) => {
      const id = ++last
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error("the window did not answer in 60 s")) }, 60_000)
      waiting.set(id, (answer) => { clearTimeout(timer); resolve(answer.result?.result?.value) })
      socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }))
    })
    /** One call to the build's own route. Anything but success throws: an error is never a value. */
    const call = async (method, url, body, headers = {}) => {
      const init = { method, cache: "no-store", headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) }
      const answer = await evaluate(`fetch(${JSON.stringify(url)}, ${JSON.stringify(init)}).then(async (r) => ({ status: r.status, text: await r.text() }), (e) => ({ status: 0, text: String(e) }))`)
      if (!answer || answer.status < 200 || answer.status > 299) throw new Error(`${method} ${url} -> ${answer?.status ?? "no answer"} ${String(answer?.text ?? "").slice(0, 200)}`)
      const value = JSON.parse(answer.text)
      if (value?.ok === false || value?.error) throw new Error(`${method} ${url} returned an error`)
      return value
    }
    // The boot page gives way to the Studio by itself; until then its routes are not there.
    let ready = false
    for (const end = Date.now() + 120_000; Date.now() < end && !ready; await sleep(500)) ready = await call("GET", WORKSPACES).then(() => true, () => false)
    if (!ready) throw new Error("the build did not list its projects in 120 s")
    return await work(call)
  } finally {
    socket?.close()
    await stop(app)
  }
}

async function readMessages(call, project, conversation) {
  const messages = []
  for (let before = 0, total = 1; before < total;) {
    const answer = await call("GET", `${WORKSPACES}/${project}/conversation?slice=1&conversationId=${conversation}&limit=80&before=${before}`)
    const { workspaceId, entries, entryTotal } = answer.slice?.conversationReport ?? {}
    if (answer.slice?.selectedConversationId !== conversation || workspaceId !== project) {
      throw new Error(`the reply was not for ${project}/${conversation}`)
    }
    if (!Array.isArray(entries) || !Number.isSafeInteger(entryTotal) || entryTotal < before + entries.length
      || (before > 0 && total !== entryTotal)) throw new Error(`conversation ${conversation} came back without a consistent message count`)
    if (!entries.length && entryTotal > before) throw new Error(`conversation ${conversation} stopped at ${before} of ${entryTotal} messages`)
    // The Rust projection publishes the entry kind and a namespaced message id.
    // Compare the entire projected id so a different kind of entry cannot satisfy the check.
    messages.unshift(...entries.map(({ id, kind, body, attachments }) => {
      if (!id || !kind || typeof body !== "string") throw new Error(`malformed entry for ${conversation}`)
      return { id, role: kind, body, ...(attachments?.length ? { attachments } : {}) }
    }))
    total = entryTotal
    before += entries.length
  }
  if (new Set(messages.map(({ id }) => id)).size !== messages.length) throw new Error(`conversation ${conversation} repeated a message`)
  return messages
}

/** Everything the list can name, read by id through the build's routes. */
export async function readThrough(call) {
  const read = { projects: {}, conversations: {}, messages: {}, drafts: {}, settings: {}, appOwnProjects: [] }
  for (const project of (await call("GET", WORKSPACES)).workspaces) {
    if (!project.id || Object.hasOwn(read.projects, project.id)) throw new Error("missing or duplicate project id")
    const { workspace, studioModelPreference: model } = await call("GET", `${WORKSPACES}/${project.id}`)
    if (workspace?.id !== project.id || workspace.name !== project.name) throw new Error(`the project answer was not for ${project.id}`)
    if (project.reservedRole) read.appOwnProjects.push(project.id)
    read.projects[project.id] = { name: project.name, modelId: model?.modelId ?? null, reasoningEffort: model?.reasoningEffort ?? null }
    for (const row of (await call("GET", `${WORKSPACES}/${project.id}/conversations?archived=include`)).conversations) {
      const key = `${project.id}/${row.id}`
      if (!row.id || Object.hasOwn(read.conversations, key)) throw new Error("missing or duplicate conversation id")
      read.conversations[key] = { title: row.title, pinned: row.pinned, archived: row.archived, modelId: row.modelId ?? null }
      read.messages[key] = await readMessages(call, project.id, row.id)
    }
    const { workspaceId, composerDrafts } = await call("GET", `${WORKSPACES}/${project.id}/studio-ui-state`)
    if (workspaceId !== project.id || !isRecord(composerDrafts)) throw new Error(`the draft answer was not for ${project.id}`)
    for (const [conversation, draft] of Object.entries(composerDrafts)) {
      const fields = [...DRAFT_FIELDS, ...["attachments", "removedAttachments", "unsentMessage", "executionContext", "modelChoice"].filter((field) => Object.hasOwn(draft, field))]
      read.drafts[`${project.id}/${conversation}`] = Object.fromEntries(fields.map((field) => [field, draft[field] ?? null]))
    }
  }
  read.settings = (await call("GET", SETTINGS)).settings
  return read
}

/** The build at `exe` reads a copy of the profile in `userData`; the copy's agent journal is returned too. */
export async function readProfileWithBuild({ exe, env, userData, workDir, start, stop, seedDataOnly = false }) {
  const appData = path.join(workDir, "appdata")
  const live = path.join(appData, TEST_PROFILE)
  copyProfile(userData, live, { seedDataOnly })
  const read = await withBuild({ exe, env, appData, start, stop }, readThrough)
  return { ...read, runJournal: readRunJournal(live) }
}

/**
 * The previous build makes the profile through its own routes, in `workDir`; then it is laid out in
 * `userData`. Keep the project roots in place and verify the build's first reading against the request.
 */
export async function seedProfileWithBuild({ exe, env, userData, workDir, start, stop, seedDataOnly = false }) {
  const appData = path.join(workDir, "appdata")
  const live = path.join(appData, TEST_PROFILE)
  prepareGuestProfile(live)
  const { expected, first } = await withBuild({ exe, env, appData, start, stop }, async (call) => {
    const written = { projects: {}, conversations: {}, messages: {}, drafts: {} }
    const project = async (folder, name, modelId, reasoningEffort) => {
      const rootDir = path.join(workDir, folder)
      mkdirSync(rootDir, { recursive: true })
      const { workspace } = await call("POST", WORKSPACES, { name, rootDir })
      await call("PATCH", `${WORKSPACES}/${workspace.id}`, { studioModelPreference: { modelId, reasoningEffort } })
      written.projects[workspace.id] = { name, modelId, reasoningEffort }
      return workspace.id
    }
    const conversation = async (owner, title, bodies, { pinned = false, archived = false, draft } = {}) => {
      const made = (await call("POST", `${WORKSPACES}/${owner}/conversations`, { title })).conversation.id
      const at = `${WORKSPACES}/${owner}/conversations/${made}`
      const messages = bodies.map((body, index) => ({ id: `${made}-m${index}`, role: "user", body }))
      for (let from = 0; from < messages.length; from += 20) {
        await call("POST", `${at}/messages`, { messages: messages.slice(from, from + 20).map((message, index) => ({ ...message, title: "Prompt", createdAt: new Date(Date.UTC(2026, 11, 20, 8, 0, from + index)).toISOString() })) })
      }
      const key = `${owner}/${made}`
      if (draft !== undefined) {
        const state = `${WORKSPACES}/${owner}/studio-ui-state`
        const { draftRevision } = await call("GET", `${state}?conversationId=${made}`)
        const composerDraft = { body: draft, modelId: "", reasoningEffort: null, mode: "chat", references: [] }
        await call("PATCH", state, { conversationId: made, expectedDraftRevision: draftRevision ?? null, composerDraft: { ...composerDraft, workspaceRevision: "", updatedAt: new Date().toISOString() } })
        written.drafts[key] = composerDraft
      }
      if (pinned) await call("PATCH", at, { pinned })
      if (archived) await call("PATCH", at, { archived })
      written.conversations[key] = { title, pinned, archived, modelId: null }
      written.messages[key] = messages.map((message) => ({ ...message, id: `message:${message.id}` }))
    }
    const one = await project("proiect-unu", "Proiect sintetic", "claude-opus-5-5", "high")
    const two = await project("proiect-doi", "Al doilea proiect", "claude-haiku-4-5", "medium")
    await conversation(one, "Task sintetic", ["Prima: ă î ș ț 🚀", "A doua, cu\nrând nou și \"ghilimele\""], { pinned: true, draft: "cuvinte nescrise încă: ă î ș ț 🚀" })
    await conversation(one, "Task arhivat", ["de păstrat"], { archived: true })
    await conversation(two, "Task lung", Array.from({ length: 400 }, (_, index) => `mesaj ${index}`), { draft: "altă ciornă" })
    const settings = await call("GET", SETTINGS)
    checkGuestSettings(settings.settings)
    settings.settings.terminal.cursorStyle = "underline"
    await call("PUT", SETTINGS, settings.settings, { "x-codevalanche-settings-revision": settings.revision })
    written.settings = settings.settings
    return { expected: written, first: await readThrough(call) }
  })
  const list = checkedBaseline(expected, first)
  checkGuestSettings(first.settings)
  copyProfile(live, userData, { fromTestMode: true, seedDataOnly })
  return list
}
