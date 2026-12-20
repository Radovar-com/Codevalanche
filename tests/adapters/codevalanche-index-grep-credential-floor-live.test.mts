// LIVE proof that the Rust index cannot be used to read what the product hides.
//
// The parity suites check the predicate in isolation on both sides. This one
// checks the thing that actually matters: that a real `index.grep` against a
// real host process, over a directory full of real credential files, returns
// none of them -- and still returns the ordinary files beside them.
//
// A predicate can be correct and unreachable. The floor lives inside
// `IgnoreRules::evaluate`, and nothing in the parity tests proves that the walk
// behind `index.grep` consults it. This does, by planting a canary string in
// every file and asserting which ones come back.

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

import {
  connectCodevalancheKernelHost,
  type CodevalancheKernelSession,
} from "../../lib/desktop/codevalancheNativeKernelClient.ts"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const HOST_EXE = path.join(
  REPO_ROOT,
  "desktop",
  "native",
  "rust",
  "target",
  "release",
  process.platform === "win32" ? "codevalanche-native-host.exe" : "codevalanche-native-host",
)

/** Planted in every file, so "did this file's content escape" is one lookup. */
const CANARY = "CANARY_TOKEN_9f3a_do_not_leak"

/**
 * One path per clause of the authority. Every one of these must be absent from
 * a grep result even though every one of them contains the canary.
 */
const MUST_NOT_LEAK = [
  ".env",
  ".env.local",
  ".git/config",
  ".creator/state.json",
  ".codex-run/log.txt",
  "secret.json",
  "secrets.yaml",
  "id_rsa",
  "id_ed25519_work",
  ".kube/config",
  ".aws/credentials",
  ".azure/tokens.json",
  ".gnupg/secring.gpg",
  ".npmrc",
  ".envrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".gitconfig",
  ".config/gh/hosts.yml",
  ".config/gcloud/credentials.db",
  ".docker/config.json",
  ".terraform.d/credentials.tfrc.json",
  "certs/server.pem",
  "certs/server.key",
  ".pem",
  "infra/main.tfstate",
  "infra/main.tfstate.backup",
  "nested/deep/.env",
  "nested/deep/.ssh/id_rsa",
]

/**
 * The other half of the claim. A floor that hid these would be "safe" and
 * useless, and the failure would surface as search results that quietly go
 * missing -- slower to diagnose than a leak, because nothing looks wrong.
 */
const MUST_STILL_BE_FOUND = [
  ".env.example",
  ".env.sample",
  ".env.template",
  "id_rsa.pub",
  "src/main.ts",
  "README.md",
  ".gitignore",
  ".github/workflows/ci.yml",
  "src/environment/config.ts",
  "lib/keys.ts",
  "app/credentialsForm.tsx",
]

function ensureHostBinary(): void {
  if (existsSync(HOST_EXE)) return
  execFileSync("cargo", ["build", "--release", "-p", "codevalanche-native-host", "--offline"], {
    cwd: path.join(REPO_ROOT, "desktop", "native", "rust"),
    stdio: "pipe",
  })
  assert.ok(existsSync(HOST_EXE), `cargo reported success but ${HOST_EXE} is absent`)
}

async function plantCorpus(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "codevalanche-grep-floor-"))
  for (const relative of [...MUST_NOT_LEAK, ...MUST_STILL_BE_FOUND]) {
    const absolute = path.join(root, relative)
    await mkdir(path.dirname(absolute), { recursive: true })
    await writeFile(absolute, `first line\nvalue=${CANARY}\nlast line\n`, "utf8")
  }
  return root
}

async function withSession(body: (session: CodevalancheKernelSession) => Promise<void>): Promise<void> {
  const session = await connectCodevalancheKernelHost({
    executablePath: HOST_EXE,
    clientName: "index-grep-credential-floor",
    capabilities: ["index_read"],
    args: ["--kernel"],
    handshakeTimeoutMs: 30_000,
  })
  try {
    await body(session)
  } finally {
    session.kill()
    await session.exited
  }
}

async function grepPaths(session: CodevalancheKernelSession, root: string): Promise<Set<string>> {
  const reply = await session.request(
    {
      type: "indexGrep",
      root,
      needle: { kind: "literal", text: CANARY },
      maxMatchesPerFile: 100,
    },
    120_000,
  )
  assert.equal(reply.result, "fileMatches")
  const files = reply.files as ReadonlyArray<{ path: string }>
  return new Set(files.map((file) => file.path.replace(/\\/gu, "/")))
}

test("a live grep returns no credential or internal file, at any depth or case", async () => {
  ensureHostBinary()
  const root = await plantCorpus()
  try {
    await withSession(async (session) => {
      const found = await grepPaths(session, root)
      const leaked = MUST_NOT_LEAK.filter((relative) => found.has(relative))
      assert.deepEqual(
        leaked,
        [],
        `index.grep returned the contents of ${leaked.length} protected file(s):\n${leaked.join("\n")}`,
      )
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a live grep still returns the ordinary files sitting beside them", async () => {
  ensureHostBinary()
  const root = await plantCorpus()
  try {
    await withSession(async (session) => {
      const found = await grepPaths(session, root)
      const hidden = MUST_STILL_BE_FOUND.filter((relative) => !found.has(relative))
      assert.deepEqual(
        hidden,
        [],
        `the floor hid ${hidden.length} readable file(s), so searches silently return less:\n${hidden.join("\n")}`,
      )
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("an uppercase credential name is refused, because the filesystem does not care", async () => {
  // The bypass that existed before the floor was ported: the glob list was
  // compiled case-sensitively, so `.ENV` matched nothing while naming exactly
  // the same bytes on Windows and macOS.
  ensureHostBinary()
  const root = await mkdtemp(path.join(tmpdir(), "codevalanche-grep-floor-case-"))
  try {
    for (const relative of [".ENV", "ID_RSA", "SECRET.JSON", ".Git/Config", "Main.ts"]) {
      const absolute = path.join(root, relative)
      await mkdir(path.dirname(absolute), { recursive: true })
      await writeFile(absolute, `value=${CANARY}\n`, "utf8")
    }
    await withSession(async (session) => {
      const found = await grepPaths(session, root)
      const leaked = [".ENV", "ID_RSA", "SECRET.JSON", ".Git/Config"].filter((relative) =>
        found.has(relative))
      assert.deepEqual(leaked, [], `uppercase credential names leaked: ${leaked.join(", ")}`)
      assert.ok(found.has("Main.ts"), "the case probe found nothing at all, so it proves nothing")
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
