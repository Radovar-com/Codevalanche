/**
 * The per-model effort levels Claude Code itself declares.
 *
 * Claude Code answers the stream-json `initialize` control request with a
 * `models` array (`ModelInfo[]`): for every selectable row the CLI reports the
 * canonical wire id it resolves to (`resolvedModel`, e.g. `sonnet` ->
 * `claude-sonnet-5`), whether the model takes an effort at all
 * (`supportsEffort`) and which levels (`supportedEffortLevels`, a subset of
 * low/medium/high/xhigh/max in 2.1.x). Codevalanche already sends that request
 * to read the native slash commands; this module keeps the models half of the
 * same answer instead of dropping it, so the effort control offers exactly the
 * levels the harness declares for the selected model.
 *
 * Ultracode is never one of the declared levels (the 2.1.296 schema allows
 * only low|medium|high|xhigh|max there). Claude Code reports it through a
 * second control request of the same probe, `get_settings` ->
 * `applied.ultracodeAvailable` ("Hosts should offer an Ultracode control only
 * while this is true"), and Claude's own effort menu then adds an "Ultracode"
 * stop after Max. That answer is about the session's CURRENT model
 * (`applied.model`; the probe passes no `--model`); the CLI computes it as
 * "dynamic workflows are enabled AND the model takes xhigh" (2.1.296:
 * `ultracodeAvailable: XI(applied.model)`, `XI(model) = workflowsEnabled() &&
 * Hit(model)`, and `Hit(model)` is the same check that puts `xhigh` into
 * `supportedEffortLevels`). So:
 *   - `true` says workflows are on: each model that declares xhigh gets Ultracode;
 *   - `false` about a model that declares xhigh says workflows are off: none does;
 *   - `false` about a model without xhigh (or one `initialize` does not name)
 *     says nothing about workflows: it is inconclusive, and the last conclusive
 *     answer for the connection stands (none: no Ultracode). Reading it as "off"
 *     took Ultracode from Opus whenever the CLI's default model takes no xhigh.
 * An error or no answer is inconclusive too; unknown is never "available".
 *
 * The table lives in a process-global cell (Symbol.for) because the route that
 * probes the CLI and the route that serves the model catalog are separate Next
 * chunks and may each carry their own copy of this module.
 *
 * Pure data: no node imports, so the module may also be bundled client-side
 * (where the table simply stays empty).
 */

/** One model row of Claude Code's `initialize` answer. */
type CodevalancheDesktopClaudeCliDeclaredModel = {
  /** Canonical CLI model id without the `claude:` namespace, e.g. `claude-sonnet-5`. */
  readonly modelId: string
  readonly displayName: string | null
  /** Empty when the CLI says this model takes no effort. Never invented. */
  readonly supportedEffortLevels: readonly string[]
}

export type CodevalancheDesktopClaudeCliLiveModel = CodevalancheDesktopClaudeCliDeclaredModel & {
  /**
   * True only while the connection's last conclusive `get_settings` answer says
   * Claude Code's workflows are on AND this model declares xhigh (see above).
   */
  readonly ultracodeAvailable: boolean
}

/**
 * Claude Code's own `--effort` token for Ultracode: an alias the CLI turns into
 * effort `xhigh` with Ultracode on (2.1.296: `{ultracode:"xhigh"}`, and the
 * session's `ultracode` flag is set when `--effort` names it). It is what
 * Claude's own Ultracode stop applies (level xhigh + ultracode), so the effort
 * control sends exactly this token when the person picks Ultracode.
 */
export const CODEVALANCHE_CLAUDE_CODE_ULTRACODE_EFFORT = "ultracode"
/** The declared level Ultracode needs on a model, by Claude Code's own rule. */
const ULTRACODE_REQUIRED_LEVEL = "xhigh"

type LiveModelTable = {
  readonly observedAtMs: number
  readonly models: ReadonlyMap<string, CodevalancheDesktopClaudeCliDeclaredModel>
}

type LiveModelCell = {
  tables: Map<string, LiveModelTable>
  /** #120: per connection, the aliases the CLI's own /model menu offers (`opus`, `opus[1m]`, ...). */
  aliases?: Map<string, readonly CodevalancheDesktopClaudeCliDeclaredAlias[]>
  /** Per connection, the name Claude's own /model menu gives its Default row. */
  defaultLabels?: Map<string, string>
  /** Per connection, the model Claude Code resolves its Default to (`initialize` -> `default.resolvedModel`). */
  defaultModels?: Map<string, string>
  latestConnectionId: string | null
  /** Per connection, the last conclusive answer: are Claude Code's dynamic workflows on? */
  workflows: Map<string, boolean>
}

const CELL_KEY = Symbol.for("codevalanche.desktop.claudeCliLiveModels.v2")
const MAX_MODELS = 200
const MODEL_ID_PATTERN = /^claude-[a-z0-9][a-z0-9.-]{0,95}(?:\[[a-z0-9]{1,16}\])?$/u
// The CLI's own enum today is low|medium|high|xhigh|max. A future CLI may add a
// level; it is passed through as long as it is a plain token, because the
// harness, not Codevalanche, owns the vocabulary.
const EFFORT_TOKEN_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/u

function readCell(): LiveModelCell {
  const holder = globalThis as unknown as Record<symbol, LiveModelCell | undefined>
  let cell = holder[CELL_KEY]
  if (!cell) {
    cell = { tables: new Map(), latestConnectionId: null, workflows: new Map() }
    holder[CELL_KEY] = cell
  }
  return cell
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value))

function normalizeModelId(value: unknown): string | null {
  if (typeof value !== "string") return null
  const id = value.trim().toLowerCase().replace(/^claude:/u, "")
  return MODEL_ID_PATTERN.test(id) ? id : null
}

/** Strip a context-window suffix such as `[1m]`: effort support is per base model. */
function baseModelId(id: string): string {
  return id.replace(/\[[a-z0-9]+\]$/u, "")
}

/**
 * Project `initialize.response.models` to per-model effort declarations.
 * Returns null when the field is absent or malformed (older CLI, error answer):
 * the caller then keeps the static fallback, never an empty "no effort" table.
 * Ultracode is not part of it: it comes from `get_settings`, per connection.
 */
export function readCodevalancheClaudeCliInitializeModels(
  value: unknown,
): CodevalancheDesktopClaudeCliDeclaredModel[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MODELS) return null
  const rows = new Map<string, CodevalancheDesktopClaudeCliDeclaredModel>()
  const suffixed: CodevalancheDesktopClaudeCliDeclaredModel[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    // `resolvedModel` is the canonical id; `value` may be an alias (`sonnet`,
    // `default`) and is only used when it is itself a concrete id.
    const id = normalizeModelId(item.resolvedModel) ?? normalizeModelId(item.value)
    if (!id) continue
    // Ultracode is offered from `get_settings` only, as the CLI tells hosts to,
    // even if a CLI were to list its token among the levels.
    const levels = item.supportsEffort === true && Array.isArray(item.supportedEffortLevels)
      ? [...new Set(item.supportedEffortLevels.filter((level): level is string =>
        typeof level === "string" && EFFORT_TOKEN_PATTERN.test(level) && level !== CODEVALANCHE_CLAUDE_CODE_ULTRACODE_EFFORT))]
      : []
    const row: CodevalancheDesktopClaudeCliDeclaredModel = {
      modelId: id,
      displayName: typeof item.displayName === "string" ? item.displayName.slice(0, 200) : null,
      supportedEffortLevels: levels,
    }
    if (rows.has(id)) continue
    rows.set(id, row)
    if (baseModelId(id) !== id) suffixed.push(row)
  }
  // A `[1m]` row also answers for its base id when the CLI listed no base row.
  for (const row of suffixed) {
    const base = baseModelId(row.modelId)
    if (!rows.has(base)) rows.set(base, { ...row, modelId: base })
  }
  return rows.size > 0 ? [...rows.values()] : null
}

/**
 * #120 (owner, 11 Oct 2026): the alias rows of Claude's own /model menu. An
 * item whose `value` is an alias (`sonnet`, `opus[1m]`) is offered as that
 * alias and launched verbatim, so Claude Code resolves it exactly as it does in
 * the terminal; `default` is the picker's own Default row, never an alias row.
 */
type CodevalancheDesktopClaudeCliDeclaredAlias = {
  readonly alias: string
  readonly resolvedModelId: string | null
  readonly displayName: string | null
}

/** Claude Code's alias vocabulary: a family word, optionally with a context variant (`opus[1m]`). */
export function isCodevalancheClaudeCliModelAlias(value: string | null | undefined): boolean {
  return typeof value === "string" && /^(?:default|best|opus|sonnet|haiku|fable|opusplan)(?:\[[a-z0-9]{1,16}\])?$/u.test(value)
}

/**
 * What the CLI declared for this model. A connection that has been observed
 * answers for itself; otherwise (no id, or not yet observed) the most recent
 * observation answers. Null means "not observed": the caller falls back to the
 * static table.
 */
export function readCodevalancheDesktopClaudeCliLiveModel(
  modelId: string | null | undefined,
  connectionId?: string | null,
): CodevalancheDesktopClaudeCliLiveModel | null {
  const id = normalizeModelId(modelId)
  if (!id) return null
  const cell = readCell()
  const key = connectionId && cell.tables.has(connectionId) ? connectionId : cell.latestConnectionId
  if (!key) return null
  const row = cell.tables.get(key)?.models.get(id)
  if (!row) return null
  return {
    ...row,
    ultracodeAvailable: cell.workflows.get(key) === true && row.supportedEffortLevels.includes(ULTRACODE_REQUIRED_LEVEL),
  }
}
