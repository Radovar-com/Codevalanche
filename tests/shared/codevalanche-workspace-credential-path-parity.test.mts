// The TypeScript half of the credential-floor parity pin.
//
// `codevalanche-index-core` reads workspace files and answers searches from Rust. If
// its notion of "this path is a credential" is narrower than the product's, the
// Rust path becomes a way to obtain content the TypeScript path refuses -- not a
// faster search, a hole with a benchmark attached. That is not hypothetical: the
// first Rust floor was a hand-written glob list, compiled case-SENSITIVELY, that
// missed `.git`, `.creator`, `.codex-run`, `.azure`, four credential file names,
// all five multi-segment paths such as `.kube/config`, and the `secret.json`
// file form.
//
// The fix was to port the authority rather than approximate it, and to pin the
// port from BOTH sides against one corpus:
//
//   * This file re-runs `isCodevalancheWorkspaceCredentialOrInternalPath` over the
//     corpus. It goes red the moment product policy changes, before anyone
//     reaches the Rust.
//   * `codevalanche-index-core`'s `parity` test runs the Rust port over the same
//     file. It stays red until the Rust follows.
//
// Neither side regenerates the corpus. A test that repairs its own fixture
// proves only that it can write files.

import "../_helpers/declareTestRuntime.mts"

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

import { isCodevalancheWorkspaceCredentialOrInternalPath } from "../../lib/codevalanche/workspace/workspacePathPolicyShared.ts"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const CORPUS_PATH = path.join(REPO_ROOT, "tests", "fixtures", "credential-path-parity.json")
const REGENERATE = "node scripts/generate-credential-path-parity-corpus.mjs"

type Corpus = {
  readonly corpusVersion: string
  readonly source: string
  readonly totals: { readonly cases: number; readonly refused: number; readonly allowed: number }
  readonly cases: ReadonlyArray<{ readonly path: string; readonly refused: boolean }>
}

function readCorpus(): Corpus {
  return JSON.parse(readFileSync(CORPUS_PATH, "utf8")) as Corpus
}

test("the checked-in verdicts still match the live product predicate", () => {
  const corpus = readCorpus()
  const drifted: string[] = []
  for (const entry of corpus.cases) {
    const live = isCodevalancheWorkspaceCredentialOrInternalPath(entry.path)
    if (live !== entry.refused) {
      drifted.push(
        `${JSON.stringify(entry.path)}: corpus says ${entry.refused ? "REFUSED" : "allowed"}, `
        + `policy now says ${live ? "REFUSED" : "allowed"}`,
      )
    }
  }
  assert.deepEqual(
    drifted,
    [],
    `workspace path policy changed and the parity corpus is stale.\n`
    + `Regenerate with \`${REGENERATE}\`, read the diff, then update the Rust port in\n`
    + `desktop/native/rust/kernel/codevalanche-index-core/src/credential_policy.rs.\n\n`
    + drifted.join("\n"),
  )
})

test("the corpus covers every clause of the policy", () => {
  // A parity corpus is only as strong as its coverage: agreement on a hundred
  // ordinary source paths says nothing about `.kube/config`. Each probe below
  // is a clause of the authority, and a clause with no case in the corpus is a
  // clause neither language is being checked on.
  const corpus = readCorpus()
  const present = new Set(corpus.cases.map((entry) => entry.path))
  const clauseProbes = [
    ".git/config",
    ".creator/state.json",
    ".codex-run/log.txt",
    ".ssh/id_rsa",
    ".aws/credentials",
    ".azure/accessTokens.json",
    ".gnupg/secring.gpg",
    "secrets/token.txt",
    "credentials/aws.json",
    ".config/gcloud/credentials.db",
    ".config/gh/hosts.yml",
    ".docker/config.json",
    ".kube/config",
    ".terraform.d/credentials.tfrc.json",
    ".claude/.credentials.json",
    ".codex/auth.json",
    "mobile-bridge/devices.json",
    ".creator-bridge/devices.json",
    ".credentials.json",
    "devices.json",
    ".env",
    ".env.local",
    ".env.example",
    ".envrc",
    ".npmrc",
    ".pypirc",
    ".netrc",
    ".git-credentials",
    ".gitconfig",
    "secret.json",
    "secrets.yaml",
    "id_rsa",
    "id_rsa.pub",
    "main.tfstate",
    "infra/main.tfstate.backup",
    "a.pem",
    "a.keystore",
  ]
  const missing = clauseProbes.filter((probe) => !present.has(probe))
  assert.deepEqual(missing, [], `the corpus has no case for: ${missing.join(", ")}`)
})

test("case variants are in the corpus, because the product ships on a case-insensitive filesystem", () => {
  // The original Rust floor could be bypassed by holding the shift key. If the
  // corpus loses its uppercase cases, that bypass stops being detectable.
  const corpus = readCorpus()
  const present = new Set(corpus.cases.map((entry) => entry.path))
  // Asserted as a property rather than as literal strings: the generator picks
  // which variants to emit, and a test that hard-codes its choices breaks when
  // the generator improves rather than when coverage is actually lost.
  for (const base of [".env", "id_rsa", ".aws/credentials", ".git/config", "a.pem"]) {
    const variants = [...present].filter(
      (candidate) => candidate !== base && candidate.toLowerCase() === base,
    )
    assert.ok(
      variants.length > 0,
      `the corpus has no case variant of ${base}; the shift-key bypass would be undetectable`,
    )
    for (const variant of variants) {
      const entry = corpus.cases.find((candidate) => candidate.path === variant)
      assert.equal(
        entry?.refused,
        true,
        `${variant} names the same file as ${base} and must carry the same refusal`,
      )
    }
  }
  for (const variant of [".ENV", ".Env", "ID_RSA"]) {
    assert.equal(
      isCodevalancheWorkspaceCredentialOrInternalPath(variant),
      true,
      `${variant} names the same file as its lowercase form and must be refused`,
    )
  }
})

test("the corpus exercises both answers in bulk", () => {
  // All-refusals would pass against a floor that refuses everything; all-allows
  // against one that refuses nothing.
  const corpus = readCorpus()
  const refused = corpus.cases.filter((entry) => entry.refused).length
  const allowed = corpus.cases.length - refused
  assert.ok(refused >= 100, `only ${refused} refusal cases`)
  assert.ok(allowed >= 100, `only ${allowed} allow cases`)
  assert.equal(corpus.totals.cases, corpus.cases.length)
  assert.equal(corpus.totals.refused, refused)
  assert.equal(corpus.totals.allowed, allowed)
})

test("the corpus names its own source, so a reader can find the authority", () => {
  const corpus = readCorpus()
  assert.equal(corpus.source, "lib/codevalanche/workspace/workspacePathPolicyShared.ts")
  assert.equal(corpus.corpusVersion, "1.0.0")
})
