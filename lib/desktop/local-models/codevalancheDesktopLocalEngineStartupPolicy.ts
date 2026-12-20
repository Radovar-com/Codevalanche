/**
 * codevalancheDesktopLocalEngineStartupPolicy.ts
 *
 * THE authoritative declaration of the EngineHost startup policy for every
 * desktop local AI provider. The EngineHost contract
 * (`lib/ai/engineHostContract.ts`) defines the vocabulary — `self-managed`
 * (Codevalanche owns the engine process and MAY start it on demand) vs `external`
 * (the user's process; Codevalanche only connects and must NEVER start it) — but
 * until this map existed the desktop decision sites keyed lifecycle behavior
 * on the literal provider id `"creator-local"`, which made the contract a lie
 * for any second self-managed engine.
 *
 * Every process-ownership DECISION (auto-start eligibility, cold-start
 * first-chunk grace, managed-discovery start, which starter callback runs,
 * which health route is probed on restart) must read THIS map through
 * `codevalancheDesktopLocalEngineHostOwnsProcess` and the derived declarations
 * below — never a scattered provider-id literal. Adding a new self-managed
 * provider to this one record flips all of those decisions at once; that is
 * the point.
 *
 * This map is NOT an identity allowlist. "Which provider ids are recognized
 * local providers" stays where it is (`normalizeLocalAiProvider`, the
 * discovery provider lists); this map answers only "does Codevalanche own that
 * provider's engine process?".
 *
 * Fail closed: a provider id absent from this map is treated as `external` —
 * Codevalanche never auto-starts a process it has not explicitly declared its own.
 */

import {
  assertEngineHostMayAutoStart,
  type EngineHostStartupPolicy,
} from "../../ai/engineHostContract.ts"
import type { CodevalancheDesktopLocalAiProvider } from "./codevalancheDesktopLocalAiInvocation.ts"
import { isCodevalancheManagedLocalEngineBaseUrl } from "./codevalancheDesktopManagedLocalEngineConfig.ts"
import { isCodevalancheManagedLlamaServerBaseUrl } from "../codevalancheDesktopManagedLlamaServerConfig.ts"
import { codevalancheRoutePath } from "../../generated/contracts/workspace-routes/index.ts"

/**
 * Provider id → EngineHost startup policy. `satisfies` keeps the record
 * exhaustive over the recognized local provider union: a new local provider
 * cannot compile without declaring who owns its process.
 */
const CODEVALANCHE_DESKTOP_LOCAL_ENGINE_STARTUP_POLICIES = {
  "creator-local": "self-managed",
  "llama-server": "self-managed",
  lmstudio: "external",
  "openai-compatible-local": "external",
} as const satisfies Record<CodevalancheDesktopLocalAiProvider, EngineHostStartupPolicy>

/** The declared startup policy for a provider id; null when undeclared. */
export function resolveCodevalancheDesktopLocalEngineStartupPolicy(
  providerId: string,
): EngineHostStartupPolicy | null {
  const policy = (CODEVALANCHE_DESKTOP_LOCAL_ENGINE_STARTUP_POLICIES as Record<
    string,
    EngineHostStartupPolicy | undefined
  >)[providerId]
  return policy ?? null
}

/**
 * True only when the provider's declared startup policy grants the auto-start
 * privilege under the EngineHost contract's own gate
 * (`assertEngineHostMayAutoStart`). Undeclared or external ⇒ false, before any
 * process could be spawned.
 */
export function codevalancheDesktopLocalEngineHostOwnsProcess(providerId: string): boolean {
  const policy = resolveCodevalancheDesktopLocalEngineStartupPolicy(providerId)
  if (policy === null) return false
  try {
    assertEngineHostMayAutoStart(policy)
  } catch {
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// The process plumbing every self-managed host must declare.
//
// Declaring a policy is only half an answer. Owning a process means Codevalanche can
// also say WHICH endpoint is that process (so it does not start its own engine
// because a user pointed a different provider at the same port, and does not
// attach one engine's credentials to another's URL) and WHERE that engine
// answers "are you alive" (the managed node-llama-cpp engine publishes
// `/api/health`; llama.cpp's server publishes `/health` — a codevalanche-native path
// is unreachable on it, which is precisely why the second engine had no health
// probe).
//
// The key type below is DERIVED from the startup-policy map above, so those two
// answers are not a second declaration that can drift: writing
// `"x": "self-managed"` in the map makes this record fail to compile until `x`
// declares its endpoint identity and its health route, and writing an
// `external` provider in here is an excess-property error. That is the whole
// mechanism — no string comparison is widened anywhere.
// ---------------------------------------------------------------------------

/** The providers the map above declares Codevalanche's own, as a literal union. */
type CodevalancheDesktopSelfManagedLocalAiProvider = {
  [K in keyof typeof CODEVALANCHE_DESKTOP_LOCAL_ENGINE_STARTUP_POLICIES]:
    (typeof CODEVALANCHE_DESKTOP_LOCAL_ENGINE_STARTUP_POLICIES)[K] extends "self-managed" ? K : never
}[keyof typeof CODEVALANCHE_DESKTOP_LOCAL_ENGINE_STARTUP_POLICIES]

type CodevalancheDesktopSelfManagedLocalEngineHost = {
  /** The engine's own liveness route, appended to its base URL. */
  readonly healthPath: string
  /** True only for the endpoint THIS Codevalanche's instance of that engine serves. */
  readonly ownsBaseUrl: (baseUrl: string | null | undefined, env?: NodeJS.ProcessEnv) => boolean
}

const CODEVALANCHE_DESKTOP_SELF_MANAGED_LOCAL_ENGINE_HOSTS = {
  "creator-local": {
    healthPath: codevalancheRoutePath("/api/health"),
    ownsBaseUrl: isCodevalancheManagedLocalEngineBaseUrl,
  },
  "llama-server": {
    // llama.cpp's own liveness route. Kept equal to `LLAMA_SERVER_HEALTH_PATH`
    // by a pin in tests/codevalanche-desktop-local-engine-startup-policy.test.mts
    // rather than by an import: the Rust host adapter imports the
    // shipped local-AI client, which imports this module, and a value cycle
    // through a module that publishes a const map is how TDZ crashes are born.
    healthPath: "/health",
    ownsBaseUrl: isCodevalancheManagedLlamaServerBaseUrl,
  },
} as const satisfies Record<CodevalancheDesktopSelfManagedLocalAiProvider, CodevalancheDesktopSelfManagedLocalEngineHost>

/**
 * The starter callbacks a composition root can supply, one per self-managed
 * provider. Every key is REQUIRED (the value may be undefined), so a third
 * self-managed engine is a compile error in `buildCodevalancheDesktopLocalEngineStarters`
 * until somebody decides what starts it — including deciding, explicitly, that
 * nothing does.
 */
export type CodevalancheDesktopLocalEngineStarters = {
  readonly [K in CodevalancheDesktopSelfManagedLocalAiProvider]: (() => Promise<unknown>) | undefined
}

/**
 * THE one place a starter bag is composed. Call sites pass what they have; a
 * surface with no launcher for an engine simply omits it and that engine is
 * never started there, which is the fail-closed answer rather than an accident.
 */
export function buildCodevalancheDesktopLocalEngineStarters(input: {
  readonly ensureCodevalancheLocalEngineStarted?: (() => Promise<unknown>) | undefined
  readonly ensureLlamaServerEngineStarted?: (() => Promise<unknown>) | undefined
}): CodevalancheDesktopLocalEngineStarters {
  return {
    "creator-local": input.ensureCodevalancheLocalEngineStarted,
    "llama-server": input.ensureLlamaServerEngineStarted,
  }
}

function resolveCodevalancheDesktopSelfManagedLocalEngineHost(
  providerId: string,
): CodevalancheDesktopSelfManagedLocalEngineHost | null {
  // Ownership first: the contract's own auto-start gate decides, and an
  // undeclared or external provider never reaches the plumbing below.
  if (!codevalancheDesktopLocalEngineHostOwnsProcess(providerId)) return null
  const host = (CODEVALANCHE_DESKTOP_SELF_MANAGED_LOCAL_ENGINE_HOSTS as Record<
    string,
    CodevalancheDesktopSelfManagedLocalEngineHost | undefined
  >)[providerId]
  return host ?? null
}

/**
 * The starter for a provider at a base URL, or undefined when nothing may be
 * started. Three gates, all fail-closed, in this order:
 *
 *   1. the provider's declared startup policy must grant process ownership;
 *   2. the base URL must be that engine's OWN endpoint — a self-managed
 *      provider aimed at somebody else's server (or at the other self-managed
 *      engine's port) starts nothing;
 *   3. the caller must actually have a launcher for it.
 */
export function resolveCodevalancheDesktopLocalEngineStarter(input: {
  readonly providerId: string
  readonly baseUrl: string | null | undefined
  readonly starters: CodevalancheDesktopLocalEngineStarters
  readonly env?: NodeJS.ProcessEnv
}): (() => Promise<unknown>) | undefined {
  const host = resolveCodevalancheDesktopSelfManagedLocalEngineHost(input.providerId)
  if (!host) return undefined
  if (!host.ownsBaseUrl(input.baseUrl, input.env)) return undefined
  return (input.starters as Record<string, (() => Promise<unknown>) | undefined>)[input.providerId]
}

/**
 * Where to ask a self-managed engine whether it is alive, or null when Codevalanche
 * owns no such process — a caller that cannot resolve a health URL must treat
 * the engine as unreachable, never probe a guessed path.
 */
export function resolveCodevalancheDesktopLocalEngineHealthUrl(
  providerId: string,
  baseUrl: string,
): string | null {
  const host = resolveCodevalancheDesktopSelfManagedLocalEngineHost(providerId)
  if (!host) return null
  const normalizedBase = baseUrl.trim().replace(/\/+$/, "")
  if (!normalizedBase) return null
  return `${normalizedBase}${host.healthPath}`
}
