import { useRouter } from "next/navigation"
import type { Dispatch, RefObject, SetStateAction } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { ensureCodevalancheStudioTasksHomeWorkspaceId } from "./codevalancheStudioTasksHome"
import { resolveTasksHomeWorkspace } from "./codevalancheStudioSidebarOrganizerModel"
import {
  buildStudioComposerTriggerTokenKey,
  insertStudioComposerTrigger,
  replaceStudioComposerTriggerToken,
  resolveStudioComposerReferenceTriggerAt,
  type StudioComposerReferenceTrigger,
  type StudioComposerTrigger,
} from "./codevalancheStudioComposerTriggerModel"
import {
  formatStudioComposerReference,
  type StudioComposerQuoteReference,
  type StudioComposerReference,
} from "./codevalancheStudioComposerReferenceModel"
import { appendStudioComposerQuoteAsText } from "./codevalancheStudioComposerQuoteModel"
import {
  detectCodevalancheStudioSlashCommandTrigger,
  formatCodevalancheStudioCommandUnavailableReason,
  replaceCodevalancheStudioSlashCommandToken,
  resolveCodevalancheStudioSlashCommandAffordance,
  type CodevalancheStudioHarnessSlashCommand,
  type CodevalancheStudioSlashCommandTrigger,
} from "./codevalancheStudioSlashCommands"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import { codevalancheHarnessParsesTypedSlash, type CodevalancheHarnessCommandInvocation } from "@/lib/desktop/codevalancheDesktopHarnessCommandsClient"
import { useCodevalancheComposerProjectContext } from "./useCodevalancheComposerProjectContext"

type ProjectContext = ReturnType<typeof useCodevalancheComposerProjectContext>

type Input = {
  input: CodevalancheStudioChatPanelProps
  router: ReturnType<typeof useRouter>
  isNewConversationDraft: boolean
  tasksHomeWorkspace: ReturnType<typeof resolveTasksHomeWorkspace>
  isCreatingContextWorkspace: boolean
  setIsCreatingContextWorkspace: ProjectContext["setIsCreatingContextWorkspace"]
  setContextWorkspaceError: ProjectContext["setContextWorkspaceError"]
  setProjectSwitch: ProjectContext["setProjectSwitch"]
  selectDraftConversationWorkspace: ProjectContext["selectDraftConversationWorkspace"]
  rememberedTasksHomeWorkspaceId: string | null
  setRememberedTasksHomeWorkspaceId: Dispatch<SetStateAction<string | null>>
  setProjectPickerOpen: Dispatch<SetStateAction<boolean>>
  setProjectPickerQuery: Dispatch<SetStateAction<string>>
  composerTriggerMenu: StudioComposerReferenceTrigger | null
  setComposerTriggerMenu: Dispatch<SetStateAction<StudioComposerReferenceTrigger | null>>
  dismissedComposerTriggerTokenRef: RefObject<string | null>
  slashCommandTrigger: CodevalancheStudioSlashCommandTrigger | null
  setSlashCommandTrigger: Dispatch<SetStateAction<CodevalancheStudioSlashCommandTrigger | null>>
  setSlashCommandActiveIndex: Dispatch<SetStateAction<number>>
  slashCommandAffordance: ReturnType<typeof resolveCodevalancheStudioSlashCommandAffordance>
  composerReferencesDeliverable: boolean
  setComposerReferences: (update: (current: readonly string[]) => readonly string[]) => void
  invokeRecipe?: (recipe: NonNullable<CodevalancheStudioHarnessSlashCommand["recipe"]>) => void
  /** `text` is the request the new recipe starts from; `rest` is what stays in the composer. */
  createRecipe?: (draft: { text: string; rest: string }) => void
  slashMenuCommands?: readonly CodevalancheStudioHarnessSlashCommand[]
  /** True when it did its one effect; false is the generic refusal; a string is the sentence for why nothing was done (QSV-04). */
  invokeHarnessUiCommand?: (target: string, args?: string) => boolean | string | Promise<boolean | string>
  /** A control whose harness takes a value with it (Claude Code's `/model sonnet`, R3 D6c). */
  acceptsUiCommandArguments?: (target: string) => boolean
  expandHarnessPromptCommand?: (command: CodevalancheStudioHarnessSlashCommand, args: string) => Promise<string | null>
  isHarnessCommandScopeCurrent?: () => boolean
  prepareHarnessCommandInvocation?: (text: string) => Promise<CodevalancheHarnessCommandInvocation | null>
}

export function createCodevalancheStudioComposerReferenceActions(source: Input) {
  const {
    input, isNewConversationDraft, tasksHomeWorkspace, isCreatingContextWorkspace,
    setIsCreatingContextWorkspace, setContextWorkspaceError, setProjectSwitch,
    selectDraftConversationWorkspace, rememberedTasksHomeWorkspaceId, setRememberedTasksHomeWorkspaceId,
    setProjectPickerOpen, setProjectPickerQuery, composerTriggerMenu, setComposerTriggerMenu,
    dismissedComposerTriggerTokenRef, slashCommandTrigger, setSlashCommandTrigger,
    setSlashCommandActiveIndex, slashCommandAffordance, composerReferencesDeliverable,
    setComposerReferences,
  } = source
  function handleProjectPickerOpenChange(open: boolean) {
    setProjectPickerOpen(open)
    if (!open) {
      setProjectPickerQuery("")
    }
  }

  function selectComposerWorkspace(workspaceId: string) {
    if (!workspaceId || workspaceId === input.selectedWorkspace?.id) return
    if (isNewConversationDraft) {
      selectDraftConversationWorkspace(workspaceId)
      return
    }
    void input.onCreateConversationInWorkspace(workspaceId)
  }

  /**
   * "Individual task": route the draft to the reserved Tasks home workspace,
   * creating that home on first use. This replaced the old "General" choice,
   * which silently abandoned the draft into the current project's General
   * conversation while its checkmark could never light up.
   */
  async function selectComposerIndividualTask(options?: { readonly additionalFolderPaths?: readonly string[]; readonly carryEmptyFolders?: boolean }) {
    if (tasksHomeWorkspace) {
      if (tasksHomeWorkspace.id === input.selectedWorkspace?.id) return
      selectDraftConversationWorkspace(tasksHomeWorkspace.id, options)
      return
    }
    if (isCreatingContextWorkspace) return null
    setIsCreatingContextWorkspace(true)
    setContextWorkspaceError(null)
    setProjectSwitch(null) // Lot G — G1 (UI-14): another choice replaces a switch still on screen
    try {
      const tasksHomeId = await ensureCodevalancheStudioTasksHomeWorkspaceId({
        workspaces: input.workspaces,
        rememberedWorkspaceId: rememberedTasksHomeWorkspaceId,
      })
      setRememberedTasksHomeWorkspaceId(tasksHomeId)
      // RETIRED HERE: a bare router.push to the new Tasks home, which left the
      // typed prompt behind in this project's New task slot. The shared switch
      // carries the draft across first, exactly as for an existing Tasks home.
      selectDraftConversationWorkspace(tasksHomeId, options)
    } catch {
      setContextWorkspaceError(studioT("studio.controls.project.tasksHomeFailed")) // Lot G — G1 (UI-14)
    } finally {
      setIsCreatingContextWorkspace(false)
    }
  }

  function setSlashCommandTriggerFromTextarea(textarea: HTMLTextAreaElement) {
    const nextTrigger = detectCodevalancheStudioSlashCommandTrigger({
      value: textarea.value,
      selectionStart: textarea.selectionStart,
      selectionEnd: textarea.selectionEnd,
    })
    const currentKey = slashCommandTrigger
      ? `${slashCommandTrigger.start}:${slashCommandTrigger.end}:${slashCommandTrigger.query}`
      : ""
    const nextKey = nextTrigger
      ? `${nextTrigger.start}:${nextTrigger.end}:${nextTrigger.query}`
      : ""
    if (currentKey !== nextKey) {
      setSlashCommandActiveIndex(0)
    }
    setSlashCommandTrigger(nextTrigger)
    syncComposerTriggerMenuFromTextarea(textarea)
  }

  /**
   * THE reference-menu rule, both directions, one token finder.
   *
   * Typing `@` or `#` opens the menu; moving the caret out of that token closes
   * it. Both are the same question — "is the caret in a reference token?" — so
   * they are answered by the same call rather than by two rules that can drift.
   * A menu that only opened from the + button was a library, not a feature.
   */
  function syncComposerTriggerMenuFromTextarea(textarea: HTMLTextAreaElement) {
    const trigger = composerReferencesDeliverable
      ? resolveStudioComposerReferenceTriggerAt(textarea.value, textarea.selectionStart)
      : null
    if (!trigger) {
      dismissedComposerTriggerTokenRef.current = null
      if (composerTriggerMenu) setComposerTriggerMenu(null)
      return
    }
    const tokenKey = buildStudioComposerTriggerTokenKey(textarea.value, textarea.selectionStart, trigger)
    if (tokenKey && dismissedComposerTriggerTokenRef.current === tokenKey) {
      if (composerTriggerMenu) setComposerTriggerMenu(null)
      return
    }
    dismissedComposerTriggerTokenRef.current = null
    if (composerTriggerMenu !== trigger) setComposerTriggerMenu(trigger)
  }

  /**
   * An explicit dismissal (Escape, or the menu's own Dismiss) is remembered
   * against the token it closed, so the next keystroke inside that same token
   * does not reopen what the user just closed.
   */
  function dismissComposerTriggerMenu() {
    const textarea = input.chatInputRef.current
    if (textarea && composerTriggerMenu) {
      dismissedComposerTriggerTokenRef.current = buildStudioComposerTriggerTokenKey(
        textarea.value,
        textarea.selectionStart,
        composerTriggerMenu,
      )
    }
    setComposerTriggerMenu(null)
  }

  function focusComposerAt(cursor: number) {
    window.requestAnimationFrame(() => {
      const textarea = input.chatInputRef.current
      if (!textarea) return
      textarea.focus()
      textarea.setSelectionRange(cursor, cursor)
      textarea.scrollIntoView({ block: "nearest" })
      setSlashCommandTriggerFromTextarea(textarea)
    })
  }

  function applySlashCommandReplacement(replacement: string) {
    const textarea = input.chatInputRef.current
    const trigger = textarea
      ? detectCodevalancheStudioSlashCommandTrigger({
          value: textarea.value,
          selectionStart: textarea.selectionStart,
          selectionEnd: textarea.selectionEnd,
        })
      : slashCommandTrigger
    if (!trigger) return null
    const currentValue = textarea?.value ?? input.agentPrompt
    const result = replaceCodevalancheStudioSlashCommandToken(currentValue, trigger, replacement)
    input.onChangeAgentPrompt(result.value)
    setSlashCommandTrigger(null)
    focusComposerAt(result.cursor)
    return result
  }

  /**
   * The toolbar half of a trigger: put the sigil where it will actually be
   * DETECTED as one. The model owns the sharp edges (mid-word needs a leading
   * space, pressing twice must not spell `@@`), so every toolbar entry point
   * goes through it instead of re-deriving them. A live run is no reason to
   * refuse one: typing them never waited for it (owner, 11 Oct 2026).
   */
  function insertComposerTrigger(trigger: StudioComposerTrigger) {
    if (!input.selectedWorkspace) return
    const textarea = input.chatInputRef.current
    const value = textarea?.value ?? input.agentPrompt
    const selectionStart = textarea?.selectionStart ?? value.length
    const insertion = insertStudioComposerTrigger({
      text: value,
      caret: selectionStart,
      trigger,
    })
    if (insertion.changed) {
      input.onChangeAgentPrompt(insertion.text)
    }
    window.requestAnimationFrame(() => {
      const nextTextarea = input.chatInputRef.current
      if (!nextTextarea) return
      nextTextarea.focus()
      nextTextarea.setSelectionRange(insertion.caret, insertion.caret)
      setSlashCommandTriggerFromTextarea(nextTextarea)
    })
  }

  function openSlashCommandMenuFromAddMenu() {
    // Nothing can open behind the sigil, so the sigil is not typed either.
    if (slashCommandAffordance.state !== "enabled") return
    insertComposerTrigger("/")
  }

  /**
   * The menu half of the same round trip: a pick replaces the open token. The
   * model returns null when the caret has since left the token, which is what
   * stops a stale menu selection from rewriting unrelated text.
   */
  function applyComposerReferencePick(input_: {
    trigger: StudioComposerTrigger
    label: string
    reference: StudioComposerReference
  }) {
    const textarea = input.chatInputRef.current
    const value = textarea?.value ?? input.agentPrompt
    const caret = textarea?.selectionStart ?? value.length
    const replaced = replaceStudioComposerTriggerToken({
      text: value,
      caret,
      trigger: input_.trigger,
      replacement: `${input_.trigger}${input_.label}`,
    })
    if (!replaced) return
    input.onChangeAgentPrompt(replaced.text)
    addComposerReference(input_.reference)
    // Dismiss rather than plain-close: the re-focus below re-reads the textarea
    // a frame later, and if React has not yet flushed the replacement it would
    // still see the token the pick consumed and reopen the menu on top of it.
    dismissComposerTriggerMenu()
    focusComposerAt(replaced.caret)
  }

  function addComposerReference(reference: StudioComposerReference) {
    const spelling = formatStudioComposerReference(reference)
    setComposerReferences((current) => current.includes(spelling) ? current : [...current, spelling])
  }

  function removeComposerReference(spelling: string) {
    setComposerReferences((current) => current.filter((entry) => entry !== spelling))
  }

  /**
   * The transcript end of the quote path. `CodevalancheStudioChatMessageBody` builds
   * the typed quote (and re-checks it against its source); this lands it in the
   * composer as a reference chip, which is the same door every other reference
   * kind goes through — so the submit-time refusal covers quotes too.
   */
  function handleQuoteSelection(reference: StudioComposerQuoteReference) {
    if (composerReferencesDeliverable) {
      addComposerReference(reference)
      input.chatInputRef.current?.focus()
      return
    }
    // Audit UI-01: the quote as text every harness reads (see the quote model).
    const next = appendStudioComposerQuoteAsText(input.chatInputRef.current?.value ?? input.agentPrompt, reference)
    input.onChangeAgentPrompt(next)
    focusComposerAt(next.length)
  }

  // "/new-recipe" picked after a request saves that request: the token goes, the rest stays.
  // Typed as the whole message ("/new-recipe Fix the login test"), what follows it is the request.
  function newRecipeDraft(args: string, typed: boolean) {
    if (typed) return { text: args.trim(), rest: args }
    const prompt = input.chatInputRef.current?.value ?? input.agentPrompt
    const trigger = detectCodevalancheStudioSlashCommandTrigger({ value: prompt, selectionStart: input.chatInputRef.current?.selectionStart ?? prompt.length,
      selectionEnd: input.chatInputRef.current?.selectionEnd ?? prompt.length })
    const rest = trigger ? replaceCodevalancheStudioSlashCommandToken(prompt, trigger, "").value : prompt
    return { text: rest.trim(), rest }
  }

  function invokeSlashCommand(command: CodevalancheStudioHarnessSlashCommand, args: string, typed: boolean) {
    if (command.recipe) { source.invokeRecipe?.(command.recipe); setSlashCommandTrigger(null); return }
    if (command.createsRecipe) { source.createRecipe?.(newRecipeDraft(args, typed)); setSlashCommandTrigger(null); return }
    if (command.disabledReason || command.delivery?.kind === "unsupported") {
      input.onComposerValidationError(command.disabledReason || (command.delivery?.kind === "unsupported"
        ? formatCodevalancheStudioCommandUnavailableReason(command.delivery.reason) : studioT("studio.composer.commandUnavailable")))
      return
    }
    if (command.delivery?.kind === "ui") {
      const value = args.trim()
      if (value && !source.acceptsUiCommandArguments?.(command.delivery.target)) { input.onComposerValidationError(studioT("studio.composer.commandUseWithoutArguments")); return }
      const prompt = input.chatInputRef.current?.value ?? input.agentPrompt
      void Promise.resolve(source.invokeHarnessUiCommand?.(command.delivery.target, value) ?? false).then((ok) => {
        if (source.isHarnessCommandScopeCurrent?.() === false) return
        if (typeof ok === "string") { input.onComposerValidationError(ok); return }
        if (!ok) { input.onComposerValidationError(studioT("studio.composer.commandUnavailable")); return }
        if ((input.chatInputRef.current?.value ?? input.agentPrompt) !== prompt) return
        const trigger = detectCodevalancheStudioSlashCommandTrigger({ value: prompt, selectionStart: input.chatInputRef.current?.selectionStart ?? prompt.length,
          selectionEnd: input.chatInputRef.current?.selectionEnd ?? prompt.length })
        input.onChangeAgentPrompt(typed ? "" : trigger ? replaceCodevalancheStudioSlashCommandToken(prompt, trigger, "").value : prompt)
        setSlashCommandTrigger(null)
      }).catch(() => { if (source.isHarnessCommandScopeCurrent?.() !== false) input.onComposerValidationError(studioT("studio.composer.commandUnavailable")) })
      return
    }
    if (command.delivery?.kind === "prompt") {
      if (!source.expandHarnessPromptCommand) { input.onComposerValidationError(studioT("studio.composer.commandUnavailable")); return }
      const prompt = input.chatInputRef.current?.value ?? input.agentPrompt
      void source.expandHarnessPromptCommand(command, args).then((expanded) => {
        if (expanded === null || source.isHarnessCommandScopeCurrent?.() === false || (input.chatInputRef.current?.value ?? input.agentPrompt) !== prompt) return
        input.onChangeAgentPrompt(expanded)
        setSlashCommandTrigger(null)
        focusComposerAt(expanded.length)
      }).catch((error) => {
        if (source.isHarnessCommandScopeCurrent?.() !== false) input.onComposerValidationError(error instanceof Error ? formatCodevalancheStudioCommandUnavailableReason(error.message) : studioT("studio.composer.commandUnavailable"))
      })
      return
    }
    if (!typed) applySlashCommandReplacement(command.insertText)
  }

  // A command is "/" at the very start and a name without "/" or "\": a leading
  // space or a path ("/usr/bin/x") is ordinary text, the Codex TUI's own rule.
  const SLASH_COMMAND = /^\/([^\s/\\]+)(?:\s+([\s\S]*))?$/u
  function executeSlashCommand(command: CodevalancheStudioHarnessSlashCommand) {
    const value = input.chatInputRef.current?.value ?? input.agentPrompt
    const match = SLASH_COMMAND.exec(value)
    invokeSlashCommand(command, match?.[1] === command.id ? match[2] ?? "" : "", false)
  }

  function invokeTypedSlashCommand(value: string, onNativeReady?: () => void): boolean {
    const match = SLASH_COMMAND.exec(value)
    if (!match) return false
    // A live run refuses nothing here (owner, 11 Oct 2026): /compact is checked
    // like any command and handed to the send door, whose plan queues a session
    // command for after the live turn instead of steering it into the turn.
    // Codevalanche's own /goal entry is handled by the submit path; otherwise
    // /goal is whatever the harness says it is, like any other name.
    if (match[1] === "goal" && source.slashMenuCommands?.some((candidate) => candidate.id === "goal" && candidate.source === "app")) return false
    const command = source.slashMenuCommands?.find((candidate) => candidate.id === match[1])
    if (!command || (command.id === "compact" && command.delivery?.kind === "native")) {
      if (!input.selectedWorkspace) {
        if (codevalancheHarnessParsesTypedSlash(input.selectedChatModel?.modelChoice?.harnessId ?? "")) return false
        input.onComposerValidationError(studioT("studio.composer.selectProjectForCommand"))
        return true
      }
      if (!source.prepareHarnessCommandInvocation) { input.onComposerValidationError(studioT("studio.composer.commandUnavailable")); return true }
      void source.prepareHarnessCommandInvocation(value).then((invocation) => {
        if (!invocation || source.isHarnessCommandScopeCurrent?.() === false || (input.chatInputRef.current?.value ?? input.agentPrompt) !== value) return
        // Only what the harness reads itself reaches it; a refusal never becomes model text.
        if (invocation.kind === "native" || invocation.kind === "text") onNativeReady?.()
        else if (invocation.kind === "prompt") {
          input.onChangeAgentPrompt(invocation.text)
          setSlashCommandTrigger(null)
          focusComposerAt(invocation.text.length)
        } else if (invocation.kind === "ui") invokeSlashCommand({ id: match[1], label: `/${match[1]}`, title: match[1], description: "", kind: "insert", insertText: "",
          delivery: { kind: "ui", target: invocation.target } }, invocation.args, true)
        else if (invocation.kind === "unsupported") input.onComposerValidationError(invocation.reason === "unrecognized-command"
          ? studioT("studio.composer.commandUnrecognized", { command: `/${match[1]}` }) : formatCodevalancheStudioCommandUnavailableReason(invocation.reason))
      }).catch((error) => {
        if (source.isHarnessCommandScopeCurrent?.() !== false) input.onComposerValidationError(error instanceof Error ? formatCodevalancheStudioCommandUnavailableReason(error.message) : studioT("studio.composer.commandUnavailable"))
      })
      return true
    }
    if (command.connectedService && command.source === "app") {
      const expanded = command.insertText + (match[2] ?? "")
      if (input.chatInputRef.current) input.chatInputRef.current.value = expanded
      input.onChangeAgentPrompt(expanded)
      setSlashCommandTrigger(null)
      focusComposerAt(expanded.length)
      return true
    }
    if (!command.recipe && !command.createsRecipe && !command.disabledReason && (!command.delivery || command.delivery.kind === "native")) return false
    invokeSlashCommand(command, match[2] ?? "", true)
    return true
  }

  function dismissSlashCommandMenu() {
    setSlashCommandTrigger(null)
  }

  return {
    dismissSlashCommandMenu, handleProjectPickerOpenChange, selectComposerWorkspace, selectComposerIndividualTask,
    setSlashCommandTriggerFromTextarea, dismissComposerTriggerMenu, focusComposerAt,
    insertComposerTrigger, openSlashCommandMenuFromAddMenu, applyComposerReferencePick,
    removeComposerReference, handleQuoteSelection, executeSlashCommand, invokeTypedSlashCommand,
  }
}
