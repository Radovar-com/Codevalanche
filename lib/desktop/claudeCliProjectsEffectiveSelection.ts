import { createHash } from "node:crypto"
import { resolveCodevalancheHarnessModelForLaunch } from "../ai/codevalancheHarnessDefaultModel.ts"
import { readCodevalancheNativePermissionLaunchValue } from "../ai/codevalancheNativePermission.ts"
import type { TargetExecutionSnapshot } from "../projects/codevalancheProjectsContracts.ts"
import { canonicalCodevalancheProjectsControlJson as canonical } from "../projects/codevalancheProjectsControlValidation.ts"
import { normalizeClaudeCliReasoningEffort } from "./claudeCliInvocationIdentity.ts"

const OPAQUE = Symbol("claude-projects-effective-selection")
export type ClaudeCliProjectsEffectiveSelection = Readonly<{ [OPAQUE]: true }>
export type ClaudeCliProjectsSelectionBinding = Readonly<{ [OPAQUE]: true }>
export type ClaudeCliProjectsLaunchSelection = Readonly<{ target: TargetExecutionSnapshot; args: readonly string[]; model: string | null }>
type KnownSelection = Readonly<{ selection: "native_default"; proofRef: string }> | Readonly<{ selection: "explicit"; value: string; proofRef: string }>
type Selection = KnownSelection | Readonly<{ selection: "unknown"; reason: "pending_control" | "unanswered_control" | "ambiguous_controls" }>
type Field = "model" | "effort" | "permissionMode"
type Selections = Readonly<Record<Field, Selection>>
type ClaudeCliProjectsSelectionControl = Readonly<{ requestId: string; request: Readonly<Record<string, unknown>> }>
type Pending = { field: Field; next: KnownSelection; ambiguous: boolean }
type Binding = {
  child: object; current: () => boolean; anchorRef: string; incarnation: string; configurationDigest: string
  fingerprintRef: string; original: Selections | null; fields: Selections | null; revision: number
  pending: Map<string, Pending>; seal?: ClaudeCliProjectsEffectiveSelection
}
type Registry = { children: WeakMap<object, Binding>; bindings: WeakMap<object, Binding> }
const CELL = Symbol.for("codevalanche.desktop.claudeCli.projectsEffectiveSelection.v1")
function registry(): Registry {
  const root = globalThis as typeof globalThis & { [CELL]?: Registry }
  return root[CELL] ??= { children: new WeakMap(), bindings: new WeakMap() }
}
const object = (value: unknown): value is object => !!value && typeof value === "object"
const hash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex")
const ref = (domain: string, value: unknown) => `${domain}:${hash(value)}`
const opaque = () => Object.freeze(Object.defineProperty(Object.create(null), OPAQUE, { value: true }))
const valid = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 1024
// Intentionally the full configuration contract of projectsRetainedConfigurationDigest;
// only operation-specific snapshot/manifest refs are omitted. No mutable-field exclusions.
function configurationDigest(target: TargetExecutionSnapshot): string {
  const { snapshotRef: _snapshot, contextManifestRef: _manifest, ...configuration } = target
  return hash(configuration)
}
function known(value: string | null, proofRef: string): KnownSelection {
  return Object.freeze(value === null ? { selection: "native_default", proofRef } : { selection: "explicit", value, proofRef })
}
function flag(args: readonly string[], name: string): string | null | false {
  let value: string | null = null
  for (let i = 0; i < args.length; i++) {
    if (args[i]?.startsWith(`${name}=`)) return false
    if (args[i] !== name) continue
    if (value !== null || !valid(args[i + 1]) || args[i + 1]!.startsWith("--")) return false
    value = args[++i]!
  }
  return value
}
function original(input: { configurationDigest: string; targetSnapshotRef: string; contextManifestRef: string; fingerprint: string }, launch?: ClaudeCliProjectsLaunchSelection): Selections | null {
  if (!launch) return null
  try {
    if (!valid(input.fingerprint) || configurationDigest(launch.target) !== input.configurationDigest
      || launch.target.snapshotRef !== input.targetSnapshotRef || launch.target.contextManifestRef !== input.contextManifestRef) return null
    const model = flag(launch.args, "--model"), effort = flag(launch.args, "--effort"), permissionMode = flag(launch.args, "--permission-mode")
    if (model === false || effort === false || permissionMode === false || model !== (resolveCodevalancheHarnessModelForLaunch(launch.model) ?? null)) return null
    const requestedEffort = launch.target.effort.selection === "explicit"
      ? normalizeClaudeCliReasoningEffort(launch.model, launch.target.effort.value) ?? null : null
    const permission = launch.target.nativePermission
    if (permission && permission.contractId !== "claude-code") return null
    if (effort !== requestedEffort || permissionMode !== readCodevalancheNativePermissionLaunchValue(permission?.native.permissionMode)) return null
    const proofRef = ref("projects-native-launch-selection", { configurationDigest: input.configurationDigest, fingerprint: input.fingerprint, model, effort, permissionMode })
    return Object.freeze({ model: known(model, proofRef), effort: known(effort, proofRef), permissionMode: known(permissionMode, proofRef) })
  } catch { return null }
}
/** Only the native producer calls this on FIRST actual anchor binding. Missing proof stays missing. */
export function bindClaudeCliProjectsEffectiveSelection(input: {
  child: object; current: () => boolean; anchorRef: string; processIncarnationRef: string; configurationDigest: string
  targetSnapshotRef: string; contextManifestRef: string; fingerprint: string; launch?: ClaudeCliProjectsLaunchSelection
}): ClaudeCliProjectsSelectionBinding {
  const binding: Binding = { child: input.child, current: input.current, anchorRef: input.anchorRef, incarnation: input.processIncarnationRef,
    configurationDigest: input.configurationDigest, fingerprintRef: ref("projects-native-launch-fingerprint", input.fingerprint),
    original: original(input, input.launch), fields: null, revision: 0, pending: new Map() }
  binding.fields = binding.original
  const handle = opaque() as ClaudeCliProjectsSelectionBinding
  registry().bindings.set(handle, binding)
  // Another binder cannot replace an actual child's already captured launch.
  if (!registry().children.has(input.child)) registry().children.set(input.child, binding)
  return handle
}
function current(binding: Binding): boolean {
  try { return registry().children.get(binding.child) === binding && binding.current() === true } catch { return false }
}
function change(control: ClaudeCliProjectsSelectionControl): { field: Field; next: KnownSelection } | null {
  const request = control.request, proof = ref("projects-native-control-selection", control)
  if (request.subtype === "set_model" && valid(request.model)) return { field: "model", next: known(request.model, proof) }
  if (request.subtype === "set_permission_mode" && valid(request.mode)) return { field: "permissionMode", next: known(request.mode, proof) }
  const settings = request.settings
  if (request.subtype === "apply_flag_settings" && object(settings)) {
    const level = (settings as { effortLevel?: unknown }).effortLevel
    if (level === null || valid(level)) return { field: "effort", next: known(level, proof) }
  }
  return null
}
/** Called synchronously immediately BEFORE the actual child stdin write, never from control metadata alone. */
export function beginClaudeCliProjectsSelectionControl(child: object, control: ClaudeCliProjectsSelectionControl): void {
  const binding = registry().children.get(child)
  if (!binding?.fields || !current(binding)) return
  const mutation = change(control)
  if (!mutation) return
  const duplicate = binding.pending.get(control.requestId)
  if (duplicate) {
    duplicate.ambiguous = true
    const unknown = Object.freeze({ selection: "unknown", reason: "ambiguous_controls" } as const)
    binding.fields = Object.freeze({ ...binding.fields, [duplicate.field]: unknown, [mutation.field]: unknown })
    binding.revision++; binding.seal = undefined
    return
  }
  let ambiguous = false
  for (const pending of binding.pending.values()) if (pending.field === mutation.field) { pending.ambiguous = true; ambiguous = true }
  binding.pending.set(control.requestId, { ...mutation, ambiguous })
  binding.fields = Object.freeze({ ...binding.fields, [mutation.field]: Object.freeze({ selection: "unknown", reason: ambiguous ? "ambiguous_controls" : "pending_control" }) })
  binding.revision++; binding.seal = undefined
}
/** Only a correlated real native success ACK confirms; every other post-write outcome is uncertain. */
export function settleClaudeCliProjectsSelectionControl(child: object, requestId: string, outcome: "ack_success" | "unanswered"): void {
  const binding = registry().children.get(child), pending = binding?.pending.get(requestId)
  if (!binding?.fields || !pending) return
  binding.pending.delete(requestId)
  const next: Selection = outcome === "ack_success" && !pending.ambiguous
    ? pending.next : Object.freeze({ selection: "unknown", reason: pending.ambiguous ? "ambiguous_controls" : "unanswered_control" })
  binding.fields = Object.freeze({ ...binding.fields, [pending.field]: next })
  binding.revision++; binding.seal = undefined
}
