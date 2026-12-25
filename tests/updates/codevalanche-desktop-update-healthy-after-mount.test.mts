// Audit 3 Dec 2026, P1 (Z5): "an update can be declared healthy while the
// Studio is still unusable". The page-load event marked the build healthy, so a
// loaded document whose page never mounted (a black window) took the version
// out of the rollback watch at the next start.
//
// The rule pinned here (with Astra's review of the same day): the update is
// proven only when the CURRENT document says Studio itself is usable (composer
// revealed, no cover), through the authorized local bridge
// (window_page_heartbeat); a mount proves nothing, since the welcome screen and
// the page the Guest choice reloads mount too. A refused marker write is retried
// at the next beats. The state machine is unit-tested in page_watchdog.rs
// (`only_studio_ready_of_the_current_finished_document_proves_the_build`).

import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import test from "node:test"

const repoRoot = process.cwd()
const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8").replace(/\r\n/gu, "\n")

const WINDOW = "desktop/src-tauri/src/window/mod.rs"
const WATCHDOG = "desktop/src-tauri/src/window/page_watchdog.rs"

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  assert.notEqual(from, -1, `missing anchor: ${start}`)
  const to = source.indexOf(end, from)
  assert.notEqual(to, -1, `missing anchor: ${end}`)
  return source.slice(from, to)
}

function rustFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(path.join(repoRoot, dir))) {
    const rel = `${dir}/${name}`
    if (statSync(path.join(repoRoot, rel)).isDirectory()) out.push(...rustFiles(rel))
    else if (name.endsWith(".rs") && !name.endsWith("_tests.rs")) out.push(rel)
  }
  return out
}

test("a finished page load alone never declares the update healthy", () => {
  const finished = between(read(WINDOW), "page_handoff.loaded.store(true", ".build()?")
  assert.match(finished, /studio\.did-finish-load/u, "the load milestone is still logged")
  assert.doesNotMatch(finished, /mark_boot_healthy\s*\(/u, "page load must not prove the update")
})

test("the update is proven by Studio's ready word naming the current document, never by a mount", () => {
  const source = read(WATCHDOG)
  const command = between(source, "pub fn window_page_heartbeat(", "#[cfg(test)]")
  const mounted = between(command, "if says_mounted(&note) {", "return json!")
  assert.doesNotMatch(mounted, /mark_boot_healthy/u, "the welcome screen and the Guest reload mount too")
  const ready = between(command, "if says_studio_ready(&note) {", "}\n")
  assert.match(ready, /studio_ready_answer\(&watchdog, studio_ready_document\(&note\)\)/u)
  assert.ok(
    command.indexOf("authorize_studio_caller") < command.indexOf("studio_ready_answer"),
    "only an authorized Studio caller proves the update",
  )
  const answer = between(source, "fn studio_ready_answer(", "#[cfg(test)]")
  assert.match(answer, /record_document_word\(named, true, mark_boot_healthy\)/u)
  const record = between(source, "fn record_document_word(", "/// The shell looks")
  assert.match(record, /HealthMark::Unwritten => "retry"/u)
  const finished = between(source, "pub fn on_studio_document_finished<", "pub fn on_studio_document_replaced<")
  assert.match(finished, /window\.eval\(format!\("window\.__codevalancheStudioDocument=\{document\};"\)\)/u, "the shell names the document")
  const replaced = between(source, "pub fn on_document_replaced(", "fn start_looking(")
  // Everything the old document said or was owed resets; only a renderer
  // crash is carried across, so the next document can report the renderer back.
  assert.match(replaced, /\*watch = Watch \{ renderer_lost: watch\.renderer_lost, \.\.Watch::default\(\) \};/u, "a replaced document's late word is forgotten")
  assert.doesNotMatch(replaced, /watch\.(document|health_written|choice_written|awaiting_first_word)\s*=/u, "nothing of the old document's proof is kept")
})

test("U4: a refused or lost ready word, a disk that refused the marker and an unnamed document are asked again until the shell settles", async () => {
  const model = await import("../../app/studio/_components/codevalancheStudioPageHeartbeatModel.ts")
  model.resetCodevalancheStudioReadyForTests()
  const notes: unknown[] = []
  const answers: (() => unknown)[] = [
    () => { throw new Error("bridge refused") },
    () => Promise.reject(new Error("answer lost")),
    () => ({ ok: true, health: "pending" }),
    () => ({ ok: true, health: "retry" }),
    () => ({ ok: true, health: "written" }),
  ]
  const shell = {
    __codevalancheStudioDocument: undefined as number | undefined,
    codevalancheDesktop: { windowControls: { pageHeartbeat: (note: unknown) => { notes.push(note); return answers.shift()!() } } },
  }
  const pauses: number[] = []
  const wait = async (ms: number) => { pauses.push(ms); if (pauses.length === 2) shell.__codevalancheStudioDocument = 7 }
  assert.equal(model.reportCodevalancheStudioReady({}, wait), null, "no shell: nothing sent")
  const first = model.reportCodevalancheStudioReady(shell, wait)
  const second = model.reportCodevalancheStudioReady(shell, wait)
  assert.equal(second, first, "one conversation per document, never two in flight")
  assert.equal(await first, "written")
  assert.equal(notes.length, 5, "asked again after each refusal until the marker was written")
  assert.deepEqual(notes.slice(0, 2), [{ studioReady: true, document: null }, { studioReady: true, document: null }])
  assert.deepEqual(notes.at(-1), { studioReady: true, document: 7 }, "the word names the document the shell gave the page")
  assert.deepEqual(pauses, [500, 1000, 2000, 4000], "a growing pause")
  assert.equal(await model.reportCodevalancheStudioReady(shell, wait), "written", "settled: no further request")
  assert.equal(notes.length, 5)
})

test("audit 4 Dec: a bridge that never answers is asked again instead of waiting forever", async () => {
  const model = await import("../../app/studio/_components/codevalancheStudioPageHeartbeatModel.ts")
  model.resetCodevalancheStudioReadyForTests()
  const notes: unknown[] = []
  const answers: (() => unknown)[] = [
    () => new Promise(() => {}),
    () => new Promise(() => {}),
    () => ({ ok: true, health: "written" }),
  ]
  const shell = {
    __codevalancheStudioDocument: 3,
    codevalancheDesktop: { windowControls: { pageHeartbeat: (note: unknown) => { notes.push(note); return answers.shift()!() } } },
  }
  const answer = model.reportCodevalancheStudioReady(shell, async () => {}, 5)
  assert.equal(await answer, "written")
  assert.equal(notes.length, 3, "two silent answers, then a third request that settled")
  model.resetCodevalancheStudioReadyForTests()
})

test("audit 4 Dec: the start screen on screen proves the update; a Welcome over it or a missing link does not", async () => {
  const model = await import("../../app/studio/_components/codevalancheStudioPageHeartbeatModel.ts")
  const base = { missingIdentity: false, surfaceUsable: true, startScreenInUse: true, welcomeSettledAway: true }
  assert.equal(model.startScreenProvesStudio(base), true, "a Guest typing on the start screen")
  assert.equal(model.startScreenProvesStudio({ ...base, startScreenInUse: false }), false, "a refused or frozen Tasks Home seed on an untouched screen proves nothing")
  assert.equal(model.startScreenProvesStudio({ ...base, welcomeSettledAway: false }), false, "the Welcome may still open over it")
  assert.equal(model.startScreenProvesStudio({ ...base, missingIdentity: true }), false, "a missing deep link is not the start screen")
  assert.equal(model.startScreenProvesStudio({ ...base, surfaceUsable: false }), false, "the boot cover still hides the start screen")
  const surface = read("app/studio/_components/CodevalancheStudioMissingWorkspace.tsx")
  assert.match(surface, /if \(!startScreenProvesStudio\(\{[\s\S]*?surfaceUsable:[\s\S]*?\}\)\) return\s*void reportCodevalancheStudioReady\(\)/u)
})

test("the Welcome names its document, retries an early word and stops after the person leaves it", async () => {
  const model = await import("../../app/studio/_components/codevalancheStudioPageHeartbeatModel.ts")
  model.resetCodevalancheStudioReadyForTests()
  const notes: unknown[] = []
  let resume!: () => void
  const wait = () => new Promise<void>(resolve => { resume = resolve })
  const shell = { __codevalancheStudioDocument: undefined as number | undefined, codevalancheDesktop: { windowControls: {
    pageHeartbeat: (note: unknown) => { notes.push(note); return { health: "pending" } },
  } } }
  const leave = model.reportCodevalancheStudioAwaitingChoice(shell, wait)
  await new Promise(resolve => setImmediate(resolve))
  shell.__codevalancheStudioDocument = 9
  resume()
  await new Promise(resolve => setImmediate(resolve))
  leave()
  resume()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(notes, [{ awaitingChoice: true, document: null }, { awaitingChoice: true, document: 9 }])
})

test("Astra 4 Dec: the document the Guest choice throws away never proves the update", async () => {
  const model = await import("../../app/studio/_components/codevalancheStudioPageHeartbeatModel.ts")
  model.resetCodevalancheStudioReadyForTests()
  const notes: unknown[] = []
  const shell = { codevalancheDesktop: { windowControls: { pageHeartbeat: (note: unknown) => { notes.push(note); return { ok: true, health: "written" } } } } }
  model.markCodevalancheStudioDocumentLeaving()
  assert.equal(model.reportCodevalancheStudioReady(shell, async () => {}), null)
  assert.equal(notes.length, 0, "no word from a document about to reload")
  model.resetCodevalancheStudioReadyForTests()
  const login = read("app/_components/LoginModal.tsx")
  assert.equal((login.match(/markCodevalancheStudioDocumentLeaving\(\)\s*\n\s*window\.setTimeout\(\(\) => window\.location\.reload\(\)/gu) ?? []).length, 2, "both reloads leave first")
})

test("Astra 4 Dec: closing the window never takes a start off the count", () => {
  const close = between(read("desktop/src-tauri/src/lib.rs"), "if let tauri::WindowEvent::CloseRequested", "return;\n")
  assert.doesNotMatch(close, /update_boot_health/u, "a black Studio closed twice must still roll back")
})

test("U2/U3: Studio sends the ready word only once the Welcome has decided not to open over it", () => {
  const chrome = read("app/studio/_components/StudioLayoutChrome.tsx")
  assert.doesNotMatch(chrome, /reportCodevalancheStudioReady/u, "the chrome mounts on the welcome screen too")
  const milestones = read("app/studio/_components/useCodevalancheStudioComposerBootMilestones.ts")
  assert.match(milestones, /firstSurface\.revealed[\s\S]*firstSurface\.interactive[\s\S]*\[inert\][\s\S]*if \(!welcomeSettledAway\) return[\s\S]*reportCodevalancheStudioReady\(\)/u)
  const login = read("app/_components/LoginModal.tsx")
  assert.match(login, /if \(welcomeShown\) return reportCodevalancheStudioAwaitingChoice\(\)/u, "the Welcome says the start waits for a choice")
})

test("U2: the Welcome's decision gates the proof", async () => {
  const welcome = await import("../../lib/codevalanche/session/codevalancheWelcomeScreenVisibility.ts")
  const source = read("lib/codevalanche/session/codevalancheWelcomeScreenVisibility.ts")
  assert.match(source, /return settled && !shown/u)
  welcome.setCodevalancheWelcomeScreenSettled(false)
  welcome.setCodevalancheWelcomeScreenShown(false)
})

test("mark_boot_healthy has exactly one production caller: the page heartbeat", () => {
  const callers = rustFiles("desktop/src-tauri/src").filter(
    (file) => !file.endsWith("update_boot_health.rs") && /update_boot_health::mark_boot_healthy/u.test(read(file)),
  )
  assert.deepEqual(callers, [WATCHDOG])
})
