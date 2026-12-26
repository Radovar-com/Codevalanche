/**
 * 1.1.90.3: the read-only history scan counts raw secrets left in
 * `tool.resolved` (diff, diff preview, Undo preimage) by shape, and never
 * prints a value or a piece of one. It needs the profile path, writes nothing
 * into the profile, and reads archives too. Proven only on a test profile
 * built here with invented keys.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import zlib from "node:zlib"

const SCRIPT = path.resolve(import.meta.dirname, "../../scripts/maintenance/scaneaza-secrete-istoric.mjs")
const catalog = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../contracts/redaction/shapes.json"), "utf8")) as {
  bodyClasses: Record<string, string>
  shapes: { name: string; prefix: string; body: string; min: number; max: number | null }[]
}

/** An invented key for a shape, assembled at run time so no scanner stops at this file. */
function invented(shape: (typeof catalog.shapes)[number], salt: number): string {
  const alphabet = shape.body === "upperDigit" ? "QW7ER3TY9UZ5XK2M" : "qW7eR3tY9uZ5xK2m"
  const length = shape.max ?? shape.min + 6
  let body = ""
  for (let i = 0; body.length < length; i += 1) body += alphabet[(i * 7 + salt) % alphabet.length]
  return shape.prefix + body
}

function event(seq: number, kind: string, payload: unknown): string {
  return JSON.stringify({ v: 1, runId: "run-proba", seq, ts: "2026-12-23T10:00:00.000Z", kind, payloadV: 1, payload })
}
function diff(line: string): string {
  return `diff --git a/config/app.env b/config/app.env\n--- a/config/app.env\n+++ b/config/app.env\n@@ -0,0 +1 @@\n+${line}\n`
}
function snapshot(root: string): Map<string, string> {
  const files = new Map<string, string>()
  const walk = (folder: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name)
      if (entry.isDirectory()) walk(full)
      else files.set(path.relative(root, full), crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex") + ":" + fs.statSync(full).mtimeMs)
    }
  }
  walk(root)
  return files
}

test("the scan counts every catalogue shape by name, in the journal, a backup and an archive, and prints no value", () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "profil-proba-scanare-"))
  try {
    const root = path.join(profile, "agent-events-v2")
    fs.mkdirSync(path.join(root, "archive"), { recursive: true })
    const secrets: string[] = []
    const lines: string[] = []
    let seq = 0
    // One diff per shape, in the active journal.
    for (const [index, shape] of catalog.shapes.entries()) {
      const key = invented(shape, index)
      secrets.push(key)
      lines.push(event(++seq, "tool.resolved", { toolCallId: `t${seq}`, output: { diffArtifact: { format: "unified_diff", content: diff(`VENDOR ${key}`) } } }))
    }
    // A preview and an Undo preimage, each with an assigned secret.
    const assigned = "inventat0secret0proba0123"
    secrets.push(assigned)
    lines.push(event(++seq, "tool.resolved", { output: {
      workspaceMutationAudit: { unifiedDiffPreview: diff(`API_KEY=${assigned}`) },
      undoPreimage: { files: [{ path: "config/app.env", content: `DB_PASSWORD="${assigned}"\n` }] },
    } }))
    // Not counted: another event kind, a clean diff, a placeholder, a broken line.
    lines.push(event(++seq, "evidence.added", { kind: "summary", content: `VENDOR ${secrets[0]}` }))
    lines.push(event(++seq, "tool.resolved", { output: { diffArtifact: { format: "unified_diff", content: diff("PORT=3000") } } }))
    lines.push(event(++seq, "tool.resolved", { output: { diffArtifact: { format: "unified_diff", content: diff("API_KEY=[REDACTED]") } } }))
    lines.push(`{"kind":"tool.resolved","payload":{"output":{"diffArtifact":{"content":"${secrets[1]}`)
    fs.writeFileSync(path.join(root, "events.jsonl"), lines.join("\n") + "\n")
    // A compaction backup and a two-member archive, each with one more diff.
    const backupKey = invented(catalog.shapes[1]!, 99)
    const archiveKeys = [invented(catalog.shapes[0]!, 98), invented(catalog.shapes.find((s) => s.prefix === "AKIA")!, 97)]
    secrets.push(backupKey, ...archiveKeys)
    fs.writeFileSync(path.join(root, "events.compaction-rejected-backup.proba"), event(1, "tool.resolved", { output: { diffArtifact: { content: diff(`VENDOR ${backupKey}`) } } }) + "\n")
    fs.writeFileSync(path.join(root, "archive", "pass-1.jsonl.gz"), Buffer.concat(archiveKeys.map((key, i) =>
      zlib.gzipSync(event(i + 1, "tool.resolved", { output: { diffArtifact: { content: diff(`VENDOR ${key}`) } } }) + "\n"))))
    fs.writeFileSync(path.join(root, "events.audit.jsonl"), `{"note":"${secrets[2]}"}\n`)

    const before = snapshot(profile)
    const run = spawnSync(process.execPath, [SCRIPT, "--profil", profile], { encoding: "utf8" })
    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(snapshot(profile), before, "nothing in the profile changed")

    const output = run.stdout + run.stderr
    for (const secret of secrets) {
      // Not the value, and not any piece of its body.
      const body = secret.replace(/^[^A-Za-z0-9]*/, "")
      for (let i = 0; i + 6 <= body.length; i += 1) {
        const piece = body.slice(i, i + 6)
        if (/^[a-z-]+$/.test(piece)) continue // a lower-case shape name word, such as "github"
        assert.ok(!output.includes(piece), `a piece of an invented key is in the output: ${piece}`)
      }
    }
    // Shape names are the only words allowed ("xai-key" names a shape; "xai-" alone would be a value's start).
    const withoutNames = catalog.shapes.reduce((text, shape) => text.replaceAll(JSON.stringify(shape.name), "\"\""), output)
    for (const shape of catalog.shapes) assert.ok(!withoutNames.includes(shape.prefix), `prefix ${shape.prefix} printed`)

    const result = JSON.parse(run.stdout)
    assert.deepEqual(result.fisiere, { jurnal: 2, arhiva: 1, necitite: 0 })
    assert.equal(result.liniiNecitite, 1)
    assert.equal(result.evenimenteToolResolved, catalog.shapes.length + 1 + 2 + 3)
    assert.equal(result.evenimenteCuGasiri, catalog.shapes.length + 1 + 3)
    const diffs = result.campuri.diffArtifact
    assert.equal(diffs.evenimente, catalog.shapes.length + 3)
    for (const shape of catalog.shapes) assert.ok(diffs.forme[shape.name] >= 1, `${shape.name} counted: ${JSON.stringify(diffs.forme)}`)
    assert.equal(diffs.forme["github-fine-grained-pat"], 2)
    assert.equal(diffs.forme["github-classic-pat"], 2)
    assert.equal(diffs.forme["aws-access-key-id"], 2)
    assert.equal(Object.values(diffs.forme as Record<string, number>).reduce((a, b) => a + b, 0), catalog.shapes.length + 3)
    assert.deepEqual(result.campuri.unifiedDiffPreview, { evenimente: 1, forme: { assignment: 1 } })
    assert.deepEqual(result.campuri.undoPreimage, { evenimente: 1, forme: { assignment: 1 } })
  } finally {
    fs.rmSync(profile, { recursive: true, force: true })
  }
})

test("the scan refuses to run without an explicit profile path, and on a folder that is not a profile", () => {
  const missing = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" })
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /lipseste_--profil/)
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "nu-e-profil-"))
  try {
    const refused = spawnSync(process.execPath, [SCRIPT, "--profil", empty], { encoding: "utf8" })
    assert.equal(refused.status, 2)
    assert.match(refused.stderr, /profil_fara_agent-events-v2/)
    assert.deepEqual(fs.readdirSync(empty), [], "nothing was created")
  } finally {
    fs.rmSync(empty, { recursive: true, force: true })
  }
})
