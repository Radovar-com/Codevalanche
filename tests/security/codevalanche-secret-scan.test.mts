// The pre-commit secret scan stops a commit that adds a key, and lets
// ordinary work through. Fake tokens are assembled at run time (prefix +
// body) so this file itself never trips the scan.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { scanLine, forbiddenName, addedLines } from "../../scripts/codevalanche-secret-scan.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const scanner = path.join(root, "scripts", "codevalanche-secret-scan.mjs")
const hook = path.join(root, ".githooks", "pre-commit")

const body = (n) => "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2W3x4Y5z6".repeat(3).slice(0, n)
const fakes = {
  "github-fine-grained-pat": "github" + "_pat_" + "11AE34XHI0" + body(12) + "_" + body(59),
  "github-token": "gh" + "p_" + body(36),
  "gitlab-pat": "gl" + "pat-" + body(20),
  "slack-token": "xo" + "xb-" + "1234567890-" + body(12),
  "aws-access-key-id": "AK" + "IA" + "Q3EGRTZB7NWX5MFL",
  "huggingface-token": "h" + "f_" + body(34),
  "stripe-live-key": "s" + "k_live_" + body(24),
  "npm-token": "np" + "m_" + body(36),
  "anthropic-key": "sk" + "-ant-api03-" + body(40),
  "openai-key": "sk" + "-proj-" + body(48),
  "google-api-key": "AI" + "za" + body(35),
  "google-oauth-secret": "GOC" + "SPX-" + body(28),
  "private-key": "-----BEGIN " + "OPENSSH PRIVATE KEY-----",
  "token-in-url": "https://x-access-token:" + body(30) + "@github.com/o/r.git",
}

test("every kind of key is found in an added line", () => {
  for (const [kind, fake] of Object.entries(fakes)) {
    assert.ok(scanLine(`  value: "${fake}",`).includes(kind), `${kind} not found`)
  }
})

test("the commit scan applies the shared declarative provider rules", () => {
  for (const [prefix, value, kind] of [
    [["xo", "xe-"].join(""), body(12), "slack-token"],
    [["xo", "xo-"].join(""), body(12), "slack-token"],
    [["gs", "k_"].join(""), body(40), "groq-key"],
    [["dop", "_v1_"].join(""), body(32), "digitalocean-token"],
  ]) {
    assert.deepEqual(scanLine(prefix + value), [kind], kind)
  }
  assert.deepEqual(scanLine(["s", "k-"].join("") + body(31)), [])
  assert.deepEqual(scanLine(["s", "k-"].join("") + body(32)), ["openai-key"])
  assert.deepEqual(scanLine(["s", "k_test_"].join("") + body(24)), [])
})

test("the environment dump that leaked on 28 October is stopped", () => {
  const line = `        "GH_TOKEN": "${fakes["github-fine-grained-pat"]}",`
  assert.deepEqual(scanLine(line), ["github-fine-grained-pat"])
})

test("a Supabase service-role JWT is found, an anon one is not", () => {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  const jwt = (role) => `${enc({ alg: "HS256", typ: "JWT" })}.${enc({ iss: "supabase", role })}.${body(43)}`
  assert.deepEqual(scanLine(`key=${jwt("service_role")}`), ["supabase-service-role-jwt"])
  assert.deepEqual(scanLine(`key=${jwt("anon")}`), [])
})

test("ordinary code, prose and placeholders pass", () => {
  for (const line of [
    "const token = process.env.GH_TOKEN",
    "github_pat_ tokens are fine-grained",
    "sk-r08false-value",
    "AKIAIOSFODNN7EXAMPLE is the AWS docs example",
    "https://user@github.com/o/r.git",
    "gh" + "p_" + "x".repeat(36),
    "-----BEGIN PUBLIC KEY-----",
    "let id = 'ghp_' + rest",
  ]) {
    assert.deepEqual(scanLine(line), [], line)
  }
})

test("the allow marker lets a deliberate fixture through", () => {
  assert.deepEqual(scanLine(`"${fakes["github-token"]}" // secret-scan: allow`), [])
})

test("key files are refused by name, public keys and examples are not", () => {
  for (const p of [".env", "desktop/.env.local", "keys/feed.pem", "id_ed25519", "cert.pfx"]) assert.ok(forbiddenName(p), p)
  for (const p of [".env.example", "desktop/runtime-packs/codevalanche-pack-signing-public.pem", "tests/fixtures/a.pem", "src/env.ts"])
    assert.equal(forbiddenName(p), false, p)
})

test("only added lines are read, with their line numbers", () => {
  const diff = [
    "diff --git a/a.txt b/a.txt",
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1,2 +1,3 @@",
    "-old",
    "+new one",
    "+new two",
    "@@ -10 +11 @@",
    "+later",
  ].join("\n")
  assert.deepEqual(addedLines(diff), [
    { path: "a.txt", line: 1, text: "new one" },
    { path: "a.txt", line: 2, text: "new two" },
    { path: "a.txt", line: 11, text: "later" },
  ])
})

function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), "cv-secret-scan-"))
  const run = (args, opts = {}) =>
    spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true, ...opts })
  run(["init", "-q"])
  run(["config", "user.email", "test@example.invalid"])
  run(["config", "user.name", "test"])
  run(["config", "commit.gpgsign", "false"])
  mkdirSync(path.join(dir, "scripts"))
  mkdirSync(path.join(dir, ".githooks"))
  writeFileSync(path.join(dir, "scripts", "codevalanche-secret-scan.mjs"), readText(scanner))
  const shapes = "contracts/redaction/shapes.json"
  mkdirSync(path.dirname(path.join(dir, shapes)), { recursive: true })
  writeFileSync(path.join(dir, shapes), readText(path.join(root, shapes)))
  writeFileSync(path.join(dir, ".githooks", "pre-commit"), readText(hook), { mode: 0o755 })
  run(["config", "core.hooksPath", ".githooks"])
  return { dir, run, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}
function readText(p) {
  return spawnSync(process.execPath, ["-e", `process.stdout.write(require('fs').readFileSync(${JSON.stringify(p)},'utf8'))`], { encoding: "utf8" }).stdout
}

test("the real pre-commit hook stops a commit with a key and names the file, not the key", () => {
  const r = repo()
  try {
    writeFileSync(path.join(r.dir, "startup.json"), `{"GH_TOKEN": "${fakes["github-fine-grained-pat"]}"}\n`)
    r.run(["add", "startup.json"])
    const commit = r.run(["commit", "-qm", "audit"])
    assert.notEqual(commit.status, 0, "the commit went through")
    assert.match(commit.stderr, /startup\.json:1 {2}\(github-fine-grained-pat\)/)
    assert.equal(commit.stderr.includes(fakes["github-fine-grained-pat"].slice(11)), false, "the key was printed")
    assert.equal(r.run(["rev-parse", "--verify", "-q", "HEAD"]).status === 0, false, "a commit exists")
  } finally {
    r.cleanup()
  }
})

test("the real pre-commit hook lets ordinary work through", () => {
  const r = repo()
  try {
    writeFileSync(path.join(r.dir, "a.ts"), "export const token = process.env.GH_TOKEN\n")
    r.run(["add", "-A"])
    const commit = r.run(["commit", "-qm", "work"])
    assert.equal(commit.status, 0, commit.stderr)
  } finally {
    r.cleanup()
  }
})

test("--range finds a key in a commit made without the hook (CI)", () => {
  const r = repo()
  try {
    writeFileSync(path.join(r.dir, "a.txt"), "start\n")
    r.run(["add", "-A"])
    r.run(["commit", "-qm", "base"])
    writeFileSync(path.join(r.dir, "b.txt"), `x ${fakes["slack-token"]}\n`)
    r.run(["add", "-A"])
    r.run(["commit", "-qm", "leak", "--no-verify"])
    const scan = spawnSync(process.execPath, [path.join(r.dir, "scripts", "codevalanche-secret-scan.mjs"), "--range", "HEAD~1..HEAD"], {
      cwd: r.dir,
      encoding: "utf8",
    })
    assert.equal(scan.status, 1, scan.stderr)
    assert.match(scan.stderr, /b\.txt:1 {2}\(slack-token\)/)
  } finally {
    r.cleanup()
  }
})

test("the scan's own sources and this test pass the scan", () => {
  const scan = spawnSync(process.execPath, [scanner, "--files", scanner, fileURLToPath(import.meta.url), hook], { encoding: "utf8" })
  assert.equal(scan.status, 0, scan.stderr)
})
