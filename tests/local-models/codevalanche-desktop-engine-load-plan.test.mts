import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import {
  ENGINE_LOAD_PLAN_CORS_POLICY_KINDS,
  ENGINE_LOAD_PLAN_DEFAULT,
  ENGINE_LOAD_PLAN_ENGINES,
  ENGINE_LOAD_PLAN_FIELDS,
  ENGINE_LOAD_PLAN_GPU_BACKENDS,
  ENGINE_LOAD_PLAN_GPU_LAYER_POLICIES,
  ENGINE_LOAD_PLAN_KV_CACHE_TYPES,
  ENGINE_LOAD_PLAN_REFUSAL_CODES,
  ENGINE_LOAD_PLAN_SCHEMA_VERSION,
  ENGINE_LOAD_PLAN_SECRET_MIN_LENGTH,
  ENGINE_LOAD_PLAN_SECRET_PATTERN,
  ENGINE_LOAD_PLAN_SUPPORTED_SCHEMA_VERSIONS,
  assertEngineLoadPlanHonoured,
  createEngineLoadPlanApiCredential,
  describeEngineLoadPlanApiCredential,
  describeEngineLoadPlanRefusal,
  engineLoadPlanRequiresApiCredential,
  fingerprintEngineLoadPlanSecret,
  isEngineLoadPlanSupportedSchemaVersion,
  readEngineLoadPlan,
  type EngineLoadPlan,
} from "../../lib/ai/engineLoadPlan.ts"
import { buildCodevalancheManagedLocalEngineSidecarEnv } from "../../lib/desktop/codevalancheDesktopManagedLocalEngine.ts"
import {
  CODEVALANCHE_MANAGED_ENGINE_SPAWN_HONOURED_LOAD_PLAN_FIELDS,
  assertCodevalancheManagedLocalEngineGpuBackend,
  buildCodevalancheManagedLocalEngineLoadPlanEnv,
  projectCodevalancheManagedLocalEngineGpuLayersRequest,
  projectCodevalancheManagedLocalEngineGpuRequest,
  readCodevalancheManagedLocalEngineLoadPlanSet,
  resolveCodevalancheManagedLocalEngineGpu,
  resolveCodevalancheManagedLocalEngineGpuLayers,
  resolveCodevalancheManagedLocalEngineModelLoadPlan,
} from "../../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLoadPlan.ts"

/**
 * P1.4b part 1 — the versioned LoadPlan contract and its one real consumer.
 *
 * Part A pins the contract itself: what a plan carries, that an unknown schema
 * version is REFUSED rather than best-effort parsed, and that a field this
 * engine cannot honour comes back as a typed refusal naming the field instead
 * of being dropped on the way to the engine.
 *
 * Part B pins the binding. Every expected environment map and every expected
 * runtime request in this file was CAPTURED FROM THE CODE THAT SHIPPED BEFORE
 * the plan existed, by running the old `buildCodevalancheManagedLocalEngineSidecarEnv`
 * and the old GPU resolvers over these exact fixtures. They are therefore a
 * record of yesterday's behavior, not a restatement of today's implementation:
 * if the derivation ever stops reproducing them, the spawn changed.
 */

// ---------------------------------------------------------------------------
// Fixtures. Both were run through the pre-LoadPlan engine to produce the
// expected maps below.
// ---------------------------------------------------------------------------

const DEFAULT_PLAN_SOURCE_ENV = {
  PATH: "C:\\Windows\\System32",
  SystemRoot: "C:\\Windows",
  APPDATA: "C:\\Users\\test\\AppData\\Roaming",
  CODEVALANCHE_DESKTOP_USER_DATA_DIR: "C:\\udata",
  CODEVALANCHE_MANAGED_ENGINE_PORT: "11540",
  NODE_ENV: "production",
  OPENAI_API_KEY: "sk-secret",
}

const TUNED_PLAN_SOURCE_ENV = {
  ...DEFAULT_PLAN_SOURCE_ENV,
  CODEVALANCHE_MANAGED_ENGINE_GPU: "vulkan",
  CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS: "max",
  CODEVALANCHE_MANAGED_ENGINE_REQUIRE_GPU: "1",
  CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_QWEN3_8_27B: "24",
  CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_GEMMA4: "2-8",
}

/** Captured from the pre-LoadPlan spawn path, verbatim. */
const SPAWN_ENV_BEFORE_LOAD_PLAN_DEFAULT = {
  NODE_ENV: "production",
  PATH: "C:\\Windows\\System32",
  SystemRoot: "C:\\Windows",
  APPDATA: "C:\\Users\\test\\AppData\\Roaming",
  CODEVALANCHE_DESKTOP_USER_DATA_DIR: "C:\\udata",
  CODEVALANCHE_MANAGED_ENGINE_PORT: "11540",
}

/** Captured from the pre-LoadPlan spawn path, verbatim. */
const SPAWN_ENV_BEFORE_LOAD_PLAN_TUNED = {
  NODE_ENV: "production",
  PATH: "C:\\Windows\\System32",
  SystemRoot: "C:\\Windows",
  APPDATA: "C:\\Users\\test\\AppData\\Roaming",
  CODEVALANCHE_DESKTOP_USER_DATA_DIR: "C:\\udata",
  CODEVALANCHE_MANAGED_ENGINE_PORT: "11540",
  CODEVALANCHE_MANAGED_ENGINE_GPU: "vulkan",
  CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS: "max",
  CODEVALANCHE_MANAGED_ENGINE_REQUIRE_GPU: "1",
  CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_QWEN3_8_27B: "24",
  CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_GEMMA4: "2-8",
}

const CATALOG_MODEL = { tag: "qwen3.8:27b" } as never

function acceptedPlan(value: unknown): EngineLoadPlan {
  const outcome = readEngineLoadPlan(value)
  assert.equal(outcome.ok, true, `expected an accepted plan, got ${outcome.ok ? "" : describeEngineLoadPlanRefusal(outcome)}`)
  return (outcome as { ok: true; value: EngineLoadPlan }).value
}

// ===========================================================================
// Part A — the contract.
// ===========================================================================

test("the load plan contract enumerates exactly the engines, backends, caches and fields it carries", () => {
  assert.deepEqual([...ENGINE_LOAD_PLAN_ENGINES], ["node-llama-cpp", "llama-server"])
  assert.deepEqual([...ENGINE_LOAD_PLAN_GPU_BACKENDS], ["auto", "cpu", "cuda", "metal", "vulkan"])
  assert.deepEqual([...ENGINE_LOAD_PLAN_KV_CACHE_TYPES], ["f16", "q8_0", "q4_0"])
  assert.deepEqual([...ENGINE_LOAD_PLAN_GPU_LAYER_POLICIES], ["auto", "max"])
  assert.deepEqual([...ENGINE_LOAD_PLAN_REFUSAL_CODES], [
    "unknown_schema_version",
    "unknown_plan_field",
    "malformed_plan_field",
    "unhonourable_plan_field",
    "missing_engine_credential",
  ])
  // The masterplan's required carrying list, field for field. A plan that
  // cannot express one of these is not the contract that was asked for.
  assert.deepEqual([...ENGINE_LOAD_PLAN_FIELDS], [
    "engine",
    "modelRevision",
    "quantization",
    "gpuBackend",
    "gpuLayers",
    "requireGpuBackend",
    "tensorSplit",
    "contextSize",
    "batchSize",
    "microBatchSize",
    "kvCacheType",
    "concurrentSlots",
    "memoryBudgetBytes",
    "apiCredential",
    "corsPolicy",
  ])
  // The field list and the plan's own key set must be the same set, or the
  // totality rule would iterate over something the plan does not hold.
  assert.deepEqual(
    Object.keys(ENGINE_LOAD_PLAN_DEFAULT).filter((key) => key !== "schemaVersion").sort(),
    [...ENGINE_LOAD_PLAN_FIELDS].sort(),
  )
})

test("the default plan is readable, round-trips, and states nothing beyond its engine", () => {
  const plan = acceptedPlan(ENGINE_LOAD_PLAN_DEFAULT)
  assert.deepEqual(plan, ENGINE_LOAD_PLAN_DEFAULT)
  assert.equal(plan.schemaVersion, ENGINE_LOAD_PLAN_SCHEMA_VERSION)
  assert.deepEqual(acceptedPlan(plan), plan, "reading an accepted plan again must be a fixed point")
})

test("a plan whose schema version this build does not know is refused, never partially read", () => {
  // THE version check. A newer writer's plan almost certainly means something
  // this build cannot honour, so it is refused whole rather than read for the
  // parts that happen to look familiar.
  // Version 1 is in this list on purpose. It was RETIRED rather than kept
  // readable: a version-1 plan states no credential and no origin policy, so
  // reading one would mean supplying both from a default — which for an
  // HTTP-serving engine is "no authentication, every origin".
  for (const version of [3, 1, 0, -1, 2.5, "2", null, undefined, {}]) {
    const outcome = readEngineLoadPlan({ ...ENGINE_LOAD_PLAN_DEFAULT, schemaVersion: version })
    assert.equal(outcome.ok, false, `schemaVersion ${JSON.stringify(version ?? null)} must be refused`)
    if (outcome.ok) continue
    assert.equal(outcome.code, "unknown_schema_version")
    assert.equal(outcome.field, "schemaVersion")
    assert.match(outcome.reason, /is not one this build can read/)
  }
  // The refusal is decided BEFORE any field is read: a plan that is both
  // newer-versioned and full of malformed fields is reported as the version
  // problem it is, not as a pile of field problems.
  const futurePlan = readEngineLoadPlan({
    ...ENGINE_LOAD_PLAN_DEFAULT,
    schemaVersion: 3,
    engine: "some-engine-from-the-future",
    kvCacheType: "q2_k",
  })
  assert.equal(futurePlan.ok, false)
  assert.equal((futurePlan as { code: string }).code, "unknown_schema_version")
  assert.equal(isEngineLoadPlanSupportedSchemaVersion(3), false)
  assert.equal(isEngineLoadPlanSupportedSchemaVersion(1), false, "version 1 was retired, not kept readable")
  assert.deepEqual([...ENGINE_LOAD_PLAN_SUPPORTED_SCHEMA_VERSIONS], [ENGINE_LOAD_PLAN_SCHEMA_VERSION])
})

test("a field this schema version has never heard of is refused rather than ignored", () => {
  const outcome = readEngineLoadPlan({ ...ENGINE_LOAD_PLAN_DEFAULT, speculativeDraftModel: "draft.gguf" })
  assert.equal(outcome.ok, false)
  if (outcome.ok) return
  assert.equal(outcome.code, "unknown_plan_field")
  assert.equal(outcome.field, "speculativeDraftModel")
})

test("every malformed field is refused by name, and none of them resolve to a default", () => {
  const malformed: readonly (readonly [string, unknown, string])[] = [
    ["engine", "vllm", "engine"],
    ["gpuBackend", "rocm", "gpuBackend"],
    ["gpuBackend", "", "gpuBackend"],
    ["kvCacheType", "q2_k", "kvCacheType"],
    ["gpuLayers", "max", "gpuLayers"],
    ["gpuLayers", { kind: "policy", policy: "all" }, "gpuLayers"],
    ["gpuLayers", { kind: "count", count: -1 }, "gpuLayers"],
    ["gpuLayers", { kind: "range", min: 9, max: 2 }, "gpuLayers"],
    ["gpuLayers", { kind: "fraction", value: 0.5 }, "gpuLayers"],
    ["requireGpuBackend", "1", "requireGpuBackend"],
    ["tensorSplit", [], "tensorSplit"],
    ["tensorSplit", [0, 0], "tensorSplit"],
    ["tensorSplit", [1, -1], "tensorSplit"],
    ["contextSize", 0, "contextSize"],
    ["contextSize", 8192.5, "contextSize"],
    ["batchSize", "512", "batchSize"],
    ["concurrentSlots", -2, "concurrentSlots"],
    ["memoryBudgetBytes", 0, "memoryBudgetBytes"],
    ["modelRevision", "   ", "modelRevision"],
    ["quantization", 4, "quantization"],
  ]
  for (const [field, value, expectedField] of malformed) {
    const outcome = readEngineLoadPlan({ ...ENGINE_LOAD_PLAN_DEFAULT, [field]: value })
    assert.equal(outcome.ok, false, `${field}=${JSON.stringify(value ?? null)} must be refused`)
    if (outcome.ok) continue
    assert.equal(outcome.code, "malformed_plan_field")
    assert.equal(outcome.field, expectedField)
  }
  assert.equal(readEngineLoadPlan(null).ok, false)
  assert.equal(readEngineLoadPlan([ENGINE_LOAD_PLAN_DEFAULT]).ok, false)
})

test("a microbatch larger than its batch is a contradiction, not a tuning choice", () => {
  const outcome = readEngineLoadPlan({ ...ENGINE_LOAD_PLAN_DEFAULT, batchSize: 256, microBatchSize: 512 })
  assert.equal(outcome.ok, false)
  if (outcome.ok) return
  assert.equal(outcome.field, "microBatchSize")
  assert.match(outcome.reason, /cannot be larger than one/)
  assert.equal(acceptedPlan({ ...ENGINE_LOAD_PLAN_DEFAULT, batchSize: 512, microBatchSize: 512 }).microBatchSize, 512)
})

test("a plan the engine cannot honour is a typed refusal naming the field, never a dropped field", () => {
  // The whole point of totality. Each of these is a legal, readable plan that
  // the managed engine's spawn seam has no way to act on today.
  const unhonourable: readonly (readonly [string, unknown])[] = [
    ["modelRevision", "qwen3-coder-30b@2026-01-01"],
    ["quantization", "Q4_K_M"],
    ["tensorSplit", [0.5, 0.5]],
    ["contextSize", 32768],
    ["batchSize", 512],
    ["microBatchSize", 128],
    ["kvCacheType", "q8_0"],
    ["concurrentSlots", 4],
    ["memoryBudgetBytes", 8_000_000_000],
  ]
  for (const [field, value] of unhonourable) {
    const plan = acceptedPlan({ ...ENGINE_LOAD_PLAN_DEFAULT, [field]: value })
    const outcome = assertEngineLoadPlanHonoured(plan, CODEVALANCHE_MANAGED_ENGINE_SPAWN_HONOURED_LOAD_PLAN_FIELDS)
    assert.equal(outcome.ok, false, `${field} must be refused, not silently dropped`)
    if (outcome.ok) continue
    assert.equal(outcome.code, "unhonourable_plan_field")
    assert.equal(outcome.field, field)
    assert.match(describeEngineLoadPlanRefusal(outcome), /unhonourable_plan_field/)
  }
  // And the fields it CAN honour pass, at non-default values.
  for (const honourable of [
    { gpuBackend: "vulkan" },
    { gpuLayers: { kind: "count", count: 24 } },
    { gpuLayers: { kind: "range", min: 2, max: 8 } },
    { requireGpuBackend: true },
    { engine: "node-llama-cpp" },
  ]) {
    const plan = acceptedPlan({ ...ENGINE_LOAD_PLAN_DEFAULT, ...honourable })
    assert.equal(
      assertEngineLoadPlanHonoured(plan, CODEVALANCHE_MANAGED_ENGINE_SPAWN_HONOURED_LOAD_PLAN_FIELDS).ok,
      true,
      `${JSON.stringify(honourable)} is inside the declared capability and must be honoured`,
    )
  }
})

// ---------------------------------------------------------------------------
// Part A2 — the access half of the contract (schema version 2).
//
// The hole this closes was measured, not theorised: llama.cpp b10068 started
// the way the previous argv projection started it answers
// `POST /v1/chat/completions` with 200 to a caller carrying no credential, and
// logs "CORS is set to allow all origins ('*') and no API key is set".
// ---------------------------------------------------------------------------

test("THE FAIL-CLOSED RULE: a llama-server plan with no credential is refused, never defaulted", () => {
  // The narrowest pin on the rule. Neutering the `missing_engine_credential`
  // branch in readEngineLoadPlan turns THIS assertion red.
  const outcome = readEngineLoadPlan({ ...ENGINE_LOAD_PLAN_DEFAULT, engine: "llama-server" })
  assert.equal(outcome.ok, false, "an unauthenticated llama-server plan must not be readable")
  if (outcome.ok) return
  assert.equal(outcome.code, "missing_engine_credential")
  assert.equal(outcome.field, "apiCredential")
  assert.match(outcome.reason, /loopback/, "the refusal must say why a loopback bind is not an authorization")

  // It is the ENGINE that decides, from an enumeration rather than an ad-hoc
  // condition: the engine that serves no socket keeps null as a legal answer.
  assert.equal(engineLoadPlanRequiresApiCredential("llama-server"), true)
  assert.equal(engineLoadPlanRequiresApiCredential("node-llama-cpp"), false)
  assert.equal(acceptedPlan(ENGINE_LOAD_PLAN_DEFAULT).apiCredential, null)

  // And a credentialed llama-server plan reads fine, so the rule is about the
  // MISSING credential and not about the engine being unreadable at all.
  const credential = createEngineLoadPlanApiCredential()
  const authenticated = acceptedPlan({ ...ENGINE_LOAD_PLAN_DEFAULT, engine: "llama-server", apiCredential: credential })
  assert.deepEqual(authenticated.apiCredential, credential)
})

test("a minted credential is per-launch, random, and shaped so every transport carries it unchanged", () => {
  const first = createEngineLoadPlanApiCredential()
  const second = createEngineLoadPlanApiCredential()
  assert.notEqual(first.secret, second.secret, "a credential is minted per launch, never shared between two")
  for (const credential of [first, second]) {
    assert.equal(credential.kind, "secret")
    assert.ok(credential.secret.length >= ENGINE_LOAD_PLAN_SECRET_MIN_LENGTH)
    assert.match(credential.secret, ENGINE_LOAD_PLAN_SECRET_PATTERN)
    // The three characters that would break a transport, absent by construction.
    for (const forbidden of [",", " ", "\n"]) {
      assert.equal(credential.secret.includes(forbidden), false, `a minted secret must not contain ${JSON.stringify(forbidden)}`)
    }
  }
})

test("a credential is never printed in full — not by its describer, and not by a refusal", () => {
  // Law A4. The describer and the totality rule are the two places a secret
  // could reach a log or a bug report, and neither may carry it.
  const credential = createEngineLoadPlanApiCredential()
  const described = describeEngineLoadPlanApiCredential(credential)
  assert.equal(described.includes(credential.secret), false, "the describer must not publish the secret")
  assert.ok(described.startsWith(`secret:${credential.secret.slice(0, 4)}`), "a short prefix identifies it")
  assert.match(described, /fnv1a64=[0-9a-f]{16}/)

  // The totality rule quotes the offending value back. For this field it must
  // quote a redaction instead.
  const plan = acceptedPlan({ ...ENGINE_LOAD_PLAN_DEFAULT, engine: "llama-server", apiCredential: credential })
  const outcome = assertEngineLoadPlanHonoured(plan, CODEVALANCHE_MANAGED_ENGINE_SPAWN_HONOURED_LOAD_PLAN_FIELDS)
  assert.equal(outcome.ok, false, "the managed engine cannot honour a credential")
  if (outcome.ok) return
  assert.equal(outcome.field, "apiCredential")
  assert.equal(outcome.reason.includes(credential.secret), false, "a refusal must not quote the secret")
  assert.equal(
    describeEngineLoadPlanRefusal(outcome).includes(credential.secret),
    false,
    "nor may the one-sentence description",
  )
  assert.match(outcome.reason, /redacted/)
})

test("the fingerprint witnesses equality without publishing the secret, and discriminates", () => {
  const credential = createEngineLoadPlanApiCredential()
  assert.equal(
    fingerprintEngineLoadPlanSecret(credential.secret),
    fingerprintEngineLoadPlanSecret(credential.secret),
    "the same secret must fingerprint the same way",
  )
  assert.notEqual(
    fingerprintEngineLoadPlanSecret(credential.secret),
    fingerprintEngineLoadPlanSecret(`${credential.secret}x`),
    "a different secret must fingerprint differently",
  )
  // Pinned values, so a rewrite of the arithmetic that still "looks like FNV"
  // cannot silently stop agreeing with the Rust implementations.
  assert.equal(fingerprintEngineLoadPlanSecret(""), "cbf29ce484222325")
  assert.equal(fingerprintEngineLoadPlanSecret("codevalanche"), "c379d706ca31d842")
})

test("a malformed credential is refused by name, and the rejected value is never quoted back", () => {
  const malformed: readonly (readonly [string, unknown])[] = [
    ["too short", { kind: "secret", secret: "abc" }],
    ["a comma splits one key into two", { kind: "secret", secret: "aaaaaaaaaaaaaaaa,bbbbbbbbbbbbbbbbbb" }],
    ["whitespace does not survive every transport", { kind: "secret", secret: "aaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbb" }],
    ["a newline breaks a key file", { kind: "secret", secret: "aaaaaaaaaaaaaaaa\nbbbbbbbbbbbbbbbbbb" }],
    ["an unknown kind", { kind: "bearer", secret: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }],
    ["a bare string", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
    ["no secret at all", { kind: "secret" }],
  ]
  for (const [label, value] of malformed) {
    const outcome = readEngineLoadPlan({ ...ENGINE_LOAD_PLAN_DEFAULT, engine: "llama-server", apiCredential: value })
    assert.equal(outcome.ok, false, `${label} must be refused`)
    if (outcome.ok) continue
    assert.equal(outcome.code, "malformed_plan_field", label)
    assert.equal(outcome.field, "apiCredential", label)
    const secret = typeof value === "object" && value !== null ? (value as { secret?: unknown }).secret : value
    if (typeof secret === "string" && secret.length > 8) {
      assert.equal(outcome.reason.includes(secret), false, `${label}: a refusal must not quote the rejected secret`)
    }
  }
})

test("a plan cannot state a wildcard origin, so no projection can emit one", () => {
  // The contract makes the vulnerable state UNREPRESENTABLE rather than
  // checking for it downstream: `*` is not a member of the policy vocabulary,
  // and it is refused inside an otherwise-explicit list too.
  assert.deepEqual([...ENGINE_LOAD_PLAN_CORS_POLICY_KINDS], ["deny-all", "loopback-only", "origins"])
  assert.deepEqual(ENGINE_LOAD_PLAN_DEFAULT.corsPolicy, { kind: "deny-all" })

  const refused: readonly unknown[] = [
    { kind: "any-origin" },
    { kind: "origins", origins: ["*"] },
    { kind: "origins", origins: ["http://localhost:3000", "*"] },
    { kind: "origins", origins: ["https://*.evil.example"] },
    { kind: "origins", origins: [] },
    { kind: "origins", origins: ["localhost:3000"] },
    { kind: "origins", origins: ["http://a,http://b"] },
    { kind: "origins", origins: [" http://localhost:3000"] },
    null,
    "deny-all",
  ]
  for (const corsPolicy of refused) {
    const outcome = readEngineLoadPlan({ ...ENGINE_LOAD_PLAN_DEFAULT, corsPolicy })
    assert.equal(outcome.ok, false, `${JSON.stringify(corsPolicy)} must be refused`)
    if (outcome.ok) continue
    assert.equal(outcome.code, "malformed_plan_field")
    assert.equal(outcome.field, "corsPolicy")
  }

  for (const corsPolicy of [
    { kind: "deny-all" },
    { kind: "loopback-only" },
    { kind: "origins", origins: ["http://localhost:3000"] },
    { kind: "origins", origins: ["http://localhost:3000", "https://app.codevalanche.local"] },
  ]) {
    assert.deepEqual(acceptedPlan({ ...ENGINE_LOAD_PLAN_DEFAULT, corsPolicy }).corsPolicy, corsPolicy)
  }
})

test("the managed engine's spawn is untouched by the access fields, because it honours neither", () => {
  // The regression guard for the OTHER engine. node-llama-cpp serves no socket,
  // so schema version 2 must not have added a variable to its child, and a plan
  // that states an access field for it is refused rather than silently dropped.
  const plans = readCodevalancheManagedLocalEngineLoadPlanSet(DEFAULT_PLAN_SOURCE_ENV)
  assert.equal(plans.ok, true)
  if (!plans.ok) return
  assert.equal(plans.value.base.apiCredential, null)
  assert.deepEqual(plans.value.base.corsPolicy, { kind: "deny-all" })
  const derived = buildCodevalancheManagedLocalEngineLoadPlanEnv(plans.value)
  assert.equal(derived.ok, true)
  if (!derived.ok) return
  assert.deepEqual(derived.value, {}, "the default plan still derives an empty tuning environment")

  for (const field of ["apiCredential", "corsPolicy"] as const) {
    const stated = field === "apiCredential"
      ? createEngineLoadPlanApiCredential()
      : { kind: "loopback-only" as const }
    const plan = acceptedPlan({ ...ENGINE_LOAD_PLAN_DEFAULT, [field]: stated })
    const outcome = assertEngineLoadPlanHonoured(plan, CODEVALANCHE_MANAGED_ENGINE_SPAWN_HONOURED_LOAD_PLAN_FIELDS)
    assert.equal(outcome.ok, false, `${field} must be refused by the managed engine, not dropped`)
    if (outcome.ok) continue
    assert.equal(outcome.code, "unhonourable_plan_field")
    assert.equal(outcome.field, field)
  }
})

test("a capability list naming a field that does not exist is refused, so a typo cannot narrow it quietly", () => {
  const outcome = assertEngineLoadPlanHonoured(ENGINE_LOAD_PLAN_DEFAULT, ["gpuBackends"])
  assert.equal(outcome.ok, false)
  if (outcome.ok) return
  assert.equal(outcome.code, "unknown_plan_field")
  assert.equal(outcome.field, "gpuBackends")
})

// ===========================================================================
// Part B — the binding: the managed engine's spawn derives its env from a plan.
// ===========================================================================

test("the managed engine declares exactly the plan fields its spawn seam can act on", () => {
  assert.deepEqual([...CODEVALANCHE_MANAGED_ENGINE_SPAWN_HONOURED_LOAD_PLAN_FIELDS], [
    "engine",
    "gpuBackend",
    "gpuLayers",
    "requireGpuBackend",
  ])
})

test("the default plan reproduces today's spawn environment exactly", () => {
  const env = buildCodevalancheManagedLocalEngineSidecarEnv(DEFAULT_PLAN_SOURCE_ENV)
  assert.deepEqual({ ...env }, SPAWN_ENV_BEFORE_LOAD_PLAN_DEFAULT)
  assert.equal(JSON.stringify(env), JSON.stringify(SPAWN_ENV_BEFORE_LOAD_PLAN_DEFAULT))
  // The plan the default environment reads back as IS the default plan: the
  // spawn changed where the values come from, not what they are.
  const plans = readCodevalancheManagedLocalEngineLoadPlanSet(DEFAULT_PLAN_SOURCE_ENV)
  assert.equal(plans.ok, true)
  if (!plans.ok) return
  assert.deepEqual(plans.value.base, ENGINE_LOAD_PLAN_DEFAULT)
  assert.deepEqual(plans.value.perModel, [])
})

test("a tuned plan reproduces today's spawn environment exactly, including per-model layer overrides", () => {
  const env = buildCodevalancheManagedLocalEngineSidecarEnv(TUNED_PLAN_SOURCE_ENV)
  assert.deepEqual({ ...env }, SPAWN_ENV_BEFORE_LOAD_PLAN_TUNED)
  assert.equal(JSON.stringify(env), JSON.stringify(SPAWN_ENV_BEFORE_LOAD_PLAN_TUNED))
})

test("the tuning environment is a round trip through the plan, not a copy of the source variables", () => {
  const plans = readCodevalancheManagedLocalEngineLoadPlanSet(TUNED_PLAN_SOURCE_ENV)
  assert.equal(plans.ok, true)
  if (!plans.ok) return
  assert.equal(plans.value.base.gpuBackend, "vulkan")
  assert.equal(plans.value.base.requireGpuBackend, true)
  assert.deepEqual(plans.value.base.gpuLayers, { kind: "policy", policy: "max" })
  assert.deepEqual(plans.value.perModel.map((entry) => entry.modelEnvKeySuffix), ["QWEN3_8_27B", "GEMMA4"])
  assert.deepEqual(plans.value.perModel[0]?.plan.gpuLayers, { kind: "count", count: 24 })
  assert.deepEqual(plans.value.perModel[1]?.plan.gpuLayers, { kind: "range", min: 2, max: 8 })

  const derived = buildCodevalancheManagedLocalEngineLoadPlanEnv(plans.value)
  assert.equal(derived.ok, true)
  if (!derived.ok) return
  assert.deepEqual(derived.value, {
    CODEVALANCHE_MANAGED_ENGINE_GPU: "vulkan",
    CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS: "max",
    CODEVALANCHE_MANAGED_ENGINE_REQUIRE_GPU: "1",
    CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_QWEN3_8_27B: "24",
    CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_GEMMA4: "2-8",
  })
})

test("the spawn no longer copies a tuning variable through the allowlist", () => {
  // A tuning variable that is not readable as a plan cannot survive as a
  // string: if it appeared in the child's environment, the plan would be a
  // decoration over a copy. The spawn refuses instead.
  assert.throws(
    () => buildCodevalancheManagedLocalEngineSidecarEnv({ ...DEFAULT_PLAN_SOURCE_ENV, CODEVALANCHE_MANAGED_ENGINE_GPU: "banana" }),
    /Engine load plan refused \[malformed_plan_field\] at gpuBackend/,
  )
  assert.throws(
    () => buildCodevalancheManagedLocalEngineSidecarEnv({ ...DEFAULT_PLAN_SOURCE_ENV, CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS: "half" }),
    /Engine load plan refused \[malformed_plan_field\] at gpuLayers/,
  )
  assert.throws(
    () => buildCodevalancheManagedLocalEngineSidecarEnv({ ...DEFAULT_PLAN_SOURCE_ENV, CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_GEMMA4: "most" }),
    /CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_GEMMA4="most"/,
  )
  assert.throws(
    () => buildCodevalancheManagedLocalEngineSidecarEnv({ ...DEFAULT_PLAN_SOURCE_ENV, CODEVALANCHE_MANAGED_ENGINE_REQUIRE_GPU: "yes" }),
    /Engine load plan refused \[malformed_plan_field\] at requireGpuBackend/,
  )
  // Secrets still never reach the child — the plan replaced the tuning channel,
  // not the allowlist that keeps credentials out.
  assert.equal(buildCodevalancheManagedLocalEngineSidecarEnv(DEFAULT_PLAN_SOURCE_ENV).OPENAI_API_KEY, undefined)
})

test("no tuning variable may be copied through the spawn allowlist — the plan is the only channel", () => {
  // A ratchet, not a description. Re-adding a tuning variable to the allowlist
  // would restore the second configuration channel this lane removed, and it
  // would do so invisibly: for a canonical value the copied string and the
  // derived one are identical, so only the source can tell the two apart.
  const source = readFileSync("lib/desktop/codevalancheDesktopManagedLocalEngineSidecar.ts", "utf8")
  const allowlist = source.match(/CODEVALANCHE_MANAGED_ENGINE_SIDECAR_ENV_ALLOWLIST[^=]*=\s*\[([\s\S]*?)\]/)
  assert.ok(allowlist, "the sidecar env allowlist array must exist")
  const entries = [...allowlist[1]!.matchAll(/"([A-Za-z0-9_]+)"/g)].map((entry) => entry[1])
  assert.ok(entries.length >= 20, "the allowlist is a real, enumerated set")
  for (const tuningKey of [
    "CODEVALANCHE_MANAGED_ENGINE_GPU",
    "CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS",
    "CODEVALANCHE_MANAGED_ENGINE_REQUIRE_GPU",
  ]) {
    assert.equal(
      entries.includes(tuningKey),
      false,
      `${tuningKey} tunes a load, so it must be derived from the plan and never copied through the allowlist`,
    )
  }
  // The prefix scan that forwarded every per-model override verbatim is gone
  // with it: those overrides are plan overlays now, read and re-derived.
  assert.doesNotMatch(
    source,
    /CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_PREFIX/,
    "per-model layer overrides must not be prefix-scanned out of the environment at the spawn",
  )
  assert.match(
    source,
    /readCodevalancheManagedLocalEngineLoadPlanSet\(sourceEnv, hardware\)/,
    "the spawn must read its tuning as a load plan, and the read must be offered the resolved hardware",
  )
})

test("the derived environment states the plan, so the engine's alias spellings collapse to one form", () => {
  for (const spelling of ["cpu", "false", "off", "none", "0", "CPU", " cpu "]) {
    const env = buildCodevalancheManagedLocalEngineSidecarEnv({ ...DEFAULT_PLAN_SOURCE_ENV, CODEVALANCHE_MANAGED_ENGINE_GPU: spelling })
    assert.equal(env.CODEVALANCHE_MANAGED_ENGINE_GPU, "cpu", `"${spelling}" is the same placement request`)
    assert.equal(resolveCodevalancheManagedLocalEngineGpu({ CODEVALANCHE_MANAGED_ENGINE_GPU: spelling }), false)
  }
  // An explicit `auto` and no variable at all are the same request, and the
  // derived environment says so by saying nothing.
  const explicitAuto = buildCodevalancheManagedLocalEngineSidecarEnv({ ...DEFAULT_PLAN_SOURCE_ENV, CODEVALANCHE_MANAGED_ENGINE_GPU: "auto" })
  assert.deepEqual({ ...explicitAuto }, SPAWN_ENV_BEFORE_LOAD_PLAN_DEFAULT)
})

// ---------------------------------------------------------------------------
// The runtime side reads the same plan — one representation, not two readers.
// Every expectation below was captured from the pre-LoadPlan resolvers.
// ---------------------------------------------------------------------------

test("the runtime's placement request is a projection of the plan and reproduces the old resolver", () => {
  assert.equal(resolveCodevalancheManagedLocalEngineGpu({}), "auto")
  assert.equal(resolveCodevalancheManagedLocalEngineGpu({ CODEVALANCHE_MANAGED_ENGINE_GPU: "vulkan" }), "vulkan")
  assert.equal(resolveCodevalancheManagedLocalEngineGpu({ CODEVALANCHE_MANAGED_ENGINE_GPU: "cpu" }), false)
  assert.equal(resolveCodevalancheManagedLocalEngineGpu({ CODEVALANCHE_MANAGED_ENGINE_GPU: "off" }), false)
  assert.equal(projectCodevalancheManagedLocalEngineGpuRequest(ENGINE_LOAD_PLAN_DEFAULT), "auto")
  assert.equal(
    projectCodevalancheManagedLocalEngineGpuRequest(acceptedPlan({ ...ENGINE_LOAD_PLAN_DEFAULT, gpuBackend: "cpu" })),
    false,
  )
  // A placement nobody can read stops the load instead of quietly becoming auto.
  assert.throws(() => resolveCodevalancheManagedLocalEngineGpu({ CODEVALANCHE_MANAGED_ENGINE_GPU: "banana" }), /gpuBackend/)
})

test("the runtime's layer request is a projection of the plan and reproduces the old resolver", () => {
  assert.equal(resolveCodevalancheManagedLocalEngineGpuLayers(CATALOG_MODEL, 8192, {}), "auto")
  assert.equal(
    resolveCodevalancheManagedLocalEngineGpuLayers(CATALOG_MODEL, 8192, { CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS: "max" }),
    "max",
  )
  assert.equal(
    resolveCodevalancheManagedLocalEngineGpuLayers(CATALOG_MODEL, 8192, { CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS: "24" }),
    24,
  )
  assert.deepEqual(
    resolveCodevalancheManagedLocalEngineGpuLayers(CATALOG_MODEL, 8192, { CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS: "2-8" }),
    { min: 2, max: 8, fitContext: { contextSize: 8192 } },
  )
  assert.deepEqual(
    resolveCodevalancheManagedLocalEngineGpuLayers(CATALOG_MODEL, 8192, { CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS: "-8" }),
    { min: undefined, max: 8, fitContext: { contextSize: 8192 } },
  )
  // The per-model overlay shadows the base plan for its model, and only for it.
  const perModelEnv = {
    CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS: "max",
    CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_QWEN3_8_27B: "12",
  }
  assert.equal(resolveCodevalancheManagedLocalEngineGpuLayers(CATALOG_MODEL, 8192, perModelEnv), 12)
  assert.equal(
    resolveCodevalancheManagedLocalEngineGpuLayers({ tag: "gemma4" } as never, 8192, perModelEnv),
    "max",
    "another model keeps the base plan's request",
  )
  // An emptied variable is how a shell unsets one, so it states nothing.
  assert.equal(
    resolveCodevalancheManagedLocalEngineGpuLayers(CATALOG_MODEL, 8192, {
      CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS: "max",
      CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_QWEN3_8_27B: "",
    }),
    "max",
  )
  assert.deepEqual(
    projectCodevalancheManagedLocalEngineGpuLayersRequest(
      resolveCodevalancheManagedLocalEngineModelLoadPlan(
        { base: ENGINE_LOAD_PLAN_DEFAULT, perModel: [] },
        "qwen3-coder-30b",
      ),
      8192,
    ),
    "auto",
  )
})

test("the GPU-backend assertion reads its requirement from the plan, not from a second variable", () => {
  const cpuDiagnostics = {
    modelTag: "x", modelPath: "x", contextSize: 0,
    requestedGpu: "vulkan" as const, actualGpu: "cpu", supportsGpuOffloading: false,
    buildType: null, requestedGpuLayers: null, gpuLayers: null, totalLayers: null,
    devices: [], vramBeforeLoad: null, vramAfterLoad: null, llamaMemoryUsage: null,
  }
  assert.doesNotThrow(() => assertCodevalancheManagedLocalEngineGpuBackend(cpuDiagnostics, {}))
  assert.doesNotThrow(() => assertCodevalancheManagedLocalEngineGpuBackend(cpuDiagnostics, { CODEVALANCHE_MANAGED_ENGINE_REQUIRE_GPU: "0" }))
  assert.throws(
    () => assertCodevalancheManagedLocalEngineGpuBackend(cpuDiagnostics, { CODEVALANCHE_MANAGED_ENGINE_REQUIRE_GPU: "1" }),
    /loaded a CPU backend/,
  )
})
