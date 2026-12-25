/**
 * "New task" for a place that is not on screen yet (Tasks beside an open
 * project, a task still being created) cannot show its box at the press. Until
 * it does, the keys go to an unseen editor, so the browser keeps handling
 * accents, IME and paste, and then to the new box, in order. They never reach
 * the conversation left behind, and nothing is sent once the person went elsewhere.
 */
import type { CodevalancheStudioPaneLayoutScope } from "./codevalancheStudioPaneLayoutStorage"

type TypedStep = { text: string } | { enter: KeyboardEventInit } | { files: File[]; text: string }
type Hold = { place: CodevalancheStudioPaneLayoutScope | null; steps: TypedStep[]; sends: boolean; leave: () => void; stop: () => void }

/** The hold whose editor has the keys, and those the person left, which wait for their box by themselves. */
let current: Hold | null = null
const holds = new Set<Hold>()
/** Typed for a task that could not be created: the next one asked for gets them. */
let unplaced: TypedStep[] = []

const SHOWN = "[data-codevalanche-chat-conversation]"
const LEFT_IN_BOX = '[data-testid="studio-pending-attachments"], [data-testid="studio-composer-reference-chips"]'
const keyOf = (place: CodevalancheStudioPaneLayoutScope | null) => place && `${place.workspaceId}:${place.conversationId}`
const readShown = () => {
  const host = document.querySelector<HTMLElement>(SHOWN)
  return host && keyOf({ workspaceId: host.dataset.codevalancheChatWorkspace ?? "", conversationId: host.dataset.codevalancheChatConversation ?? "" })
}

export function holdCodevalancheEarlyNewTaskKeys(input: {
  /** Null while the task is still being created. */
  place: CodevalancheStudioPaneLayoutScope | null
  isBoxReady: (box: HTMLTextAreaElement | null) => box is HTMLTextAreaElement
}): { setPlace: (place: CodevalancheStudioPaneLayoutScope) => void; fail: () => void } {
  const again = input.place ? [...holds].find((hold) => keyOf(hold.place) === keyOf(input.place)) : undefined
  again?.stop()
  current?.leave()
  // Words the person cannot have seen in any box are shown before they are sent.
  const sends = again ? again.sends : input.place !== null || unplaced.length === 0
  const steps: TypedStep[] = again ? again.steps : input.place === null ? unplaced : []
  if (input.place === null) unplaced = []
  let composing = false
  let left = false
  let ended = false
  const from = readShown()
  const editor = document.createElement("textarea")
  editor.className = "sr-only"
  editor.style.position = "fixed"
  editor.spellcheck = false
  editor.setAttribute("data-codevalanche-early-keys", "")
  editor.setAttribute("aria-label", document.querySelector("#codevalanche-agent-composer textarea")?.getAttribute("aria-label") ?? "")

  const takeText = () => {
    if (editor.value) steps.push({ text: editor.value })
    editor.value = ""
  }
  const stop = () => {
    if (ended) return
    ended = left = true
    takeText()
    observer.disconnect()
    window.removeEventListener("popstate", leave)
    window.removeEventListener("keydown", onKey, true)
    editor.remove()
    holds.delete(hold)
    if (current === hold) current = null
  }
  /** The words wait for the box; nothing is sent behind the person's back. */
  const leave = () => {
    if (left) return
    left = true
    composing = false
    hold.sends = false
    takeText()
    if (current === hold) current = null
    window.removeEventListener("popstate", leave)
    window.removeEventListener("keydown", onKey, true)
    editor.remove()
    if (!steps.some((step) => !("enter" in step))) stop()
  }
  /** The app took the last keys as a command (Back, another tab): what follows is not for the new box.
   *  Asked at the next key, when every listener of the command has run, whichever came first. */
  let command: KeyboardEvent | null = null
  const leaveAfterCommand = () => { if (command?.defaultPrevented) leave() }
  const onKey = (event: KeyboardEvent) => {
    leaveAfterCommand()
    command = event.key !== "Enter" && (event.ctrlKey || event.metaKey || event.altKey) ? event : null
  }
  const hold: Hold = { place: input.place, steps, sends, leave, stop }
  const tryHandOver = () => {
    if (ended) return
    leaveAfterCommand()
    const shown = readShown()
    if (!left && shown && shown !== from && shown !== keyOf(hold.place) && hold.place) leave()
    if (ended || composing || !hold.place) return
    const host = document.querySelector<HTMLElement>(
      `[data-codevalanche-chat-workspace="${CSS.escape(hold.place.workspaceId)}"][data-codevalanche-chat-conversation="${CSS.escape(hold.place.conversationId)}"]`)
    const box = host?.querySelector<HTMLTextAreaElement>("#codevalanche-agent-composer textarea") ?? null
    if (!input.isBoxReady(box)) return
    const keepsFocus = !left
    stop()
    if (keepsFocus) box.focus({ preventScroll: true })
    void replay(box, steps, hold.sends)
  }
  const observer = new MutationObserver(tryHandOver)

  editor.addEventListener("compositionstart", () => { composing = true })
  editor.addEventListener("compositionend", () => { composing = false; queueMicrotask(tryHandOver) })
  editor.addEventListener("keydown", (event) => {
    // 229: the key belongs to the input method, also where the browser no longer says "composing".
    if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return
    event.preventDefault()
    takeText()
    steps.push({ enter: { key: "Enter", code: event.code, shiftKey: event.shiftKey, ctrlKey: event.ctrlKey, altKey: event.altKey, metaKey: event.metaKey } })
  })
  editor.addEventListener("paste", (event) => {
    const files = [...event.clipboardData?.files ?? []]
    if (!files.length && editor.selectionStart !== editor.value.length) return
    event.preventDefault()
    takeText()
    steps.push({ files, text: event.clipboardData?.getData("text/plain") ?? "" })
  })
  editor.addEventListener("focusout", () => {
    // Another window in front is not a choice; the browser gives the focus back.
    if (!left && document.hasFocus()) leave()
  })
  current = hold
  holds.add(hold)
  document.body.append(editor)
  editor.focus({ preventScroll: true })
  window.addEventListener("popstate", leave)
  window.addEventListener("keydown", onKey, true)
  observer.observe(document.body, { subtree: true, childList: true, attributes: true,
    attributeFilter: ["inert", "hidden", "disabled", "readonly", "class", "style", "data-codevalanche-chat-workspace", "data-codevalanche-chat-conversation"] })
  tryHandOver()
  return {
    setPlace: (next) => { hold.place = next; tryHandOver() },
    fail: () => {
      if (ended) return
      stop()
      if (steps.some((step) => !("enter" in step))) unplaced = steps
    },
  }
}

/** Everything ends within this turn of the browser, so a key pressed meanwhile comes after. */
async function replay(box: HTMLTextAreaElement, steps: readonly TypedStep[], sends: boolean) {
  // The box already holds words: the early ones follow them, and the person sees both before sending.
  if (box.value) {
    sends = false
    box.setSelectionRange(box.value.length, box.value.length)
    if (steps.some((step) => "text" in step && step.text)) insert(box, "\n\n")
  }
  // The same for a file or a mention left there: Enter was pressed before anyone could see it.
  if (box.closest("#codevalanche-agent-composer")?.querySelector(LEFT_IN_BOX)) sends = false
  let breaks = ""
  for (const step of steps) {
    if ("enter" in step) {
      // Not sent: it still separates what was written before it from what comes after.
      if (!sends) { breaks = "\n"; continue }
      if (box.dispatchEvent(new KeyboardEvent("keydown", { ...step.enter, bubbles: true, cancelable: true }))) insert(box, "\n")
    } else {
      if (breaks && box.value) insert(box, breaks)
      breaks = ""
    }
    if ("files" in step) {
      const clipboardData = new DataTransfer()
      for (const file of step.files) clipboardData.items.add(file)
      if (step.text) clipboardData.setData("text/plain", step.text)
      if (box.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))) insert(box, step.text)
      // The box is still taking it in (a file, a long text): the message is not sent without it.
      else sends = false
    } else if ("text" in step) insert(box, step.text)
    // React renders what one step changed in the microtasks after it.
    for (let turn = 0; turn < 3; turn++) await Promise.resolve()
  }
}

function insert(box: HTMLTextAreaElement, text: string) {
  if (!text) return
  const at = box.selectionStart, value = box.value
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, value.slice(0, at) + text + value.slice(box.selectionEnd))
  box.setSelectionRange(at + text.length, at + text.length)
  box.dispatchEvent(new InputEvent("input", { data: text, inputType: "insertText", bubbles: true }))
}
