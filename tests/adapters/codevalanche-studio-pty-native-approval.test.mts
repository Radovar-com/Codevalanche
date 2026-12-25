/**
 * No approval step for a terminal the person opens (owner decision, 7 Oct 2026).
 *
 * Until then every interactive shell raised a native Windows modal, "Start a
 * terminal? Codevalanche wants to start an interactive PowerShell session…
 * [Start terminal] [Cancel]", and the Studio's terminal panel said "Interactive
 * terminal session requires approval before it starts. Codevalanche is asking
 * you to approve this in its own window." The prompt was the host's receipt
 * mechanism (`pty_approval.rs`), added for AUDIT-API-SURFACE-20260902 §4 so a
 * renderer-asserted `approved: true` could not start a shell on its own. The
 * owner, on seeing it: „este complet greșit să primesc asemenea mesaj de
 * Windows... nu tolerez, trebuie să se întâmple automat ca la tine, fără
 * permisiuni speciale" (earlier: „aprob tot").
 *
 * So the host's plan for a contained, governed shell is `allow`, the prompt
 * and its receipts are gone, and the Studio starts the plan at once: no
 * approval notice, no Cancel that withdraws an approval, no copy describing a
 * prompt that no longer exists. What stayed is pinned here and, in Rust, by
 * `pty_plan` and `pty` tests: the renderer still never CLAIMS an approval
 * (`approved: true` grants nothing), the host still reads `approved: false` as
 * a deny, and containment, the shell vocabulary and the owner stamp still
 * refuse on their own.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

const REPO_ROOT = process.cwd()

function read(relative: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relative), "utf8").replace(/\r\n/g, "\n")
}

/**
 * The same source with comments removed.
 *
 * The prose in these files deliberately QUOTES what it no longer does — that is
 * the record of why the seam moved, and a test that forbade the words would
 * forbid the explanation. Only executable text is searched.
 */
function readCode(relative: string): string {
  return read(relative)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
}

const HOOK = "app/studio/_components/useCodevalancheStudioPtySessions.ts"
const SURFACE = "app/studio/_components/CodevalancheStudioPtyTerminalSurface.tsx"
const BRIDGE_TYPES = "lib/desktop/codevalancheDesktopPtyClient.ts"
const PLAN = "desktop/src-tauri/src/commands/authorities/pty_plan.rs"
const AUTHORITY = "desktop/src-tauri/src/commands/authorities/pty.rs"

/** The copy of the removed approval step. None of it may linger in a bundle. */
const REMOVED_KEYS = [
  "studio.remaining.waitingForNativeTerminalApproval",
  "studio.remaining.startAnInteractive",
  "studio.remaining.sessionIn",
  "studio.remaining.copy6",
  "studio.remaining.noHistoryThisSessionWillNotWriteShellHistory",
  "studio.terminal.error.notApproved",
]

test("no renderer file claims approval on its own initiative", () => {
  for (const relative of [HOOK, SURFACE, BRIDGE_TYPES]) {
    const source = readCode(relative)
    assert.ok(
      !/approved:\s*true/.test(source),
      `${relative} asserts approved: true, which authorizes nothing and claims what this side cannot know`,
    )
  }
  // The type makes it unrepresentable rather than merely absent; `false` is
  // still the host's deny and stays expressible.
  assert.match(read(BRIDGE_TYPES), /approved\?: false/)
})

test("the spawn request carries a viewport and no approval claim", () => {
  const hook = read(HOOK)
  const start = hook.slice(
    hook.indexOf("const started = await bridge.start({"),
    hook.indexOf("if (!started.ok"),
  )
  assert.ok(start.length > 0, "the spawn call must still exist")
  assert.match(start, /sessionId: planned\.sessionId,/)
  assert.match(start, /cols: viewport\.cols,/)
  assert.match(start, /rows: viewport\.rows,/)
  assert.doesNotMatch(start, /approved/)
})

test("the Studio starts a planned terminal at once: no approval step to show, wait for or withdraw", () => {
  const hook = readCode(HOOK)
  for (const removed of [/pendingApproval/, /setPendingApproval/, /cancelPendingSession/, /withdrawnSessionIds/, /approved:\s*false/]) {
    assert.doesNotMatch(hook, removed, `${removed} is an approval step the host no longer has`)
  }
  // After the owner check, the plan goes straight to the spawn.
  const open = hook.slice(hook.indexOf("const openSession = useCallback("), hook.indexOf("const startPlannedSession = useCallback("))
  assert.match(open, /isCodevalancheDesktopPtyOwner\(planned\.plan\.owner\)[\s\S]*?return await startPlannedSessionRef\.current\(/)

  const surface = readCode(SURFACE)
  assert.doesNotMatch(surface, /pendingApproval|cancelPendingSession/)
  assert.doesNotMatch(surface, /codevalanche-studio-pty-approval/, "the approval notice is gone, not hidden")
  for (const key of REMOVED_KEYS) assert.ok(!surface.includes(key), `${SURFACE} still reads ${key}`)
})

test("the removed approval copy is gone from the key list and all 18 bundles", () => {
  const keyList = [
    "lib/localization/codevalancheStudioLocaleKeys.ts",
    "lib/localization/codevalancheStudioCoordinatorLocaleKeys.ts",
    ...["studioLocaleKeys", "coordinatorLocaleKeys"].flatMap(dir =>
      fs.readdirSync(path.join(REPO_ROOT, "lib/localization", dir)).filter(file => file.endsWith(".ts"))
        .map(file => path.join("lib/localization", dir, file))),
  ].map(read).join("\n")
  const bundles = fs
    .readdirSync(path.join(REPO_ROOT, "lib/localization/bundles"))
    .filter((name) => name.endsWith("Studio.ts"))
  assert.equal(bundles.length, 18, "18 direct locales")
  for (const key of REMOVED_KEYS) {
    assert.ok(!keyList.includes(`"${key}"`), `the key list still declares ${key}`)
    for (const bundle of bundles) {
      assert.ok(!read(`lib/localization/bundles/${bundle}`).includes(`"${key}"`), `${bundle} still carries ${key}`)
    }
  }
  for (const relative of ["app", "lib", "components"]) {
    const stack = [path.join(REPO_ROOT, relative)]
    while (stack.length > 0) {
      const directory = stack.pop()!
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name)
        if (entry.isDirectory()) { stack.push(full); continue }
        if (!/\.(ts|tsx)$/.test(entry.name)) continue
        const source = fs.readFileSync(full, "utf8")
        for (const key of REMOVED_KEYS) assert.ok(!source.includes(`"${key}"`), `${path.relative(REPO_ROOT, full)} still reads ${key}`)
      }
    }
  }
})

test("the host builds an allowed plan, has no prompt left, and still reads approved: false as a deny", () => {
  const plan = read(PLAN)
  const verdict = plan.slice(plan.indexOf("let (cols, rows) = clamp_viewport(request.cols, request.rows);"), plan.indexOf("#[cfg(test)]"))
  assert.match(verdict, /risk: "allow",\s*\n\s*reason: None,/, "a contained, governed shell is allowed")
  assert.doesNotMatch(verdict, /approval_required/)
  // The decision is recorded where the verdict lives: date, the owner's words, the trade-off.
  assert.match(plan, /No approval step \(owner decision, 7 Oct 2026\)/)
  assert.match(plan, /fără permisiuni speciale/)
  // Said honestly (review, 7 Oct 2026): containment decides where a shell
  // STARTS; `pty.write` then runs anything as the user. No "only a contained
  // shell" comfort.
  const tradeOff = plan.slice(plan.indexOf("THE ACCEPTED TRADE-OFF"), plan.indexOf("use std::path"))
    .replace(/\n\/\/! ?/g, " ")
  assert.match(tradeOff, /a compromised renderer can now start an interactive shell with no native prompt, and then type into it through `pty\.write`/)
  assert.match(tradeOff, /can run ANY command as the signed-in Windows user/)
  assert.match(tradeOff, /it is not a sandbox/)
  assert.doesNotMatch(plan, /Only a CONTAINED one/)

  assert.equal(fs.existsSync(path.join(REPO_ROOT, "desktop/src-tauri/src/commands/authorities/pty_approval.rs")), false)
  const authority = read(AUTHORITY)
  const gate = authority.slice(authority.indexOf("fn authorize_spawn("), authority.indexOf("fn start(&self"))
  assert.match(gate, /if renderer_cancelled \|\| !plan\.may_spawn\(false\) \{\s*\n\s*return Err\(failure\("codevalanche_pty_approval_required"\)\);/)
  assert.doesNotMatch(gate, /ask\(|receipt|ApprovalOutcome/)
})
