import { canonicalActionKey } from "./codevalancheDesktopComputerUseProtocol.ts"

/**
 * UPF 1.6: which Computer Use actions are put to the person ONE BY ONE.
 *
 * An application approval ("Allow for this task" / "Always allow") lets the
 * agent work in that app without a pause per click (owner decision 23 Sep).
 * Three kinds of action are excepted from it and confirmed every time, however
 * the app was approved: DELETE, SEND and PAY. They are the ones whose effect
 * leaves the machine or cannot be taken back.
 *
 * The native host speaks in clicks, keys and text, so the kind is read from
 * what the action lands on: the accessibility element under the click (or the
 * one invoked by index), the focused element for a key, the application and
 * window it happens in, and a typed line that submits. The classifier is
 * deliberately conservative — a false "ask" costs one click of the person's
 * time, a missed one can send or pay — and it never reads typed text into the
 * question it produces (the summary names only the element and the app).
 */

export type ComputerUseRiskyActionCategory = "delete" | "send" | "pay"

export type ComputerUseRiskyActionVerdict = Readonly<{
  category: ComputerUseRiskyActionCategory
  /** The element the action lands on, bounded, when one is known. Never typed text. */
  target: string | null
  /** Which rule matched; for logs and tests. */
  rule: string
}>

export type ComputerUseRiskyActionContext = Readonly<{
  /** The latest observation's accessibility tree of THIS session's window. */
  accessibilityTree?: string | null
  focusedElement?: string | null
  appDisplayName?: string | null
  windowTitle?: string | null
}>

/** Lowercased, diacritics removed: "Șterge" and "sterge" are one word. */
function normalize(value: string): string {
  return value.normalize("NFD").replace(/[̀-ͯ]/gu, "").toLowerCase()
}

const DELETE_WORDS = /\b(?:delet\w*|remov\w*|eras\w*|trash\w*|discard\w*|destroy\w*|wipe\w*|purge\w*|uninstall\w*|recycle bin|permanent\w*|sterg\w*|elimin\w*|golest\w*|goli\w*|dezinstal\w*|cos de gunoi|borrar|eliminar|losch\w*|entfern\w*|supprim\w*|effac\w*|cancell\w*)\b/u
const SEND_WORDS = /\b(?:send\w*|submit\w*|post|post now|publish\w*|reply\w*|repl(?:y|ies) all|forward\w*|tweet\w*|share|trimit\w*|publica\w*|posteaz\w*|raspun\w*|redirection\w*|distribui\w*|enviar|senden|absenden|envoyer|invia\w*|pubblica\w*)\b/u
const PAY_WORDS = /\b(?:pay|pay now|paid|payment\w*|paypal|purchas\w*|buy\w*|checkout|check out|place order|order now|confirm order|complete order|submit order|donat\w*|transfer\w*|subscrib\w*|plat(?:a|i|este|esc|iti)|cumpar\w*|plaseaza comanda|finalizeaza comanda|trimite comanda|comanda acum|doneaz\w*|aboneaz\w*|pagar|comprar|bezahl\w*|kauf\w*|payer|acheter|paga|acquista\w*)\b/u

const MESSAGING_CONTEXT = /\b(?:outlook|mail|gmail|thunderbird|inbox|whatsapp|telegram|signal|slack|teams|discord|messenger|skype|messages|imessage|chat|mesaje)\b/u
const PAYMENT_CONTEXT = /\b(?:checkout|check out|payment\w*|billing|bank\w*|banca|paypal|stripe|revolut|wallet|cart|cos de cumparaturi|plata|plati|finalizare comanda)\b/u
const FILE_MANAGER_CONTEXT = /\b(?:file explorer|explorer|finder|total commander)\b/u

/** UIA Edit (50004) and Document (50030): Delete and Enter edit text there. */
const TEXT_EDITING_CONTROL = /\bcontrol=(?:50004|50030)\b/u
const SHELL_DELETE = /(?:^|[\s;&|])(?:rm\s+-|rm\s+\S|rmdir\b|rd\s+\/s|del\s+\S|erase\s+\S|remove-item\b|format\s+[a-z]:|diskpart\b|shred\b)/u

function matchCategory(text: string): ComputerUseRiskyActionCategory | null {
  const normalized = normalize(text)
  // Pay before send before delete: "Submit order" is a payment, "Delete and
  // send" is still at least a send — the person is asked either way.
  if (PAY_WORDS.test(normalized)) return "pay"
  if (SEND_WORDS.test(normalized)) return "send"
  if (DELETE_WORDS.test(normalized)) return "delete"
  return null
}

type TreeElement = Readonly<{ index: number | null; name: string; line: string; box: readonly [number, number, number, number] | null }>

/** Reads one accessibility line: `control=… name="…" enabled=… box=l,t,r,b [index=N]`. */
function parseTreeLine(line: string): TreeElement | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  const indexMatch = /\[index=(\d+)\]\s*$/u.exec(trimmed)
  const nameMatch = /\bname="((?:[^"\\]|\\.)*)"/u.exec(trimmed)
  const boxMatch = /\bbox=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/u.exec(trimmed)
  const name = nameMatch
    ? nameMatch[1]!.replace(/\\(.)/gu, "$1")
    : trimmed.replace(/\[index=\d+\]\s*$/u, "").trim()
  return {
    index: indexMatch ? Number(indexMatch[1]) : null,
    name,
    line: trimmed,
    box: boxMatch ? [Number(boxMatch[1]), Number(boxMatch[2]), Number(boxMatch[3]), Number(boxMatch[4])] : null,
  }
}

function treeElements(tree: string | null | undefined): TreeElement[] {
  if (!tree) return []
  const elements: TreeElement[] = []
  for (const line of tree.split(/\r?\n/u)) {
    const element = parseTreeLine(line)
    if (element) elements.push(element)
  }
  return elements
}

/**
 * The smallest NAMED element under the point. An icon inside a "Send" button
 * often has no name of its own; the button around it does.
 */
function elementAt(tree: string | null | undefined, x: number, y: number): TreeElement | null {
  let best: TreeElement | null = null
  let bestArea = Number.POSITIVE_INFINITY
  for (const element of treeElements(tree)) {
    if (!element.box || !element.name.trim()) continue
    const [left, top, right, bottom] = element.box
    if (x < left || x > right || y < top || y > bottom) continue
    const area = (right - left) * (bottom - top)
    if (area < bestArea) {
      best = element
      bestArea = area
    }
  }
  return best
}

function elementByIndex(tree: string | null | undefined, index: number): TreeElement | null {
  return treeElements(tree).find((element) => element.index === index) ?? null
}

function bounded(value: string | null | undefined): string | null {
  const text = (value ?? "").replace(/\s+/gu, " ").trim().slice(0, 80)
  return text || null
}

function contextText(context: ComputerUseRiskyActionContext): string {
  return normalize(`${context.appDisplayName ?? ""} ${context.windowTitle ?? ""}`)
}

function verdict(category: ComputerUseRiskyActionCategory, target: string | null, rule: string): ComputerUseRiskyActionVerdict {
  return { category, target: bounded(target), rule }
}

/** What landing on this element means, falling back to the window's context when nothing is known about it. */
function classifyTarget(
  element: TreeElement | null,
  context: ComputerUseRiskyActionContext,
  rule: string,
): ComputerUseRiskyActionVerdict | null {
  if (element) {
    const category = matchCategory(element.name)
    if (category) return verdict(category, element.name, `${rule}:element`)
    return null
  }
  // Nothing is known about what is under the pointer: a click in a checkout
  // or banking window is taken as a payment.
  if (PAYMENT_CONTEXT.test(contextText(context))) return verdict("pay", context.windowTitle ?? null, `${rule}:payment_window`)
  return null
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

// The native hosts read every entry of `keys` as a chord and split it on "+"
// (Windows input.rs parse_windows_chord, macOS validate_macos_key_chord), so
// ["ctrl+enter"] presses the same keys as ["ctrl", "enter"]. Read it the same
// way, with the hosts' aliases, or a one-string chord walks past the question.
const KEY_ALIASES: Readonly<Record<string, string>> = {
  control_l: "ctrl",
  shift_l: "shift",
  alt_l: "alt",
  option: "alt",
  win: "meta",
  windows: "meta",
  os: "meta",
}

function pressedKeys(keys: readonly string[]): Set<string> {
  const pressed = new Set<string>()
  for (const entry of keys) {
    for (const token of normalize(entry).split("+")) {
      const name = canonicalActionKey(token.trim())
      if (name) pressed.add(KEY_ALIASES[name] ?? name)
    }
  }
  return pressed
}

function classifyKeys(keys: readonly string[], context: ComputerUseRiskyActionContext): ComputerUseRiskyActionVerdict | null {
  const pressed = pressedKeys(keys)
  const has = (...names: string[]) => names.some((name) => pressed.has(name))
  const modifier = has("ctrl", "control", "cmd", "command", "meta", "super")
  const focused = context.focusedElement ? parseTreeLine(context.focusedElement) : null
  const editingText = Boolean(context.focusedElement && TEXT_EDITING_CONTROL.test(context.focusedElement))
  const where = contextText(context)

  if (has("delete", "del")) {
    if (has("shift")) return verdict("delete", focused?.name ?? null, "keys:shift_delete")
    if (!editingText) return verdict("delete", focused?.name ?? null, "keys:delete_outside_text")
  }
  if (has("backspace") && has("cmd", "command", "meta")) return verdict("delete", focused?.name ?? null, "keys:cmd_backspace")
  if (has("d") && modifier && FILE_MANAGER_CONTEXT.test(where)) return verdict("delete", focused?.name ?? null, "keys:file_manager_ctrl_d")

  const submits = has("enter", "return")
  if (submits && modifier) return verdict("send", focused?.name ?? null, "keys:modifier_enter")
  if (has("s") && has("alt") && MESSAGING_CONTEXT.test(where)) return verdict("send", focused?.name ?? null, "keys:alt_s_mail")
  if (submits || has("space")) {
    if (focused) {
      const category = matchCategory(focused.name)
      if (category) return verdict(category, focused.name, "keys:focused_element")
    }
    if (submits && !has("shift")) {
      if (PAYMENT_CONTEXT.test(where)) return verdict("pay", context.windowTitle ?? null, "keys:enter_payment_window")
      if (MESSAGING_CONTEXT.test(where)) return verdict("send", context.windowTitle ?? null, "keys:enter_messaging")
    }
  }
  return null
}

function classifyText(text: string, context: ComputerUseRiskyActionContext): ComputerUseRiskyActionVerdict | null {
  if (!/[\r\n]/u.test(text)) return null
  // A line that is submitted: a destructive shell command, or a message.
  if (SHELL_DELETE.test(normalize(text))) return verdict("delete", null, "type:shell_delete")
  const where = contextText(context)
  if (PAYMENT_CONTEXT.test(where)) return verdict("pay", context.windowTitle ?? null, "type:submit_payment_window")
  if (MESSAGING_CONTEXT.test(where)) return verdict("send", context.windowTitle ?? null, "type:submit_messaging")
  return null
}

/** One native action (`{ type: "click", x, y }`, `{ type: "press", keys }`, …). */
export function classifyComputerUseRiskyAction(
  action: Readonly<Record<string, unknown>>,
  context: ComputerUseRiskyActionContext = {},
): ComputerUseRiskyActionVerdict | null {
  const tree = context.accessibilityTree
  switch (action.type) {
    case "click": {
      if (action.button !== undefined && action.button !== "left") return null
      const x = asNumber(action.x)
      const y = asNumber(action.y)
      if (x === null || y === null) return null
      return classifyTarget(elementAt(tree, x, y), context, "click")
    }
    case "invoke": {
      const index = asNumber(action.elementIndex)
      return index === null ? null : classifyTarget(elementByIndex(tree, index), context, "invoke")
    }
    case "drag": {
      const x = asNumber(action.toX)
      const y = asNumber(action.toY)
      if (x === null || y === null) return null
      const element = elementAt(tree, x, y)
      return element && matchCategory(element.name) === "delete" ? verdict("delete", element.name, "drag:onto_delete") : null
    }
    case "press":
      return Array.isArray(action.keys)
        ? classifyKeys(action.keys.filter((key): key is string => typeof key === "string"), context)
        : null
    case "type":
      return typeof action.text === "string" ? classifyText(action.text, context) : null
    case "set_value":
      return typeof action.value === "string" ? classifyText(action.value, context) : null
    default:
      return null
  }
}

/** The first risky action of an `act` request, or null when none is. */
export function classifyComputerUseRiskyActRequest(
  request: Readonly<Record<string, unknown>>,
  context: ComputerUseRiskyActionContext = {},
): ComputerUseRiskyActionVerdict | null {
  if (request.type !== "act" || !Array.isArray(request.actions)) return null
  for (const action of request.actions) {
    if (!action || typeof action !== "object") continue
    const found = classifyComputerUseRiskyAction(action as Record<string, unknown>, context)
    if (found) return found
  }
  return null
}
