import { classifyCodevalancheModelSelection, isSameCodevalancheModelSelection, isCodevalancheAgentDefaultRunChoice, type CodevalancheRunModelChoice, type CodevalancheModelChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import { CodevalancheModelChoiceSchema } from "../../../../lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts"
import type { CodevalancheModelPreference } from "../../../../lib/ai/codevalancheModelPreference.ts"
import { decodeCodevalancheAgentDefaultChoice } from "../../../../lib/ai/codevalancheAgentDefaultChoiceCodec.ts"
import { codevalancheAcpOptionsMatchModes } from "../../../../lib/desktop/codevalancheAcpAuthPolicy.ts"
import type { CodevalancheConfiguredConnectionInventory } from "../../../../lib/ai/codevalancheConfiguredConnections.ts"
import type { CodevalancheProviderConnectionEntry } from "../../../../lib/ai/codevalancheProviderConnections.ts"
import type { CodevalancheChatModelOption } from "../codevalancheStudioModelPickerCatalog.ts"
import { resolveCodevalancheStudioModelSelection } from "../codevalancheStudioResolvedModelSelection.ts"

export function sameAgentChatNativeDefaultChoice(left: unknown, right: unknown): boolean {
  const a = decodeCodevalancheAgentDefaultChoice(left), b = decodeCodevalancheAgentDefaultChoice(right)
  return Boolean(a && b && a.connectionId === b.connectionId && a.driverId === b.driverId && a.harnessId === b.harnessId
    && JSON.stringify(a.options ?? {}) === JSON.stringify(b.options ?? {}))
}

export type AgentChatConfiguredPickerRow = Readonly<{ connectionId: string; label: string; modelLabel: string;
  choice: CodevalancheRunModelChoice; automatic: boolean; modelId?: string }>

/** The inventory owns bindings and presentation; legacy model rows remain exact. */
export function listAgentChatConfiguredPickerRows(inventory: CodevalancheConfiguredConnectionInventory | null | undefined): AgentChatConfiguredPickerRow[] {
  return (inventory?.entries ?? []).flatMap(entry => {
    if (entry.kind === "external_agent" && entry.modelSelection.availability !== "available") return []
    if (!entry.harnessId || !["codex", "claude-code", "gemini-cli", "zcode", "acp"].includes(entry.harnessId)) return []
    const rows: AgentChatConfiguredPickerRow[] = []
    if (entry.modelSelection.availability === "available") {
      const selected = entry.modelSelection
      if (selected.kind === "agent_default") {
        const choice = decodeCodevalancheAgentDefaultChoice(selected.choice)
        if (choice && choice.connectionId === entry.connectionId && choice.driverId === entry.driverId && choice.harnessId === entry.harnessId)
          rows.push({ connectionId: entry.connectionId, label: entry.label, modelLabel: "", choice, automatic: true })
      } else if (selected.kind === "native_alias" && selected.choice.driverId === "gemini" && selected.choice.harnessId === "gemini-cli"
        && selected.choice.modelId === "auto" && selected.choice.connectionId === entry.connectionId) {
        rows.push({ connectionId: entry.connectionId, label: entry.label, modelLabel: "", choice: structuredClone(selected.choice), modelId: "gemini:auto", automatic: true })
      }
    }
    const hidden = new Set(entry.modelPresentation?.hiddenModelIds ?? [])
    const order = entry.modelPresentation?.modelOrder ?? []
    const refs = entry.modelReferences.filter(ref => ref.choice && !hidden.has(ref.modelId)).toSorted((a, b) => {
      const ai = order.indexOf(a.modelId), bi = order.indexOf(b.modelId)
      return (ai < 0 ? Number.MAX_SAFE_INTEGER : ai) - (bi < 0 ? Number.MAX_SAFE_INTEGER : bi)
    })
    for (const ref of refs) {
      const parsed = CodevalancheModelChoiceSchema.safeParse(ref.choice), selected = classifyCodevalancheModelSelection(ref.modelId)
      if (!parsed.success || parsed.data.connectionId !== entry.connectionId || parsed.data.driverId !== entry.driverId
        || parsed.data.harnessId !== entry.harnessId || selected.kind !== "qualified" || selected.driverId !== parsed.data.driverId || selected.modelId !== parsed.data.modelId
        || rows.some(row => row.modelId === ref.modelId)) continue
      rows.push({ connectionId: entry.connectionId, label: entry.label, modelLabel: ref.label ?? parsed.data.modelId,
        modelId: ref.modelId, choice: parsed.data, automatic: false })
    }
    return rows
  })
}

export function resolveAgentChatConfiguredInitialSelection(input: {
  inventory?: CodevalancheConfiguredConnectionInventory | null
  preference?: CodevalancheModelPreference | null
  terminalModelId?: string | null
  terminalChoice?: CodevalancheModelChoice | null
}): CodevalancheModelPreference | null {
  if (input.preference) {
    const entry = input.inventory?.entries.find(entry => entry.connectionId === input.preference!.modelChoice.connectionId)
    return structuredClone(entry?.modelPresentation?.selection ?? input.preference)
  }
  const terminal = input.terminalChoice
  if (!terminal || !/^[a-f0-9]{32}$/u.test(terminal.connectionId)) return null
  const terminalId = classifyCodevalancheModelSelection(input.terminalModelId ?? "")
  if (terminalId.kind !== "qualified" || terminalId.driverId !== terminal.driverId || terminalId.modelId !== terminal.modelId) return null
  const candidates = input.inventory?.entries.filter(entry => entry.legacyConnectionId === terminal.connectionId
    && entry.driverId === terminal.driverId && entry.harnessId === terminal.harnessId) ?? []
  if (candidates.length !== 1) return null
  const entry = candidates[0]!
  if (entry.modelPresentation?.selection) return structuredClone(entry.modelPresentation.selection)
  const automatic = listAgentChatConfiguredPickerRows(input.inventory).find(row => row.connectionId === entry.connectionId && row.automatic)
  return automatic ? { modelChoice: structuredClone(automatic.choice), reasoningEffort: null } : null
}

/**
 * The opening choice when no catalog model can run but a connection the person
 * added can: a Claude or ChatGPT account signed in only inside the app has no
 * catalog row of its own (those describe the CLI's default login), so a first
 * run stayed on "No model available" with a connected account. Its own
 * Automatic row is what the picker offers first. An account that is signed out,
 * switched off or not saved is never chosen.
 */
export function resolveAgentChatConfiguredFallbackSelection(
  inventory: CodevalancheConfiguredConnectionInventory | null | undefined,
): CodevalancheRunModelChoice | null {
  for (const row of listAgentChatConfiguredPickerRows(inventory)) {
    if (!row.automatic) continue
    const entry = inventory!.entries.find(entry => entry.connectionId === row.connectionId)!
    const { auth, policy, credential } = entry.stateVector
    if (entry.managedConfiguration?.enabledForNewRuns === false || policy.state === "disabled"
      || policy.state === "temporarily_unavailable" || auth.state === "missing" || auth.state === "pending") continue
    if (entry.kind !== "external_agent" && credential.saved.state !== "saved") continue
    const selection = entry.modelPresentation?.selection?.modelChoice
    return structuredClone(selection && isAgentChatRunChoiceAvailable(selection, inventory) ? selection : row.choice)
  }
  return null
}

/** A legacy alias replaces one known binding, never every account of a driver. */
export function isAgentChatConfiguredPickerBinding(
  choice: CodevalancheModelChoice | undefined,
  inventory: CodevalancheConfiguredConnectionInventory | null | undefined,
  rows: readonly AgentChatConfiguredPickerRow[],
): boolean {
  if (!choice) return false
  if (rows.some(row => row.connectionId === choice.connectionId && row.choice.driverId === choice.driverId
    && row.choice.harnessId === choice.harnessId)) return true
  const candidates = inventory?.entries.filter(entry => entry.legacyConnectionId === choice.connectionId
    && entry.driverId === choice.driverId && entry.harnessId === choice.harnessId) ?? []
  return candidates.length === 1 && rows.some(row => row.connectionId === candidates[0]!.connectionId)
}

function findCapturedChoiceOption(choice: CodevalancheModelChoice, options: readonly CodevalancheChatModelOption[]) {
  return options.find(option => isSameCodevalancheModelSelection(option.id, `${choice.driverId}:${choice.modelId}`)
    && option.modelChoice?.connectionId === choice.connectionId && option.modelChoice.driverId === choice.driverId && option.modelChoice.modelId === choice.modelId
    && (option.modelChoice.harnessId ?? null) === (choice.harnessId ?? null))
}

export function buildAgentChatRunChoiceSelection(choice: CodevalancheRunModelChoice, qualifiedModelId?: string, options: readonly CodevalancheChatModelOption[] = []) {
  return isCodevalancheAgentDefaultRunChoice(choice) ? { modelChoice: choice } : {
    modelId: findCapturedChoiceOption(choice, options)?.id ?? qualifiedModelId ?? `${choice.driverId}:${choice.modelId}`, modelChoice: choice,
  }
}

/** A model row keeps its identity while ACP's separately reported mode remains explicit. */
export function matchesAgentChatConfiguredPickerChoice(choice: CodevalancheRunModelChoice | undefined, rowChoice: CodevalancheRunModelChoice,
  inventory: CodevalancheConfiguredConnectionInventory | null | undefined): boolean {
  if (!choice) return false
  let requested = choice, offered = rowChoice
  if (choice.driverId === "acp" && choice.harnessId === "acp") {
    const entry = inventory?.entries.find(entry => entry.connectionId === choice.connectionId)
    if (entry?.kind !== "external_agent" || rowChoice.driverId !== "acp" || rowChoice.harnessId !== "acp"
      || !codevalancheAcpOptionsMatchModes(choice.options ?? {}, entry.externalAgent?.modeOptions ?? [])) return false
    requested = { ...choice, options: undefined }; offered = { ...rowChoice, options: undefined }
  }
  return isCodevalancheAgentDefaultRunChoice(requested) ? sameAgentChatNativeDefaultChoice(requested, offered) : JSON.stringify(requested) === JSON.stringify(offered)
}

export function isAgentChatRunChoiceAvailable(choice: CodevalancheRunModelChoice, inventory: CodevalancheConfiguredConnectionInventory | null | undefined): boolean {
  return listAgentChatConfiguredPickerRows(inventory).some(row => matchesAgentChatConfiguredPickerChoice(choice, row.choice, inventory))
}

/**
 * The composer's verdict for a captured choice: the configured inventory offers
 * it, or, for an exact choice, the loaded catalog resolves the SAME binding as
 * runnable. That second door is the one a restored preference already passes
 * (`isAgentChatRestorableRunChoice`). Without it a choice the restore accepted
 * from the catalog was then refused by the composer, which had no reason of its
 * own to show and fell back to "Choose an account, a model and an agent" while
 * that very model was running the conversation (owner, 30 Oct 2026, Projects
 * coordinator on codex:gpt-6-luna).
 */
export function isAgentChatSelectedRunChoiceAvailable(input: {
  choice: CodevalancheRunModelChoice
  inventory: CodevalancheConfiguredConnectionInventory | null | undefined
  resolved: { readonly runnable: boolean; readonly option: CodevalancheChatModelOption | null }
  options?: readonly CodevalancheChatModelOption[]
  connections?: readonly CodevalancheProviderConnectionEntry[] | null
}): boolean {
  if (isAgentChatRunChoiceAvailable(input.choice, input.inventory)) return true
  // Display continuity may carry the captured choice over a row from another
  // account. Availability must come from the current catalog, not that copy.
  if (input.options) return !isCodevalancheAgentDefaultRunChoice(input.choice)
    && Boolean(findCapturedChoiceOption(input.choice, input.options)) && isAgentChatRestorableRunChoice({
    choice: input.choice, options: input.options, inventory: input.inventory, connections: input.connections,
  })
  if (isCodevalancheAgentDefaultRunChoice(input.choice) || !input.resolved.runnable) return false
  const row = input.resolved.option?.modelChoice
  return Boolean(row && row.connectionId === input.choice.connectionId && row.driverId === input.choice.driverId
    && row.modelId === input.choice.modelId && (row.harnessId ?? null) === (input.choice.harnessId ?? null))
}

/**
 * May a restored preference (a conversation's saved choice, the app's canonical
 * last choice) own the composer? A malformed choice, or one the loaded catalog
 * says cannot run, must not: it would leave the composer with no model and
 * block the last-rung default. Before anything has loaded the answer is "yes"
 * (unknown is not stale), so a valid saved choice is never dropped early.
 */
export function isAgentChatRestorableRunChoice(input: {
  choice: unknown
  modelId?: string
  inventory?: CodevalancheConfiguredConnectionInventory | null
  options?: readonly CodevalancheChatModelOption[]
  connections?: readonly CodevalancheProviderConnectionEntry[] | null
}): boolean {
  if (isCodevalancheAgentDefaultRunChoice(input.choice)) {
    const decoded = decodeCodevalancheAgentDefaultChoice(input.choice)
    return Boolean(decoded) && (!input.inventory || isAgentChatRunChoiceAvailable(decoded!, input.inventory))
  }
  const exact = CodevalancheModelChoiceSchema.safeParse(input.choice)
  if (!exact.success) return false
  const modelId = input.modelId ?? `${exact.data.driverId}:${exact.data.modelId}`
  const selected = classifyCodevalancheModelSelection(modelId)
  if (selected.kind !== "qualified" || selected.driverId !== exact.data.driverId || selected.modelId !== exact.data.modelId) return false
  if (!input.inventory && !input.options?.length) return true
  if (input.inventory && isAgentChatRunChoiceAvailable(exact.data, input.inventory)) return true
  const option = findCapturedChoiceOption(exact.data, input.options ?? [])
  return Boolean(option && resolveCodevalancheStudioModelSelection({ requestedModelId: option.id, options: [option], connections: input.connections }).runnable)
}
