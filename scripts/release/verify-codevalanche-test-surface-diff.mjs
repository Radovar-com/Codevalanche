#!/usr/bin/env node
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import ts from "typescript"

const options = parseArgs(process.argv.slice(2))
const base = git(["rev-parse", `${options.base}^{commit}`]).trim()
const worktree = options.head === "WORKTREE"
const head = worktree ? git(["rev-parse", "HEAD^{commit}"]).trim() : git(["rev-parse", `${options.head}^{commit}`]).trim()

if (!worktree) {
  try { git(["merge-base", "--is-ancestor", base, head]) }
  catch { fail("test_surface_base_not_ancestor", { base, head }) }
}

const revisions = worktree
  ? [{ label: "WORKTREE", parent: head, child: null, message: "" }]
  // --net: the whole range as one change, so a merge of the base does not count its removals again.
  : options.net ? [{ label: head, parent: base, child: head, message: "" }]
  : git(["rev-list", "--reverse", `${base}..${head}`]).trim().split(/\r?\n/u).filter(Boolean).map((child) => ({
      label: child,
      parent: `${child}^`,
      child,
      message: git(["show", "-s", "--format=%B", child]),
    }))

// A later correction commit may document an earlier integration commit's
// exact removal without rewriting already-reviewed source history. Exceptions
// are therefore range-scoped, but still identity-scoped: a trailer can excuse
// only the named test and cannot become a numeric allowance.
const rangeTrailers = worktree
  ? readTrailers("")
  : readTrailers(git(["log", "--format=%B", `${base}..${head}`]))
const results = revisions.map((revision) => analyzeRevision(revision, rangeTrailers))
const failures = results.flatMap((result) => result.failures.map((failure) => ({ revision: result.revision, ...failure })))
const report = { schema: "codevalanche.test-surface-diff@2", base, head: worktree ? "WORKTREE" : head, results, failures }
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
if (failures.length > 0) process.exitCode = 1

function analyzeRevision(revision, rangeTrailers) {
  const files = changedEligibleFiles(revision)
  const before = []
  const after = []
  const disabledBefore = []
  const disabledAfter = []
  for (const file of files) {
    const oldSurface = collectFileSurface(file, readRevisionFile(revision.parent, file))
    const newSurface = collectFileSurface(file, revision.child
      ? readRevisionFile(revision.child, file)
      : readWorktreeFile(file))
    before.push(...oldSurface.active)
    after.push(...newSurface.active)
    disabledBefore.push(...oldSurface.disabled)
    disabledAfter.push(...newSurface.disabled)
  }
  const removed = multisetDifference(before, after)
  const added = multisetDifference(after, before)
  const addedDisabled = multisetDifference(disabledAfter, disabledBefore)
  const localTrailers = readTrailers(revision.message)
  const trailers = {
    removes: [...new Set([...rangeTrailers.removes, ...localTrailers.removes])],
    moves: [...rangeTrailers.moves, ...localTrailers.moves],
  }
  const applicableMoves = trailers.moves.filter((move) => removed.includes(move.from) || added.includes(move.to))
  const movedSources = new Set(applicableMoves.map((move) => move.from))
  const movedTargets = new Set(applicableMoves.map((move) => move.to))
  const removedWithoutMoves = removed.filter((identity) => !movedSources.has(identity))
  const addedWithoutMoves = added.filter((identity) => !movedTargets.has(identity))
  const missingMoves = applicableMoves.filter((move) => !removed.includes(move.from) || !added.includes(move.to))
  const removalExceptions = new Set(trailers.removes)
  const unjustifiedRemoved = removedWithoutMoves.filter((identity) => !removalExceptions.has(identity))
  const unjustifiedDisabled = addedDisabled.filter((identity) => !removalExceptions.has(identity))
  const failures = []
  if (unjustifiedRemoved.length > 0) failures.push({ code: "test_surface_decreased", identities: unjustifiedRemoved })
  if (unjustifiedDisabled.length > 0) failures.push({ code: "test_surface_disabled", identities: unjustifiedDisabled })
  if (missingMoves.length > 0) failures.push({ code: "test_surface_move_mismatch", moves: missingMoves })
  return {
    revision: revision.label,
    removedActive: removed.length,
    addedActive: added.length,
    addedDisabled: addedDisabled.length,
    removed,
    added: addedWithoutMoves,
    disabled: addedDisabled,
    removalsJustified: trailers.removes,
    moves: applicableMoves,
    failures,
  }
}

function changedEligibleFiles(revision) {
  const args = ["diff", "--name-only", "--no-renames", revision.parent]
  if (revision.child) args.push(revision.child)
  args.push("--")
  return [...new Set(git(args).split(/\r?\n/u).filter((file) => /\.(?:rs|[cm]?[jt]sx?)$/u.test(file)))]
}

function readRevisionFile(revision, file) {
  try { return git(["show", `${revision}:${file}`]) }
  catch { return null }
}

function readWorktreeFile(file) {
  try { return fs.readFileSync(path.resolve(file), "utf8") }
  catch { return null }
}

function collectFileSurface(file, source) {
  if (source === null) return { active: [], disabled: [] }
  return file.endsWith(".rs") ? collectRustSurface(file, source) : collectJavaScriptSurface(file, source)
}

function collectJavaScriptSurface(file, source) {
  const scriptKind = file.endsWith(".tsx") ? ts.ScriptKind.TSX
    : file.endsWith(".jsx") ? ts.ScriptKind.JSX
      : file.endsWith(".js") || file.endsWith(".mjs") || file.endsWith(".cjs") ? ts.ScriptKind.JS
        : ts.ScriptKind.TS
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind)
  const active = []
  const disabled = []
  const visit = (node, inheritedDisabled = false) => {
    let childrenDisabled = inheritedDisabled
    if (ts.isCallExpression(node)) {
      const state = classifyJavaScriptTestCallee(node.expression)
      const suite = isJavaScriptSuiteCallee(node.expression)
      const isDisabled = inheritedDisabled || state === "disabled" || hasLiteralDisabledOptions(node.arguments[1])
      const name = state && !suite ? readJavaScriptTestName(node.arguments[0], tree) : null
      if (state && name !== null) (isDisabled ? disabled : active).push(`${file}::${name}`)
      if (state && suite) childrenDisabled = isDisabled
    }
    ts.forEachChild(node, (child) => visit(child, childrenDisabled))
  }
  visit(tree)
  return { active, disabled }
}

function classifyJavaScriptTestCallee(expression) {
  if (ts.isIdentifier(expression)) return ["test", "it", "describe", "suite"].includes(expression.text) ? "active" : null
  if (ts.isCallExpression(expression)) return classifyJavaScriptTestCallee(expression.expression)
  if (!ts.isPropertyAccessExpression(expression)) return null
  const parent = classifyJavaScriptTestCallee(expression.expression)
  if (!parent) return null
  if (["skip", "todo", "only"].includes(expression.name.text)) return "disabled"
  if (["each", "concurrent"].includes(expression.name.text)) return parent
  return null
}

function isJavaScriptSuiteCallee(expression) {
  if (ts.isIdentifier(expression)) return expression.text === "describe" || expression.text === "suite"
  if (ts.isCallExpression(expression) || ts.isPropertyAccessExpression(expression)) return isJavaScriptSuiteCallee(expression.expression)
  return false
}

function hasLiteralDisabledOptions(options) {
  if (!options || !ts.isObjectLiteralExpression(options)) return false
  const disabled = new Set()
  for (const property of options.properties) {
    // A later unknown spread can replace either option. Dynamic conditions
    // remain active evidence, rather than an invented definite weakening.
    if (ts.isSpreadAssignment(property)) { disabled.clear(); continue }
    const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))
      ? property.name.text : null
    if (name !== "skip" && name !== "todo") continue
    const value = ts.isPropertyAssignment(property) ? property.initializer : null
    if (value && (value.kind === ts.SyntaxKind.TrueKeyword || (ts.isStringLiteralLike(value) && value.text.length > 0))) disabled.add(name)
    else disabled.delete(name)
  }
  return disabled.size > 0
}

function readJavaScriptTestName(argument, tree) {
  if (!argument) return null
  if (ts.isStringLiteralLike(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) return argument.text
  if (ts.isTemplateExpression(argument)) return argument.getText(tree).replace(/\s+/gu, " ").trim()
  return null
}

function collectRustSurface(file, source) {
  const active = []
  const disabled = []
  const testFunction = /((?:#\s*\[[^\]]*\]\s*(?:(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)\s*)*)+)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/gu
  for (const match of source.matchAll(testFunction)) {
    if (!/#\s*\[\s*(?:(?:[A-Za-z0-9_]+)::)*test(?:\s*\([^\]]*\))?\s*\]/u.test(match[1])) continue
    const identity = `${file}::${match[2]}`
    // `#[cfg(any())]` is never true: the test is not even compiled.
    if (/#\s*\[\s*cfg\s*\(\s*any\s*\(\s*\)\s*\)\s*\]/u.test(match[1])
      || /#\s*\[\s*ignore(?:\s*=\s*"[^"\n]*"|\s*\([^\]]*\))?\s*\]/u.test(match[1])) disabled.push(identity)
    else active.push(identity)
  }
  return { active, disabled }
}

function multisetDifference(left, right) {
  const remaining = new Map()
  for (const identity of right) remaining.set(identity, (remaining.get(identity) ?? 0) + 1)
  const result = []
  for (const identity of left) {
    const count = remaining.get(identity) ?? 0
    if (count > 0) remaining.set(identity, count - 1)
    else result.push(identity)
  }
  return result
}

function readTrailers(message) {
  const removes = []
  const moves = []
  for (const line of message.split(/\r?\n/u)) {
    // Match the final reason separator: a test title may itself contain " — ".
    const removalWithReason = /^Removes-Test:\s+(.+)\s+—\s+.+$/iu.exec(line)
    const removal = removalWithReason ?? /^Removes-Test:\s+(.+)$/iu.exec(line)
    if (removal) removes.push(removal[1].trim())
    const move = /^Moves-Test:\s+(.+?)\s+->\s+(.+?)$/iu.exec(line)
    if (move) moves.push({ from: move[1].trim(), to: move[2].trim() })
  }
  return { removes, moves }
}

function git(args) {
  return execFileSync("git", args, {
    cwd: process.cwd(),
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  })
}

function parseArgs(args) {
  let base = null
  let head = "HEAD"
  let net = false
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--base") base = args[++index] ?? null
    else if (args[index] === "--head") head = args[++index] ?? "HEAD"
    else if (args[index] === "--worktree") head = "WORKTREE"
    else if (args[index] === "--net") net = true
    else fail("test_surface_argument_unknown", { argument: args[index] })
  }
  if (!base) fail("test_surface_base_required", {})
  return { base, head, net }
}

function fail(code, detail) {
  process.stderr.write(`${code}:${JSON.stringify(detail)}\n`)
  process.exit(1)
}
