/**
 * Which models a value NAMES, answered by asking production rather than by
 * enumerating fields or spellings.
 *
 * Every earlier version of the chain-honesty check listed the fields that can
 * carry a model id (`fallbackChain`, `attempts[].modelId`, `executedModelId`).
 * A list of field names is defeated by writing the same claim somewhere else —
 * in the free-form `explanation` prose, in a field added next quarter, in a
 * nested object. So nothing here knows any field name. It walks the value it is
 * handed and asks two production authorities what the strings inside it say:
 *
 *   - `resolveTextModelProviderId` — the SAME function the invocation boundary
 *     uses to decide which provider a model id routes to. If it accepts a run
 *     of id characters, that run names something this runtime would try to
 *     invoke.
 *   - the model list this build ships (`shipped-catalog.json`),
 *     which also supplies the unqualified spelling of every catalogued model.
 *     Callers add the register that matters to them (an engine decision's own
 *     ranked pool, say).
 *
 * Neither register is written here, so a model id added to the product tomorrow
 * is covered by this file today.
 *
 * WHY THERE IS NO "MODEL ID SHAPE" REGEX HERE ANY MORE. Round 4 defeated the
 * previous version with `fallback:openai:gpt-5-mini` — a catalogued, engine
 * ranked, provider-qualified id, glued to the preceding word by a colon. It was
 * invisible because the reader split text on a hand-written boundary set that
 * did not contain `:`, and then filtered candidates through a hand-written
 * regex for what a qualified id "looks like". Both are source text: a pattern
 * describing an id is a guess about spellings, and a guess has infinite
 * counter-examples. What replaced them owns no pattern:
 *
 *   1. A candidate starts at every alphanumeric character that does not
 *      continue a previous one, and runs as far as id characters go. That is a
 *      statement about where a WORD can begin, not about what an id looks like.
 *   2. A candidate is a model id only if production says so — the provider
 *      resolver accepts it, or a register contains it verbatim.
 *   3. The longest accepted run at a position wins, so a shorter id is never
 *      reported from inside a longer one (`gemini:gemini-2.5-flash` is not
 *      found inside `gemini:gemini-2.5-flash-lite`), and no id is ever found
 *      inside a longer alphanumeric word (`gpt-5-mini` is not found inside
 *      `mygpt-5-mini`).
 *
 * The reported spelling is always the text that was actually written, never
 * rewritten into the register's spelling: `zai:glm-5-turbo` and
 * `zai-plan:glm-5-turbo` are two different invocations that share one
 * unqualified name, so reporting one as the other would be an invention.
 */

import shippedModels from "../../desktop/native/rust/codevalanche-ai-connections/src/models/shipped-catalog.json" with { type: "json" }
import { stripCodevalancheModelProviderPrefix } from "./providerIdentity.ts"
import { resolveTextModelProviderId } from "./textModelProviderIds.ts"

/**
 * Characters that occupy no width when rendered. Write `openai:gpt-5`, a
 * ZERO-WIDTH SPACE, then `mini`, and a human reads the model id while a reader
 * that kept the invisible character does not. That gap is a place to hide a
 * promise. Removed before anything is matched, so the id is found and reported
 * in the spelling the user actually sees.
 *
 * EVERY MEMBER IS WRITTEN AS AN ESCAPE, AND SO IS EVERY MENTION OF ONE IN THIS
 * COMMENT. That is not style, it is the repair for a real defect: the class once
 * held the literal characters, a lint pass fixing `no-irregular-whitespace`
 * elsewhere in this file rewrote them as ordinary spaces, and the range
 * U+200B-U+200F (zero-width space to right-to-left mark) silently became
 * U+0020-U+200F — ORDINARY SPACE to right-to-left mark. The stripper then ate
 * real text, model ids inside a fallback chain stopped being detected, and
 * decision cards could over-claim without the ledger refusing them. Four
 * Automations cases caught it.
 *
 * A character class whose members are invisible cannot survive a tool that
 * rewrites invisible characters, and neither can a comment that displays one.
 * Codepoint names and escapes are the only spellings that can.
 */
const INVISIBLE_CHARACTERS = /[\u00AD\u180E\u200B-\u200F\u2060\u2066-\u2069\uFEFF]/g

function normalizeMention(modelId: string): string {
  // NFKC first: it folds the compatibility spellings of the id vocabulary
  // (fullwidth `ｇｐｔ`, the fraction-slash, non-breaking hyphens) onto the
  // ASCII the resolver and the catalog are written in.
  return modelId.normalize("NFKC").replace(INVISIBLE_CHARACTERS, "").trim().toLowerCase()
}

const CATALOG_MODEL_IDS: readonly string[] = shippedModels.models
  .map((model) => normalizeMention(model.id))

const CATALOG_MODEL_ID_SET: ReadonlySet<string> = new Set(CATALOG_MODEL_IDS)

/** Every character a model id is written in. Everything else ends a candidate. */
const MODEL_ID_CHARACTER = /[a-z0-9._+:/-]/
/** Where a word starts. Not a claim about ids — a claim about text. */
const ALPHANUMERIC = /[a-z0-9]/
/** Punctuation a sentence leaves stuck to the end of a run ("…gpt-5-mini."). */
const TRAILING_PUNCTUATION = /[.\-_+/:]+$/

function isAlphanumeric(character: string | undefined): boolean {
  return typeof character === "string" && ALPHANUMERIC.test(character)
}

/**
 * True when this exact string is a model id this runtime knows how to route.
 *
 * The one judgement not delegated to the resolver: a registered provider prefix
 * must leave a non-empty model part behind. `resolveTextModelProviderId`
 * accepts by prefix, so it says "yes" to the bare `openai:`, which identifies a
 * provider and no model at all. That is asked with the production prefix
 * stripper, so the set of registered prefixes is still never written here.
 */
function isRoutableModelId(candidate: string): boolean {
  if (!candidate) return false
  if (CATALOG_MODEL_ID_SET.has(candidate)) return true
  if (candidate.includes(":")) {
    const modelPart = stripCodevalancheModelProviderPrefix(candidate)
    if (modelPart === candidate || modelPart.length === 0) return false
  }
  try {
    resolveTextModelProviderId(candidate)
    return true
  } catch {
    return false
  }
}

/**
 * True when this id carries a REGISTERED provider prefix, asked of the
 * production stripper so the set of prefixes is still never written here.
 *
 * This is the one thing that decides whether an id may be found inside a longer
 * alphanumeric word. `gpt-5-mini` may not: `mygpt-5-mini` is a different word
 * and reading a promise into it would refuse honest cards. `openai:gpt-5-mini`
 * may: a registered prefix followed by its separator does not occur inside
 * ordinary text by accident, so `fallback9openai:gpt-5-mini` names that model
 * however it was glued on.
 */
function isProviderQualifiedModelId(candidate: string): boolean {
  return stripCodevalancheModelProviderPrefix(candidate) !== candidate
}

/** A model id named by a stretch of text, with the stretch it occupied. */
type ModelIdOccurrence = { start: number; end: number; text: string }

/**
 * Every stretch of `text` the PROVIDER RESOLVER accepts, found without knowing
 * any id or any spelling: start at each character that begins a word, read as
 * far as id characters go, drop the punctuation a sentence left on the end, and
 * ask production whether what remains routes anywhere.
 */
function findRoutableOccurrences(text: string): ModelIdOccurrence[] {
  const found: ModelIdOccurrence[] = []
  for (let index = 0; index < text.length; index += 1) {
    if (!isAlphanumeric(text[index])) continue
    let end = index
    while (end < text.length && MODEL_ID_CHARACTER.test(text[end] as string)) end += 1
    const candidate = text.slice(index, end).replace(TRAILING_PUNCTUATION, "")
    if (!isRoutableModelId(candidate)) continue
    // Mid-word starts are for qualified ids only; see the rule above.
    if (isAlphanumeric(text[index - 1]) && !isProviderQualifiedModelId(candidate)) continue
    found.push({ start: index, end: index + candidate.length, text: candidate })
  }
  return found
}

/**
 * Every stretch of `text` that IS a known id, verbatim.
 *
 * Containment, not token equality: an id glued to its surroundings by any
 * character whatsoever is still the id, and this pass never has to guess which
 * character the gluing used. The only rule is that the id must not be part of a
 * longer word — `gpt-5-mini` is not named by `mygpt-5-mini2`.
 *
 * This is what sees a model the provider resolver would reject on its own: a
 * local GGUF id from a decision's ranked pool, or a catalogued model written
 * without its provider prefix.
 */
function findRegisteredOccurrences(
  text: string,
  register: ReadonlySet<string>,
): ModelIdOccurrence[] {
  const found: ModelIdOccurrence[] = []
  for (const known of register) {
    let from = 0
    for (;;) {
      const at = text.indexOf(known, from)
      if (at < 0) break
      from = at + 1
      if (isAlphanumeric(text[at - 1]) && !isProviderQualifiedModelId(known)) continue
      if (isAlphanumeric(text[at + known.length])) continue
      found.push({ start: at, end: at + known.length, text: known })
    }
  }
  return found
}

/**
 * Drops every occurrence that a longer occurrence already covers.
 *
 * This is what keeps containment honest in both directions: a card naming
 * `gemini:gemini-2.5-flash-lite` has not named `gemini:gemini-2.5-flash`, and a
 * card naming `openai:gpt-5-mini` has named it once, not twice.
 */
function dropShadowedOccurrences(occurrences: ModelIdOccurrence[]): ModelIdOccurrence[] {
  return occurrences.filter((entry) => !occurrences.some((other) => (
    other.text.length > entry.text.length
    && other.start <= entry.start
    && other.end >= entry.end
  )))
}

function buildRegister(extra?: readonly string[]): ReadonlySet<string> {
  const known = new Set<string>()
  for (const entry of [...CATALOG_MODEL_IDS, ...(extra || []).map(normalizeMention)]) {
    if (!entry) continue
    known.add(entry)
    const unqualified = normalizeMention(stripCodevalancheModelProviderPrefix(entry))
    if (unqualified) known.add(unqualified)
  }
  return known
}

const CATALOG_REGISTER = buildRegister()

function findModelIdsNamedByText(text: string, register: ReadonlySet<string>): string[] {
  const normalized = normalizeMention(text)
  if (!normalized) return []
  return dropShadowedOccurrences([
    ...findRoutableOccurrences(normalized),
    ...findRegisteredOccurrences(normalized, register),
  ]).map((occurrence) => occurrence.text)
}

/**
 * Every string reachable inside `value`, at any depth — values AND keys.
 *
 * Keys are included because a key is a place a claim can be written
 * (`{ "openai:gpt-5-mini": "queued" }`), and nothing is lost by reading them.
 */
function collectStrings(value: unknown): string[] {
  const strings: string[] = []
  const seen = new Set<unknown>()
  const visit = (node: unknown): void => {
    if (typeof node === "string") {
      strings.push(node)
      return
    }
    if (node === null || typeof node !== "object") return
    // Cycles cannot survive the ledger, but this walker also runs on in-memory
    // objects before they are serialized, so it must not be able to hang.
    if (seen.has(node)) return
    seen.add(node)
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
      strings.push(key)
      visit(item)
    }
  }
  visit(value)
  return strings
}

/**
 * Every model id named by a structured string anywhere inside `value`, at any
 * depth, in any field — including fields that do not exist yet.
 *
 * Structured strings only: a string containing whitespace is a SENTENCE and is
 * skipped, because a card is allowed to name a model in prose in order to
 * disclaim it, and telling a promise from a disclaimer needs a decision this
 * reading does not have. Everything else is an identifier, and an identifier
 * that carries a model id names that model however it was decorated —
 * `next:openai:gpt-5-mini` in a field is a promise of `openai:gpt-5-mini`
 * written with a prefix, not a different string that happens to look similar.
 */
export function findCodevalancheModelIdValues(value: unknown): string[] {
  const found = collectStrings(value)
    .map(normalizeMention)
    .filter((candidate) => candidate.length > 0 && !/\s/.test(candidate))
    .flatMap((candidate) => findModelIdsNamedByText(candidate, CATALOG_REGISTER))
  return [...new Set(found)]
}

/**
 * Every model id MENTIONED anywhere inside `value` — inside prose, inside a
 * key, inside a nested structure, in any letter case, in the qualified
 * (`openai:gpt-5-mini`) or unqualified (`gpt-5-mini`) spelling, glued to its
 * surroundings by any character at all.
 *
 * Two passes, both sourced from production:
 *
 *   1. OPEN WORLD. Any stretch of text production's own provider resolver
 *      accepts is a mention, whether or not anybody expected that id. This
 *      needs no register and therefore cannot be defeated by naming a model
 *      nobody listed.
 *   2. REGISTER. Stretches equal to a known id. The default register is the
 *      routing engine's catalog in both spellings; callers add the register
 *      that matters to them (an engine decision's own candidate pool, say).
 */
export function findCodevalancheModelIdMentions(input: {
  value: unknown
  register?: readonly string[]
}): string[] {
  const register = input.register ? buildRegister(input.register) : CATALOG_REGISTER
  const found = collectStrings(input.value)
    .flatMap((text) => findModelIdsNamedByText(text, register))
  return [...new Set(found)]
}
