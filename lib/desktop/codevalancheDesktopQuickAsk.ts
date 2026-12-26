/**
 * W6-TRAY (item 22): Quick Ask — the global shortcut, its setting, and the box.
 *
 * THE SETTING. `quickAsk: { enabled, shortcut }` in the desktop settings file.
 * Missing means ON with `Ctrl+Alt+Space`; the desktop shell reads the same
 * block (`desktop/src-tauri/src/desktop_integration/shortcut.rs`) and
 * registers the chord system-wide. A change here reaches a running app within
 * a couple of seconds, with no restart.
 *
 * THE RULES ARE THE SHELL'S, MIRRORED. A global shortcut takes its keys away
 * from every other application, so what may be chosen is decided by one rule
 * set, spelled twice (Rust registers, this module validates the Settings
 * field) and pinned by the SAME vector table on both sides:
 *  - Windows-key chords belong to the system and are never offered;
 *  - a letter, digit or Space needs two modifiers (Ctrl+C, Alt+Space and
 *    Shift+A are everybody's);
 *  - Ctrl+Alt+<letter or digit> also needs Shift: on many European layouts
 *    Ctrl+Alt IS AltGr, and AltGr+Q is how a German keyboard types `@`;
 *  - a function key needs one modifier, and Alt+F4 is the system's.
 *
 * THE BOX. `/studio/quick-ask`, shown by the shell in a small always-on-top
 * window. It holds no authority: it talks to the shell by navigating to
 * `/studio/quick-ask/send?text=…` or `/studio/quick-ask/close`, which the
 * shell cancels before any request is made, and it hands the text to the
 * Studio, which sends it through its own composer as a new conversation in
 * the project on screen.
 */

import { readJournalVerificationRevision } from "./notifications/stateNotificationClient.ts"

export const CODEVALANCHE_QUICK_ASK_DEFAULT_SHORTCUT = "Ctrl+Alt+Space"
export const CODEVALANCHE_QUICK_ASK_ROUTE = "/studio/quick-ask"
export const CODEVALANCHE_QUICK_ASK_SEND_ROUTE = "/studio/quick-ask/send"
export const CODEVALANCHE_QUICK_ASK_CLOSE_ROUTE = "/studio/quick-ask/close"
/** The shell refuses more; the box says so before it gets there. */
export const CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS = 100_000
/** Dispatched by the shell into the box each time it is shown again. */
export const CODEVALANCHE_QUICK_ASK_SHOWN_EVENT = "codevalanche-quick-ask-shown"

export type CodevalancheDesktopQuickAskSettings = {
  /** The person can switch the shortcut off entirely. On by default. */
  readonly enabled: boolean
  /** Normalized spelling, `Ctrl+Alt+Shift+Key`. */
  readonly shortcut: string
}

export type CodevalancheQuickAskShortcutRefusal =
  | "unreadable"
  | "needs-two-modifiers"
  | "altgr-collision"
  | "needs-modifier"
  | "reserved"

type ParsedChord = {
  readonly ctrl: boolean
  readonly alt: boolean
  readonly shift: boolean
  readonly key: string
}

function formatChord(chord: ParsedChord): string {
  return [chord.ctrl ? "Ctrl" : null, chord.alt ? "Alt" : null, chord.shift ? "Shift" : null, chord.key]
    .filter((part): part is string => part !== null)
    .join("+")
}

function parseKeyToken(token: string): { key: string; kind: "letter" | "digit" | "space" | "function" } | null {
  if (token.toLowerCase() === "space") return { key: "Space", kind: "space" }
  if (/^[A-Za-z]$/u.test(token)) return { key: token.toUpperCase(), kind: "letter" }
  if (/^[0-9]$/u.test(token)) return { key: token, kind: "digit" }
  const fn = /^[Ff]([0-9]{1,2})$/u.exec(token)
  if (fn) {
    const number = Number(fn[1])
    if (number >= 1 && number <= 24) return { key: `F${number}`, kind: "function" }
  }
  return null
}

/**
 * Read a shortcut and apply the rules. `{ ok: true, shortcut }` carries the
 * normalized spelling the shell registers.
 */
export function parseCodevalancheQuickAskShortcut(
  value: unknown,
): { readonly ok: true; readonly shortcut: string } | { readonly ok: false; readonly reason: CodevalancheQuickAskShortcutRefusal } {
  if (typeof value !== "string") return { ok: false, reason: "unreadable" }
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 32) return { ok: false, reason: "unreadable" }
  let ctrl = false
  let alt = false
  let shift = false
  let parsedKey: ReturnType<typeof parseKeyToken> = null
  for (const rawToken of trimmed.split("+")) {
    const token = rawToken.trim()
    const lower = token.toLowerCase()
    if (lower === "ctrl" || lower === "control") {
      if (ctrl) return { ok: false, reason: "unreadable" }
      ctrl = true
    } else if (lower === "alt") {
      if (alt) return { ok: false, reason: "unreadable" }
      alt = true
    } else if (lower === "shift") {
      if (shift) return { ok: false, reason: "unreadable" }
      shift = true
    } else {
      if (parsedKey) return { ok: false, reason: "unreadable" }
      parsedKey = parseKeyToken(token)
      if (!parsedKey) return { ok: false, reason: "unreadable" }
    }
  }
  if (!parsedKey) return { ok: false, reason: "unreadable" }
  const modifiers = [ctrl, alt, shift].filter(Boolean).length
  if (parsedKey.kind === "function") {
    if (modifiers === 0) return { ok: false, reason: "needs-modifier" }
    if (parsedKey.key === "F4" && alt && !ctrl && !shift) return { ok: false, reason: "reserved" }
  } else {
    if (modifiers < 2) return { ok: false, reason: "needs-two-modifiers" }
    if (ctrl && alt && !shift && parsedKey.kind !== "space") return { ok: false, reason: "altgr-collision" }
  }
  return { ok: true, shortcut: formatChord({ ctrl, alt, shift, key: parsedKey.key }) }
}

export function createDefaultCodevalancheDesktopQuickAskSettings(): CodevalancheDesktopQuickAskSettings {
  return { enabled: true, shortcut: CODEVALANCHE_QUICK_ASK_DEFAULT_SHORTCUT }
}

/** A missing or malformed block is the default; an unusable chord is the default chord. */
export function normalizeCodevalancheDesktopQuickAskSettings(input: unknown): CodevalancheDesktopQuickAskSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return createDefaultCodevalancheDesktopQuickAskSettings()
  }
  const raw = input as Record<string, unknown>
  const parsed = parseCodevalancheQuickAskShortcut(raw.shortcut)
  return {
    enabled: raw.enabled !== false,
    shortcut: parsed.ok ? parsed.shortcut : CODEVALANCHE_QUICK_ASK_DEFAULT_SHORTCUT,
  }
}

export type CodevalancheQuickAskKeyEvent = {
  readonly key: string
  readonly code?: string
  readonly ctrlKey?: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
  readonly metaKey?: boolean
  readonly isComposing?: boolean
}

const BARE_MODIFIERS = new Set(["Control", "Alt", "AltGraph", "Shift", "Meta", "OS"])

/**
 * A keypress in the Settings recorder, as a shortcut string or what is wrong
 * with it. `pending` while only modifiers are down.
 *
 * The key is read from `event.key` when that is a plain letter or digit (it is
 * what Windows registers on this layout), and from the physical `event.code`
 * otherwise (with Ctrl+Alt down, a European layout reports `@` for Q).
 */
export function captureCodevalancheQuickAskShortcut(
  event: CodevalancheQuickAskKeyEvent,
): { readonly kind: "pending" } | { readonly kind: "shortcut"; readonly shortcut: string } | { readonly kind: "rejected"; readonly reason: CodevalancheQuickAskShortcutRefusal } {
  if (event.isComposing === true || BARE_MODIFIERS.has(event.key)) return { kind: "pending" }
  if (event.metaKey === true) return { kind: "rejected", reason: "reserved" }
  let key: string | null = null
  if (/^[A-Za-z0-9]$/u.test(event.key)) key = event.key.toUpperCase()
  else if (event.key === " " || event.code === "Space") key = "Space"
  else if (/^F([1-9]|1[0-9]|2[0-4])$/u.test(event.key)) key = event.key
  else if (event.code && /^Key[A-Z]$/u.test(event.code)) key = event.code.slice(3)
  else if (event.code && /^Digit[0-9]$/u.test(event.code)) key = event.code.slice(5)
  if (!key) return { kind: "rejected", reason: "unreadable" }
  const parts = [event.ctrlKey ? "Ctrl" : null, event.altKey ? "Alt" : null, event.shiftKey ? "Shift" : null, key]
    .filter((part): part is string => part !== null)
  const parsed = parseCodevalancheQuickAskShortcut(parts.join("+"))
  return parsed.ok ? { kind: "shortcut", shortcut: parsed.shortcut } : { kind: "rejected", reason: parsed.reason }
}

/** Where the box navigates to hand its text to the shell. */
export function buildCodevalancheQuickAskSendHref(text: string): string | null {
  if (text.trim().length === 0 || Array.from(text).length > CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS) return null
  return `${CODEVALANCHE_QUICK_ASK_SEND_ROUTE}?text=${encodeURIComponent(text)}`
}

/** What the Studio does with a message the desktop shell posted to it. */
export type CodevalancheDesktopShellInboxMessage =
  | { readonly kind: "open"; readonly href: string }
  | { readonly kind: "new-conversation" }
  | { readonly kind: "quick-ask"; readonly text: string }
  | { readonly kind: "terminal-conversation"; readonly workspaceId: string; readonly conversationId: string; readonly text: string }

type JournalVerificationNotice = { readonly kind: "journal-ready"; readonly journalVerificationRevision: string }
type DesktopInboxEntry = CodevalancheDesktopShellInboxMessage | JournalVerificationNotice

export const CODEVALANCHE_DESKTOP_SHELL_INBOX_EVENT = "codevalanche-desktop-inbox"
export const CODEVALANCHE_DESKTOP_SHELL_INBOX_GLOBAL = "__codevalancheDesktopInbox"

const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/u

/** The request a tapped notification is about (`studioRunDecisionRef`), or null for a link to a conversation only. */
export function readCodevalancheDesktopShellRequestRef(href: string): string | null {
  try {
    return /^projects-native-request-(run-decision:(?:approval|question):[A-Za-z0-9_.:-]{1,160})$/u.exec(decodeURIComponent(href.split("#")[1] ?? ""))?.[1] ?? null
  } catch {
    return null
  }
}

/**
 * The Studio hrefs a desktop link may open: `/studio?workspaceId=…` with an
 * optional `&conversationId=…`, both ids in the notification router's
 * alphabet. Anything else is not opened.
 */
function isCodevalancheDesktopShellStudioHref(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2_048 || !value.startsWith("/studio?")) return false
  const [query, anchor, ...rest] = value.slice("/studio?".length).split("#")
  if (rest.length || anchor !== undefined && !readCodevalancheDesktopShellRequestRef(value)) return false
  const parameters = query.split("&")
  if (parameters.length < 1 || parameters.length > 2) return false
  if (!parameters[0].startsWith("workspaceId=")) return false
  if (parameters.length === 2 && !parameters[1].startsWith("conversationId=")) return false
  try {
    const search = new URLSearchParams(query)
    const workspaceId = search.get("workspaceId")
    if (!workspaceId || !ID_PATTERN.test(workspaceId)) return false
    if (parameters.length === 2) {
      const conversationId = search.get("conversationId")
      if (!conversationId || !ID_PATTERN.test(conversationId)) return false
    }
    return true
  } catch {
    return false
  }
}

/** Read one posted message, refusing anything that is not exactly a known shape. */
export function readCodevalancheDesktopShellInboxMessage(value: unknown): DesktopInboxEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.kind === "journal-ready") {
    const journalVerificationRevision = readJournalVerificationRevision(record.journalVerificationRevision)
    return journalVerificationRevision && Object.keys(record).length === 2 ? { kind: "journal-ready", journalVerificationRevision } : null
  }
  if (record.kind === "terminal-conversation"
    && typeof record.workspaceId === "string" && ID_PATTERN.test(record.workspaceId) && ![".", ".."].includes(record.workspaceId)
    && typeof record.conversationId === "string" && ID_PATTERN.test(record.conversationId) && ![".", ".."].includes(record.conversationId)
    && typeof record.text === "string" && record.text.trim().length > 0 && record.text.length <= 100_000) {
    return { kind: "terminal-conversation", workspaceId: record.workspaceId, conversationId: record.conversationId, text: record.text }
  }
  if (record.kind === "new-conversation") return { kind: "new-conversation" }
  if (record.kind === "open" && isCodevalancheDesktopShellStudioHref(record.href)) {
    return { kind: "open", href: record.href }
  }
  if (
    record.kind === "quick-ask"
    && typeof record.text === "string"
    && record.text.trim().length > 0
    && Array.from(record.text).length <= CODEVALANCHE_QUICK_ASK_MAX_TEXT_CHARS
  ) {
    return { kind: "quick-ask", text: record.text }
  }
  return null
}

/** Take everything waiting in the shell's array, leaving it empty. */
export function drainCodevalancheDesktopShellInbox(
  globalLike: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
): DesktopInboxEntry[] {
  const queue = globalLike[CODEVALANCHE_DESKTOP_SHELL_INBOX_GLOBAL]
  if (!Array.isArray(queue)) return []
  const taken = queue.splice(0, queue.length)
  return taken
    .map((entry) => readCodevalancheDesktopShellInboxMessage(entry))
    .filter((message): message is DesktopInboxEntry => message !== null)
}

export function pendingDesktopJournalVerifications(): string[] {
  const queue = Reflect.get(globalThis, CODEVALANCHE_DESKTOP_SHELL_INBOX_GLOBAL)
  if (!Array.isArray(queue)) return []
  return queue.flatMap(entry => {
    const message = readCodevalancheDesktopShellInboxMessage(entry)
    return message?.kind === "journal-ready" ? [message.journalVerificationRevision] : []
  })
}
