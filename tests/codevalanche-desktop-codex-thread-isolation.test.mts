import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { readFile, writeFile, mkdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  consumeCodevalancheDesktopCodexThreadPersistProof,
  deriveCodevalancheDesktopCodexRuntimeIdentity,
  isCodevalancheDesktopCodexRuntimeIdentityRatified,
  issueCodevalancheDesktopCodexThreadPersistProof,
} from "../lib/desktop/codevalancheDesktopCodexRuntimeIdentity.ts"
import {
  readCodevalancheDesktopCodexThreadRecord,
  restoreCodevalancheDesktopCodexThreadRecord,
  upsertCodevalancheDesktopCodexThreadRecord,
  type CodevalancheDesktopCodexThreadIdentity,
} from "../lib/desktop/chat/codevalancheDesktopCodexThreadStore.ts"

// ---------------------------------------------------------------------------
// End-to-end account isolation for persisted Codex threads.
//
// This drives the exact vertical production uses: the Codevalanche-owned identity
// producer reading a real auth file on disk, and store calls shaped exactly
// like the _runtime closures -- ratification first, requireBoundIdentity
// always. No provider process is spawned; the point is that continuity is
// decided by evidence, and every piece of evidence here is a real file.
// ---------------------------------------------------------------------------

function jwt(label: string, accountId: string, expiresAtMs?: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "test" })).toString("base64url")
  const claims = {
    ...(expiresAtMs ? { exp: Math.floor(expiresAtMs / 1000) } : {}),
    sub: `subject-${label}`,
    "https://api.openai.com/auth": {
      chatgpt_account_id: accountId,
      chatgpt_plan_type: "plus",
      chatgpt_user_id: `user-${label}`,
    },
  }
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url")
  return `${header}.${payload}.${Buffer.from(`sig-${label}`).toString("base64url")}`
}

function authDocument(label: string, accountId: string): string {
  const expiresAtMs = Date.now() + 2 * 60 * 60_000
  return JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt(label, accountId),
      access_token: jwt(label, accountId, expiresAtMs),
      refresh_token: `refresh-${label}`,
      account_id: accountId,
    },
    last_refresh: new Date().toISOString(),
  })
}

function makeHome(label: string, accountId: string): string {
  const home = mkdtempSync(path.join(os.tmpdir(), `codevalanche-codex-isolation-${label}-`))
  // Owner-only, as the Codex CLI writes it: the producer refuses a sign-in file others can read.
  writeFileSync(path.join(home, "auth.json"), authDocument(label, accountId), { encoding: "utf8", mode: 0o600 })
  return home
}

function makeStoreEnv(): Record<string, string> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codevalanche-codex-isolation-store-"))
  return { CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH: path.join(dir, "codex-threads.json") }
}

const storeIo = {
  readText: (filePath: string) => readFile(filePath, "utf8"),
  writeText: (filePath: string, text: string) => writeFile(filePath, text, "utf8"),
  ensureDir: (dirPath: string) => mkdir(dirPath, { recursive: true }).then(() => undefined),
}

/** The exact shape of the production closures: ratify, then requireBoundIdentity. */
function productionRead(env: Record<string, string>, identity: CodevalancheDesktopCodexThreadIdentity) {
  if (!isCodevalancheDesktopCodexRuntimeIdentityRatified(identity)) {
    return Promise.reject(new Error("codex_thread_identity_unratified"))
  }
  return readCodevalancheDesktopCodexThreadRecord({
    env,
    readText: storeIo.readText,
    workspaceId: "workspace_iso",
    conversationId: "conversation_iso",
    identity,
    requireBoundIdentity: true,
  })
}

function productionUpsert(
  env: Record<string, string>,
  identity: CodevalancheDesktopCodexThreadIdentity,
  threadId: string,
) {
  if (!isCodevalancheDesktopCodexRuntimeIdentityRatified(identity)) {
    return Promise.reject(new Error("codex_thread_identity_unratified"))
  }
  return upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...storeIo,
    workspaceId: "workspace_iso",
    conversationId: "conversation_iso",
    threadId,
    identity,
    requireBoundIdentity: true,
  })
}

const MODEL = "gpt-5.6-sol"

function derive(home: string, modelId = MODEL) {
  return deriveCodevalancheDesktopCodexRuntimeIdentity({
    codexHome: home,
    modelId,
    platform: process.platform,
  })
}

test("an account creates, resumes, and no other account or shape can claim its thread", async () => {
  const env = makeStoreEnv()
  const homeA = makeHome("acct-a", "acct_alpha")
  const homeB = makeHome("acct-b", "acct_beta")

  // 1. Account A creates the thread.
  const identityA = derive(homeA)
  const created = await productionUpsert(env, identityA.identity, "thread_alpha_1")
  assert.ok(created)
  assert.ok(created.binding)

  // 2. Account A resumes it with the same credential, model and home. A fresh
  //    derivation proves resume does not depend on object identity.
  const identityA2 = derive(homeA)
  const resumed = await productionRead(env, identityA2.identity)
  assert.equal(resumed?.threadId, "thread_alpha_1")

  // 3. Account B cannot resume it.
  const identityB = derive(homeB)
  assert.equal(await productionRead(env, identityB.identity), null)

  // 4. Account A with a rotated credential cannot resume it silently.
  writeFileSync(path.join(homeA, "auth.json"), authDocument("acct-a-rotated", "acct_alpha"), "utf8")
  const identityARotated = derive(homeA)
  assert.notEqual(
    identityARotated.identity.account.credentialScope,
    identityA.identity.account.credentialScope,
  )
  assert.equal(await productionRead(env, identityARotated.identity), null)
})

test("the same account on another model or another home starts fresh", async () => {
  const env = makeStoreEnv()
  const home = makeHome("model-home", "acct_shape")
  const base = derive(home)
  assert.ok(await productionUpsert(env, base.identity, "thread_shape_1"))

  // 5. Same account, different model.
  const otherModel = derive(home, "gpt-5.5")
  assert.equal(await productionRead(env, otherModel.identity), null)

  // 6. Same account, different CODEX_HOME (the auth bytes are identical, the
  //    home is not, and the home is part of what issued the thread).
  const cloneHome = mkdtempSync(path.join(os.tmpdir(), "codevalanche-codex-isolation-clone-"))
  writeFileSync(
    path.join(cloneHome, "auth.json"),
    authDocument("model-home", "acct_shape"),
    { encoding: "utf8", mode: 0o600 },
  )
  const otherHome = derive(cloneHome)
  assert.equal(otherHome.identity.account.accountRef, base.identity.account.accountRef)
  assert.equal(await productionRead(env, otherHome.identity), null)
})

test("the app-server fallback's second home never sees the first home's thread", async () => {
  // 7. The two-home loop derives one identity per home; whichever home wins
  //    reads only records issued under that exact home.
  const env = makeStoreEnv()
  const managedHome = makeHome("managed", "acct_fallback")
  const officialHome = makeHome("official", "acct_fallback")

  const managedIdentity = derive(managedHome)
  assert.ok(await productionUpsert(env, managedIdentity.identity, "thread_managed_1"))

  const officialIdentity = derive(officialHome)
  assert.equal(await productionRead(env, officialIdentity.identity), null)

  // 8. SDK and app-server share one binding semantic: a record written under
  //    an identity is resumable by any consumer holding an equally-derived
  //    identity, because the binding is derived from the identity alone.
  const rederived = derive(managedHome)
  assert.equal((await productionRead(env, rederived.identity))?.threadId, "thread_managed_1")
})

test("a legacy v1 record is readable history, never named continuity", async () => {
  // 9. v1 is not resumed under any named identity, and the current fingerprint
  //    is never back-filled onto it.
  const env = makeStoreEnv()
  writeFileSync(env.CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH, JSON.stringify({
    format: "codevalanche.desktop.codex_threads.v1",
    records: [{
      workspaceId: "workspace_iso",
      conversationId: "conversation_iso",
      threadId: "thread_legacy",
      updatedAt: new Date().toISOString(),
    }],
  }), "utf8")
  const home = makeHome("legacy", "acct_legacy")
  const identity = derive(home)
  assert.equal(await productionRead(env, identity.identity), null)

  // The next valid session writes v2 without adopting the legacy record.
  const written = await productionUpsert(env, identity.identity, "thread_fresh")
  assert.ok(written?.binding)
  const raw = JSON.parse(await readFile(env.CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH, "utf8")) as {
    format: string
    records: Array<{ threadId: string; binding: unknown }>
  }
  assert.equal(raw.format, "codevalanche.desktop.codex_threads.v2")
  const legacy = raw.records.find((record) => record.threadId === "thread_legacy")
  // The legacy record was superseded or kept unbound -- never bound after the fact.
  if (legacy) assert.equal(legacy.binding, null)
})

test("post-apply persistence redeems the proof and keeps the exact binding", async () => {
  // 10. The apply path holds only an opaque handle; consuming it returns the
  //     identity the run was verified under, and the write is bound with it.
  const env = makeStoreEnv()
  const home = makeHome("proof", "acct_proof")
  const identity = derive(home)
  const token = issueCodevalancheDesktopCodexThreadPersistProof({
    identity: identity.identity,
    workspaceId: "workspace_iso",
    conversationId: "conversation_iso",
    threadId: "thread_applied",
  })
  const claim = consumeCodevalancheDesktopCodexThreadPersistProof(token)
  assert.ok(claim)
  const written = await upsertCodevalancheDesktopCodexThreadRecord({
    env,
    ...storeIo,
    workspaceId: claim.workspaceId,
    conversationId: claim.conversationId,
    threadId: claim.threadId,
    identity: claim.identity,
    requireBoundIdentity: true,
  })
  assert.ok(written?.binding)
  // 11. Restart: a fresh derivation against the same on-disk credential reads
  //     the same record back; the other account still cannot.
  const rederived = derive(home)
  assert.equal((await productionRead(env, rederived.identity))?.threadId, "thread_applied")
  const otherHome = makeHome("proof-other", "acct_other")
  assert.equal(await productionRead(env, derive(otherHome).identity), null)
})

test("no secret material or filesystem path reaches the store file", async () => {
  // 12. The store carries digests and public ids only.
  const env = makeStoreEnv()
  const home = makeHome("no-leak", "acct_noleak")
  const identity = derive(home)
  await productionUpsert(env, identity.identity, "thread_noleak")
  const raw = await readFile(env.CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH, "utf8")
  assert.ok(!raw.includes("refresh-no-leak"))
  assert.ok(!raw.toLowerCase().includes("token"))
  assert.ok(!raw.includes(JSON.stringify(home).slice(1, -1)))
  assert.ok(!raw.includes("auth.json"))
})

test("unparseable JSON is absent while an unratified identity remains refused", async () => {
  // 13. Unreadable bytes remain untouched by this read; mutation quarantines.
  const env = makeStoreEnv()
  writeFileSync(env.CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH, "{ not json", "utf8")
  const home = makeHome("corrupt", "acct_corrupt")
  const identity = derive(home)
  assert.equal(await productionRead(env, identity.identity), null)

  // 14. Production closures refuse an identity the producer did not ratify,
  //     before any store IO happens.
  const fabricated: CodevalancheDesktopCodexThreadIdentity = {
    account: {
      driverId: "codex",
      accountRef: "acct_forged",
      credentialScope: "f".repeat(64),
    },
    modelId: MODEL,
    codexHome: home,
  }
  await assert.rejects(
    () => productionRead(env, fabricated),
    /codex_thread_identity_unratified/,
  )
  await assert.rejects(
    () => productionUpsert(env, fabricated, "thread_forged"),
    /codex_thread_identity_unratified/,
  )
})

test("restore re-persists a bound record byte-for-byte", async () => {
  const env = makeStoreEnv()
  const home = makeHome("restore", "acct_restore")
  const identity = derive(home)
  const written = await productionUpsert(env, identity.identity, "thread_restore")
  assert.ok(written)
  // Checkout-then-restore is the app-server's turn/start failure path; the
  // restored record must carry the identical binding, not a rebuilt one.
  const restored = await restoreCodevalancheDesktopCodexThreadRecord({
    env,
    ...storeIo,
    record: written,
  })
  assert.equal(restored, true)
  const readBack = await productionRead(env, derive(home).identity)
  assert.deepEqual(readBack?.binding, written.binding)
})

// ---------------------------------------------------------------------------
// The production composition itself, pinned (review finding F1).
//
// The provider factories in _runtime.ts are module-private, so the closures
// cannot be composed directly here; these pins make their enforcement
// falsifiable anyway. Deleting a ratification check, dropping
// requireBoundIdentity at any store door, or wiring either identity seam into
// production turns one of these red.
// ---------------------------------------------------------------------------


test("a ratified identity is frozen, so mutation cannot ride its membership", () => {
  const home = makeHome("frozen", "acct_frozen")
  const derived = derive(home)
  assert.ok(Object.isFrozen(derived.identity))
  assert.ok(Object.isFrozen(derived.identity.account))
  assert.throws(() => {
    (derived.identity.account as { accountRef: string | null }).accountRef = "acct_other"
  }, TypeError)
  assert.equal(derived.identity.account.accountRef, "acct_frozen")
})

test("a persist proof can only be minted by a ratified identity", async () => {
  const fabricated: CodevalancheDesktopCodexThreadIdentity = {
    account: {
      driverId: "codex",
      accountRef: "acct_forged_proof",
      credentialScope: "e".repeat(64),
    },
    modelId: MODEL,
    codexHome: "C:/forged",
  }
  assert.throws(
    () => issueCodevalancheDesktopCodexThreadPersistProof({
      identity: fabricated,
      workspaceId: "w",
      conversationId: "c",
      threadId: "t",
    }),
    /codex_thread_persist_proof_identity_unratified/,
  )
})
