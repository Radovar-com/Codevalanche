// P31 (execuție 36): the pieces of the isolated Windows update-and-rollback probe
// (scripts/codevalanche-update-rollback-windows-scenario.mjs) that do not need a real app window.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  ASIDE,
  EXECUTOR,
  EXECUTOR_RECORD,
  JOURNAL,
  PAYLOAD_ORDER,
  REHEARSAL_UNINSTALL_KEY,
  STUB_EXECUTOR_SOURCE,
  assertIsolatedRoot,
  committedJournal,
  journalVersion,
  missingProfileFiles,
  ownerChanges,
  readerEnvironment,
  readJournal,
  realExecutorRun,
  rehearsalUninstallString,
  verdictFailure,
} from "../../scripts/codevalanche-update-rollback-windows-scenario.mjs"
import { assertExternalAnswers, checkedBaseline, checkGuestSettings, copyProfile, expectedListProblem, prepareGuestProfile, profileVerdict, readThrough, restartedWork, takeReceipt, withAppOwnProjects } from "../../scripts/codevalanche-update-rollback-profile.mjs"
import { parseRollbackJournal } from "../../scripts/codevalanche-tauri-install-rollback-scenarios.mjs"

test("only the Sandbox reader can retain its guest USERPROFILE and no other system fields", () => {
  const isolated = { APPDATA: "profile", LOCALAPPDATA: "local", HOME: "home", USERPROFILE: "home", TEMP: "tmp" }
  const guest = "C:\\Users\\WDAGUtilityAccount"
  const system = { USERNAME: "WDAGUtilityAccount", USERPROFILE: guest, LOCALAPPDATA: guest + "\\AppData\\Local", EXTRA: "not inherited" }
  for (const field of ["USERNAME", "USERPROFILE", "LOCALAPPDATA"]) {
    assert.equal(readerEnvironment(isolated, { ...system, [field]: "other" }, true), isolated)
  }
  assert.equal(readerEnvironment(isolated, system, false), isolated)
  assert.deepEqual(readerEnvironment(isolated, system, true), { ...isolated, USERPROFILE: guest })
  assert.equal(isolated.USERPROFILE, "home")
})

test("the guest starts with a local provider and its companion off, without overwriting an existing profile", () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "rollback-guest-"))
  try {
    prepareGuestProfile(folder)
    const settings = JSON.parse(readFileSync(path.join(folder, "settings.json"), "utf8"))
    checkGuestSettings(settings)
    assert.deepEqual(settings.providers, [{ providerId: "creator-local", enabled: true }])
    assert.equal(settings.defaultModelId, null)
    assert.equal(settings.companion.enabled, false)
    assert.throws(() => checkGuestSettings({ ...settings, companion: { enabled: true } }))
    assert.throws(() => checkGuestSettings({ ...settings, providers: [] }))
    assert.throws(() => checkGuestSettings({ ...settings, providers: undefined }))
    assert.throws(() => prepareGuestProfile(folder), /EEXIST/u)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test("the seed round trip preserves workspace bytes and settings without moving a journal or changing its source", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "rollback-seed-"))
  try {
    const seed = path.join(root, "seed")
    const normal = path.join(root, "normal")
    const reader = path.join(root, "reader")
    const files = ["settings.json", "projects/one/messages.json", "projects/one/draft/attachment.bin"]
    const bytes = [Buffer.from('{"defaultModelId":null}'), Buffer.from('["ă î ș ț 🚀"]'), Buffer.from([0, 1, 255])]
    mkdirSync(path.join(seed, "projects/one/draft"), { recursive: true })
    files.forEach((file, i) => writeFileSync(path.join(seed, file), bytes[i]))
    writeFileSync(path.join(seed, "durable.writer.lock"), "seed")
    copyProfile(seed, normal, { fromTestMode: true, seedDataOnly: true })
    assert.equal(existsSync(path.join(normal, "durable.writer.lock")), false)
    writeFileSync(path.join(normal, "durable.writer.lock"), "normal")
    copyProfile(normal, reader, { seedDataOnly: true })
    assert.equal(existsSync(path.join(reader, "durable.writer.lock")), false)
    assert.throws(() => copyProfile(normal, reader, { seedDataOnly: true }), /EEXIST/u)
    assert.throws(() => copyProfile(seed, normal, { fromTestMode: true, seedDataOnly: true }), /EEXIST/u)
    for (const [i, file] of files.entries()) {
      assert.deepEqual(readFileSync(path.join(seed, file)), bytes[i])
      assert.deepEqual(readFileSync(path.join(normal, file.replace("projects/", ".creator-workspaces/"))), bytes[i])
      assert.deepEqual(readFileSync(path.join(reader, file)), bytes[i])
    }
    assert.equal(readFileSync(path.join(seed, "durable.writer.lock"), "utf8"), "seed")
    assert.equal(readFileSync(path.join(normal, "durable.writer.lock"), "utf8"), "normal")
    const full = path.join(root, "full")
    copyProfile(normal, full)
    assert.equal(readFileSync(path.join(full, "durable.writer.lock"), "utf8"), "normal")
    assert.throws(() => copyProfile(root, path.join(root, "missing"), { seedDataOnly: true }), /ENOENT/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("the rollback inventory catches losses even when a later launch recreates files", () => {
  const files = ["settings.json", "durable.writer.lock", "events.jsonl"]
  const snapshots = [files, files, files, files]
  assert.deepEqual(missingProfileFiles(...snapshots), [])
  for (const stage of [1, 2, 3]) {
    const changed = snapshots.map((row, i) => i === stage ? row.slice(1) : row)
    assert.deepEqual(missingProfileFiles(...changed), ["settings.json"])
  }
  assert.deepEqual(missingProfileFiles([], files, [], files), files)
})

test("the probe journals versions the way the installer does", () => {
  assert.equal(journalVersion("1.1.78.2"), "1.1.78+2")
  assert.equal(journalVersion("1.1.79.0"), "1.1.79")
  assert.throws(() => journalVersion("1.1.78"))
})

test("the laid-out journal is a committed update for both readers, previous version kept", () => {
  const text = committedJournal({ from: "1.1.78+1", to: "1.1.78+2", mutex: "Local\\Codevalanche.Installer.probe.1" })
  const ours = readJournal(text)
  const rehearsal = parseRollbackJournal(text)
  for (const journal of [ours, rehearsal]) {
    assert.equal(journal.state, "committed")
    assert.equal(journal.from, "1.1.78+1")
    assert.equal(journal.to, "1.1.78+2")
    assert.equal(journal.mutex, "Local\\Codevalanche.Installer.probe.1")
  }
  // The new build's third launch reopens it exactly as update_boot_health.rs appends.
  assert.equal(readJournal(text + "boot-failure=first-paint:no_healthy_start\r\nboot-failed\r\narmed\r\n").state, "armed")
  assert.throws(() => committedJournal({ from: "", to: "1", mutex: "m" }), /from/u)
})

test("the probe refuses a root inside the reference profile, temp or install", () => {
  const env = { APPDATA: "C:\\Users\\o\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\o\\AppData\\Local", TEMP: "C:\\Users\\o\\AppData\\Local\\Temp", USERPROFILE: "C:\\Users\\o" }
  assert.throws(() => assertIsolatedRoot("C:\\Users\\o\\AppData\\Roaming\\x", env))
  assert.throws(() => assertIsolatedRoot("C:\\Users\\o\\AppData\\Local\\Programs\\Creator Desktop\\Codevalanche", env))
  assert.throws(() => assertIsolatedRoot("C:\\Users", env), "a root above the profile is refused too")
  assert.equal(assertIsolatedRoot("E:\\work\\fixtures\\36-d-actualizare", env), path.win32.resolve("E:\\work\\fixtures\\36-d-actualizare"))
})

test("scenario F is green only when every link of the chain was observed", () => {
  const good = {
    oldVersion: "1.1.78.1", unhealthyStartsBeforeThird: 2, thirdLaunchExitedByItself: true,
    executor: { args: "/S /ROLLBACK /R" }, journalText: "committed\r\nboot-failure=x:y\r\nboot-failed\r\narmed\r\nrolled-back\r\n",
    bootFailure: "x:y", failureRecorded: true, installedVersionAfter: "1.1.78.1", oldStartedAndStayed: true, profileFilesLost: [],
    profile: { state: "kept", problems: [] },
  }
  assert.deepEqual(verdictFailure(good), { ok: true, problems: [] })
  for (const [key, value] of Object.entries({ unhealthyStartsBeforeThird: 1, thirdLaunchExitedByItself: false, executor: null, bootFailure: "", failureRecorded: false, installedVersionAfter: "1.1.78.2", oldStartedAndStayed: false, profileFilesLost: ["settings.json"], profile: { state: "changed", problems: ["profile drafts"] } })) {
    assert.equal(verdictFailure({ ...good, [key]: value }).ok, false, `${key} broken must turn the scenario red`)
  }
})

const CONVERSATION = "cws_1/cwc_1"
const expectedProfile = () => ({
  projects: { cws_1: { name: "Proiect sintetic", modelId: "claude-opus-5-5", reasoningEffort: "high" } },
  conversations: { [CONVERSATION]: { title: "Task sintetic", pinned: true, archived: false, modelId: "m2" }, "cws_1/cwc_2": { title: "Alt task", pinned: false, archived: false, modelId: null } },
  messages: { [CONVERSATION]: [{ id: "m0", role: "user", body: "prima" }, { id: "m1", role: "user", body: "" }], "cws_1/cwc_2": [] },
  drafts: { [CONVERSATION]: { body: "cuvinte nescrise încă: ă î ș ț 🚀", modelId: "", reasoningEffort: null, mode: "chat", references: [] } },
  settings: { terminal: { cursorStyle: "underline", fontSize: 13 }, companion: { enabled: false } },
})
type Profile = ReturnType<typeof expectedProfile>

const greenFailure = {
  oldVersion: "1.1.78.1", unhealthyStartsBeforeThird: 2, thirdLaunchExitedByItself: true,
  executor: { args: "/S /ROLLBACK /R" }, journalText: "committed\r\nboot-failure=x:y\r\nboot-failed\r\narmed\r\nrolled-back\r\n",
  bootFailure: "x:y", failureRecorded: true, installedVersionAfter: "1.1.78.1", oldStartedAndStayed: true, profileFilesLost: [],
}

/** Scenario F's verdict when the previous version read `change(profile)` instead of the expected list. */
function verdictWhenRead(change: (read: Profile) => void) {
  const actual = expectedProfile()
  change(actual)
  return verdictFailure({ ...greenFailure, profile: profileVerdict({ expected: expectedProfile(), actual }) })
}

test("the synthetic profile counts as kept only when every value the person must see is still on disk", () => {
  const expected = expectedProfile()
  assert.deepEqual(profileVerdict({ expected, actual: expectedProfile() }), { state: "kept", problems: [] })
  const missing = expectedProfile()
  Reflect.deleteProperty(missing.drafts[CONVERSATION], "body")
  assert.deepEqual(profileVerdict({ expected, actual: missing }).problems, ["profile drafts/cws_1/cwc_1/body: missing"])
  assert.equal(verdictFailure({ ...greenFailure, profile: profileVerdict({ expected, actual: missing }) }).ok, false)
})

test("the profile counts as kept only when the previous version reads every object back, by id, with its exact value", () => {
  assert.deepEqual(verdictWhenRead(() => {}), { ok: true, problems: [] })
  const draft = expectedProfile().drafts[CONVERSATION]
  const broken: Record<string, (read: Profile) => void> = {
    "control 1: the draft is empty in the data": (read) => { read.drafts[CONVERSATION].body = "" },
    "control 2: the draft's text is only in another conversation": (read) => { read.drafts = { "cws_1/cwc_2": draft } as unknown as Profile["drafts"] },
    "the text sits in both, but the wrong one too": (read) => { Object.assign(read.drafts, { "cws_1/cwc_2": draft }) },
    "a number changed": (read) => { read.settings.terminal.fontSize = 14 },
    "a number became text": (read) => { Object.assign(read.settings.terminal, { fontSize: "13" }) },
    "a state changed": (read) => { read.conversations[CONVERSATION].pinned = false },
    "a model changed": (read) => { read.conversations[CONVERSATION].modelId = "m3" },
    "an empty value became another empty value": (read) => { Object.assign(read.drafts[CONVERSATION], { reasoningEffort: "" }) },
    "an empty message was filled": (read) => { read.messages[CONVERSATION][1].body = "x" },
    "messages in another order": (read) => { read.messages[CONVERSATION].reverse() },
    "a message is gone": (read) => { read.messages[CONVERSATION].pop() },
    "a conversation is gone": (read) => { Reflect.deleteProperty(read.conversations, "cws_1/cwc_2") },
    "a project too many": (read) => { Object.assign(read.projects, { cws_9: { name: "x", modelId: null, reasoningEffort: null } }) },
    "a whole kind was not read": (read) => { Reflect.deleteProperty(read, "settings") },
  }
  for (const [what, change] of Object.entries(broken)) assert.equal(verdictWhenRead(change).ok, false, what)
  assert.match(verdictWhenRead(broken["control 1: the draft is empty in the data"]).problems.join(), /drafts\/cws_1\/cwc_1\/body/u)
})

test("without a usable list, or when the previous version cannot read, the profile is unverified and the scenario is not green", () => {
  const actual = expectedProfile()
  for (const expected of [null, undefined, {}, [], { ...expectedProfile(), drafts: {} }]) {
    assert.ok(expectedListProblem(expected))
    const profile = profileVerdict({ expected, actual })
    assert.equal(profile.state, "unverified")
    assert.equal(verdictFailure({ ...greenFailure, profile }).ok, false)
  }
  const unread = profileVerdict({ expected: expectedProfile(), readError: "GET /x -> 500" })
  assert.equal(unread.state, "unverified")
  assert.equal(verdictFailure({ ...greenFailure, profile: unread }).ok, false)
  assert.equal(verdictFailure(greenFailure).ok, false, "a run that never checked the profile is not green")
  assert.equal(verdictFailure({ ...greenFailure, profile: { state: "changed", problems: [] } }).ok, false)
  for (const field of ["settings", "messages"]) {
    const expected = expectedProfile()
    Reflect.deleteProperty(expected, field)
    assert.equal(profileVerdict({ expected, actual }).state, "unverified")
  }
  for (const [index, field] of ["reasoningEffort", "modelId", "body", "role"].entries()) {
    const incomplete = expectedProfile()
    const target = [incomplete.projects.cws_1, incomplete.conversations[CONVERSATION], incomplete.drafts[CONVERSATION], incomplete.messages[CONVERSATION][0]][index]
    Reflect.deleteProperty(target, field)
    assert.equal(profileVerdict({ expected: incomplete, actual: incomplete }).state, "unverified")
  }
})

test("the first reading cannot redefine the answer or drop a category before the failed starts", () => {
  const expected = expectedProfile()
  assert.deepEqual(checkedBaseline(expected, expectedProfile()), expected)
  for (const kind of Object.keys(expected)) {
    const first = expectedProfile()
    Reflect.deleteProperty(first, kind)
    assert.throws(() => checkedBaseline(expected, first), /did not read back/u)
    assert.throws(() => checkedBaseline(first, first), /did not read back/u)
  }
  const first = expectedProfile()
  first.drafts[CONVERSATION].body = ""
  assert.throws(() => checkedBaseline(expected, { ...first, appOwnProjects: ["cws_1"] }), /drafts\/cws_1\/cwc_1\/body/u)
})

test("the generator's receipt leaves the profile, and its answers keep the id they belong to", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "cv-a10-receipt-"))
  try {
    const profile = path.join(root, "profile")
    mkdirSync(profile)
    const seen = { projectListed: true, taskListed: true, projectName: "P", projectModel: "m1", projectEffort: "high", taskTitle: "T", taskModel: "m2", draftBody: "ciornă", draftModel: "m2" }
    writeFileSync(path.join(profile, "profil-sintetic.json"), JSON.stringify({ workspaceId: "cws_1", conversationId: "cwc_1", seen }))
    assert.throws(() => takeReceipt(profile, path.join(profile, "..answer.json")), /leave the profile/u)
    const answer = path.join(root, "asteptat.json")
    const expected = { ...takeReceipt(profile, answer), settings: { terminal: { fontSize: 13 } } }
    assertExternalAnswers(profile, answer)
    writeFileSync(path.join(profile, "..answer.json"), "{}")
    assert.throws(() => assertExternalAnswers(profile, path.join(profile, "..answer.json")), /outside/u)
    assert.equal(existsSync(path.join(profile, "profil-sintetic.json")), false)
    assert.equal(expectedListProblem(expected), null)
    assert.equal(expected.drafts["cws_1/cwc_1"].body, "ciornă")
    assert.equal(expected.projects.cws_1.reasoningEffort, "high")
    assert.equal(expected.conversations[CONVERSATION].modelId, "m2")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("the previous version's reading goes by id, takes every page of messages and stops on an error", async () => {
  const entries = Array.from({ length: 170 }, (_, index) => ({ id: `message:m${index}`, kind: "user", body: `mesaj ${index}` }))
  const call = async (_method: string, url: string) => {
    const at = new URL(url, "http://app")
    const rest = at.pathname.replace("/api/codevalanche/workspaces", "")
    if (rest === "") return { workspaces: [{ id: "cws_1", name: "P", reservedRole: null }, { id: "cws_2", name: "Tasks", reservedRole: "tasks" }] }
    if (at.pathname.endsWith("/settings")) return { settings: { terminal: { fontSize: 13 } } }
    if (rest.endsWith("/conversations")) return { conversations: rest.startsWith("/cws_1") ? [{ id: "cwc_1", title: "T", pinned: false, archived: true }] : [] }
    if (rest.endsWith("/studio-ui-state")) return { workspaceId: rest.split("/")[1], composerDrafts: rest.startsWith("/cws_1") ? { cwc_1: { body: "", modelId: "", mode: "chat", references: [], updatedAt: "x" } } : {} }
    if (rest.endsWith("/conversation")) {
      const end = entries.length - Number(at.searchParams.get("before"))
      return { slice: { selectedConversationId: "cwc_1", conversationReport: { workspaceId: "cws_1", entries: entries.slice(Math.max(0, end - 80), end), entryTotal: entries.length } } }
    }
    return { workspace: { id: rest.slice(1), name: rest === "/cws_1" ? "P" : "Tasks" }, studioModelPreference: { modelId: "m", reasoningEffort: "low" } }
  }
  const read = await readThrough(call)
  assert.deepEqual(read.messages[CONVERSATION], entries.map(({ id, kind, body }) => ({ id, role: kind, body })))
  assert.deepEqual(read.drafts[CONVERSATION], { body: "", modelId: "", reasoningEffort: null, mode: "chat", references: [] })
  assert.deepEqual(read.appOwnProjects, ["cws_2"])
  await assert.rejects(readThrough(async (method: string, url: string) => {
    if (url.includes("before=80")) return { slice: { selectedConversationId: "cwc_1", conversationReport: { workspaceId: "cws_1", entries: entries.slice(0, 80), entryTotal: 160 } } }
    return call(method, url)
  }), /consistent message count/u)
  await assert.rejects(readThrough(async (method: string, url: string) => {
    if (url.includes("before=80")) return call(method, url.replace("before=80", "before=0"))
    return call(method, url)
  }), /repeated a message/u)
  await assert.rejects(readThrough(async (method: string, url: string) => {
    if (url.includes("before=80")) return { slice: { selectedConversationId: "cwc_2", conversationReport: { workspaceId: "cws_1", entries, entryTotal: 170 } } }
    return call(method, url)
  }), /not for cws_1\/cwc_1/u)
  await assert.rejects(readThrough(async (method: string, url: string) => {
    if (url.endsWith("/studio-ui-state")) return { workspaceId: "cws_other", composerDrafts: {} }
    return call(method, url)
  }), /draft answer was not for cws_1/u)
  const list = withAppOwnProjects({ projects: { cws_1: read.projects.cws_1 }, conversations: read.conversations }, read)
  assert.deepEqual(Object.keys(list.projects), ["cws_1", "cws_2"], "only the app's own project is added")
  await assert.rejects(readThrough(async (method: string, url: string) => {
    if (url.endsWith("/studio-ui-state")) throw new Error("GET drafts -> 500")
    return call(method, url)
  }), /500/u)
})

test("P32: a run that had ended must not work again, and a new one must not appear by itself", () => {
  const line = (runId: string, seq: number, kind: string) => JSON.stringify({ v: 1, runId, seq, kind })
  const before = [line("run_1", 1, "run.started"), line("run_1", 2, "run.finished"), line("run_2", 1, "run.started")].join("\n")
  assert.deepEqual(restartedWork(before, before), { ended: ["run_1"], restarted: [] })
  assert.deepEqual(restartedWork(before, `${before}\n${line("run_1", 3, "evidence.added")}\n${line("run_2", 2, "tool.started")}`).restarted, [], "late notes and unfinished work are not a restart")
  assert.deepEqual(restartedWork(before, `${before}\n${line("run_1", 3, "tool.started")}`).restarted, ["run_1"])
  assert.deepEqual(restartedWork(before, `${before}\n${line("run_3", 1, "run.started")}`).restarted, ["run_3"])
  const profile = profileVerdict({ expected: expectedProfile(), actual: expectedProfile() })
  assert.equal(verdictFailure({ ...greenFailure, profile, finishedWork: { restarted: ["run_1"] } }).ok, false)
})

test("the stand-in executor restores the previous payload, the executable last, and journals rolled-back", { skip: process.platform !== "win32" }, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "cv-d36-executor-"))
  try {
    const install = path.join(root, "install")
    const aside = path.join(install, ASIDE)
    mkdirSync(path.join(aside, "resources"), { recursive: true })
    mkdirSync(path.join(install, "resources"), { recursive: true })
    writeFileSync(path.join(aside, "resources", "which.txt"), "old")
    writeFileSync(path.join(install, "resources", "which.txt"), "new")
    writeFileSync(path.join(aside, "Codevalanche.exe"), "old-exe")
    writeFileSync(path.join(install, "Codevalanche.exe"), "new-exe")
    writeFileSync(path.join(install, JOURNAL), committedJournal({ from: "1.1.78+1", to: "1.1.78+2", mutex: "m" }) + "boot-failure=first-paint:no_healthy_start\r\nboot-failed\r\narmed\r\n")
    const source = path.join(root, "executor.cs")
    writeFileSync(source, STUB_EXECUTOR_SOURCE)
    const executor = path.join(aside, EXECUTOR)
    const compiled = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `Add-Type -TypeDefinition ([IO.File]::ReadAllText('${source}')) -OutputAssembly '${executor}' -OutputType ConsoleApplication -ReferencedAssemblies System.Core`], { encoding: "utf8" })
    assert.equal(compiled.status, 0, compiled.stderr)
    const run = spawnSync(executor, ["/S", "/ROLLBACK", "/R"], { encoding: "utf8" })
    assert.equal(run.status, 3, "exit 3 = rolled back, as the installer")
    assert.equal(readFileSync(path.join(install, "resources", "which.txt"), "utf8"), "old")
    assert.equal(readFileSync(path.join(install, "Codevalanche.exe"), "utf8"), "old-exe")
    assert.ok(existsSync(path.join(install, ".cvfail", "Codevalanche.exe")), "the failed build is parked, not deleted")
    const journal = readFileSync(path.join(install, JOURNAL), "utf8")
    const order = PAYLOAD_ORDER.filter((item) => journal.includes(`rb=${item}`))
    assert.deepEqual(order, ["resources", "Codevalanche.exe"], "the executable is restored last")
    assert.equal(readJournal(journal).state, "rolled-back")
    assert.match(journal, /^reason=boot-failed:first-paint:no_healthy_start$/mu)
    assert.equal(JSON.parse(readFileSync(path.join(install, EXECUTOR_RECORD), "utf8")).args, "/S /ROLLBACK /R")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("the rehearsal staging plan fills every staged package the build reuses, each shipped file once", async () => {
  const { stagingPlan, NATIVE_SPLIT } = await import("../../scripts/stage-codevalanche-rehearsal-payload-from-installer.mjs")
  const { CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP } = await import("../../scripts/codevalanche-desktop-tauri-payload.mjs")
  const plan = stagingPlan() as { from: string; to: string; kind: string; skip?: string[] }[]
  const staged = Object.keys(CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP).filter((source) => source.startsWith("../../.creator/"))
  const targets = new Set(plan.map((step) => step.to.split(path.sep).join("/")))
  for (const source of staged.filter((source) => !source.endsWith("/") || CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP[source] !== "resources/native/")) {
    assert.ok([...targets].some((target) => target.endsWith(source.slice(6).replace(/\/$/u, ""))), `${source} is not staged`)
  }
  assert.equal(Object.keys(NATIVE_SPLIT).length, staged.filter((source) => CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP[source] === "resources/native/").length)
  const whisper = plan.find((step) => step.from === "resources/runtime/whisper-server/")
  assert.ok(whisper?.skip?.includes("vcruntime140.dll"), "a VC runtime file staged elsewhere is not copied twice")
  assert.ok(plan.some((step) => step.from === "resources/app/studio-static/"), "the static Studio export is staged")
})

test("a rehearsal scenario clears only the rehearsal identity's earlier install, found under its own key", async () => {
  const { CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY, CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY } =
    await import("../../scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs")
  assert.ok(REHEARSAL_UNINSTALL_KEY.endsWith(String.raw`\Uninstall\ `.trim() + CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY.uninstallKeyGuid))
  assert.ok(!REHEARSAL_UNINSTALL_KEY.includes(CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY.uninstallKeyGuid))
  const reg = [
    "",
    REHEARSAL_UNINSTALL_KEY,
    String.raw`    UninstallString    REG_SZ    "E:\Probe\run\F\install\uninstall.exe"`,
    "",
  ].join("\r\n")
  assert.equal(rehearsalUninstallString(reg), String.raw`E:\Probe\run\F\install\uninstall.exe`)
  assert.equal(rehearsalUninstallString("ERROR: The system was unable to find the specified registry key or value."), null)
  const source = readFileSync(new URL("../../scripts/codevalanche-update-rollback-windows-scenario.mjs", import.meta.url), "utf8")
  assert.match(source, /const env = isolatedEnv\(runDir\)\s+clearRehearsalInstall\(note\)\s+const runInstaller/u)
})

test("the real recovery program is read from its CRLF journal lines after the last boot-failed", () => {
  // Captured from the 5 Dec 2026 rehearsal run (real installer A 1.1.78+2, B 1.1.78+3, real executor).
  const captured = [
    String.raw`from=1.1.78+2`,
    String.raw`to=1.1.78+3`,
    String.raw`mutex=Local\Codevalanche.Installer.35004.12077859`,
    String.raw`armed`,
    String.raw`provider=absent`,
    String.raw`revoked`,
    String.raw`moving=Codevalanche.exe`,
    String.raw`moved=Codevalanche.exe`,
    String.raw`moving=uninstall.exe`,
    String.raw`moved=uninstall.exe`,
    String.raw`moving=THIRD-PARTY-NOTICES.txt`,
    String.raw`moved=THIRD-PARTY-NOTICES.txt`,
    String.raw`moving=codevalanche-agent-process-host.exe`,
    String.raw`moved=codevalanche-agent-process-host.exe`,
    String.raw`moving=codevalanche-claude-permission-bridge.exe`,
    String.raw`moved=codevalanche-claude-permission-bridge.exe`,
    String.raw`moving=resources`,
    String.raw`moved=resources`,
    String.raw`writing`,
    String.raw`committed`,
    String.raw`boot-failure=starting:no_healthy_start`,
    String.raw`boot-failed`,
    String.raw`armed`,
    String.raw`rb=begin`,
    String.raw`rb=resources`,
    String.raw`rb=provider`,
    String.raw`rb=registry`,
    String.raw`rb=exe`,
    String.raw`reason=interrupted:boot-failed`,
    String.raw`provider=absent`,
    String.raw`residue=`,
    String.raw`rolled-back`,
    String.raw`notice=relaunch-suppressed`,
    String.raw``,
  ]
  assert.deepEqual(realExecutorRun(captured.join("\r\n")), { args: "/S /ROLLBACK /R", source: "journal" })
  assert.deepEqual(realExecutorRun(captured.join("\n")), { args: "/S /ROLLBACK /R", source: "journal" })
  const beforeFailure = captured.slice(0, captured.indexOf("boot-failed"))
  assert.equal(realExecutorRun(beforeFailure.join("\r\n")), null)
  const begunNotFinished = captured.slice(0, captured.indexOf("rb=exe") + 1)
  assert.equal(realExecutorRun(begunNotFinished.join("\r\n")), null)
})

test("with the owner's app open, only his own profile is not comparable; every other owner key must stay identical", () => {
  const before = { uninstall: "u", runOnce: "r", productKey: "p", profile: "a", rehearsalProfile: "none" }
  assert.deepEqual(ownerChanges(before, { ...before, profile: "b" }, { ownerAppRunning: true }), { changed: [], notComparable: ["profile"] })
  assert.deepEqual(ownerChanges(before, { ...before, profile: "b" }), { changed: ["profile"], notComparable: [] })
  assert.deepEqual(ownerChanges(before, { ...before, uninstall: "x", rehearsalProfile: "made" }, { ownerAppRunning: true }), { changed: ["uninstall", "rehearsalProfile"], notComparable: [] })
})
