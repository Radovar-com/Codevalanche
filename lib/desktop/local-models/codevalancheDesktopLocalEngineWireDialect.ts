/**
 * codevalancheDesktopLocalEngineWireDialect.ts
 *
 * THE authoritative declaration of which EngineHost WIRE DIALECT each desktop
 * local AI provider speaks. The EngineHost contract
 * (`lib/ai/engineHostContract.ts`) owns the vocabulary — `codevalanche-native` (the
 * managed engine's own `/api/chat` request, response and stream shapes) vs
 * `openai-compatible` (`/v1/chat/completions`, `choices[].delta`) — but until
 * this map existed NO shipped client read that vocabulary: every desktop
 * transport site keyed its wire decision on the literal provider id
 * `"creator-local"`, which is correct only for as long as creator-local is the
 * sole codevalanche-native speaker.
 *
 * This is the SECOND axis, and it is independent of the first. Process
 * OWNERSHIP is declared next door in `codevalancheDesktopLocalEngineStartupPolicy.ts`
 * and answers "may Codevalanche start this engine?"; this map answers "how is this
 * engine SPOKEN TO?". `llama-server` is the proof they are independent: it is
 * self-managed like creator-local, yet speaks the OpenAI-compatible wire like
 * LM Studio. Widening a dialect decision to ownership would put `num_ctx` on a
 * llama.cpp payload; widening an ownership decision to dialect would refuse to
 * start an engine Codevalanche owns. Neither substitution is legal.
 *
 * Every WIRE decision — which chat path is composed, which request body is
 * built, which response/stream parser is chosen, which discovery route is
 * probed, whether the wire carries engine diagnostics at all — must read THIS
 * map and then dispatch EXHAUSTIVELY over `EngineHostWireDialect`, so that a
 * third dialect added to `ENGINE_HOST_WIRE_DIALECTS` is a compile error at
 * every consumer rather than a silent fall-through onto another dialect's wire.
 * `assertCodevalancheDesktopLocalEngineWireDialectHandled` below is what makes the
 * residual case unrepresentable.
 *
 * This map is NOT an identity allowlist and NOT a routing table. "Which
 * provider ids exist", "which executor runs this provider", "which catalog a
 * model belongs to", "which column a usage row is booked under" are all
 * PROVIDER-ID questions and deliberately stay where they are; a second
 * codevalanche-native speaker would answer them differently from creator-local.
 *
 * Fail-closed: a provider id absent from this map has NO declared dialect
 * (`null`), and every consumer keeps the fall-through it already had for an
 * id it does not recognize — an undeclared id has never reached, and still
 * never reaches, the codevalanche-native wire.
 */

import type { EngineHostWireDialect } from "../../ai/engineHostContract.ts"
import type { CodevalancheDesktopLocalAiProvider } from "./codevalancheDesktopLocalAiInvocation.ts"

/**
 * Provider id → EngineHost wire dialect. `satisfies` keeps the record
 * exhaustive over the recognized local provider union: a new local provider
 * cannot compile without declaring how it is spoken to.
 */
export const CODEVALANCHE_DESKTOP_LOCAL_ENGINE_WIRE_DIALECTS = {
  "creator-local": "codevalanche-native",
  // Kept equal to `LLAMA_SERVER_WIRE_DIALECT` by a pin in
  // tests/codevalanche-desktop-local-engine-wire-dialect.test.mts rather than by an
  // import: the Rust host adapter imports the shipped local-AI
  // client, which imports this module, and a value cycle through a module that
  // publishes a const map is how TDZ crashes are born.
  "llama-server": "openai-compatible",
  lmstudio: "openai-compatible",
  "openai-compatible-local": "openai-compatible",
} as const satisfies Record<CodevalancheDesktopLocalAiProvider, EngineHostWireDialect>

/**
 * The declared wire dialect for a provider id; null when undeclared. Null is
 * not a dialect and must never be coerced into one — a consumer keeps whatever
 * fall-through it had for an unrecognized id, and says so at the site.
 */
export function readCodevalancheDesktopLocalEngineWireDialect(
  providerId: string,
): EngineHostWireDialect | null {
  if (!Object.hasOwn(CODEVALANCHE_DESKTOP_LOCAL_ENGINE_WIRE_DIALECTS, providerId)) return null
  const dialect = (CODEVALANCHE_DESKTOP_LOCAL_ENGINE_WIRE_DIALECTS as Record<
    string,
    EngineHostWireDialect | undefined
  >)[providerId]
  return dialect ?? null
}

/**
 * The exhaustiveness door. Call it in the branch a dialect dispatch does not
 * handle: today that branch is provably unreachable, so the parameter types as
 * `never` and the call compiles. Add a member to `ENGINE_HOST_WIRE_DIALECTS`
 * and the residual stops being `never`, so every consumer that has not decided
 * what the new dialect does fails to compile — by name, at the line that would
 * otherwise have routed it onto another dialect's wire.
 *
 * It throws rather than returning, because the only way to reach it at runtime
 * is to have bypassed the type system entirely, and a dialect this build cannot
 * speak must be refused, never routed.
 */
export function assertCodevalancheDesktopLocalEngineWireDialectHandled(
  dialect: never,
  site: string,
): never {
  throw new Error(
    `EngineHost wire dialect "${String(dialect)}" is not handled at ${site}; `
    + "a dialect this build does not speak is refused, never spoken to on another dialect's wire.",
  )
}
