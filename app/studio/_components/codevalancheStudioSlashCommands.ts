import { recipeCommandStem, type Recipe } from "../../../lib/recipes/codevalancheRecipes.ts"
import { normalizeConversationSearchNeedle } from "../../../lib/codevalanche/workspace/workspaceConversationSearchText.ts"
import type { CodevalancheStudioMessage } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheDesktopHarnessCommand, CodevalancheHarnessCommandDelivery, CodevalancheHarnessCommandUiTarget } from "../../../lib/desktop/codevalancheDesktopHarnessCommandsClient.ts"

/** A command declared by the selected harness. Codevalanche never supplies defaults. */
export type CodevalancheStudioHarnessSlashCommand = {
  recipe?: Recipe
  /** The "/" menu's own "New recipe" row: opens the recipe editor instead of inserting text. */
  createsRecipe?: boolean
  id: string
  label: `/${string}`
  title: string
  description: string
  kind: "insert"
  connectedService?: "supabase" | "notion" | "vercel" | "cloudflare"
  insertText: string
  source?: "app" | "harness"
  delivery?: CodevalancheHarnessCommandDelivery
  disabledReason?: string | null
  provenance?: CodevalancheDesktopHarnessCommand["provenance"]
}

export type CodevalancheStudioSlashCommandTrigger = { start: number; end: number; query: string }
export type CodevalancheStudioSlashCommandReplacement = { value: string; cursor: number }

const OWNED_COMMAND_UNAVAILABLE_REASONS = new Set([
  "native-control-adapter-unavailable", "command-ui-handler-unavailable", "command-binding-changed",
  "command-catalog-unavailable", "command-catalog-invalid", "command-catalog-refused", "command-dispatch-unavailable", "prompt-expansion-unavailable", "prompt-binding-unavailable",
  "workspace_root_not_authorized", "workspace_root_not_registered", "workspace_root_unresolved", "workspace_root_required",
  "prompt-input-invalid", "prompt-input-too-large", "prompt-argument-required", "prompt-arguments-invalid",
  "prompt-directory-unavailable", "prompt-encoding-invalid", "prompt-expanded-output-too-large",
  "prompt-invocation-invalid", "prompt-metadata-budget-exceeded", "prompt-size-limit", "prompt-source-changed",
  "unsupported-prompt-name",
])

/** Translate only our own transport codes; preserve external harness wording. */
export function formatCodevalancheStudioCommandUnavailableReason(reason: string, translate: typeof studioT = studioT): string {
  if (reason === "native-tui-only") return translate("studio.composer.commandNativeTerminalOnly")
  if (reason === "command-arguments-require-native-adapter") return translate("studio.composer.commandUseWithoutArguments")
  return OWNED_COMMAND_UNAVAILABLE_REASONS.has(reason) ? translate("studio.composer.commandUnavailable") : reason
}

/**
 * The words under Codevalanche's own commands. The catalog describes them in
 * English for the wire ("Codevalanche model control"), which read as jargon
 * and stayed English in every language; what the command does, in plain words
 * of the interface language, is drawn instead. A harness's own descriptions
 * are its text and stay as the harness wrote them.
 */
const LOCAL_COMMAND_DESCRIPTION_KEYS = {
  model: "studio.slash.local.model",
  permissions: "studio.slash.local.permissions",
  effort: "studio.slash.local.effort",
  fast: "studio.slash.local.fast",
  diff: "studio.slash.local.diff",
  new: "studio.slash.local.new",
  cwd: "studio.slash.local.cwd",
  settings: "studio.slash.local.settings",
  compact: "studio.slash.local.compact",
} as const

function describeCodevalancheLocalCommand(name: string, translate: typeof studioT): string | null {
  if (!Object.prototype.hasOwnProperty.call(LOCAL_COMMAND_DESCRIPTION_KEYS, name)) return null
  return translate(LOCAL_COMMAND_DESCRIPTION_KEYS[name as keyof typeof LOCAL_COMMAND_DESCRIPTION_KEYS])
}

export function normalizeCodevalancheStudioHarnessSlashCommands(
  commands: readonly (Pick<CodevalancheDesktopHarnessCommand, "name"> & Partial<CodevalancheDesktopHarnessCommand>)[] | null | undefined,
  options: { availableUiTargets?: ReadonlySet<CodevalancheHarnessCommandUiTarget>; translate?: typeof studioT } = {},
): CodevalancheStudioHarnessSlashCommand[] {
  if (!commands) return []
  const seen = new Set<string>()
  const normalized: CodevalancheStudioHarnessSlashCommand[] = []
  for (const command of commands) {
    const declared = command.name
    if (!declared || declared !== declared.trim()) continue
    const name = declared.startsWith("/") ? declared.slice(1) : declared
    if (!name || /\s|\//.test(name) || seen.has(name)) continue
    seen.add(name)
    normalized.push({
      id: name,
      label: `/${name}`,
      title: name,
      description: (command.provenance === "codevalanche-local" ? describeCodevalancheLocalCommand(name, options.translate ?? studioT) : null)
        || command.description || (options.translate ?? studioT)("studio.slash.harnessCommand"),
      kind: "insert",
      insertText: `/${name} `,
      // Who runs it (R3 FB3/FB4): a control, Settings or a prompt template is
      // Codevalanche's even when the harness's catalog names it.
      source: command.provenance === "codevalanche-local" || command.delivery?.kind === "ui" || command.delivery?.kind === "prompt" ? "app" : "harness",
      delivery: command.delivery,
      provenance: command.provenance,
      disabledReason: command.delivery?.kind === "unsupported" ? formatCodevalancheStudioCommandUnavailableReason(command.delivery.reason, options.translate)
        : command.delivery?.kind === "ui" && options.availableUiTargets && !options.availableUiTargets.has(command.delivery.target)
          ? formatCodevalancheStudioCommandUnavailableReason("command-ui-handler-unavailable", options.translate) : null,
    })
  }
  return normalized
}

/**
 * Whether the composer's "Slash commands" entry can do anything right now, and
 * when it cannot, why.
 *
 * The defect (D25, measured on 0.2.6485, 2026-09-04): "+ -> Slash commands"
 * inserted a `/` into the composer and nothing opened, because the menu was
 * then built from `selectedChatModel.slashCommands` and the Claude CLI harness
 * declared none. The entry was live, the click was accepted, and the outcome
 * was a stray character. Codevalanche still supplies no commands of its own --
 * the harness owns that catalog -- so the honest fix is to say so on the entry
 * instead of offering a door with nothing behind it.
 *
 * Same shape as every other composer affordance (`disabledReason` is the reason
 * a user reads, null when the control works), so the menu renders it the way it
 * already renders the attachment one.
 *
 * TRANSLATED, NOT ENGLISH. The reason renders on the SAME menu row as the
 * "Slash commands" label, and that label goes through the bundles
 * (`studio.core.slashCommands` is translated in all 17 locales). A raw English
 * sentence here would put "Comenzi slash" and "This model declares no slash
 * commands" side by side on one row. So the model returns a locale KEY plus its
 * values and the render site translates: the model stays pure data-in/data-out
 * (importable from `node --test` with no React and no runtime dependency on the
 * localization client module: the import at the top of this file is type-only
 * and erased before Node sees it), and the sentence a user reads is the one
 * their own bundle carries.
 *
 * A LIVE RUN IS NOT A REASON (owner, 11 Oct 2026: "NU este normal să fiu
 * blocat dacă rulează un agent"). A command picked while the agent works is
 * inserted exactly as when idle; its send takes the mid-run door (steer or
 * queue, and a session command waits for the turn), as in Claude Code.
 */
export type CodevalancheStudioSlashCommandAffordance =
  | { readonly state: "enabled"; readonly disabledReason: null }
  | { readonly state: "disabled"; readonly disabledReason: CodevalancheStudioMessage }

export function resolveCodevalancheStudioSlashCommandAffordance(input: {
  commands: readonly { id: string }[] | null | undefined
  hasWorkspace: boolean
  harnessLabel?: string | null
}): CodevalancheStudioSlashCommandAffordance {
  if (!input.hasWorkspace) {
    return { state: "disabled", disabledReason: { key: "studio.composer.slashCommandsSelectProject" } }
  }
  const commands = Array.isArray(input.commands) ? input.commands : []
  if (commands.length === 0) {
    const harness = typeof input.harnessLabel === "string" ? input.harnessLabel.trim() : ""
    // Named when the model is known, because "this model" is the one question a
    // reader asks next, and the answer is a model picker away. The harness name
    // is external text, so it travels as a {harness} value rather than being
    // concatenated into a sentence a translator cannot reorder.
    return {
      state: "disabled",
      disabledReason: harness
        ? { key: "studio.composer.slashCommandsNoneForHarness", values: { harness } }
        : { key: "studio.composer.slashCommandsNoneForModel" },
    }
  }
  return { state: "enabled", disabledReason: null }
}

/**
 * The New task composer's placeholder, honest per harness (Q25, QA night,
 * 25 Sep 2026).
 *
 * It said "type / for commands" on every harness, while the "+" menu on the
 * same screen said "GPT-5.6 Luna declares no slash commands" -- and typing "/"
 * opened nothing. The "/" hint is offered only when the selected harness
 * declared at least one command, which is the same list the slash menu opens
 * from, so the placeholder and the menu can no longer disagree.
 */
export type CodevalancheStudioNewTaskPlaceholderKey =
  | "studio.core.askCodevalancheAnythingTypeForCommands"
  | "studio.core.askCodevalancheAnything"

export function resolveCodevalancheStudioNewTaskPlaceholderKey(input: {
  commands: readonly { id: string }[] | null | undefined
}): CodevalancheStudioNewTaskPlaceholderKey {
  return Array.isArray(input.commands) && input.commands.length > 0
    ? "studio.core.askCodevalancheAnythingTypeForCommands"
    : "studio.core.askCodevalancheAnything"
}

export function detectCodevalancheStudioSlashCommandTrigger(input: {
  value: string
  selectionStart: number | null
  selectionEnd?: number | null
}): CodevalancheStudioSlashCommandTrigger | null {
  const cursor = input.selectionStart
  if (cursor === null || cursor < 0 || cursor > input.value.length) return null
  if (input.selectionEnd !== undefined && input.selectionEnd !== null && input.selectionEnd !== cursor) return null
  const beforeCursor = input.value.slice(0, cursor)
  const slashIndex = beforeCursor.lastIndexOf("/")
  if (slashIndex < 0) return null
  if (slashIndex > 0 && !/\s/.test(beforeCursor[slashIndex - 1])) return null
  const query = beforeCursor.slice(slashIndex + 1)
  if (!/^[^\s/]*$/.test(query)) return null
  return { start: slashIndex, end: cursor, query }
}

export function filterCodevalancheStudioSlashCommands<T extends { id: string; title: string }>(
  query: string,
  commands: readonly T[],
): T[] {
  const normalizedQuery = normalizeConversationSearchNeedle(query.trim().replace(/^\//, ""))
  if (!normalizedQuery) return [...commands]
  return commands.filter((command) => normalizeConversationSearchNeedle(command.id).startsWith(normalizedQuery)
    || normalizeConversationSearchNeedle(command.title).startsWith(normalizedQuery))
}

export function moveCodevalancheStudioSlashCommandSelection(currentIndex: number, itemCount: number, direction: 1 | -1) {
  if (itemCount <= 0) return 0
  return (currentIndex + direction + itemCount) % itemCount
}

export function replaceCodevalancheStudioSlashCommandToken(
  value: string,
  trigger: CodevalancheStudioSlashCommandTrigger,
  replacement: string,
): CodevalancheStudioSlashCommandReplacement {
  const before = value.slice(0, trigger.start)
  const after = value.slice(trigger.end)
  return { value: `${before}${replacement}${after}`, cursor: before.length + replacement.length }
}

type TypedModelOption = {
  id: string
  label?: string
  modelChoice?: { harnessId?: string; connectionId?: string; harnessConnectionId?: string; modelId?: string } | null
}

/**
 * `/model <name>` typed on Claude Code, which takes a value there (R3 D6c):
 * the one model of the same harness and connection the words name -- its id,
 * model id or label, else a unique word of them ("sonnet") -- or null, and the
 * caller opens the picker instead of guessing.
 */
export function resolveCodevalancheStudioTypedModelOption<T extends TypedModelOption>(value: string, options: readonly T[], selected: T | null | undefined): T | null {
  const wanted = value.trim().toLowerCase()
  const choice = selected?.modelChoice
  if (!wanted || !choice) return null
  const connection = (option: TypedModelOption) => option.modelChoice?.harnessConnectionId ?? option.modelChoice?.connectionId
  const peers = options.filter((option) => option.modelChoice?.harnessId === choice.harnessId && connection(option) === connection(selected))
  const exact = peers.filter((option) => [option.id, option.modelChoice?.modelId, option.label].some((name) => name?.toLowerCase() === wanted))
  if (exact.length === 1) return exact[0]
  const words = (name: string | undefined) => (name ?? "").toLowerCase().split(/[^a-z0-9.]+/u)
  const loose = peers.filter((option) => [option.modelChoice?.modelId, option.label].some((name) => words(name).includes(wanted)))
  return exact.length === 0 && loose.length === 1 ? loose[0] : null
}

// Codevalanche does not decide which commands a harness has: the harness's own
// list (Claude Code's, Codex's pinned one) does. A harness that reads typed
// slash text itself (Claude Code, Gemini, ZCode) receives an unlisted name as
// typed; Codex does not read it, so an unlisted name is refused there like its
// own TUI does, and a leading space sends the words (R3 FB1, 10 Oct 2026).

/** App-owned issue import is prepared locally before any harness command is sent. */
export function isCodevalancheStudioIssueImportCommand(value: string): boolean {
  return /^\/issue [1-9][0-9]{0,9}\s*$/u.test(value)
}

/** Recipes join the same catalog without shadowing a harness command. */
export function appendCodevalancheRecipeCommands(commands: readonly CodevalancheStudioHarnessSlashCommand[], recipes: readonly Recipe[]): CodevalancheStudioHarnessSlashCommand[] {
  const names = new Set(commands.map(command => command.id))
  return [...commands, ...recipes.map((recipe) => {
    const stem = recipe.command ?? recipeCommandStem(recipe.name)
    if(recipe.command && names.has(stem)) return null
    let name = stem
    for (let suffix = 2; names.has(name); suffix++) name = `${stem}-${suffix}`
    names.add(name)
    return { id:name, label:`/${name}` as const, title:recipe.name, description:recipe.text, kind:"insert" as const, source:"app" as const, insertText:"", recipe }
  }).filter((command): command is NonNullable<typeof command> => command !== null)]
}

/** Maintainer, 2 Nov 2026: a recipe can be created where recipes are used. Never shadows a harness command. */
export function appendCodevalancheNewRecipeCommand(commands: readonly CodevalancheStudioHarnessSlashCommand[], copy: { title: string; description: string }): CodevalancheStudioHarnessSlashCommand[] {
  if (commands.some(command => command.id === "new-recipe")) return [...commands]
  return [...commands, { id:"new-recipe", label:"/new-recipe", title:copy.title, description:copy.description, kind:"insert", source:"app", insertText:"", createsRecipe:true }]
}
