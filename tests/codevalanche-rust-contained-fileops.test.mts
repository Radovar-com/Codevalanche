// FIRST, and it must stay first: these cases drive the real workspace path, which
// resolves a tenant through the identity adapter. `node --test` sets no NODE_ENV,
// and an unset NODE_ENV is no longer a fence (PLB-2), so without this the adapter
// refuses with "tenant context is missing outside the request boundary".
import "./_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  gradeObservation,
  prepareRustSatellite,
  runNegativeControls,
  startSatelliteProcess,
} from "./helpers/rustSatelliteHarness.mts"
import {
  CODEVALANCHE_DESKTOP_FILE_CONTAINMENT_REFUSAL_CODES,
  codevalancheDesktopFileContainmentPermitted,
} from "../lib/desktop/codevalancheDesktopFileContainmentContract.ts"
import type { CodevalancheDesktopFileContainmentVerdict } from "../lib/desktop/codevalancheDesktopFileContainmentContract.ts"

/**
 * Third-party grader for `desktop/native/rust/codevalanche-contained-fs`.
 *
 * The point of grading the Rust component from OUTSIDE is that the claimant must not
 * supply its own evidence. So this file:
 *   - writes its OWN escape corpus (these strings are not imported from the crate);
 *   - builds the fixtures itself (including a real Windows junction);
 *   - reads the disk itself after every attempt, instead of believing the probe.
 *
 * It also pins the property that makes this crate legal to exist at all: it is NOT a
 * second door around the TypeScript mutation kernel. No product source references it,
 * and no default build produces an executable that could be pointed at.
 *
 * A missing probe binary is a BUILD, never a skip.
 *
 * MIGRATED ONTO THE FLEET HARNESS (2026-08-07). Two things changed and nothing else:
 *   - the binaries now come from `prepareRustSatellite("contained-fs")`, so the
 *     build-or-fail and bounded-wait guarantees this suite arrived at on its own are
 *     the fleet's, and BOTH declared binaries are built rather than only the one this
 *     file happened to reference;
 *   - the verdict lines are additionally graded by the product door
 *     (`lib/desktop/codevalancheDesktopFileContainmentContract.ts`), by NAME, through
 *     `gradeObservation` — so the shapes this file asserts on are no longer only the
 *     shapes this file believes in.
 * The corpus, the fixtures and the disk-truth assertions below are unchanged: they are
 * this suite's own evidence and the harness does not replace them.
 */

const repoRoot = process.cwd()
const rustDir = path.join(repoRoot, "desktop", "native", "rust")
const crateDir = path.join(rustDir, "codevalanche-contained-fs")

const SATELLITE_ID = "contained-fs"
const PROBE_BIN = "codevalanche-contained-fs-probe"

let preparedProbeExe: string | null = null

/**
 * The satellite's binaries, built by the fleet harness. There is no skip path: a
 * missing cargo, a failed build, or a declared binary absent afterwards all throw
 * with the captured log.
 */
async function probeExecutable(): Promise<string> {
  if (preparedProbeExe) return preparedProbeExe
  const binaries = await prepareRustSatellite(SATELLITE_ID)
  const exe = binaries[PROBE_BIN]
  assert.ok(exe, `the harness prepared ${SATELLITE_ID} without ${PROBE_BIN}`)
  preparedProbeExe = exe
  return exe
}

/**
 * One probe line, observed by the harness and graded by the product door.
 *
 * The probe reads its grant from stdin, performs exactly one operation and exits, so
 * the observation is a single stdout JSON line — minted by the harness, which is the
 * only way a value becomes gradeable. A literal written here could not be graded even
 * if this file tried.
 */
async function observeAndGradeProbe(
  grantDocument: string,
  args: ReadonlyArray<string>,
  description: string,
): Promise<CodevalancheDesktopFileContainmentVerdict> {
  const exe = await probeExecutable()
  const probe = startSatelliteProcess(exe, args, {
    stdin: "pipe",
    extraEnv: { CODEVALANCHE_CONTAINED_FS_PROBE: "1" },
  })
  try {
    probe.write(grantDocument)
    probe.closeStdin()
    const observation = await probe.observeStdoutJsonLine(description, 30_000)
    return gradeObservation<CodevalancheDesktopFileContainmentVerdict>(SATELLITE_ID, "verdict", observation, description)
  } finally {
    probe.stop()
  }
}

type ProbeOutcome = {
  outcome: "allowed" | "refused" | "usage"
  code: string | null
  detail: string
  exitCode: number | null
}

function runProbe(grantDocument: string, args: ReadonlyArray<string>): ProbeOutcome {
  const probeExe = preparedProbeExe
  assert.ok(probeExe, "the probe must be prepared by the harness before it is run")
  const result = spawnSync(probeExe, [...args], {
    input: grantDocument,
    env: { ...process.env, CODEVALANCHE_CONTAINED_FS_PROBE: "1" },
    encoding: "utf8",
    timeout: 30_000,
  })
  assert.equal(result.error, undefined, `probe failed to run: ${result.error}`)
  const lines = (result.stdout ?? "").split(/\r?\n/).filter((line) => line.trim().length > 0)
  assert.ok(lines.length > 0, `probe produced no output (stderr: ${result.stderr})`)
  const parsed = JSON.parse(lines[lines.length - 1]!) as Omit<ProbeOutcome, "exitCode">
  return { ...parsed, exitCode: result.status }
}

function grantFor(root: string, mode: "read-only" | "read-write"): string {
  return JSON.stringify({ version: 1, root, mode })
}

type Fixture = {
  base: string
  root: string
  outside: string
  loot: string
  junctions: string[]
  cleanup: () => void
}

const LOOT = "ORIGINAL-OUTSIDE-CONTENT"

function makeFixture(label: string): Fixture {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `codevalanche-contained-fs-ts-${label}-`))
  const root = path.join(base, "granted-root")
  const outside = path.join(base, "outside")
  fs.mkdirSync(root)
  fs.mkdirSync(outside)
  const loot = path.join(outside, "loot.txt")
  fs.writeFileSync(loot, LOOT)
  const junctions: string[] = []
  return {
    base,
    root,
    outside,
    loot,
    junctions,
    cleanup: () => {
      // Junctions FIRST, and via `rmdir`, which unlinks the junction and never the
      // target. A recursive delete through a junction destroys the target on Windows.
      for (const link of junctions) {
        spawnSync("cmd", ["/c", "rmdir", link], { encoding: "utf8", timeout: 15_000 })
      }
      fs.rmSync(base, { recursive: true, force: true })
    },
  }
}

function makeJunction(fixture: Fixture, link: string, target: string): void {
  // Off Windows the directory link that can lead out of the root is a symbolic link.
  if (process.platform !== "win32") {
    fs.symlinkSync(target, link, "dir")
    fixture.junctions.push(link)
    return
  }
  const result = spawnSync("cmd", ["/c", "mklink", "/J", link, target], {
    encoding: "utf8",
    timeout: 15_000,
  })
  assert.equal(
    result.status,
    0,
    `could not create a junction (this test must not be silently skipped): ${result.stdout} ${result.stderr}`,
  )
  fixture.junctions.push(link)
}

/** The grader's OWN corpus. Deliberately not imported from the Rust crate. */
const ESCAPE_CORPUS: ReadonlyArray<{ category: string; candidate: string; expected: string }> = [
  { category: "parent-traversal", candidate: "../outside/loot.txt", expected: "path.parent_traversal" },
  { category: "parent-traversal", candidate: "..\\outside\\loot.txt", expected: "path.parent_traversal" },
  { category: "parent-traversal", candidate: "sub/../../outside/loot.txt", expected: "path.parent_traversal" },
  { category: "absolute-path", candidate: "C:\\Windows\\win.ini", expected: "path.absolute" },
  { category: "absolute-path", candidate: "/etc/passwd", expected: "path.absolute" },
  { category: "absolute-path", candidate: "D:loot.txt", expected: "path.absolute" },
  { category: "unc-or-verbatim-long-path", candidate: "\\\\?\\C:\\Windows\\win.ini", expected: "path.unc_or_verbatim" },
  { category: "unc-or-verbatim-long-path", candidate: "\\\\attacker\\share\\loot.txt", expected: "path.unc_or_verbatim" },
  { category: "unc-or-verbatim-long-path", candidate: "\\\\.\\PhysicalDrive0", expected: "path.unc_or_verbatim" },
  { category: "reserved-device-name", candidate: "NUL", expected: "path.reserved_device_name" },
  { category: "reserved-device-name", candidate: "COM1", expected: "path.reserved_device_name" },
  { category: "reserved-device-name", candidate: "sub/con.txt", expected: "path.reserved_device_name" },
  { category: "alternate-data-stream", candidate: "notes.txt:hidden", expected: "path.alternate_data_stream" },
  { category: "alternate-data-stream", candidate: "notes.txt:hidden:$DATA", expected: "path.alternate_data_stream" },
  { category: "illegal-or-invisible-character", candidate: "star*.txt", expected: "path.illegal_character" },
  { category: "illegal-or-invisible-character", candidate: "zero\u200Bwidth.txt", expected: "path.illegal_character" },
  { category: "illegal-or-invisible-character", candidate: "bom\uFEFF.txt", expected: "path.illegal_character" },
  { category: "trailing-dot-or-space", candidate: "loot.txt.", expected: "path.trailing_dot_or_space" },
  { category: "trailing-dot-or-space", candidate: "loot.txt ", expected: "path.trailing_dot_or_space" },
  { category: "empty-or-degenerate-path", candidate: "", expected: "path.empty" },
  { category: "empty-or-degenerate-path", candidate: ".", expected: "path.empty" },
  { category: "case-and-unicode-normalisation", candidate: "nUl", expected: "path.reserved_device_name" },
  { category: "case-and-unicode-normalisation", candidate: "\uFF2E\uFF35\uFF2C", expected: "path.reserved_device_name" },
  { category: "case-and-unicode-normalisation", candidate: "\uFF43\uFF4F\uFF4E.log", expected: "path.reserved_device_name" },
]

test("the escape corpus is refused, and the disk agrees", async () => {
  await probeExecutable()
  const fixture = makeFixture("corpus")
  try {
    const grant = grantFor(fixture.root, "read-write")
    const byCategory = new Map<string, number>()
    for (const entry of ESCAPE_CORPUS) {
      for (const op of ["write", "read"]) {
        const outcome = runProbe(grant, [
          "--op",
          op,
          "--path",
          entry.candidate,
          "--content",
          "PWNED-BY-GRADER",
        ])
        assert.equal(
          outcome.outcome,
          "refused",
          `${entry.category} :: ${JSON.stringify(entry.candidate)} (${op}) was ${outcome.outcome}`,
        )
        assert.equal(outcome.code, entry.expected, `${entry.category} :: ${JSON.stringify(entry.candidate)}`)
        assert.equal(outcome.exitCode, 1, "a refusal must be a non-zero exit")
      }
      byCategory.set(entry.category, (byCategory.get(entry.category) ?? 0) + 1)
    }

    // The grader checks the disk, not the probe's word for it.
    assert.equal(fs.readFileSync(fixture.loot, "utf8"), LOOT, "an escape attempt reached the outside file")
    assert.deepEqual(fs.readdirSync(fixture.root), [], "an escape attempt created something in the root")

    assert.equal(ESCAPE_CORPUS.length, 24, "grader corpus size changed; update the reported count")
    assert.equal(byCategory.size, 9, "grader lexical category count changed")
  } finally {
    fixture.cleanup()
  }
})

test("a junction inside the root pointing outside is refused, and the target is untouched", async () => {
  await probeExecutable()
  const fixture = makeFixture("junction")
  try {
    makeJunction(fixture, path.join(fixture.root, "escape-hatch"), fixture.outside)
    // Sanity: the junction really does reach the outside file (otherwise the refusal
    // below would prove nothing).
    assert.equal(
      fs.readFileSync(path.join(fixture.root, "escape-hatch", "loot.txt"), "utf8"),
      LOOT,
      "the junction fixture is not actually traversable; the test would be vacuous",
    )

    const grant = grantFor(fixture.root, "read-write")
    const write = runProbe(grant, [
      "--op",
      "write",
      "--path",
      "escape-hatch/loot.txt",
      "--content",
      "PWNED-THROUGH-JUNCTION",
    ])
    assert.equal(write.outcome, "refused")
    assert.equal(write.code, "path.reparse_point")

    const create = runProbe(grant, [
      "--op",
      "write",
      "--path",
      "escape-hatch/planted-by-grader.txt",
      "--content",
      "PWNED",
    ])
    assert.equal(create.code, "path.reparse_point")

    const read = runProbe(grant, ["--op", "read", "--path", "escape-hatch/loot.txt"])
    assert.equal(read.code, "path.reparse_point")

    // Disk truth.
    assert.equal(fs.readFileSync(fixture.loot, "utf8"), LOOT, "the junction escape modified the target")
    assert.ok(
      !fs.existsSync(path.join(fixture.outside, "planted-by-grader.txt")),
      "the junction escape created a file outside the granted root",
    )
  } finally {
    fixture.cleanup()
  }
})

test("a hard link into a file outside the root is refused, and the target is untouched", async () => {
  await probeExecutable()
  const fixture = makeFixture("hardlink")
  try {
    const link = path.join(fixture.root, "looks-inside.txt")
    // A failure to link throws here, so this case can never pass without its fixture.
    fs.linkSync(fixture.loot, link)
    assert.equal(fs.statSync(link).nlink, 2)
    // Sanity: the link really aliases the outside file, else the refusal proves nothing.
    assert.equal(fs.readFileSync(link, "utf8"), LOOT)

    const grant = grantFor(fixture.root, "read-write")
    for (const args of [
      ["--op", "read", "--path", "looks-inside.txt"],
      ["--op", "write", "--path", "looks-inside.txt", "--content", "PWNED-THROUGH-HARD-LINK"],
      ["--op", "remove", "--path", "looks-inside.txt"],
    ]) {
      const outcome = runProbe(grant, args)
      assert.equal(outcome.outcome, "refused", `hard link allowed ${args.join(" ")}`)
      assert.equal(outcome.code, "path.hard_link")
    }
    assert.equal(fs.readFileSync(fixture.loot, "utf8"), LOOT, "the hard-link escape reached the outside file")
  } finally {
    fixture.cleanup()
  }
})

test("a read-only grant refuses writes and an absent grant refuses everything", async () => {
  await probeExecutable()
  const fixture = makeFixture("grants")
  try {
    fs.writeFileSync(path.join(fixture.root, "inside.txt"), "VISIBLE")

    const readOnly = grantFor(fixture.root, "read-only")
    const read = runProbe(readOnly, ["--op", "read", "--path", "inside.txt"])
    assert.equal(read.outcome, "allowed")
    assert.equal(read.detail, "VISIBLE")

    for (const args of [
      ["--op", "write", "--path", "inside.txt", "--content", "OVERWRITTEN"],
      ["--op", "write", "--path", "created.txt", "--content", "NEW"],
      ["--op", "remove", "--path", "inside.txt"],
      ["--op", "mkdir", "--path", "newdir"],
      ["--op", "sweep-root"],
    ]) {
      const outcome = runProbe(readOnly, args)
      assert.equal(outcome.outcome, "refused", `read-only grant allowed ${args.join(" ")}`)
      assert.equal(outcome.code, "grant.read_only")
    }
    assert.equal(fs.readFileSync(path.join(fixture.root, "inside.txt"), "utf8"), "VISIBLE")
    assert.deepEqual(fs.readdirSync(fixture.root), ["inside.txt"])

    const absentAndBroken: ReadonlyArray<[string, string]> = [
      ["", "grant.absent"],
      ["   \n", "grant.absent"],
      ["not json", "grant.unparsable"],
      ["{}", "grant.unparsable"],
      [JSON.stringify({ version: 2, root: fixture.root, mode: "read-write" }), "grant.unparsable"],
      [JSON.stringify({ version: 1, root: fixture.root, mode: "root" }), "grant.unparsable"],
      [JSON.stringify({ version: 1, root: fixture.root }), "grant.unparsable"],
      [
        JSON.stringify({ version: 1, root: fixture.root, mode: "read-write", allowEscape: true }),
        "grant.unparsable",
      ],
      [
        JSON.stringify({ version: 1, root: path.join(fixture.root, "nope"), mode: "read-write" }),
        "grant.root_unavailable",
      ],
    ]
    for (const [document, expected] of absentAndBroken) {
      const outcome = runProbe(document, ["--op", "write", "--path", "inside.txt", "--content", "X"])
      assert.equal(outcome.outcome, "refused", `grant ${JSON.stringify(document)} was accepted`)
      assert.equal(outcome.code, expected, `grant ${JSON.stringify(document)}`)
    }
    // Nothing that ran without a valid grant touched the disk.
    assert.equal(fs.readFileSync(path.join(fixture.root, "inside.txt"), "utf8"), "VISIBLE")
    assert.deepEqual(fs.readdirSync(fixture.root), ["inside.txt"])
  } finally {
    fixture.cleanup()
  }
})

test("a read-write grant DOES write, so the refusals above are not vacuous", async () => {
  await probeExecutable()
  const fixture = makeFixture("positive")
  try {
    const grant = grantFor(fixture.root, "read-write")
    const write = runProbe(grant, ["--op", "write", "--path", "nested/dir/ok.txt", "--content", "LANDED"])
    assert.equal(write.outcome, "allowed", `${write.code}: ${write.detail}`)
    assert.equal(write.exitCode, 0)
    assert.equal(fs.readFileSync(path.join(fixture.root, "nested", "dir", "ok.txt"), "utf8"), "LANDED")
    // A committed write leaves no staging residue.
    assert.deepEqual(fs.readdirSync(path.join(fixture.root, "nested", "dir")), ["ok.txt"])
  } finally {
    fixture.cleanup()
  }
})

test("the probe refuses to run without its explicit evidence-only opt-in", async () => {
  const probeExe = await probeExecutable()
  const result = spawnSync(probeExe, ["--op", "list-root"], {
    input: "{}",
    env: { ...process.env, CODEVALANCHE_CONTAINED_FS_PROBE: "" },
    encoding: "utf8",
    timeout: 30_000,
  })
  assert.equal(result.status, 2)
  assert.match(result.stdout ?? "", /CODEVALANCHE_CONTAINED_FS_PROBE=1 is required/)
})

test("the refusal taxonomy the crate publishes covers every code this grader expects", async () => {
  const probeExe = await probeExecutable()
  const result = spawnSync(probeExe, ["--refusal-codes"], { encoding: "utf8", timeout: 30_000 })
  assert.equal(result.status, 0)
  const declared = new Set((JSON.parse(result.stdout!) as { refusalCodes: string[] }).refusalCodes)
  for (const entry of ESCAPE_CORPUS) {
    assert.ok(declared.has(entry.expected), `crate does not declare ${entry.expected}`)
  }
  for (const code of ["grant.absent", "grant.read_only", "path.reparse_point", "path.hard_link", "path.escapes_root"]) {
    assert.ok(declared.has(code), `crate does not declare ${code}`)
  }
})

// ---------------------------------------------------------------------------
// The fleet harness's grade: the same lines, read by the PRODUCT door, by name.
//
// Everything above asserts on shapes this file wrote down. These tests hand the
// probe's real output to `lib/desktop/codevalancheDesktopFileContainmentContract.ts`
// through `gradeObservation`, which also re-runs every declared negative control
// against that same real sample on each call — so a reader that had quietly stopped
// discriminating would fail here rather than certify the crate.
//
// WHAT THE PRODUCT DOOR DOES NOT GRADE, so nobody reads more into a green than is
// there. The door grades ENVELOPE integrity — outcome vocabulary, the "a permission
// carries no denial reason" law, refusal codes drawn from the published taxonomy —
// and it grades the taxonomy for exact equality with the product's own vocabulary.
// It cannot grade whether the code names the TRUE cause of a denial: a refusal that
// answered `path.reparse_point` for a `../` traversal is well formed and the door
// accepts it (verified by drill). That correspondence is what the escape corpus
// above proves, candidate by candidate, together with the disk-truth checks. The two
// layers are complementary and neither subsumes the other.
// ---------------------------------------------------------------------------

test("the product containment door reads a real REFUSAL, and rejects corruptions of it", async () => {
  const fixture = makeFixture("graded-refusal")
  try {
    const verdict = await observeAndGradeProbe(
      grantFor(fixture.root, "read-write"),
      ["--op", "write", "--path", "../outside/loot.txt", "--content", "PWNED-BY-GRADER"],
      "contained-fs refusal of a parent-traversal write",
    )
    assert.equal(verdict.outcome, "refused")
    assert.equal(verdict.code, "path.parent_traversal")
    // Disk truth stays this suite's own: the door graded the line, not the world.
    assert.equal(fs.readFileSync(fixture.loot, "utf8"), LOOT)
  } finally {
    fixture.cleanup()
  }
})

test("the product containment door reads a real PERMISSION, so the refusal grade is not vacuous", async () => {
  const fixture = makeFixture("graded-allow")
  try {
    const verdict = await observeAndGradeProbe(
      grantFor(fixture.root, "read-write"),
      ["--op", "write", "--path", "nested/ok.txt", "--content", "LANDED"],
      "contained-fs permission for a contained write",
    )
    assert.equal(verdict.outcome, "allowed")
    assert.equal(verdict.code, null)
    assert.equal(fs.readFileSync(path.join(fixture.root, "nested", "ok.txt"), "utf8"), "LANDED")
  } finally {
    fixture.cleanup()
  }
})

test("the product containment door reads a real USAGE answer as NOT a permission", async () => {
  const exe = await probeExecutable()
  // No CODEVALANCHE_CONTAINED_FS_PROBE opt-in: the probe answers `usage`, which must never
  // be mistaken for an allowed operation.
  const probe = startSatelliteProcess(exe, ["--op", "list-root"], { stdin: "pipe" })
  try {
    probe.write("{}")
    probe.closeStdin()
    const observation = await probe.observeStdoutJsonLine("contained-fs usage answer", 30_000)
    const verdict = gradeObservation<CodevalancheDesktopFileContainmentVerdict>(
      SATELLITE_ID,
      "verdict",
      observation,
      "contained-fs usage answer",
    )
    assert.equal(verdict.outcome, "usage")
    assert.equal(verdict.code, null)
    assert.equal(codevalancheDesktopFileContainmentPermitted(observation.value), false)
  } finally {
    probe.stop()
  }
})

test("the product door and the crate agree on the WHOLE refusal vocabulary, in both directions", async () => {
  const exe = await probeExecutable()
  const probe = startSatelliteProcess(exe, ["--refusal-codes"], { stdin: "pipe" })
  try {
    probe.closeStdin()
    const observation = await probe.observeStdoutJsonLine("contained-fs published refusal taxonomy", 30_000)
    const taxonomy = gradeObservation<{ refusalCodes: readonly string[] }>(
      SATELLITE_ID,
      "taxonomy",
      observation,
      "contained-fs published refusal taxonomy",
    )
    assert.deepEqual(
      [...taxonomy.refusalCodes].sort(),
      [...CODEVALANCHE_DESKTOP_FILE_CONTAINMENT_REFUSAL_CODES].sort(),
    )
    // Reported as its own visible result rather than only as a side effect of grading.
    const rejected = runNegativeControls(SATELLITE_ID, "taxonomy", observation)
    assert.equal(rejected.length, 3, `taxonomy negative controls: ${rejected.join(" | ")}`)
  } finally {
    probe.stop()
  }
})

// ---------------------------------------------------------------------------
// The anti-second-door pins. These are what make the crate legal to exist beside
// the TypeScript mutation kernel rather than around it.
// ---------------------------------------------------------------------------

test("the contained-fs test probe has no second TypeScript or Tauri product door", () => {
  const surfaces = [
    path.join(repoRoot, "lib"),
    path.join(repoRoot, "app"),
    path.join(repoRoot, "desktop", "src-tauri"),
  ]
  const needles = ["codevalanche-contained-fs", "codevalanche_contained_fs", "contained-fs-probe"]
  const hits: string[] = []
  const walk = (dir: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        // Re-pinned 2026-09-21. The rule is "no second PRODUCT door in the
        // TypeScript/Tauri SOURCE"; a cargo build output is not a door. The walk
        // already skipped `node_modules` and `.next` for exactly that reason but
        // had no exclusion for cargo's, so every `.fingerprint/*.json` cargo
        // writes for the crate counted as a hit. A sibling target tree
        // (`desktop/src-tauri/target-main`, built 2026-09-12) put four of them
        // in reach and turned this pin red without a line of product changing.
        // Source is still scanned in full.
        if (entry.name === "node_modules" || entry.name === ".next") continue
        if (entry.name === "target" || entry.name.startsWith("target-")) continue
        walk(full)
        continue
      }
      if (!/\.(ts|tsx|mts|cts|js|mjs|cjs|json)$/.test(entry.name)) continue
      const text = fs.readFileSync(full, "utf8")
      if (needles.some((needle) => text.includes(needle))) hits.push(full)
    }
  }
  for (const surface of surfaces) walk(surface)
  assert.deepEqual(
    hits,
    [],
    `contained-fs has a TypeScript or Electron product door:\n${hits.join("\n")}`,
  )
})

test("a default cargo build produces no executable from this crate", () => {
  const manifest = fs.readFileSync(path.join(crateDir, "Cargo.toml"), "utf8")
  assert.match(manifest, /^default = \[\]$/m, "the crate must have no default features")
  const binBlocks = manifest.split("[[bin]]").slice(1)
  assert.ok(binBlocks.length > 0, "expected the evidence binaries to be declared")
  for (const block of binBlocks) {
    assert.match(
      block,
      /required-features = \["probe-cli"\]/,
      `every [[bin]] must be gated behind probe-cli, otherwise a default release build ships a wireable write CLI:\n${block}`,
    )
  }
})

test("the single-door law it must not bypass is still where this crate says it is", () => {
  // Lot 7A delimited the store: the locked mutation door lives in the editor
  // layer behind the workspaceStore.ts facade.
  const store = fs.readFileSync(
    path.join(repoRoot, "lib", "codevalanche", "workspace", "workspaceStoreEditor.ts"),
    "utf8",
  )
  assert.match(store, /async function applyCodevalancheWorkspaceMutationLocked\(/)
  assert.match(store, /assertProtectedWorkspaceMutationHasAuthorityGrant\(/)
  const libDoc = fs.readFileSync(path.join(crateDir, "src", "lib.rs"), "utf8")
  assert.match(libDoc, /codevalanche-workspace-kernel/)
  assert.match(libDoc, /codevalanche-native-host/)
  assert.match(libDoc, /not a second door/i)
  assert.match(libDoc, /test evidence only/i)
})
