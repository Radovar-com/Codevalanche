import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"
// A skipped case written as data for the check, not a skipped test here: split so the
// repository's skipped-test count (scripts/disciplina/protectii-oprite.json) stays exact.
const SKIP = "test" + ".skip("

const guard = path.resolve("scripts/release/verify-codevalanche-test-surface-diff.mjs")

function git(repo: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true })
}

function fixture(t: TestContext, after: string, message: string) {
  return fixtureFiles(t, {
    "surface.test.mts": [
      'test("kept", () => {})',
      'test("removed", () => {})',
      "",
    ].join("\n"),
  }, { "surface.test.mts": after }, message)
}

function fixtureFiles(
  t: TestContext,
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
  message: string,
) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-test-surface-"))
  t.after(() => {
    assert.equal(path.dirname(repo), path.resolve(os.tmpdir()))
    fs.rmSync(repo, { recursive: true, force: true })
  })
  git(repo, "init", "--quiet")
  git(repo, "config", "user.name", "Fixture")
  git(repo, "config", "user.email", "fixture@example.invalid")
  git(repo, "config", "core.autocrlf", "false")
  for (const [file, source] of Object.entries(before)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
    fs.writeFileSync(path.join(repo, file), source)
  }
  git(repo, "add", ".")
  git(repo, "commit", "--quiet", "-m", "baseline")
  for (const file of Object.keys(before)) {
    if (!Object.hasOwn(after, file)) fs.rmSync(path.join(repo, file), { force: true })
  }
  for (const [file, source] of Object.entries(after)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
    fs.writeFileSync(path.join(repo, file), source)
  }
  git(repo, "add", "-A")
  git(repo, "commit", "--quiet", "-m", message)
  return spawnSync(process.execPath, [guard, "--base", "HEAD^", "--head", "HEAD"], {
    cwd: repo,
    encoding: "utf8",
    windowsHide: true,
  })
}

test("a commit cannot silently reduce the executable test surface", t => {
  const result = fixture(t, 'test("kept", () => {})\n', "silently remove coverage")
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
  assert.match(`${result.stdout}\n${result.stderr}`, /test_surface_decreased/u)
})

test("an explicit Removes-Test trailer records the named exception", t => {
  const result = fixture(
    t,
    'test("kept", () => {})\n',
    "remove obsolete contract\n\nRemoves-Test: surface.test.mts::removed — superseded by the canonical integration case",
  )
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
})

test("a Removes-Test title may contain an em dash before the reason", t => {
  const result = fixtureFiles(
    t,
    { "surface.test.mts": 'test("inner — title", () => {})\n' },
    { "surface.test.mts": "" },
    "remove obsolete contract\n\nRemoves-Test: surface.test.mts::inner — title — retired with its owner",
  )
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const wrongIdentity = fixtureFiles(
    t,
    { "surface.test.mts": 'test("inner — title", () => {})\n' },
    { "surface.test.mts": "" },
    "remove different contract\n\nRemoves-Test: surface.test.mts::inner — other — retired with its owner",
  )
  assert.equal(wrongIdentity.status, 1, `${wrongIdentity.stdout}\n${wrongIdentity.stderr}`)
})

test("turning an active test into skip is also a recorded weakening", t => {
  const result = fixture(t, [
    'test("kept", () => {})',
    `${SKIP}"removed", () => {})`,
    "",
  ].join("\n"), "silently skip coverage")
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
  assert.match(`${result.stdout}\n${result.stderr}`, /test_surface_disabled/u)
})

test("eight unrelated additions cannot numerically hide eight removed tests", t => {
  const before = Array.from({ length: 8 }, (_, index) => `test("security ${index}", () => {})`).join("\n") + "\n"
  const after = Array.from({ length: 8 }, (_, index) => `test("different ${index}", () => {})`).join("\n") + "\n"
  const result = fixtureFiles(t, { "security.test.mts": before }, { "security.test.mts": after }, "replace coverage by count")
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
  assert.match(`${result.stdout}\n${result.stderr}`, /security 0/u)
  assert.match(`${result.stdout}\n${result.stderr}`, /security 7/u)
})

test("multiline and parameterized test identities remain executable coverage", t => {
  const before = [
    "test(",
    '  "multiline contract",',
    "  () => {},",
    ")",
    "test.each([1, 2])(",
    '  "parameter contract %s",',
    "  () => {},",
    ")",
    "",
  ].join("\n")
  const after = [
    "test(",
    '  "multiline contract",',
    "  () => {},",
    ")",
    "",
  ].join("\n")
  const result = fixtureFiles(t, { "matrix.test.mts": before }, { "matrix.test.mts": after }, "remove parameterized coverage")
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
  assert.match(`${result.stdout}\n${result.stderr}`, /parameter contract %s/u)
})

test("moving a test to another file requires and accepts one exact Moves-Test trailer", t => {
  const identity = "moved contract"
  const before = { "old/location.test.mts": `test(${JSON.stringify(identity)}, () => {})\n` }
  const after = { "new/location.test.mts": `test(${JSON.stringify(identity)}, () => {})\n` }
  const refused = fixtureFiles(t, before, after, "move without declaration")
  assert.equal(refused.status, 1, `${refused.stdout}\n${refused.stderr}`)
  const accepted = fixtureFiles(t, before, after,
    `move with declaration\n\nMoves-Test: old/location.test.mts::${identity} -> new/location.test.mts::${identity}`)
  assert.equal(accepted.status, 0, `${accepted.stdout}\n${accepted.stderr}`)
})

test("large fixture diffs cannot exhaust the guard before irrelevant files are ignored", t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-test-surface-large-"))
  t.after(() => {
    assert.equal(path.dirname(repo), path.resolve(os.tmpdir()))
    fs.rmSync(repo, { recursive: true, force: true })
  })
  git(repo, "init", "--quiet")
  git(repo, "config", "user.name", "Fixture")
  git(repo, "config", "user.email", "fixture@example.invalid")
  git(repo, "config", "core.autocrlf", "false")
  fs.writeFileSync(path.join(repo, "surface.test.mts"), 'test("kept", () => {})\n')
  fs.writeFileSync(path.join(repo, "fixture.json"), `${"a".repeat(2 * 1024 * 1024)}\n`)
  git(repo, "add", ".")
  git(repo, "commit", "--quiet", "-m", "baseline")
  fs.writeFileSync(path.join(repo, "fixture.json"), `${"b".repeat(2 * 1024 * 1024)}\n`)
  git(repo, "add", "fixture.json")
  git(repo, "commit", "--quiet", "-m", "update fixture")
  const result = spawnSync(process.execPath, [guard, "--base", "HEAD^", "--head", "HEAD"], {
    cwd: repo,
    encoding: "utf8",
    windowsHide: true,
  })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
})

function assertSurfaceDisabled(result: ReturnType<typeof fixtureFiles>, identity: string) {
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
  const report = JSON.parse(result.stdout)
  assert.ok(report.failures.some((failure: { code: string; identities?: string[] }) =>
    failure.code === "test_surface_disabled" && failure.identities?.includes(identity)),
  `missing disabled identity ${identity}: ${result.stdout}`)
}

test("literal node:test options record the exact weakened test identity", async t => {
  for (const options of ["{ skip: true }", "{ todo: true }", "{ skip: 'reason' }", "{ todo: 'reason' }"]) {
    await t.test(options, child => {
      const result = fixtureFiles(child,
        { "options.test.mts": 'test("protected", () => {})\n' },
        { "options.test.mts": `test("protected", ${options}, () => {})\n` },
        "disable a protected test through literal options")
      assertSurfaceDisabled(result, "options.test.mts::protected")
    })
  }
})

test("disabled describe and suite wrappers retire descendant protection", async t => {
  for (const wrapper of ["describe.skip", "describe.todo", "suite.skip", "suite.todo"]) {
    await t.test(wrapper, child => {
      const result = fixtureFiles(child,
        { "suite.test.mts": 'test("protected", () => {})\ntest("sibling", () => {})\n' },
        { "suite.test.mts": `${wrapper}("group", () => { describe("nested", () => { test("protected", () => {}) }) })\ntest("sibling", () => {})\n` },
        "disable a suite containing existing protection")
      assertSurfaceDisabled(result, "suite.test.mts::protected")
      const report = JSON.parse(result.stdout)
      assert.ok(!report.results[0].disabled.includes("suite.test.mts::sibling"),
        "suite disabling must not escape to an active sibling")
    })
  }
})

test("literal suite options retire the nested test as a disabled identity", async t => {
  for (const invocation of ["describe('group', { skip: true }", "suite('group', { todo: 'reason' }"]) {
    await t.test(invocation, child => {
      const result = fixtureFiles(child,
        { "suite-options.test.mts": 'test("protected", () => {})\n' },
        { "suite-options.test.mts": `${invocation}, () => { test("protected", () => {}) })\n` },
        "disable a suite through literal options")
      assertSurfaceDisabled(result, "suite-options.test.mts::protected")
    })
  }
})

test("false and dynamic options do not invent a disabled test", async t => {
  for (const options of ["{ skip: false }", "{ todo: false }", "{ skip: '' }", "{ skip: process.platform === 'aix' }", "{ skip: true, skip: false }", "{ skip: true, ...conditionalOptions }"]) {
    await t.test(options, child => {
      const result = fixtureFiles(child,
        { "control.test.mts": 'test("protected", () => {})\n' },
        { "control.test.mts": `test("protected", ${options}, () => {})\n` },
        "retain active or dynamically conditional protection")
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
      const report = JSON.parse(result.stdout)
      assert.equal(report.results[0].addedDisabled, 0)
      assert.equal(report.results[0].removedActive, 0)
    })
  }
})

test("Rust ignore attributes disable the test before or after its test attribute", async t => {
  for (const attributes of ["#[ignore]\n#[test]", "#[test]\n#[ignore]", '#[ignore = "reason"]\n#[test]', "#[ignore]\n#[allow(unused)]\n#[test]"]) {
    await t.test(attributes, child => {
      const result = fixtureFiles(child,
        { "native.rs": '#[test]\nfn protected() {}\n#[test]\nfn sibling() {}\n' },
        { "native.rs": `${attributes}\nfn protected() {}\n#[test]\nfn sibling() {}\n` },
        "disable native protection with a Rust attribute")
      assertSurfaceDisabled(result, "native.rs::protected")
      const report = JSON.parse(result.stdout)
      assert.ok(!report.results[0].disabled.includes("native.rs::sibling"))
    })
  }
})

test("literal option weakening accepts only its exact Removes-Test identity", t => {
  const source = 'test("protected", { skip: "retired" }, () => {})\n'
  const accepted = fixtureFiles(t,
    { "retired.test.mts": 'test("protected", () => {})\n' },
    { "retired.test.mts": source },
    "document one retirement\n\nRemoves-Test: retired.test.mts::protected — owner retired this contract")
  assert.equal(accepted.status, 0, `${accepted.stdout}\n${accepted.stderr}`)
  const refused = fixtureFiles(t,
    { "retired.test.mts": 'test("protected", () => {})\n' },
    { "retired.test.mts": source },
    "document another identity\n\nRemoves-Test: retired.test.mts::other — unrelated retirement")
  assertSurfaceDisabled(refused, "retired.test.mts::protected")
})

test("Rust attributes on another function do not disable a neighboring test", t => {
  const before = '#[test]\nfn protected() {}\n'
  const after = '#[ignore]\nfn helper() {}\n#[test]\n// retained test documentation\nfn protected() {}\n'
  const result = fixtureFiles(t, { "neighbor.rs": before }, { "neighbor.rs": after }, "add unrelated attributed helper")
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const report = JSON.parse(result.stdout)
  assert.equal(report.results[0].addedDisabled, 0)
  assert.equal(report.results[0].removedActive, 0)
})
