import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { collectDesignSystem, compareDesignSystem, formatBaseline, runDesignSystem, summarize } from "../../scripts/design-tokens/guard.mjs"

const LIST = "scripts/design-tokens/guard-baseline.json"
const ARCADE = "components/arcade/games/probe/probe.css"
const VIDEO = "app/studio/_components/video/probe.css"
const OTHER = "app/studio/_components/probe.css"
const rule = colour => ".probe { color: " + colour + "; }\n"

test("the design list restarts once, at the delivered commit named in the register, and from there only shrinks", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codevalanche-design-list-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
  const put = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), text)
  }
  const save = message => {
    git("add", "-A")
    git("-c", "user.name=Probe", "-c", "user.email=probe@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", message)
    return git("rev-parse", "HEAD")
  }
  const list = () => put(LIST, formatBaseline(summarize(collectDesignSystem(root))))
  const errors = []
  t.mock.method(console, "error", line => errors.push(String(line)))
  t.mock.method(console, "log", () => {})
  const check = base => { errors.length = 0; return runDesignSystem(root, { base }) }

  git("init", "-q")
  put(OTHER, rule("#111111"))
  list()
  const old = save("Before")
  assert.equal(check(old), 0)

  put(ARCADE, rule("#222222"))
  put(VIDEO, rule("#333333"))
  assert.equal(check(old), 1)
  list()
  const delivered = save("Delivered")
  assert.equal(check(old), 1, "a longer list with no entry in the register is refused")
  assert.match(errors.join("\n"), /Inventar extins/u)

  const register = lists => put("config/rebazari-liste.json", JSON.stringify({ rebazari: [{ revizie: delivered, versiune: "1", motiv: "Probe", liste: lists }] }))
  register(["tokenuri"])
  save("Another list")
  assert.equal(check(old), 1, "an entry for another list does not count")
  register(["design-system"])
  const named = save("Named")
  assert.equal(check(old), 0)
  assert.equal(check(named), 0)

  for (const [file, was] of [[ARCADE, "#222222"], [VIDEO, "#333333"], [OTHER, "#111111"]]) {
    put(file, rule(was) + rule("#abcdef"))
    assert.equal(check(old), 1, file)
    assert.ok(errors.some(line => line.startsWith(file) && line.includes("#abcdef")), file)
    list()
    for (const base of [old, delivered, named]) {
      assert.equal(check(base), 1, "the list may not grow to take it in: " + file)
      assert.match(errors.join("\n"), /Inventar extins/u)
    }
    put(file, rule(was))
    list()
  }

  put(ARCADE, rule("var(--cv-fg)"))
  assert.equal(check(old), 1, "a repaired place leaves the list")
  list()
  assert.equal(check(old), 0)
  assert.equal(compareDesignSystem(collectDesignSystem(root), []).new.length, 2)
})
