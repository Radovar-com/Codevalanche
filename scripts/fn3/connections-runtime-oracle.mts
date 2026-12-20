// L5b item 6: the managed-connection runtime authority, for
// desktop/native/rust/codevalanche-ai-connections/src/connections_runtime.rs.
//
// Drives Node's real `CodevalancheConnectionsRuntimeAuthority` (a fresh
// instance per scenario) through scripted private frames and lease operations,
// and records every answer, every refusal code, every revocation / eligibility
// listener that fired, and whether the models-route answers were retired. The
// Rust test replays the same steps against its authority and compares each
// result. Everything is synthetic: ids, epochs and keys are made up.
//
//   node scripts/fn3/connections-runtime-oracle.mts
// Writes tests/fixtures/fn3-agent-runtime/connections-runtime-node.json.
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"

assert.equal(process.version, "v24.18.1")
const root = path.resolve(import.meta.dirname, "../..")
const out = path.join(root, "tests/fixtures/fn3-agent-runtime/connections-runtime-node.json")
for (const key of Object.keys(process.env)) if (/^(CODEVALANCHE_|CREATOR_)/u.test(key)) delete process.env[key]

const bindings = await import(path.join(root, "lib/desktop/codevalancheConnectionsRuntimeBindings.ts"))
const cache = await import(path.join(root, "lib/desktop/codevalancheDesktopModelsRouteCache.ts"))
const contracts = await import(path.join(root, "lib/ai/codevalancheConnectionsContracts.ts"))
const derivation = await import(path.join(root, "lib/ai/codevalancheProviderConnectionDerivation.ts"))
const identity = await import(path.join(root, "lib/ai/providerIdentity.ts"))

type Json = Record<string, any>
type Step = Json & { op: string }

// ------------------------------------------------------------------ builders
const EPOCH = "epoch_alpha"
const id = (n: number) => `cvconn_${String(n).padStart(8, "0")}-0000-4000-8000-${String(n).padStart(12, "0")}`
const [C1, C2, C3, C4] = [id(1), id(2), id(3), id(4)]
const activation = (connectionId: string, rev: number, ref: { credentialId: string; version: string } | null, extra: Json = {}) => ({
  activationId: extra.activationId ?? `act_${connectionId.slice(7, 15)}_${rev}`, connectionId, configRevision: rev, credentialRef: ref,
  storeEpoch: extra.storeEpoch ?? EPOCH, policyId: "codevalanche-api-key", policyRevision: 1, enabledForNewRuns: extra.enabled ?? true,
})
const ref = (name: string, version = "v1") => ({ credentialId: name, version })
const CLOUD_CONFIG = { baseUrl: "https://api.example-cloud.com/v1/", protocol: "chat_completions" }
const binding = (n: number, providerId: string, rev: number, key: string | null, extra: Json = {}) => {
  const connectionId = id(n)
  const cloud = providerId === "openai-compatible-cloud"
  return {
    connectionId, providerId, activation: activation(connectionId, rev, key === null ? null : ref(`cred_${n}`, extra.version ?? "v1"), extra),
    credentialValue: key, runConfig: extra.runConfig ?? (cloud ? CLOUD_CONFIG : {}),
  }
}
const INC = "$inc"
const frame = (operation: string, body: Json = {}) => ({ operation, incarnationId: INC, ...body })
const snapshotFrame = (revision: number, connections: Json[], defaults: Json = {}, recovery?: Json, epoch = EPOCH) => frame("snapshot", {
  storeEpoch: epoch, storeRevision: revision, legacyDefaults: defaults, connections, ...(recovery ? { recovery } : {}),
})
const fenceFrame = (connectionId: string, mutationId: string, expected: string | null, effect?: string, epoch = EPOCH) =>
  frame("fence", { storeEpoch: epoch, connectionId, mutationId, expectedActivationId: expected, ...(effect ? { mutationEffect: effect } : {}) })
const publishFrame = (revision: number, mutationId: string, b: Json, legacyDefault = false, effect?: string, epoch = EPOCH) => frame("publish", {
  storeEpoch: epoch, storeRevision: revision, mutationId, legacyDefault, ...(effect ? { mutationEffect: effect } : {}), ...b,
})
const removeFrame = (revision: number, mutationId: string, connectionId: string, providerId: string, expected: string | null, legacyDefault = false, epoch = EPOCH) =>
  frame("remove", { storeEpoch: epoch, storeRevision: revision, connectionId, providerId, mutationId, expectedActivationId: expected, legacyDefault })
const dto = (n: number, providerId: string, rev: number, withActivation: boolean, extra: Json = {}) => {
  const connectionId = id(n)
  const cloud = providerId === "openai-compatible-cloud"
  const credentialRef = withActivation ? ref(`cred_${n}`) : null
  return {
    connectionId, providerId, label: extra.label ?? `Connection ${n}`, configRevision: rev, credentialRef,
    activation: withActivation ? activation(connectionId, rev, credentialRef, extra) : null, mutationState: extra.mutationState ?? "idle",
    ...(cloud && withActivation ? { runConfig: CLOUD_CONFIG } : {}), ...(extra.fields ?? {}),
    createdAt: "2026-10-01T00:00:00.000Z", updatedAt: extra.updatedAt ?? "2026-10-02T03:04:05.678Z",
  }
}
const inventoryFrame = (storeRevision: number, metadataRevision: number, connections: Json[], epoch = EPOCH) =>
  frame("inventory", { storeEpoch: epoch, storeRevision, metadataRevision, connections })

const apply = (f: Json, extra: Json = {}): Step => ({ op: "apply", frame: f, ...extra })
const capture = (as: string, connectionId: string, providerId: string): Step => ({ op: "capture", as, connectionId, providerId })
const lease = (op: string, name: string): Step => ({ op, lease: name })
const watch = (as: string, kind: "revocation" | "newrun", leaseName: string | null, extra: Json = {}): Step => ({ op: "watch", as, kind, lease: leaseName, ...extra })
const status = (connectionId: string) => apply(frame("status", { connectionId }))

// ----------------------------------------------------------------- scenarios
const scenarios: { name: string; steps: Step[] }[] = []
const scenario = (name: string, steps: Step[]) => scenarios.push({ name, steps })
const b1 = binding(1, "anthropic", 1, "synthetic-key-anthropic")
const b2 = binding(2, "openai", 1, "synthetic-key-openai")
const b3 = binding(3, "openai-compatible-cloud", 1, "synthetic-key-cloud")
const b4 = binding(4, "deepseek", 1, null)
const ALIASES = ["anthropic", "openai", "gemini", "openrouter", "deepseek", "grok", "zai", "moonshot", "meta", "groq", "openai-compatible-cloud"]
const alias = (provider: string) => {
  if (provider === "openai-compatible-cloud") return null // `legacyAlias`: a cloud endpoint has no legacy key
  const driverId = identity.resolveCodevalancheProviderDriverAlias(provider)
  return driverId ? derivation.deriveCodevalancheProviderInstance({ driverId, binding: { kind: "account", accountRef: null } }).providerInstanceId : null
}

scenario("cold", [
  apply({ operation: "challenge" }),
  apply({ operation: "challenge", extra: 1 }),
  apply({}), apply(null), apply("text"), apply({ operation: "unknown" }),
  apply(frame("status", { connectionId: C1 }), { incarnation: "other" }),
  status(C1),
  apply(fenceFrame(C1, "mut_1", null)),
  apply(frame("status", { connectionId: "not-an-id" })),
  apply({ operation: "status", incarnationId: "not-a-uuid", connectionId: C1 }),
  apply(frame("status", { connectionId: C1, extra: true })),
  capture("a", C1, "anthropic"),
  capture("b", alias("anthropic")!, "anthropic"),
  capture("c", "codevalanche-secret://anthropic", "anthropic"),
  capture("d", "secret://openai", "openai"),
  capture("e", "plain-connection", "anthropic"),
  capture("f", "plain-connection", "openai-compatible-cloud"),
  capture("g", C1, "openai-compatible-cloud"),
  { op: "ambient", provider: "anthropic" }, { op: "ambient", provider: null }, { op: "hasSnapshot" }, { op: "modelsKey" },
  { op: "publicInventory" }, { op: "publicState" },
])

scenario("hydrate and lease", [
  apply({ operation: "challenge" }),
  apply(inventoryFrame(5, 5, [dto(1, "anthropic", 1, true), dto(2, "openai", 1, true), dto(3, "openai-compatible-cloud", 1, true), dto(4, "deepseek", 0, false)])),
  { op: "publicInventory" },
  apply(snapshotFrame(5, [b1, b2, b3, b4], { anthropic: C1, openai: C2 })),
  { op: "hasSnapshot" }, { op: "modelsKey" }, { op: "ambient", provider: "anthropic" }, { op: "ambient", provider: "gemini" }, { op: "ambient", provider: null },
  status(C1), status(C4), status(id(9)),
  capture("L1", C1, "anthropic"), capture("L2", C2, "openai"), capture("L3", C3, "openai-compatible-cloud"),
  capture("none", id(9), "openai"), capture("mismatch", C1, "openai"), capture("nocred", C4, "deepseek"),
  capture("alias", alias("anthropic")!, "anthropic"), capture("alias2", "codevalanche-secret://openai", "openai"),
  capture("ambient", alias("deepseek")!, "deepseek"), capture("ambient2", "secret://gemini", "gemini"),
  capture("cloud_unmanaged", alias("anthropic")!, "openai-compatible-cloud"),
  lease("current", "L1"), lease("eligible", "L1"), lease("credential", "L1"), lease("runConfig", "L1"),
  lease("credential", "L3"), lease("runConfig", "L3"), lease("credential", "alias"), lease("credential", "ghost"),
  { op: "publicState" }, { op: "publicInventory" }, { op: "modelsKey" },
  watch("W1", "revocation", "L1"), watch("W2", "newrun", "L1"), watch("A1", "revocation", null, { ambient: "gemini" }), watch("A2", "newrun", null, { ambient: "anthropic" }),
  watch("W3", "revocation", "ghost"),
])

scenario("disabled connection", [
  apply({ operation: "challenge" }),
  apply(snapshotFrame(1, [binding(1, "anthropic", 1, "synthetic-key-a", { enabled: false }), b2], { openai: C2 })),
  capture("off", C1, "anthropic"), capture("on", C2, "openai"), { op: "modelsKey" }, { op: "publicState" },
])

scenario("revoking mutation", [
  apply({ operation: "challenge" }),
  apply(snapshotFrame(5, [b1, b2], { anthropic: C1 })),
  capture("L1", C1, "anthropic"), capture("L2", C2, "openai"),
  watch("R1", "revocation", "L1"), watch("N1", "newrun", "L1"), watch("R2", "revocation", "L2"), watch("T", "revocation", "L1", { throws: true }),
  watch("D1", "revocation", "L1"), watch("D2", "newrun", "L1"), { op: "dispose", name: "D1" }, { op: "dispose", name: "D2" },
  apply(fenceFrame(C1, "mut_1", "wrong")),
  apply(fenceFrame(C1, "mut_1", b1.activation.activationId, "bogus")),
  apply(fenceFrame(C1, "mut_1", b1.activation.activationId)),
  status(C1), { op: "modelsKey" },
  lease("current", "L1"), lease("eligible", "L1"), lease("credential", "L1"), lease("current", "L2"),
  capture("pending", C1, "anthropic"),
  apply(fenceFrame(C1, "mut_1", b1.activation.activationId)),
  apply(fenceFrame(C1, "mut_other", b1.activation.activationId)),
  apply(fenceFrame(C2, "mut_1", b2.activation.activationId)),
  apply(publishFrame(6, "mut_1", binding(1, "anthropic", 2, "synthetic-key-a2"), true)),
  apply(publishFrame(6, "mut_1", binding(1, "anthropic", 2, "synthetic-key-a2"), true)),
  apply(publishFrame(6, "mut_1", binding(1, "anthropic", 2, "synthetic-key-a2"), false)),
  status(C1), { op: "modelsKey" }, { op: "publicInventory" },
  capture("L1b", C1, "anthropic"), lease("current", "L1"), lease("credential", "L1"), lease("runConfig", "L1"), lease("current", "L1b"), lease("credential", "L1b"),
  { op: "publicState" },
  apply(fenceFrame(C1, "mut_1", binding(1, "anthropic", 2, "x").activation.activationId)),
  apply(fenceFrame(C1, "mut_2", binding(1, "anthropic", 2, "x").activation.activationId)),
  apply(publishFrame(6, "mut_2", binding(1, "anthropic", 3, "synthetic-key-a3"), true)),
  apply(publishFrame(9, "mut_2", binding(1, "anthropic", 3, "synthetic-key-a3"), true, "preserve_active")),
  apply(publishFrame(9, "mut_2", binding(1, "anthropic", 3, "synthetic-key-a3"), true)),
  apply(publishFrame(9, "mut_2", binding(2, "openai", 3, "synthetic-key-a3"), true)),
])

scenario("preserving mutation", [
  apply({ operation: "challenge" }),
  apply(snapshotFrame(5, [b1, b2], { anthropic: C1 })),
  capture("L1", C1, "anthropic"),
  watch("R1", "revocation", "L1"), watch("N1", "newrun", "L1"),
  apply(fenceFrame(id(7), "mut_9", null, "preserve_active")),
  apply(fenceFrame(C1, "mut_1", b1.activation.activationId, "preserve_active")),
  status(C1), lease("current", "L1"), lease("eligible", "L1"), lease("credential", "L1"), capture("pending", C1, "anthropic"),
  apply(fenceFrame(C1, "mut_1", b1.activation.activationId)),
  // Same execution, new activation (the toggle moves; the key does not).
  apply(publishFrame(6, "mut_1", binding(1, "anthropic", 2, "synthetic-key-anthropic", { enabled: false }), true, "preserve_active")),
  status(C1), lease("current", "L1"), lease("eligible", "L1"), lease("credential", "L1"), capture("off", C1, "anthropic"),
  { op: "publicState" }, { op: "modelsKey" },
  // A preserved fence whose publication changes the key revokes.
  apply(fenceFrame(C1, "mut_2", binding(1, "anthropic", 2, "x").activation.activationId, "preserve_active")),
  watch("R2", "revocation", "L1"),
  apply(publishFrame(7, "mut_2", binding(1, "anthropic", 3, "synthetic-key-changed"), true, "preserve_active")),
  lease("current", "L1"), status(C1), apply(fenceFrame(C1, "mut_3", binding(1, "anthropic", 2, "x").activation.activationId, "preserve_active")),
])

scenario("malformed publication under a preserving fence", [
  apply({ operation: "challenge" }),
  apply(snapshotFrame(5, [b1], { anthropic: C1 })),
  capture("L1", C1, "anthropic"), watch("R1", "revocation", "L1"),
  apply(fenceFrame(C1, "mut_1", b1.activation.activationId, "preserve_active")),
  lease("current", "L1"),
  apply(publishFrame(6, "mut_1", { ...binding(1, "anthropic", 2, "k"), extra: true }, true, "preserve_active")),
  lease("current", "L1"), status(C1),
])

scenario("removal", [
  apply({ operation: "challenge" }),
  apply(snapshotFrame(5, [b1, b2], { anthropic: C1, openai: C2 })),
  capture("L1", C1, "anthropic"), capture("L2", C2, "openai"), watch("R1", "revocation", "L1"), watch("R2", "revocation", "L2"),
  apply(removeFrame(6, "mut_1", C1, "anthropic", b1.activation.activationId, true)),
  apply(fenceFrame(C1, "mut_1", b1.activation.activationId)),
  apply(removeFrame(6, "mut_1", C1, "openai", b1.activation.activationId, true)),
  apply(removeFrame(6, "mut_1", C1, "anthropic", b1.activation.activationId, false)),
  apply(removeFrame(4, "mut_1", C1, "anthropic", b1.activation.activationId, true)),
  apply(removeFrame(6, "mut_1", C1, "anthropic", "other", true)),
  apply(removeFrame(6, "mut_1", C1, "anthropic", b1.activation.activationId, true)),
  apply(removeFrame(6, "mut_1", C1, "anthropic", b1.activation.activationId, true)),
  apply(removeFrame(6, "mut_1", C1, "anthropic", b1.activation.activationId, false)),
  status(C1), { op: "modelsKey" }, { op: "ambient", provider: "anthropic" }, lease("current", "L1"), lease("credential", "L1"), lease("current", "L2"),
  capture("gone", C1, "anthropic"), apply(fenceFrame(C1, "mut_2", null)), apply(fenceFrame(C1, "mut_1", null)),
  { op: "publicState" }, { op: "publicInventory" },
])

scenario("snapshots and recovery", [
  apply({ operation: "challenge" }),
  apply(snapshotFrame(5, [b1, b2], { anthropic: C1 }, { [C1]: "mut_x" })),
  apply(snapshotFrame(5, [b1, b2], { anthropic: C1 }, undefined, "other_epoch")),
  apply(snapshotFrame(5, [b1, b1], { anthropic: C1 })),
  apply(snapshotFrame(5, [b1, b2], { anthropic: C2 })),
  apply(snapshotFrame(5, [b1, b2], { "openai-compatible-cloud": C2 })),
  apply(snapshotFrame(5, [binding(1, "anthropic", 1, "k", { storeEpoch: "elsewhere" })], {})),
  apply(snapshotFrame(5, [b1, b2], { anthropic: C1 })),
  { op: "modelsKey" },
  apply(snapshotFrame(4, [b1, b2], { anthropic: C1 })),
  apply(snapshotFrame(5, [b1], { anthropic: C1 })),
  apply(snapshotFrame(5, [b1, b2], { anthropic: C1 })),
  apply(snapshotFrame(5, [b1, b2], {})),
  apply(snapshotFrame(6, [b1, b2], { anthropic: C1 })),
  apply(snapshotFrame(7, [b1, b2], { anthropic: C1 }, { [C1]: "mut_x" })),
  capture("L1", C1, "anthropic"), watch("R1", "revocation", "L1"),
  apply(fenceFrame(C1, "mut_1", b1.activation.activationId, "preserve_active")),
  apply(snapshotFrame(8, [b1, b2], { anthropic: C1 })),
  apply(snapshotFrame(8, [b1, b2], { anthropic: C1 }, { [C1]: "mut_other" })),
  apply(snapshotFrame(8, [b1, b2], { anthropic: C1 }, { [C1]: { mutationId: "mut_1", mutationEffect: "revoke_active" } })),
  lease("current", "L1"),
])

scenario("recovery releases a fence", [
  apply({ operation: "challenge" }),
  apply(snapshotFrame(5, [b1, b2], { anthropic: C1 })),
  capture("L1", C1, "anthropic"), watch("R1", "revocation", "L1"), watch("N1", "newrun", "L1"),
  apply(fenceFrame(C1, "mut_1", b1.activation.activationId, "preserve_active")),
  apply(snapshotFrame(5, [b1, b2], { anthropic: C1 }, { [C1]: { mutationId: "mut_1", mutationEffect: "preserve_active" } })),
  status(C1), lease("current", "L1"), lease("eligible", "L1"),
  apply(fenceFrame(C2, "mut_2", b2.activation.activationId)),
  apply(snapshotFrame(5, [b1, b2], { anthropic: C1 }, { [C2]: "mut_2" })),
  status(C2), capture("L2", C2, "openai"),
  // Recovery of a draft that never published.
  apply(fenceFrame(id(8), "mut_3", null)),
  apply(snapshotFrame(5, [b1, b2], { anthropic: C1 }, { [id(8)]: "mut_3" })),
  status(id(8)),
  // Recovery that lands a new pair.
  apply(fenceFrame(C1, "mut_4", b1.activation.activationId)),
  apply(snapshotFrame(6, [binding(1, "anthropic", 2, "synthetic-key-next"), b2], { anthropic: C1 }, { [C1]: "mut_4" })),
  lease("current", "L1"), capture("L1b", C1, "anthropic"), lease("credential", "L1b"),
  apply(fenceFrame(C2, "mut_5", b2.activation.activationId)),
  apply(snapshotFrame(7, [binding(2, "openai", 5, "synthetic-key-skip"), binding(1, "anthropic", 2, "synthetic-key-next")], { anthropic: C1 }, { [C2]: "mut_5" })),
  apply(snapshotFrame(7, [binding(2, "openai", 2, "synthetic-key-next"), binding(1, "anthropic", 2, "synthetic-key-next")], { anthropic: C1 }, { [C2]: "mut_5" })),
])

scenario("recovery conflicts", [
  apply({ operation: "challenge" }),
  apply(snapshotFrame(5, [b1, b2], { anthropic: C1 })),
  capture("L1", C1, "anthropic"), watch("R1", "revocation", "L1"),
  // The same revision may not carry a different pair.
  apply(fenceFrame(C1, "mut_1", b1.activation.activationId)),
  apply(snapshotFrame(5, [binding(1, "anthropic", 2, "synthetic-key-next"), b2], { anthropic: C1 }, { [C1]: "mut_1" })),
  status(C1),
  apply(snapshotFrame(6, [binding(1, "anthropic", 2, "synthetic-key-next"), b2], { anthropic: C1 }, { [C1]: "mut_1" })),
  // Preserved recovery must keep the execution.
  capture("L1b", C1, "anthropic"), watch("R1b", "revocation", "L1b"),
  apply(fenceFrame(C1, "mut_2", binding(1, "anthropic", 2, "x").activation.activationId, "preserve_active")),
  apply(snapshotFrame(7, [binding(1, "anthropic", 3, "synthetic-key-other"), b2], { anthropic: C1 }, { [C1]: { mutationId: "mut_2", mutationEffect: "preserve_active" } })),
  lease("current", "L1b"), status(C1),
  // A pair that skips a revision.
  apply(fenceFrame(C1, "mut_3", binding(1, "anthropic", 2, "x").activation.activationId, "preserve_active")),
  apply(snapshotFrame(8, [binding(1, "anthropic", 9, "synthetic-key-next"), b2], { anthropic: C1 }, { [C1]: { mutationId: "mut_3", mutationEffect: "preserve_active" } })),
  status(C1),
])

scenario("inventory", [
  apply({ operation: "challenge" }),
  apply(inventoryFrame(5, 4, [])),
  apply(inventoryFrame(5, 5, [dto(1, "anthropic", 1, true), dto(1, "anthropic", 1, true)])),
  apply(inventoryFrame(5, 5, [dto(1, "anthropic", 1, true, { storeEpoch: "elsewhere" })])),
  apply(inventoryFrame(5, 5, [dto(1, "anthropic", 1, true, { label: "x".repeat(257) })])),
  apply(inventoryFrame(5, 5, [dto(1, "anthropic", 1, true, { fields: { extra: 1 } })])),
  apply(inventoryFrame(5, 5, [dto(1, "anthropic", 1, true, { fields: { configRevision: 2 } })])),
  apply(inventoryFrame(5, 5, [dto(4, "deepseek", 1, false)])),
  apply(inventoryFrame(5, 5, [dto(4, "deepseek", 0, false, { fields: { createdAt: "2026-10-01T00:00:00+02:00" } })])),
  apply(inventoryFrame(5, 5, [dto(4, "deepseek", 0, false, { fields: { createdAt: "2026-02-30T00:00:00Z" } })])),
  apply(inventoryFrame(5, 5, [dto(1, "anthropic", 1, true, { fields: { runConfig: CLOUD_CONFIG } })])),
  apply(inventoryFrame(5, 5, [dto(3, "openai-compatible-cloud", 1, true, { fields: { runConfig: undefined } })])),
  apply(inventoryFrame(5, 5, [dto(3, "openai-compatible-cloud", 1, true, { fields: { runConfig: { baseUrl: "http://insecure.example.com", protocol: "chat_completions" } } })])),
  apply(inventoryFrame(5, 5, [dto(1, "anthropic", 1, true, { fields: { configurationState: "unsupported_version" } })])),
  apply(inventoryFrame(5, 5, [dto(1, "anthropic", 1, true, { fields: { mutationState: "other" } })])),
  apply(inventoryFrame(5, 5, [dto(1, "anthropic", 1, true, { fields: { pendingMutationId: "bad id" } })])),
  apply(inventoryFrame(5, 5, [dto(1, "anthropic", 1, true, { fields: { pendingMutationId: null } })])),
  { op: "publicInventory" },
  apply(inventoryFrame(5, 5, [dto(1, "anthropic", 1, true, { fields: { pendingMutationId: null } })])),
  apply(inventoryFrame(5, 5, [dto(1, "anthropic", 1, true)])),
  apply(inventoryFrame(5, 6, [dto(1, "anthropic", 1, true)])),
  apply(inventoryFrame(5, 5, [dto(1, "anthropic", 1, true)])),
  apply(inventoryFrame(4, 7, [])),
  apply(inventoryFrame(5, 7, [dto(1, "anthropic", 1, true), dto(2, "openai", 1, true, { mutationState: "mutation_pending" })])),
  apply(inventoryFrame(5, 7, [dto(1, "anthropic", 1, true)])),
  apply(inventoryFrame(5, 7, [], "other_epoch")),
  { op: "publicInventory" },
  apply(snapshotFrame(5, [b1, b2], { anthropic: C1 })),
  { op: "publicInventory" },
  apply(inventoryFrame(4, 8, [])),
  apply(inventoryFrame(6, 8, [dto(1, "anthropic", 1, true)])),
  apply(inventoryFrame(6, 8, [dto(1, "anthropic", 1, true)], "other_epoch")),
  { op: "publicInventory" },
  apply(fenceFrame(C1, "mut_1", b1.activation.activationId)),
  { op: "publicInventory" },
  apply(inventoryFrame(6, 9, [dto(1, "anthropic", 1, true)])),
  { op: "publicInventory" },
  apply(inventoryFrame(5, 9, [])),
  apply(inventoryFrame(4, 4, [])),
])

scenario("snapshot behind a newer inventory", [
  apply({ operation: "challenge" }),
  apply(inventoryFrame(9, 9, [dto(1, "anthropic", 1, true)])),
  apply(snapshotFrame(8, [b1], { anthropic: C1 })),
  apply(snapshotFrame(9, [b1], { anthropic: C1 }, undefined, "other_epoch")),
  apply(snapshotFrame(9, [b1], { anthropic: C1 })),
  apply(snapshotFrame(10, [b1], { anthropic: C1 })),
  { op: "publicInventory" },
])

scenario("legacy defaults move the models key and the ambient key", [
  apply({ operation: "challenge" }),
  apply(snapshotFrame(1, [b1, b2], {})),
  { op: "modelsKey" },
  capture("viaAlias", alias("anthropic")!, "anthropic"),
  watch("Amb", "revocation", null, { ambient: "anthropic" }), watch("AmbN", "newrun", null, { ambient: "anthropic" }), watch("AmbOther", "revocation", null, { ambient: "gemini" }),
  apply(fenceFrame(C1, "mut_1", b1.activation.activationId)),
  apply(publishFrame(2, "mut_1", binding(1, "anthropic", 2, "synthetic-key-a2"), true)),
  { op: "modelsKey" }, capture("viaAlias2", alias("anthropic")!, "anthropic"), lease("credential", "viaAlias2"),
  apply(fenceFrame(C2, "mut_2", b2.activation.activationId)),
  apply(publishFrame(3, "mut_2", binding(2, "openai", 2, "synthetic-key-o2"), false)),
  { op: "modelsKey" },
  apply(fenceFrame(C1, "mut_3", binding(1, "anthropic", 2, "x").activation.activationId, "preserve_active")),
  apply(publishFrame(4, "mut_3", binding(1, "anthropic", 3, "synthetic-key-a2", { version: "v1" }), false, "preserve_active")),
  { op: "modelsKey" },
  apply(snapshotFrame(5, [binding(1, "anthropic", 2, "synthetic-key-a2"), binding(2, "openai", 2, "synthetic-key-o2")], { anthropic: C1 })),
  { op: "modelsKey" },
])

scenario("the cloud connection and its endpoint", [
  apply({ operation: "challenge" }),
  apply(snapshotFrame(1, [binding(3, "openai-compatible-cloud", 1, "synthetic-key-cloud", { runConfig: { baseUrl: "https://api.example-cloud.com/v1/", protocol: "chat_completions" } })], {})),
  capture("L3", C3, "openai-compatible-cloud"), lease("runConfig", "L3"), lease("credential", "L3"),
  apply(fenceFrame(C3, "mut_1", binding(3, "openai-compatible-cloud", 1, "x").activation.activationId, "preserve_active")),
  apply(publishFrame(2, "mut_1", binding(3, "openai-compatible-cloud", 2, "synthetic-key-cloud", { runConfig: { baseUrl: "https://other.example-cloud.com/v1", protocol: "chat_completions" } }), false, "preserve_active")),
  lease("current", "L3"),
  apply(snapshotFrame(3, [binding(3, "openai-compatible-cloud", 1, "k", { runConfig: { baseUrl: "http://nope.example.com", protocol: "chat_completions" } })], {})),
  apply(snapshotFrame(3, [binding(3, "openai-compatible-cloud", 1, "k", { runConfig: {} })], {})),
  apply(snapshotFrame(3, [binding(1, "anthropic", 1, "k", { runConfig: CLOUD_CONFIG })], {})),
  apply(snapshotFrame(3, [binding(3, "openai-compatible-cloud", 1, "k", { runConfig: { baseUrl: "https://127.0.0.1/v1", protocol: "chat_completions" } })], {})),
  apply(snapshotFrame(3, [binding(3, "openai-compatible-cloud", 1, "k", { runConfig: { baseUrl: "https://user@host.example.com/v1", protocol: "chat_completions" } })], {})),
  apply(snapshotFrame(3, [binding(3, "openai-compatible-cloud", 1, "k", { runConfig: { baseUrl: "https://Host.Example.COM/v1//", protocol: "chat_completions" } })], {})),
  lease("current", "L3"),
])

scenario("frames that do not parse", [
  apply({ operation: "challenge" }),
  apply(snapshotFrame(1, [b1], { anthropic: C1 })),
  apply(snapshotFrame(1.5 as any, [b1], {})),
  apply(snapshotFrame(-1, [b1], {})),
  apply(snapshotFrame(2 ** 53, [b1], {})),
  apply(snapshotFrame(1, [{ ...b1, credentialValue: "" }], {})),
  apply(snapshotFrame(1, [{ ...b1, credentialValue: "x".repeat(8193) }], {})),
  apply(snapshotFrame(1, [{ ...b1, credentialValue: null }], {})),
  apply(snapshotFrame(1, [{ ...b1, activation: { ...b1.activation, policyRevision: 2 } }], {})),
  apply(snapshotFrame(1, [{ ...b1, activation: { ...b1.activation, extra: 1 } }], {})),
  apply(snapshotFrame(1, [{ ...b1, activation: { ...b1.activation, configRevision: 0 } }], {})),
  apply(snapshotFrame(1, [{ ...b1, providerId: "nope" }], {})),
  apply(snapshotFrame(1, [{ ...b1, connectionId: "nope" }], {})),
  apply(snapshotFrame(1, [{ ...b1, connectionId: C2 }], {})),
  apply(snapshotFrame(1, [b1], { anthropic: "nope" })),
  apply(snapshotFrame(1, [b1], { anthropic: C1 }, { [C1]: "bad id" })),
  apply(snapshotFrame(1, [b1], { anthropic: C1 }, { [C1]: { mutationId: "m", mutationEffect: "x" } })),
  apply(snapshotFrame(1, [b1], { anthropic: C1 }, { [C1]: { mutationId: "m" } })),
  apply({ ...snapshotFrame(1, [b1], {}), storeEpoch: "bad epoch" }),
  apply({ ...fenceFrame(C1, "m", null), storeEpoch: "bad epoch" }),
  apply({ ...fenceFrame(C1, "m", null), expectedActivationId: undefined }),
  apply({ ...fenceFrame(C1, "m", null), mutationId: "" }),
  apply(publishFrame(2, "m", { ...binding(1, "anthropic", 2, "k"), credentialValue: undefined }, false)),
  apply({ ...removeFrame(2, "m", C1, "anthropic", null), legacyDefault: "yes" }),
  apply(frame("inventory", { storeEpoch: EPOCH, storeRevision: 1, connections: [] })),
  apply(frame("inventory", { storeEpoch: EPOCH, storeRevision: 1, metadataRevision: 1, connections: "none" })),
  apply({ ...frame("status", { connectionId: C1 }), incarnationId: "11111111-1111-9111-8111-111111111111" }),
  apply({ ...frame("status", { connectionId: C1 }), incarnationId: "00000000-0000-0000-0000-000000000000" }),
  status(C1),
])

// ------------------------------------------------------------------- driver
const bad = "11111111-1111-4111-8111-111111111111"
function clone<T>(value: T): T { return value === undefined ? value : JSON.parse(JSON.stringify(value)) }
function withIncarnation(value: any, incarnation: string): any {
  if (Array.isArray(value)) return value.map(item => withIncarnation(item, incarnation))
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "incarnationId" && item === INC ? incarnation : withIncarnation(item, incarnation)]))
  return value
}
function normalize(value: any, incarnation: string): any {
  if (Array.isArray(value)) return value.map(item => normalize(item, incarnation))
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (key === "incarnationId" && item === incarnation) return [key, INC]
    if (key === "observedAt") return [key, "$t"]
    return [key, normalize(item, incarnation)]
  }))
  return value
}
const jsonKeep = (value: any) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

const results: any[] = []
// The probe: has the models answer been retired since the last look? (Its
// ticket outlives scenarios: the cache module's state is process-wide.)
let ticket = 1
cache.beginCodevalancheDesktopModelsRouteObservation("probe", ticket)
const retired = () => {
  if (cache.beginCodevalancheDesktopModelsRouteObservation("probe", ticket)) return false
  ticket += 1
  cache.beginCodevalancheDesktopModelsRouteObservation("probe", ticket)
  return true
}
for (const { name, steps } of scenarios) {
  const authority = new bindings.CodevalancheConnectionsRuntimeAuthority()
  const challenge: any = authority.apply({ operation: "challenge" })
  const incarnation: string = challenge.incarnationId
  const leases = new Map<string, any>()
  const disposers = new Map<string, () => void>()
  let fired: string[] = []
  retired()
  const rows: any[] = []
  for (const step of steps) {
    fired = []
    let result: any = {}
    const attempt = (run: () => any) => { try { return { value: run() } } catch (error) { return { error: (error as Error).message } } }
    switch (step.op) {
      case "apply": {
        const frameValue = step.frame === undefined ? undefined : withIncarnation(step.frame, step.incarnation === "other" ? bad : incarnation)
        result = { answer: normalize(jsonKeep(authority.apply(clone(frameValue))), incarnation) }
        break
      }
      case "capture": {
        const got = attempt(() => authority.capture({ connectionId: step.connectionId, providerId: step.providerId }))
        if ("error" in got) result = { error: got.error }
        else {
          if (got.value) leases.set(step.as, got.value)
          result = { lease: got.value ? jsonKeep(got.value) : null }
        }
        break
      }
      case "current": result = { value: leases.has(step.lease) ? authority.isCurrent(leases.get(step.lease)) : "unknown" }; break
      case "eligible": result = { value: leases.has(step.lease) ? authority.isEligibleForNewRun(leases.get(step.lease)) : "unknown" }; break
      case "credential": result = leases.has(step.lease) ? attempt(() => authority.readCredential(leases.get(step.lease))) : { error: "unknown" }; break
      case "runConfig": result = leases.has(step.lease) ? attempt(() => authority.readRunConfig(leases.get(step.lease))) : { error: "unknown" }; break
      case "watch": {
        const listener = () => { fired.push(step.as); if (step.throws) throw new Error("observer failed") }
        const target = step.lease === null ? null : leases.get(step.lease)
        if (step.lease !== null && !target) { result = { skipped: true }; break }
        const dispose = step.kind === "revocation"
          ? authority.onRevocation(target, listener, step.ambient)
          : authority.onNewRunEligibilityChange(target, listener, step.ambient)
        disposers.set(step.as, dispose)
        break
      }
      case "dispose": disposers.get(step.name)?.(); break
      case "ambient": result = { value: authority.isAmbientCurrent(step.provider ?? undefined) }; break
      case "hasSnapshot": result = { value: authority.hasNativeSnapshot() }; break
      case "modelsKey": result = { value: authority.modelsAuthorityKey() }; break
      case "publicInventory": result = { value: normalize(jsonKeep(authority.publicInventory()), incarnation) }; break
      case "publicState": result = { value: normalize(jsonKeep(authority.publicState()), incarnation) }; break
      default: throw new Error(`unknown step ${step.op}`)
    }
    rows.push({ ...result, fired, retired: retired() })
  }
  results.push({ name, steps, rows })
}

// Anything a scenario never exercises is not a pin: count what was seen.
const seen = new Map<string, number>()
for (const scenarioResult of results) for (const row of scenarioResult.rows) {
  const key = row.answer ? (row.answer.reason ?? row.answer.state ?? (row.answer.ok ? "ok" : "?")) : row.error ?? "step"
  seen.set(key, (seen.get(key) ?? 0) + 1)
}
const reasons = [...seen.keys()].sort()
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, `${JSON.stringify({
  generatedBy: "scripts/fn3/connections-runtime-oracle.mts",
  providers: contracts.CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS,
  aliases: Object.fromEntries(ALIASES.map(provider => [provider, alias(provider)])),
  outcomes: reasons,
  scenarios: results,
}, null, 2)}\n`)
console.log(`wrote ${path.relative(root, out)}: ${results.length} scenarios, ${results.reduce((n, r) => n + r.rows.length, 0)} steps, outcomes: ${reasons.join(", ")}`)
