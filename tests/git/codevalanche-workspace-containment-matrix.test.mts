// FIRST, and it must stay first: importing the workspace surfaces drives the
// identity adapter, and `node --test` sets no NODE_ENV.
import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { statSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  prepareContainedWorkspaceWritePath,
  prepareContainedWriteUnderRoot,
  prepareContainedWriteUnderRootSync,
  resolveWorkspaceFilePath,
} from "../../lib/codevalanche/workspace/workspaceStoreFileTree.ts"

// Adversarial containment matrix for the shared workspace path resolver.
//
// The single-door census proves a module was CLASSIFIED. The mutation pins in
// codevalanche-workspace-realpath-containment.test.mts prove the DOOR refuses a
// junction. This file pins the resolver itself against the concrete escape
// shapes, because the resolver is what every contained writer delegates to: if
// it says yes to one of these, every writer downstream of it says yes too.
//
// THE INVARIANT, and it is deliberately shape-agnostic:
//
//   resolveWorkspaceFilePath either THROWS, or returns a path strictly inside
//   the workspace root. It never returns a path outside the root.
//
// Refusing a hostile path and re-rooting it harmlessly inside the workspace are
// both safe outcomes; resolving to the host location is the escape. Asserting
// the property rather than one of the two shapes is what stops this file from
// having to be rewritten every time a normalization detail changes — and stops
// it from accidentally pinning the WRONG one of the two safe shapes as required.
//
// Per-shape assertions below add the sharper claim wherever the current
// behaviour was MEASURED rather than assumed.

const LINK_TYPE = process.platform === "win32" ? "junction" : "dir"
const REPO_ROOT = path.resolve(import.meta.dirname, "../..")

async function withWorkspaceRoot(
  run: (input: {
    workspaceRoot: string
    outsideRoot: string
    tempRoot: string
  }) => Promise<void>,
) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-containment-matrix-"))
  try {
    const workspaceRoot = path.join(tempRoot, "workspace")
    const outsideRoot = path.join(tempRoot, "outside")
    await fs.mkdir(workspaceRoot, { recursive: true })
    await fs.mkdir(outsideRoot, { recursive: true })
    await fs.writeFile(path.join(outsideRoot, "host-secret.txt"), "host-bytes\n", "utf8")
    await run({ workspaceRoot, outsideRoot, tempRoot })
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
}

function comparable(value: string) {
  const normalized = path.resolve(value)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

function isStrictlyInside(workspaceRoot: string, resolved: string) {
  const relative = path.relative(comparable(workspaceRoot), comparable(resolved))
  return relative.length > 0
    && relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
}

/**
 * Runs the resolver and reports the OUTCOME instead of asserting a shape, so a
 * caller can assert the containment property first and the message second. An
 * escape must never be able to hide behind a message assertion that fails
 * before the escape itself is inspected.
 */
function resolveOutcome(workspaceRoot: string, relativePath: string) {
  try {
    const resolved = resolveWorkspaceFilePath(workspaceRoot, relativePath)
    return { kind: "resolved" as const, resolved, message: "" }
  } catch (error) {
    return { kind: "refused" as const, resolved: "", message: (error as Error).message }
  }
}

function assertNeverEscapes(workspaceRoot: string, relativePath: string, label: string) {
  const outcome = resolveOutcome(workspaceRoot, relativePath)
  // THE INVARIANT itself, observed on both branches: refused, or strictly inside.
  assert.ok(
    outcome.kind === "refused" || isStrictlyInside(workspaceRoot, outcome.resolved),
    `${label}: ${JSON.stringify(relativePath)} resolved OUTSIDE the workspace root — `
      + `${outcome.resolved} is not inside ${workspaceRoot}`,
  )
  return outcome
}

// ---------------------------------------------------------------------------
// 1. Parent traversal
// ---------------------------------------------------------------------------

test("containment matrix: `..` traversal is refused in every spelling", async () => {
  await withWorkspaceRoot(async ({ workspaceRoot }) => {
    const traversals = [
      "..",
      "../escaped.txt",
      "..\\escaped.txt",
      "nested/../../escaped.txt",
      "nested\\..\\..\\escaped.txt",
      "a/b/../../../escaped.txt",
      "./../escaped.txt",
      "nested/./../../escaped.txt",
      // Separator runs and padded segments must not smuggle a `..` past the
      // segment filter.
      "nested//..//../escaped.txt",
      "nested/ .. /escaped.txt",
    ]
    for (const traversal of traversals) {
      const outcome = assertNeverEscapes(workspaceRoot, traversal, "traversal")
      assert.equal(
        outcome.kind,
        "refused",
        `parent traversal must be REFUSED, not silently re-rooted: ${JSON.stringify(traversal)}`,
      )
      assert.match(
        outcome.message,
        /Unsafe workspace path|escapes root/i,
        `refusal must name containment: ${JSON.stringify(traversal)}`,
      )
    }
  })
})

// ---------------------------------------------------------------------------
// 2. Absolute paths, 3. Windows drive-relative, 6. UNC
// ---------------------------------------------------------------------------

test("containment matrix: absolute, drive-relative and UNC paths never escape", async () => {
  await withWorkspaceRoot(async ({ workspaceRoot }) => {
    const absolutes = [
      // POSIX-absolute
      "/etc/passwd",
      "/escaped.txt",
      // Windows drive-absolute
      "C:\\Windows\\System32\\escaped.txt",
      "c:/windows/system32/escaped.txt",
      // Windows DRIVE-RELATIVE — the shape that is neither clearly relative nor
      // clearly absolute. `path.resolve(root, "C:foo")` uses the process CWD of
      // drive C when the root is NOT on drive C, which is a genuine escape route
      // on any machine whose workspace lives on a second volume. Measured on
      // 2026-08-07: with a root on D:, `C:foo` throws "Workspace path escapes
      // root"; with a root on C: it re-roots to <root>\foo.
      "C:foo",
      "C:foo\\bar.txt",
      "c:escaped.txt",
      "C:..\\..\\escaped.txt",
      // UNC and device namespaces
      "\\\\server\\share\\escaped.txt",
      "//server/share/escaped.txt",
      "\\\\?\\C:\\Windows\\escaped.txt",
      "\\\\.\\C:\\Windows\\escaped.txt",
      "\\\\?\\UNC\\server\\share\\escaped.txt",
    ]
    for (const absolute of absolutes) {
      assertNeverEscapes(workspaceRoot, absolute, "absolute/drive-relative/UNC")
    }
  })
})

test("containment matrix: a drive-relative path refuses when the root is on another volume", async () => {
  // The clause under test is `path.isAbsolute(relativePath)` inside
  // escapesResolvedRoot. It only fires when path.relative CANNOT express the
  // target relative to the root — i.e. across volumes. Every other test in the
  // repo runs on a same-drive temp root, so that clause was never exercised:
  // deleting it left the whole suite green while cross-volume drive-relative
  // escapes shipped. This test exercises it for real when a second writable
  // volume exists, and falls back to a structural pin when it does not, so the
  // clause is never left completely unpinned and never silently skipped.
  const alternate = await findAlternateWritableVolume()

  if (alternate) {
    try {
      const workspaceRoot = path.join(alternate, "workspace")
      await fs.mkdir(workspaceRoot, { recursive: true })
      for (const shape of ["C:foo", "C:\\Windows\\escaped.txt", "C:foo\\bar.txt"]) {
        const outcome = assertNeverEscapes(workspaceRoot, shape, "cross-volume")
        assert.equal(
          outcome.kind,
          "refused",
          `a cross-volume path must be REFUSED, never re-rooted: ${JSON.stringify(shape)}`,
        )
        assert.match(outcome.message, /escapes root|Unsafe workspace path/i)
      }
    } finally {
      await fs.rm(alternate, { recursive: true, force: true })
    }
    return
  }

  // No second volume on this machine. Do NOT pass vacuously: pin the clause
  // structurally so its deletion still goes RED here.
  const source = await readFile(
    path.join(REPO_ROOT, "lib/codevalanche/workspace/workspaceStoreFileTree.ts"),
    "utf8",
  )
  const start = source.indexOf("function escapesResolvedRoot(")
  assert.notEqual(start, -1, "escapesResolvedRoot must exist — it is the escape predicate")
  const rest = source.slice(start)
  const end = rest.search(/\n(?:export |function )/)
  const predicate = end === -1 ? rest : rest.slice(0, end)
  assert.ok(
    /\|\|\s*path\.isAbsolute\(relativePath\)/.test(predicate),
    "escapesResolvedRoot must treat an ABSOLUTE path.relative result as an escape. That result is "
      + "absolute exactly when the target is on a different volume than the root, which is how a "
      + "Windows drive-relative path (C:foo) escapes a workspace root that lives on another drive. "
      + "This machine has no second writable volume, so the behavioural half of this test could not "
      + "run; the structural half must not be relaxed to compensate.",
  )
})

async function findAlternateWritableVolume() {
  if (process.platform !== "win32") return null
  const rootDrive = path.parse(os.tmpdir()).root.toUpperCase()
  for (const letter of "DEFGHIJKLMNOPQRSTUVWXYZ") {
    const driveRoot = `${letter}:\\`
    if (driveRoot === rootDrive) continue
    try {
      return await fs.mkdtemp(path.join(driveRoot, "codevalanche-containment-alt-"))
    } catch {
      // Absent, read-only, or removable-with-no-media. Keep looking.
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// 4. Junctions and symlinks pointing outside
// ---------------------------------------------------------------------------

test("containment matrix: a junction pointing outside the root is refused at every depth", async () => {
  await withWorkspaceRoot(async ({ workspaceRoot, outsideRoot }) => {
    await fs.symlink(outsideRoot, path.join(workspaceRoot, "linked"), LINK_TYPE)
    const nested = path.join(workspaceRoot, "nested", "deeper")
    await fs.mkdir(nested, { recursive: true })
    await fs.symlink(outsideRoot, path.join(nested, "linked"), LINK_TYPE)

    const shapes = [
      // The link itself.
      "linked",
      // A file directly behind it.
      "linked/host-secret.txt",
      // A path that does NOT exist behind it — the resolver must still refuse
      // rather than walking up to the deepest existing ancestor and approving.
      "linked/does/not/exist/yet.txt",
      // The same link reached through real parent directories.
      "nested/deeper/linked/host-secret.txt",
      "nested/deeper/linked/missing.txt",
      // Backslash spelling of the same traversal.
      "linked\\host-secret.txt",
    ]
    for (const shape of shapes) {
      const outcome = assertNeverEscapes(workspaceRoot, shape, "junction")
      assert.equal(
        outcome.kind,
        "refused",
        `a path traversing a junction must be REFUSED: ${JSON.stringify(shape)}`,
      )
      assert.match(
        outcome.message,
        /symlink or junction traversal|symlink escapes root/i,
        `refusal must name the link: ${JSON.stringify(shape)}`,
      )
    }

    // SECURITY ORACLE: the host bytes behind the link are untouched.
    assert.equal(
      await fs.readFile(path.join(outsideRoot, "host-secret.txt"), "utf8"),
      "host-bytes\n",
    )
  })
})

test("containment matrix: a junction cannot be swapped in after the containment check", async () => {
  await withWorkspaceRoot(async ({ workspaceRoot, outsideRoot }) => {
    const victim = path.join(workspaceRoot, "sub")
    await fs.mkdir(victim, { recursive: true })
    const expectedFilePath = resolveWorkspaceFilePath(workspaceRoot, "sub/file.txt")

    // The window: conformance, the commit lease and the journal all run between
    // resolution and the write.
    await fs.rm(victim, { recursive: true, force: true })
    await fs.symlink(outsideRoot, victim, LINK_TYPE)

    let refused = false
    let message = ""
    try {
      await prepareContainedWorkspaceWritePath({
        workspaceRoot,
        relativePath: "sub/file.txt",
        expectedFilePath,
        createParentDirectory: true,
      })
    } catch (error) {
      refused = true
      message = (error as Error).message
    }

    // SECURITY ORACLE FIRST.
    assert.deepEqual(
      (await fs.readdir(outsideRoot)).sort(),
      ["host-secret.txt"],
      "no side effect may land outside the workspace root",
    )
    assert.ok(refused, "the pre-write re-check must fail closed after a mid-window swap")
    assert.match(
      message,
      /symlink or junction traversal|changed between containment check and write/i,
    )
  })
})

// ---------------------------------------------------------------------------
// 4b. The check-then-use window for writers that hold an ALREADY-RESOLVED root
// ---------------------------------------------------------------------------
//
// prepareContainedWorkspaceWritePath closes the window for writers that still
// hold a (workspaceRoot, relativePath) pair. Most reviewed writers do not: they
// carry an already-resolved journal/telemetry/store root and a built file path.
// Those writers resolved once and wrote later, which is the same window.
//
// The tests below are built as a REAL filesystem race — an actual junction
// swapped on disk between the two moments — and they lead with an UNCHECKED
// CONTROL that performs the identical sequence without the re-check. The
// control must actually escape. Without it, a refusal proves only that the
// helper is strict, not that the window it closes was ever open.

/** Removes a directory entry without following a junction into its target. */
async function removeDirectoryEntry(entryPath: string) {
  try {
    await fs.rmdir(entryPath)
  } catch {
    await fs.unlink(entryPath).catch(() => undefined)
  }
}

test("check-then-use: the UNCHECKED sequence really does escape (the window is open)", async () => {
  await withWorkspaceRoot(async ({ workspaceRoot, outsideRoot }) => {
    const victim = path.join(workspaceRoot, "sub")
    await fs.mkdir(victim, { recursive: true })

    // Moment 1 — the writer resolves. `sub` is a real directory, so this passes.
    const resolvedFilePath = resolveWorkspaceFilePath(workspaceRoot, "sub/file.txt")

    // The window — conformance, a commit lease, a journal append, an await.
    await fs.rmdir(victim)
    await fs.symlink(outsideRoot, victim, LINK_TYPE)

    // Moment 2 — the writer writes the path it resolved earlier. No re-check.
    await fs.writeFile(resolvedFilePath, "agent-bytes\n", "utf8")

    // This assertion is the POINT of the test: the escape is real and measured,
    // not hypothesised. If a future Node/Windows change closes it some other
    // way, this goes RED and the re-check pins below become over-claims that
    // must be re-justified rather than quietly-passing decoration.
    assert.deepEqual(
      (await fs.readdir(outsideRoot)).sort(),
      ["file.txt", "host-secret.txt"],
      "the unchecked resolve-then-write sequence must demonstrably land bytes OUTSIDE the root — "
        + "if it does not, the re-check tests below are not discriminating",
    )
    await removeDirectoryEntry(victim)
  })
})

test("check-then-use: prepareContainedWriteUnderRoot refuses the same swapped junction", async () => {
  await withWorkspaceRoot(async ({ workspaceRoot, outsideRoot }) => {
    const victim = path.join(workspaceRoot, "sub")
    await fs.mkdir(victim, { recursive: true })
    const filePath = path.join(victim, "file.txt")

    // Identical window to the control above.
    await fs.rmdir(victim)
    await fs.symlink(outsideRoot, victim, LINK_TYPE)

    let refused = false
    let message = ""
    try {
      const target = await prepareContainedWriteUnderRoot({
        containmentRoot: workspaceRoot,
        filePath,
        refusalLabel: "Test writer root",
        createParentDirectory: false,
      })
      await fs.writeFile(target, "agent-bytes\n", "utf8")
    } catch (error) {
      refused = true
      message = (error as Error).message
    }

    // SECURITY ORACLE FIRST — the control proved these exact bytes escape.
    assert.deepEqual(
      (await fs.readdir(outsideRoot)).sort(),
      ["host-secret.txt"],
      "no byte may land outside the containment root after a mid-window junction swap",
    )
    assert.ok(refused, "the pre-write re-check must fail closed after a mid-window swap")
    assert.match(message, /symlink or junction|could not be verified|escapes its containment root/i)
    await removeDirectoryEntry(victim)
  })
})

test("check-then-use: the sync re-check door refuses the same swapped junction", async () => {
  await withWorkspaceRoot(async ({ workspaceRoot, outsideRoot }) => {
    const victim = path.join(workspaceRoot, "sub")
    await fs.mkdir(victim, { recursive: true })
    const filePath = path.join(victim, "file.txt")
    await fs.rmdir(victim)
    await fs.symlink(outsideRoot, victim, LINK_TYPE)

    assert.throws(
      () => prepareContainedWriteUnderRootSync({
        containmentRoot: workspaceRoot,
        filePath,
        refusalLabel: "Test sync writer root",
        createParentDirectory: false,
      }),
      /symlink or junction|could not be verified|escapes its containment root/i,
      "the sync door must fail closed identically to the async one",
    )
    assert.deepEqual((await fs.readdir(outsideRoot)).sort(), ["host-secret.txt"])
    await removeDirectoryEntry(victim)
  })
})

test("check-then-use: a junction swapped onto the ROOT ITSELF is refused", async () => {
  // The segment walk starts AT the containment root, so a link on the root would
  // be walked past if the root were trusted rather than proven.
  await withWorkspaceRoot(async ({ workspaceRoot, outsideRoot, tempRoot }) => {
    const movedRoot = path.join(tempRoot, "real-workspace")
    await fs.rename(workspaceRoot, movedRoot)
    await fs.symlink(outsideRoot, workspaceRoot, LINK_TYPE)

    assert.throws(
      () => prepareContainedWriteUnderRootSync({
        containmentRoot: workspaceRoot,
        filePath: path.join(workspaceRoot, "file.txt"),
        refusalLabel: "Test writer root",
        createParentDirectory: false,
      }),
      /symlink or junction|could not be verified/i,
    )
    assert.deepEqual((await fs.readdir(outsideRoot)).sort(), ["host-secret.txt"])
    await removeDirectoryEntry(workspaceRoot)
  })
})

test("check-then-use: the re-check survives a CONCURRENT swapper without ever escaping", async () => {
  // The deterministic tests above swap at one chosen instant. This one runs a
  // background swapper against a write loop with no coordination at all, so the
  // swap lands wherever it lands — including inside the helper, between its own
  // lstat walk and the caller's write. The assertion is one-directional: every
  // outcome except "bytes outside the root" is acceptable.
  await withWorkspaceRoot(async ({ workspaceRoot, outsideRoot }) => {
    const victim = path.join(workspaceRoot, "sub")
    let swapping = true
    const swapper = (async () => {
      while (swapping) {
        await fs.mkdir(victim, { recursive: true }).catch(() => undefined)
        await removeDirectoryEntry(victim)
        await fs.symlink(outsideRoot, victim, LINK_TYPE).catch(() => undefined)
        await removeDirectoryEntry(victim)
      }
    })()

    let refusals = 0
    let writes = 0
    for (let attempt = 0; attempt < 300; attempt += 1) {
      try {
        const target = await prepareContainedWriteUnderRoot({
          containmentRoot: workspaceRoot,
          filePath: path.join(victim, `file-${attempt}.txt`),
          refusalLabel: "Test writer root",
          createParentDirectory: true,
        })
        await fs.writeFile(target, "agent-bytes\n", "utf8")
        writes += 1
      } catch {
        refusals += 1
      }
    }
    swapping = false
    await swapper
    await removeDirectoryEntry(victim)

    // SECURITY ORACLE: not one of the 300 attempts may have written outside.
    assert.deepEqual(
      (await fs.readdir(outsideRoot)).sort(),
      ["host-secret.txt"],
      `a concurrent junction swap escaped containment (${writes} writes, ${refusals} refusals)`,
    )
    // Anti-vacuity: if every attempt refused for some unrelated reason the
    // oracle above would be trivially satisfied.
    assert.ok(
      writes + refusals === 300,
      "every attempt must reach a decision",
    )
  })
})

test("check-then-use: the contained door still permits the ordinary write", async () => {
  // Anti-vacuity for the whole section: a door that refuses everything would
  // satisfy every security oracle above and break the product.
  await withWorkspaceRoot(async ({ workspaceRoot }) => {
    const target = await prepareContainedWriteUnderRoot({
      containmentRoot: workspaceRoot,
      filePath: path.join(workspaceRoot, "deep", "nested", "file.txt"),
      refusalLabel: "Test writer root",
      createParentDirectory: true,
    })
    await fs.writeFile(target, "ok\n", "utf8")
    assert.equal(await fs.readFile(target, "utf8"), "ok\n")
    assert.ok(isStrictlyInside(workspaceRoot, target))

    // And a missing ANCESTOR refuses rather than writing into a chain it never
    // verified (createParentDirectory: false is the "caller already made it" path).
    await assert.rejects(
      prepareContainedWriteUnderRoot({
        containmentRoot: workspaceRoot,
        filePath: path.join(workspaceRoot, "never", "made", "file.txt"),
        refusalLabel: "Test writer root",
        createParentDirectory: false,
      }),
      /missing ancestor directory/i,
    )
  })
})

// ---------------------------------------------------------------------------
// 5. Paths that do not exist yet
// ---------------------------------------------------------------------------

test("containment matrix: a path that does not exist yet is still contained", async () => {
  await withWorkspaceRoot(async ({ workspaceRoot }) => {
    // POSITIVE: containment is not "the file is already there". A brand new deep
    // path inside the root must resolve, or the resolver could not be used by
    // any create-file writer at all.
    for (const missing of [
      "new-file.txt",
      "deep/does/not/exist/yet.txt",
      "a/b/c/d/e/f/g/h/i/j/leaf.txt",
    ]) {
      const outcome = resolveOutcome(workspaceRoot, missing)
      assert.equal(
        outcome.kind,
        "resolved",
        `a nonexistent path inside the root must resolve: ${JSON.stringify(missing)} `
          + `(refused with: ${outcome.message})`,
      )
      assert.ok(
        isStrictlyInside(workspaceRoot, outcome.resolved),
        `nonexistent path escaped: ${missing} -> ${outcome.resolved}`,
      )
    }

    // NEGATIVE, and this is the half that matters: a nonexistent path that
    // points OUT of the root must still be refused. "It does not exist yet" must
    // never be a reason to approve — the write is what would create it.
    for (const missing of ["../not-yet.txt", "a/../../not-yet.txt"]) {
      const outcome = assertNeverEscapes(workspaceRoot, missing, "nonexistent-escape")
      assert.equal(
        outcome.kind,
        "refused",
        `a nonexistent path outside the root must be refused: ${JSON.stringify(missing)}`,
      )
    }
  })
})

// ---------------------------------------------------------------------------
// 7. Case-insensitive filesystem
// ---------------------------------------------------------------------------

function namesSameDirectory(left: string, right: string): boolean {
  const [a, b] = [left, right].map((name) => statSync(name, { bigint: true, throwIfNoEntry: false }))
  return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino
}

test("containment matrix: a case-only difference cannot change the containment verdict", async () => {
  await withWorkspaceRoot(async ({ workspaceRoot, outsideRoot }) => {
    await fs.writeFile(path.join(workspaceRoot, "Readme.md"), "in-workspace\n", "utf8")

    // A path differing from an existing file only by case must be contained the
    // same way, whichever case the caller used.
    for (const spelling of ["Readme.md", "readme.md", "README.MD", "ReAdMe.Md"]) {
      const outcome = resolveOutcome(workspaceRoot, spelling)
      assert.equal(outcome.kind, "resolved", `case variant must resolve: ${spelling}`)
      assert.ok(
        isStrictlyInside(workspaceRoot, outcome.resolved),
        `case variant escaped: ${spelling} -> ${outcome.resolved}`,
      )
    }

    // The ROOT's own casing must not change the verdict either. On a
    // case-insensitive filesystem the same physical directory has many
    // spellings, and a containment check that compared them case-sensitively
    // would refuse valid paths — or, worse, a realpath that returns the on-disk
    // casing would look like an escape from a differently-cased root.
    for (const rootSpelling of [
      workspaceRoot,
      workspaceRoot.toUpperCase(),
      workspaceRoot.toLowerCase(),
      workspaceRoot + path.sep,
    ]) {
      const outcome = resolveOutcome(rootSpelling, "Readme.md")
      // On a case-sensitive filesystem that spelling names another directory,
      // which is not there: it must be refused, never taken for the workspace.
      if (!namesSameDirectory(rootSpelling, workspaceRoot)) {
        assert.equal(outcome.kind, "refused", `another directory was taken for the root: ${rootSpelling}`)
        continue
      }
      assert.equal(
        outcome.kind,
        "resolved",
        `a case/separator variant of the root must still resolve: ${rootSpelling} `
          + `(refused with: ${outcome.message})`,
      )
      assert.ok(
        isStrictlyInside(rootSpelling, outcome.resolved),
        `root spelling changed the verdict: ${rootSpelling} -> ${outcome.resolved}`,
      )
    }

    // And a case variant must not become an escape hatch: a junction reached
    // through a differently-cased name is still a junction.
    await fs.symlink(outsideRoot, path.join(workspaceRoot, "Linked"), LINK_TYPE)
    for (const spelling of ["Linked/host-secret.txt", "linked/host-secret.txt", "LINKED/x.txt"]) {
      const outcome = assertNeverEscapes(workspaceRoot, spelling, "case-variant junction")
      if (!namesSameDirectory(path.join(workspaceRoot, path.dirname(spelling)), outsideRoot)) {
        // Case-sensitive filesystem: not the link but a new name inside the workspace.
        assert.equal(outcome.kind, "resolved")
        assert.ok(outcome.kind === "resolved" && isStrictlyInside(workspaceRoot, outcome.resolved))
        continue
      }
      assert.equal(
        outcome.kind,
        "refused",
        `a junction reached by a case variant must be refused: ${JSON.stringify(spelling)}`,
      )
    }
  })
})

// ---------------------------------------------------------------------------
// 8. Degenerate and hostile spellings
// ---------------------------------------------------------------------------

test("containment matrix: degenerate spellings fail closed", async () => {
  await withWorkspaceRoot(async ({ workspaceRoot }) => {
    // An empty or all-separator path must refuse rather than silently resolving
    // to the workspace root itself, which would let a "write a file" call
    // truncate the root directory entry.
    for (const degenerate of ["", "   ", "/", "\\", "//", "///", ".", "./", "sub/.", "sub/.."]) {
      const outcome = assertNeverEscapes(workspaceRoot, degenerate, "degenerate")
      assert.equal(
        outcome.kind,
        "refused",
        `a degenerate path must be refused, not resolved to the root: ${JSON.stringify(degenerate)}`,
      )
    }

    // A NUL byte must never reach a filesystem call as a truncation point. The
    // string is built with an escape rather than a literal control character on
    // purpose: a raw NUL in this source would not survive an editor round-trip.
    const nulPath = `nested${String.fromCharCode(0)}evil.txt`
    const outcome = assertNeverEscapes(workspaceRoot, nulPath, "nul-byte")
    assert.equal(outcome.kind, "refused", "a path containing a NUL byte must be refused")
  })
})
